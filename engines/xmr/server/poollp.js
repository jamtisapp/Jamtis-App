// The dynamic LP fee of LAUNCHPAD pools (a coin against XMR, after it
// graduates). Owner decision 20 Oct 2026: new markets lock the same dynamic
// model coin-coin pairs use (terms v3), so liquidity providers earn a fee and
// auto-compound matters there. docs/liquidity-pool-fees.md "Launchpad pools"
// is the plain-words version.
//
// The maths of a trade is curve.js (poolBuyFor / poolSellFor, on lpfee.js).
// This file is the book side: the terms a new market locks, the per-market
// fee state, the fee growth per LP share, and the per-position marks that
// say how much of a position's value came from LP fees. Everything is
// written inside the caller's transaction, beside the reserve it belongs to.
//
//   market_lp_fee_state  one row per market with the dynamic fee: the volatility
//                        references (ref_a units, ref_b XMR), the accumulator,
//                        the last trade's height, the fee growth per share
//                        (XMR, 1e18 fixed point) and every LP fee kept so far
//   pool_lp_fees         one row per pool trade that paid it (the audit trail
//                        the invariants check)
//   lp_position_marks    a position's growth mark and the fees attributed to
//                        shares it already gave up

import { FP, checkLpFeeTerms, feeRoom, freshFeeState } from './lpfee.js'
import { MAX_TOTAL_BUY_BPS } from './config.js'
import { now } from './db.js'

/** Version of the launchpad LP fee terms a market locks (markets.lp_fee_json). */
export const POOL_LP_TERMS_VERSION = '1'

export function ensurePoolLpSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS market_lp_fee_state (
      asset_id        TEXT PRIMARY KEY,
      v_ref           TEXT NOT NULL DEFAULT '0',
      v_acc           TEXT NOT NULL DEFAULT '0',
      ref_a           TEXT NOT NULL DEFAULT '0',
      ref_b           TEXT NOT NULL DEFAULT '0',
      last_height     INTEGER NOT NULL DEFAULT -1,
      fee_growth      TEXT NOT NULL DEFAULT '0',
      lp_fees_atomic  TEXT NOT NULL DEFAULT '0'
    );
    CREATE TABLE IF NOT EXISTS pool_lp_fees (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id        TEXT NOT NULL,
      kind            TEXT NOT NULL,
      ref             TEXT NOT NULL DEFAULT '',
      trade_atomic    TEXT NOT NULL,
      platform_bps    TEXT NOT NULL,
      creator_bps     TEXT NOT NULL,
      base_bps        TEXT NOT NULL,
      variable_bps    TEXT NOT NULL,
      lp_fee_atomic   TEXT NOT NULL,
      total_shares    TEXT NOT NULL,
      height          INTEGER NOT NULL,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pool_lp_fees_asset ON pool_lp_fees(asset_id, id);
    CREATE TABLE IF NOT EXISTS lp_position_marks (
      asset_id   TEXT NOT NULL,
      owner_pk   TEXT NOT NULL,
      lp_rho     TEXT NOT NULL,
      growth     TEXT NOT NULL,
      earned     TEXT NOT NULL DEFAULT '0',
      PRIMARY KEY (asset_id, owner_pk, lp_rho)
    );
  `)
}

export const hasPoolLpSchema = (db) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'market_lp_fee_state'").get())

/** Whether any market in this database locked the dynamic LP fee. */
export const anyDynamicMarket = (db) => {
  try {
    return Boolean(db.prepare("SELECT 1 FROM markets WHERE lp_fee_json != '' LIMIT 1").get())
  } catch {
    return false
  }
}

/**
 * The launchpad LP fee terms a market created now would lock, from the
 * ACTIVE signed rules, or null while they do not carry `poolLpFee` (then a
 * new market locks no LP fee, as before). `baseFeeBps` is the creator's tier.
 */
export function poolLpTermsFromRules(rules, baseFeeBps = null) {
  const r = rules?.poolLpFee
  if (!r || r.mode !== 'dynamic') return null
  const terms = {
    baseFeeBps: BigInt(baseFeeBps ?? r.defaultBaseBps),
    variableControl: BigInt(r.variableControl),
    variableCapBps: BigInt(r.variableCapBps),
    halfLifeBlocks: BigInt(r.halfLifeBlocks),
    filterBlocks: BigInt(r.filterBlocks),
    maxVolatilityBps: BigInt(r.maxVolatilityBps),
  }
  checkLpFeeTerms(terms, r)
  return terms
}

/**
 * The terms a new market locks: the rules' dynamic terms plus its pool
 * creator part, clamped ONCE here so platform + base + creator fit the 5%
 * ceiling (lpfee.js feeRoom: platform first, base second, creator third,
 * the variable part gets what is left). `creatorDeclaredBps` is recorded
 * only when the clamp cut something. Every value is a string.
 */
export function lockPoolLpTerms({ platformBps, creatorBps, terms, capBps = MAX_TOTAL_BUY_BPS }) {
  const room = feeRoom({ platformBps, creatorBps, baseFeeBps: terms.baseFeeBps, capBps })
  return {
    kind: 'dynamic-v1',
    version: POOL_LP_TERMS_VERSION,
    capBps: String(capBps),
    baseFeeBps: String(terms.baseFeeBps),
    variableControl: String(terms.variableControl),
    variableCapBps: String(terms.variableCapBps),
    halfLifeBlocks: String(terms.halfLifeBlocks),
    filterBlocks: String(terms.filterBlocks),
    maxVolatilityBps: String(terms.maxVolatilityBps),
    poolCreatorBps: String(room.creatorBps),
    ...(room.creatorBps !== BigInt(creatorBps) ? { creatorDeclaredBps: String(creatorBps) } : {}),
  }
}

const toState = (row) =>
  row
    ? {
        vRef: BigInt(row.v_ref),
        vAcc: BigInt(row.v_acc),
        refA: BigInt(row.ref_a),
        refB: BigInt(row.ref_b),
        lastHeight: BigInt(row.last_height),
        growth: BigInt(row.fee_growth),
        lpFeesAtomic: BigInt(row.lp_fees_atomic),
      }
    : { ...freshFeeState(), growth: 0n, lpFeesAtomic: 0n }

/** A market's dynamic-fee state and fee growth (fresh if it never traded). */
export function poolLpState(db, assetId) {
  let row = null
  try {
    row = db.prepare('SELECT * FROM market_lp_fee_state WHERE asset_id = ?').get(assetId)
  } catch {}
  return toState(row)
}

/**
 * Record one pool trade's LP fee, inside the caller's transaction: the next
 * volatility state, the fee growth per share (the fee over the shares that
 * stood while it was paid; none when the pool has no share ledger yet, so
 * only its locked depth exists) and the audit row. A fill without the
 * dynamic fee is a no-op, so legacy markets write nothing.
 */
export function commitPoolLp(db, { assetId, fill, totalShares, kind, ref = '', height }) {
  if (!fill?.lpDynamic || !fill.lpFeeNextState) return null
  const s = poolLpState(db, assetId)
  const fee = BigInt(fill.lpFeeAtomic ?? 0n)
  const S = BigInt(totalShares ?? 0n)
  const growth = s.growth + (S > 0n ? (fee * FP) / S : 0n)
  const n = fill.lpFeeNextState
  db.prepare(
    `INSERT INTO market_lp_fee_state (asset_id, v_ref, v_acc, ref_a, ref_b, last_height, fee_growth, lp_fees_atomic)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(asset_id) DO UPDATE SET v_ref = excluded.v_ref, v_acc = excluded.v_acc, ref_a = excluded.ref_a,
       ref_b = excluded.ref_b, last_height = excluded.last_height, fee_growth = excluded.fee_growth,
       lp_fees_atomic = excluded.lp_fees_atomic`,
  ).run(assetId, String(n.vRef), String(n.vAcc), String(n.refA), String(n.refB), Number(n.lastHeight), String(growth), String(s.lpFeesAtomic + fee))
  db.prepare(
    `INSERT INTO pool_lp_fees (asset_id, kind, ref, trade_atomic, platform_bps, creator_bps, base_bps, variable_bps, lp_fee_atomic, total_shares, height, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    assetId,
    kind,
    String(ref ?? ''),
    // What the LP rate was charged on: a buy's pad spend (a terminal fee on
    // top is outside it), a sell's gross.
    String(fill.padSpentAtomic ?? fill.spentAtomic ?? fill.grossAtomic ?? 0n),
    String(fill.platformBps ?? 0n),
    String(fill.creatorBps ?? 0n),
    String(fill.baseFeeBps),
    String(fill.variableFeeBps),
    String(fee),
    String(S),
    Number(height),
    now(),
  )
  return { growth, lpFeeAtomic: fee }
}

/** A new position on a dynamic market is attributed only LP fees from trades after now. */
export function markPosition(db, { assetId, ownerPk, lpRho }) {
  const s = poolLpState(db, assetId)
  db.prepare(
    `INSERT INTO lp_position_marks (asset_id, owner_pk, lp_rho, growth, earned) VALUES (?, ?, ?, ?, '0')
     ON CONFLICT(asset_id, owner_pk, lp_rho) DO NOTHING`,
  ).run(assetId, ownerPk, lpRho, String(s.growth))
}

/** Shares leaving a position (a withdrawal, an auto-compound): the fees they earned stay counted. */
export function settleMarkFor(db, { assetId, ownerPk, lpRho, shares }) {
  const mark = db.prepare('SELECT * FROM lp_position_marks WHERE asset_id = ? AND owner_pk = ? AND lp_rho = ?').get(assetId, ownerPk, lpRho)
  if (!mark) return null
  const s = poolLpState(db, assetId)
  const d = (BigInt(shares) * (s.growth - BigInt(mark.growth))) / FP
  db.prepare('UPDATE lp_position_marks SET earned = ? WHERE asset_id = ? AND owner_pk = ? AND lp_rho = ?').run(String(BigInt(mark.earned) + d), assetId, ownerPk, lpRho)
  return d
}

/**
 * LP fees (XMR, atomic) attributed to a launchpad position so far: its
 * shares times the growth per share since it was made, plus what was
 * attributed to shares it already gave up. That XMR is already inside the
 * pool and inside what the position withdraws; the figure says how much of
 * it came from LP fees. A past amount, never a rate. A position on a market
 * without the dynamic fee, or from before it, is untracked.
 */
export function positionFeesEarned(db, { assetId, ownerPk, lpRho, shares }) {
  if (!hasPoolLpSchema(db)) return { atomic: 0n, tracked: false }
  const mark = db.prepare('SELECT * FROM lp_position_marks WHERE asset_id = ? AND owner_pk = ? AND lp_rho = ?').get(String(assetId), String(ownerPk), String(lpRho))
  if (!mark) return { atomic: 0n, tracked: false }
  const s = poolLpState(db, assetId)
  return { atomic: BigInt(mark.earned) + (BigInt(shares) * (s.growth - BigInt(mark.growth))) / FP, tracked: true }
}
