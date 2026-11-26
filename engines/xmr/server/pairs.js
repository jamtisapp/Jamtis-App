// Coin-coin pools ("tribes"). docs/pairs.md is the plain-words version.
//
// Any two graduated coins can be paired in a constant-product pool that holds
// UNITS ONLY. No XMR ever sits in a pair: the book stays the single ledger,
// and a pair's reserves are book state that units move into (from notes) and
// out of (into new notes). Everything that pays XMR still pays it from a
// coin's own XMR pool and reserve, so solvency is unchanged by a pair existing.
//
// Fees on a swap A -> B (A is the coin SOLD):
//
//   platform  A's locked platform fee (markets.platform_bps, normally 1%)
//   creator   A's locked creator fee, routed by A's locked split
//   total     capped at 5% (MAX_TOTAL_BUY_BPS, locked per pair as terms.capBps;
//             6% on pairs opened before 2026-10-29)
//   LP fee    a pair is a LIQUIDITY pool, so it charges an LP fee that is
//             taken in A's units and KEPT in the pair's A reserve (team
//             decision 18 Oct, docs/liquidity-pool-fees.md). A pair opened
//             under rules carrying `pairs.lpFee` locks version 3 terms: a base
//             fee (a tier its creator picked) plus a variable part that rises
//             with recent price moves and decays over blocks (server/lpfee.js).
//             Pairs opened before keep their locked terms: version 1 (no LP
//             fee, 2026-10-16 build) or version 2 (a fixed lpBps 25,
//             2026-10-15 build). Launchpad pools (a coin against XMR) are a
//             different system and stay without an LP fee.
//
// Under the ceiling the parts are paid in this order: platform, base LP
// fee, creator part (clamped when the pair is created so the three fit), then
// the variable LP fee, which only ever takes what is left.
//
// A route pays each hop's own terms: an XMR buy hop pays that coin's pool
// terms, each pair hop pays that pair's.
//
// The fee is taken in A's units, off the top, before the swap is priced. Those
// units are then SOLD INTO A'S OWN XMR POOL by the book, fee-free, and the XMR
// that sale returns is routed exactly like an XMR fee on A: the platform part
// (less any referrer's share) to fees_atomic, the creator part to the
// creator's balance and holder rewards by A's split. Why that and not unit
// balances for the platform and creator:
//
//   - every fee ledger, claim, liability figure, reserve proof and recovery
//     row in the book is XMR; unit-denominated fee balances would need a new
//     claim path, new liabilities and new recovery rows for each of them
//   - the conversion is an ordinary constant-product sale of units that
//     already exist, so conservation is exact: the fee units move from the
//     trader's note into A's XMR pool, and the XMR moves from A's reserve to
//     fee ledgers that are themselves liabilities (or platform revenue)
//   - it is the same value the creator would get by selling the units later,
//     without the creator having to
//
// The fee is rounded UP to whole units (a unit is coarse, about 0.0002 XMR at
// graduation), and never above the locked ceiling floored: tiny swaps cannot dodge
// the fee by rounding, and a swap too small to pay at least one unit within
// the ceiling is refused.

import crypto from 'node:crypto'
import { BPS, CREATE_FEE_TTL_MS, MAX_ROUTE_SWAPS, MAX_TOTAL_BUY_BPS, ORDER_TTL_BLOCKS } from './config.js'
import { creatorBpsFor, platformBpsFor, poolBuyFor, splitCreatorFee, splitsFor } from './curve.js'
import { LOCKED_OWNER, addTwoSided, isqrt, positionValue, removeShares } from './amm.js'
import { referralBpsFor } from './referral.js'
import { hex, markersEqual, spendMarkerFor } from './ops.js'
import { OPCODE, unhex } from '../shared/ops-codec.js'
import { now, toNote } from './db.js'
import { withLock } from './mutex.js'
import { transaction } from './outbox.js'
import {
  FP,
  checkLpFeeTerms,
  feeRoom,
  freshFeeState,
  pathVolatility,
  updateReferences,
  variableFeeFor,
  variableFeeForMeanSquare,
  volatilityAt,
} from './lpfee.js'
import { signPairReceipt } from './receipts.js'

export const PAIR_DOMAIN = 'XPAD-PAIR-V1'
export const PAIR_CHANGE_DOMAIN = 'XPAD-PAIR-CHANGE-V1'
/** Shares minted to nobody on a pair's first deposit (Uniswap v2's MINIMUM_LIQUIDITY). */
export const PAIR_LOCKED_SHARES = 1000n
/** Prefix of every freeze reason the reorg handler writes (book.js #handleReorg). */
export const REORG_FREEZE_PREFIX = 'a chain reorganisation'
export { MAX_ROUTE_SWAPS }

const big = (v, what) => {
  const b = BigInt(v)
  if (b < 0n) throw new Error(`${what} cannot be negative`)
  return b
}
const ceilDiv = (a, b) => (a + b - 1n) / b
const HEX64 = /^[0-9a-f]{64}$/

/** The two asset ids of a pair in canonical order (lower first). */
export function orderPair(x, y) {
  const a = String(x).toLowerCase()
  const b = String(y).toLowerCase()
  if (!HEX64.test(a) || !HEX64.test(b)) throw new Error('a pair is named by two 64-hex asset ids')
  if (a === b) throw new Error('a coin cannot be paired with itself')
  return a < b ? [a, b] : [b, a]
}

/** One id per unordered pair of coins: sha256(PAIR_DOMAIN || lo || hi). */
export function pairIdFor(x, y) {
  const [lo, hi] = orderPair(x, y)
  return crypto.createHash('sha256').update(PAIR_DOMAIN).update(Buffer.from(lo, 'hex')).update(Buffer.from(hi, 'hex')).digest('hex')
}

/** Identifier of a change note from a pair deposit: side 'a' or 'b'. */
export const pairChangeRho = (lpRhoHex, side) =>
  crypto.createHash('sha256').update(PAIR_CHANGE_DOMAIN).update(Buffer.from(lpRhoHex, 'hex')).update(side).digest('hex')

/**
 * The fee on selling `unitsIn` of a coin into a pair, in that coin's units.
 *
 * Platform + creator bps of the SOLD coin: rounded up, so tiny swaps cannot
 * dodge them, but never above what the cap leaves. The LP cut (`lpBps`, the
 * pair's own, locked in its terms) is floored and stays in the pair. The
 * creator part is clamped so platform + LP + creator never exceed the cap,
 * and the three parts together never exceed the cap floored on the swap.
 * Platform first, the creator the rest.
 */
export function pairFeeParts(unitsIn, { platformBps, creatorBps = 0n, lpBps = 0n, capBps = MAX_TOTAL_BUY_BPS }) {
  const u = big(unitsIn, 'unitsIn')
  const P = big(platformBps, 'platformBps')
  const L = big(lpBps, 'lpBps')
  const cap = big(capBps, 'capBps')
  if (P + L > cap) throw new Error('the platform fee and LP cut are above the fee ceiling')
  let C = big(creatorBps, 'creatorBps')
  if (P + L + C > cap) C = cap - P - L
  const T = P + C
  const lpUnits = (u * L) / BPS
  if (T === 0n) return { totalUnits: 0n, platformUnits: 0n, creatorUnits: 0n, lpUnits, platformBps: P, creatorBps: C, lpBps: L }
  const ceilTotal = ceilDiv(u * T, BPS)
  const capTotal = (u * cap) / BPS - lpUnits
  const total = ceilTotal < capTotal ? ceilTotal : capTotal
  if (total <= 0n) {
    throw new Error(
      `this swap is too small to pay its fee within the ${Number(cap) / 100}% ceiling; swap at least ${ceilDiv(BPS, cap)} units`,
    )
  }
  const pCeil = ceilDiv(u * P, BPS)
  const platform = pCeil < total ? pCeil : total
  return { totalUnits: total, platformUnits: platform, creatorUnits: total - platform, lpUnits, platformBps: P, creatorBps: C, lpBps: L }
}

/**
 * Sell `unitsIn` into a pair: platform and creator fee off the top in the sold
 * coin's units (they leave the pair), the LP cut off the top too but kept in
 * the pair's reserve of the sold coin, then x*y=k on what is left.
 */
export function pairSwapFill({ reserveIn, reserveOut, unitsIn, platformBps, creatorBps = 0n, lpBps = 0n, capBps = MAX_TOTAL_BUY_BPS }) {
  const x = big(reserveIn, 'reserveIn')
  const y = big(reserveOut, 'reserveOut')
  const u = big(unitsIn, 'unitsIn')
  if (u === 0n) throw new Error('nothing to swap')
  if (x === 0n || y === 0n) throw new Error('this pair has no liquidity yet')
  const fee = pairFeeParts(u, { platformBps, creatorBps, lpBps, capBps })
  const e = u - fee.totalUnits - fee.lpUnits
  if (e <= 0n) throw new Error('the fee would take the whole swap')
  const out = (y * e) / (x + e)
  if (out <= 0n) throw new Error('this swap is too small to buy a single unit at this pair price')
  if (out >= y) throw new Error('this swap would drain the pair')
  return {
    unitsIn: u,
    feeUnits: fee.totalUnits,
    platformFeeUnits: fee.platformUnits,
    creatorFeeUnits: fee.creatorUnits,
    lpUnits: fee.lpUnits,
    platformBps: fee.platformBps,
    creatorBps: fee.creatorBps,
    lpBps: fee.lpBps,
    effectiveIn: e,
    unitsOut: out,
    // The swap input plus the LP cut: everything but the fee that left.
    nextReserveIn: x + e + fee.lpUnits,
    nextReserveOut: y - out,
  }
}

/**
 * One swap through a pair on version 3 terms (the dynamic LP fee). Pure: the
 * caller passes the pair's canonical reserves and fee state and gets the fill
 * and the next fee state back.
 *
 *   1. references for this height (lpfee.js updateReferences)
 *   2. probe: the swap at the base fee only, to find where it takes the price
 *   3. mean(v^2) over that price path, v = vRef + |ln(P / Pref)|
 *      (lpfee.js pathVolatility: DLMM's bin-by-bin fee with tiny bins)
 *   4. variable = min(cap, A mean(v^2) / 1e8), then cut to the ceiling's room
 *   5. the real fill at base + variable; the accumulator is set from the
 *      price the real fill leaves
 *
 * The fill is pairSwapFill, so conservation and the ceiling are its own: the
 * LP fee units stay in the reserve of the coin sold.
 */
export function dynamicPairHop({ reserveA, reserveB, sellA, unitsIn, state, lpFee, height, platformBps, creatorBps, capBps = MAX_TOTAL_BUY_BPS }) {
  const ra = big(reserveA, 'reserveA')
  const rb = big(reserveB, 'reserveB')
  const room = feeRoom({ platformBps, creatorBps, baseFeeBps: lpFee.baseFeeBps, capBps })
  const s1 = updateReferences(state ?? freshFeeState(), height, ra, rb, lpFee)
  const fillAt = (lpBps) =>
    pairSwapFill({
      reserveIn: sellA ? ra : rb,
      reserveOut: sellA ? rb : ra,
      unitsIn,
      platformBps: room.platformBps,
      creatorBps: room.creatorBps,
      lpBps,
      capBps,
    })
  const canonical = (f) => (sellA ? [f.nextReserveIn, f.nextReserveOut] : [f.nextReserveOut, f.nextReserveIn])
  const probe = fillAt(room.baseFeeBps)
  const path = pathVolatility(s1, ra, rb, ...canonical(probe), lpFee)
  const volatilityBps = path.effectiveBps
  const uncapped = variableFeeForMeanSquare(path.meanSq, lpFee)
  const variableFeeBps = uncapped < room.variableRoomBps ? uncapped : room.variableRoomBps
  const fill = variableFeeBps === 0n ? probe : fillAt(room.baseFeeBps + variableFeeBps)
  const [na, nb] = canonical(fill)
  const nextState = { ...s1, vAcc: volatilityAt(s1, na, nb, lpFee) }
  return {
    fill,
    baseFeeBps: room.baseFeeBps,
    variableFeeBps,
    // What the variable part would have been without the ceiling.
    variableWantedBps: uncapped,
    volatilityBps,
    maxFeeBps: room.platformBps + room.creatorBps + room.baseFeeBps + (BigInt(lpFee.variableCapBps) < room.variableRoomBps ? BigInt(lpFee.variableCapBps) : room.variableRoomBps),
    nextState,
  }
}

/**
 * The LP fee a pair charges right now in one direction, for a swap too small
 * to move the price: base + variable at the current displacement.
 */
export function currentLpFee({ reserveA, reserveB, state, lpFee, height, platformBps, creatorBps, capBps = MAX_TOTAL_BUY_BPS }) {
  const room = feeRoom({ platformBps, creatorBps, baseFeeBps: lpFee.baseFeeBps, capBps })
  const varCap = BigInt(lpFee.variableCapBps) < room.variableRoomBps ? BigInt(lpFee.variableCapBps) : room.variableRoomBps
  let variable = 0n
  let volatilityBps = 0n
  if (BigInt(reserveA) > 0n && BigInt(reserveB) > 0n) {
    const s1 = updateReferences(state ?? freshFeeState(), height, reserveA, reserveB, lpFee)
    volatilityBps = volatilityAt(s1, reserveA, reserveB, lpFee)
    const v = variableFeeFor(volatilityBps, lpFee)
    variable = v < room.variableRoomBps ? v : room.variableRoomBps
  }
  return {
    platformBps: room.platformBps,
    creatorBps: room.creatorBps,
    baseFeeBps: room.baseFeeBps,
    variableFeeBps: variable,
    lpFeeBps: room.baseFeeBps + variable,
    totalBps: room.platformBps + room.creatorBps + room.baseFeeBps + variable,
    maxLpFeeBps: room.baseFeeBps + varCap,
    maxTotalBps: room.platformBps + room.creatorBps + room.baseFeeBps + varCap,
    volatilityBps,
  }
}

/**
 * Turn fee units into XMR: sell them into the coin's own XMR pool, fee-free
 * (a fee on a fee would charge the trader twice). The XMR is split between
 * platform and creator in proportion to the units, floored to the platform,
 * so platformAtomic + creatorAtomic == grossAtomic exactly.
 */
export function feeUnitsToXmr({ reserveAtomic, poolUnits, platformFeeUnits = 0n, creatorFeeUnits = 0n }) {
  const x = big(reserveAtomic, 'reserveAtomic')
  const y = big(poolUnits, 'poolUnits')
  const p = big(platformFeeUnits, 'platformFeeUnits')
  const c = big(creatorFeeUnits, 'creatorFeeUnits')
  const F = p + c
  if (F === 0n) return { units: 0n, grossAtomic: 0n, platformAtomic: 0n, creatorAtomic: 0n, nextReserveAtomic: x, nextPoolUnits: y }
  if (x === 0n || y === 0n) throw new Error("the coin's XMR pool is empty, so its fee cannot be converted")
  const gross = (x * F) / (y + F)
  const platformAtomic = (gross * p) / F
  return {
    units: F,
    grossAtomic: gross,
    platformAtomic,
    creatorAtomic: gross - platformAtomic,
    nextReserveAtomic: x - gross,
    nextPoolUnits: y + F,
  }
}

/** First deposit into an empty pair. */
export function pairFirstDeposit({ unitsA, unitsB }) {
  const a = big(unitsA, 'unitsA')
  const b = big(unitsB, 'unitsB')
  if (a === 0n || b === 0n) throw new Error('a pair deposit needs units of both coins')
  const total = isqrt(a * b) * 1000n
  if (total <= PAIR_LOCKED_SHARES) throw new Error('this first deposit is too small to mint a share beyond the locked minimum')
  return {
    shares: total - PAIR_LOCKED_SHARES,
    lockedShares: PAIR_LOCKED_SHARES,
    usedA: a,
    usedB: b,
    changeA: 0n,
    changeB: 0n,
    nextReserveA: a,
    nextReserveB: b,
    nextTotalShares: total,
  }
}

/** Deposit into a pair that already has liquidity, at its ratio. */
export function pairAdd({ reserveA, reserveB, totalShares, unitsA, unitsB }) {
  if (big(totalShares, 'totalShares') === 0n) return pairFirstDeposit({ unitsA, unitsB })
  const q = addTwoSided({ reserveAtomic: reserveA, poolUnits: reserveB, totalShares, atomicIn: unitsA, unitsIn: unitsB })
  return {
    shares: q.shares,
    lockedShares: 0n,
    usedA: q.usedAtomic,
    usedB: q.usedUnits,
    changeA: q.refundAtomic,
    changeB: q.changeUnits,
    nextReserveA: q.nextReserveAtomic,
    nextReserveB: q.nextPoolUnits,
    nextTotalShares: q.nextTotalShares,
  }
}

/** Redeem pair shares for their slice of both sides, rounded down. */
export function pairRemove({ reserveA, reserveB, totalShares, shares }) {
  const r = removeShares({ reserveAtomic: reserveA, poolUnits: reserveB, totalShares, shares })
  return {
    outA: r.atomicOut,
    outB: r.unitsOut,
    nextReserveA: r.nextReserveAtomic,
    nextReserveB: r.nextPoolUnits,
    nextTotalShares: r.nextTotalShares,
  }
}

/**
 * The fee terms a pair locks at creation: each coin's own locked terms, and
 * the pair's LP cut (the book's poolLpBps, always 0 now: config.js
 * POOL_LP_BPS). A pair with no LP cut, every pair opened now, has version 1
 * terms and no lpBps, and swaps with no LP cut for ever. Version 2 terms
 * (lpBps 25) exist only on pairs opened on the 2026-10-15 build.
 */
export function pairTerms(marketA, marketB, lpBps = 0n, lpFee = null) {
  const side = (m) => {
    const splits = splitsFor(m)
    const platform = platformBpsFor(m)
    let creator = creatorBpsFor(m)
    // Version 3: the creator part is clamped once, here, so that platform +
    // base LP fee + creator fit the ceiling; the variable part takes the rest.
    if (lpFee) creator = feeRoom({ platformBps: platform, creatorBps: creator, baseFeeBps: lpFee.baseFeeBps, capBps: MAX_TOTAL_BUY_BPS }).creatorBps
    return {
      assetId: m.assetId,
      platformBps: String(platform),
      creatorBps: String(creator),
      ...(lpFee && creator !== creatorBpsFor(m) ? { creatorDeclaredBps: String(creatorBpsFor(m)) } : {}),
      splits: Object.fromEntries(Object.keys(splits).sort().map((k) => [k, String(splits[k])])),
      referralBps: String(referralBpsFor(m)),
    }
  }
  if (lpFee) {
    return {
      version: 3,
      rule: 'sold-coin',
      capBps: String(MAX_TOTAL_BUY_BPS),
      lpFee: {
        kind: 'dynamic-v1',
        baseFeeBps: String(lpFee.baseFeeBps),
        variableControl: String(lpFee.variableControl),
        variableCapBps: String(lpFee.variableCapBps),
        halfLifeBlocks: String(lpFee.halfLifeBlocks),
        filterBlocks: String(lpFee.filterBlocks),
        maxVolatilityBps: String(lpFee.maxVolatilityBps),
      },
      a: side(marketA),
      b: side(marketB),
    }
  }
  const lp = BigInt(lpBps ?? 0n)
  if (lp > 0n) return { version: 2, rule: 'sold-coin', capBps: String(MAX_TOTAL_BUY_BPS), lpBps: String(lp), a: side(marketA), b: side(marketB) }
  return { version: 1, rule: 'sold-coin', capBps: String(MAX_TOTAL_BUY_BPS), a: side(marketA), b: side(marketB) }
}

/** A pair's locked fixed LP cut: 0 for version 1 terms; version 3 has a dynamic fee instead. */
export const pairLpBps = (terms) => BigInt(terms?.lpBps ?? 0)

/** A pair's locked dynamic LP fee terms (version 3), or null. */
export const pairLpFee = (terms) => (Number(terms?.version) === 3 && terms.lpFee ? terms.lpFee : null)

/**
 * The dynamic LP fee terms a pair opened now would lock, from the ACTIVE
 * signed rules, or null while the rules do not carry `pairs.lpFee` (then a
 * new pair locks version 1, as before). `baseFeeBps` is the creator's tier.
 */
export function lpFeeTermsFromRules(rules, baseFeeBps = null) {
  const r = rules?.pairs?.lpFee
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

export const termsHash = (terms) => crypto.createHash('sha256').update(JSON.stringify(terms)).digest('hex')

/** Serialise `fn` behind every lock in `keys`, always taken in sorted order. */
export function withLocks(keys, fn) {
  const sorted = [...new Set(keys)].sort()
  return sorted.reduceRight((inner, key) => () => withLock(key, inner), fn)()
}

export function ensurePairSchema(db) {
  db.exec(`
    -- One row per paid-for pair: the pool. reserve_a / reserve_b are book
    -- units of asset_a / asset_b (asset_a < asset_b). No XMR column, ever.
    CREATE TABLE IF NOT EXISTS pairs (
      pair_id        TEXT PRIMARY KEY,
      asset_a        TEXT NOT NULL REFERENCES markets(asset_id),
      asset_b        TEXT NOT NULL REFERENCES markets(asset_id),
      reserve_a      TEXT NOT NULL DEFAULT '0',
      reserve_b      TEXT NOT NULL DEFAULT '0',
      lp_shares      TEXT NOT NULL DEFAULT '0',
      terms_json     TEXT NOT NULL,
      terms_hash     TEXT NOT NULL,
      request_id     TEXT NOT NULL,
      fee_paid       TEXT NOT NULL DEFAULT '0',
      created_height INTEGER NOT NULL DEFAULT 0,
      created_at     INTEGER NOT NULL,
      UNIQUE (asset_a, asset_b)
    );

    -- Requests to create a pair, each with its own fee subaddress. Several may
    -- wait for the same pair; the first paid wins and later ones are refunded.
    CREATE TABLE IF NOT EXISTS pair_requests (
      id              TEXT PRIMARY KEY,
      pair_id         TEXT NOT NULL,
      asset_a         TEXT NOT NULL,
      asset_b         TEXT NOT NULL,
      fee_required    TEXT NOT NULL,
      fee_paid        TEXT NOT NULL DEFAULT '0',
      fee_address     TEXT NOT NULL,
      fee_addr_index  INTEGER NOT NULL,
      fee_txid        TEXT NOT NULL DEFAULT '',
      refund_to       TEXT NOT NULL,
      refund_atomic   TEXT NOT NULL DEFAULT '0',
      status          TEXT NOT NULL DEFAULT 'awaiting_fee',
      reason          TEXT NOT NULL DEFAULT '',
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pair_requests_open ON pair_requests(status) WHERE status = 'awaiting_fee';

    CREATE TABLE IF NOT EXISTS pair_positions (
      pair_id     TEXT NOT NULL REFERENCES pairs(pair_id),
      owner_pk    TEXT NOT NULL,
      lp_rho      TEXT NOT NULL,
      shares      TEXT NOT NULL,
      order_id_a  TEXT,
      order_id_b  TEXT,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (owner_pk, lp_rho)
    );
    CREATE INDEX IF NOT EXISTS pair_positions_pair ON pair_positions(pair_id);

    -- One row per withdrawal; both new note identifiers are single-use.
    CREATE TABLE IF NOT EXISTS pair_removals (
      id          TEXT PRIMARY KEY,
      pair_id     TEXT NOT NULL,
      owner_pk    TEXT NOT NULL,
      lp_rho      TEXT NOT NULL,
      new_rho_a   TEXT NOT NULL,
      new_rho_b   TEXT NOT NULL,
      shares      TEXT NOT NULL,
      units_a     TEXT NOT NULL,
      units_b     TEXT NOT NULL,
      height      INTEGER NOT NULL,
      created_at  INTEGER NOT NULL,
      UNIQUE (owner_pk, new_rho_a),
      UNIQUE (owner_pk, new_rho_b)
    );

    -- Unit-in swaps (PAIR_SWAP). new_rho is single-use.
    CREATE TABLE IF NOT EXISTS pair_swaps (
      id          TEXT PRIMARY KEY,
      owner_pk    TEXT NOT NULL,
      note_rho    TEXT NOT NULL,
      new_rho     TEXT NOT NULL,
      path_json   TEXT NOT NULL,
      units_in    TEXT NOT NULL,
      units_out   TEXT NOT NULL,
      height      INTEGER NOT NULL,
      created_at  INTEGER NOT NULL,
      UNIQUE (owner_pk, new_rho)
    );

    -- Route orders: the path and the one price limit of an orders row of kind 'route'.
    CREATE TABLE IF NOT EXISTS route_orders (
      order_id       TEXT PRIMARY KEY REFERENCES orders(id),
      path_json      TEXT NOT NULL,
      min_units_out  TEXT NOT NULL,
      not_after      INTEGER NOT NULL,
      units_out      TEXT NOT NULL DEFAULT '0',
      result_json    TEXT NOT NULL DEFAULT ''
    );

    -- Every unit movement through a pair, with its height (the reorg check
    -- reads it like fills and lp_events) and the conservation audit sums it.
    --   swap    asset_in units_in -> pair, units_out of asset_out -> trader
    --           fee_units of asset_in -> asset_in's XMR pool (fee_atomic out)
    --   add     units_in of asset_a and units_out of asset_b INTO the pair
    --   remove  units_in of asset_a and units_out of asset_b OUT of the pair
    CREATE TABLE IF NOT EXISTS pair_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      pair_id     TEXT NOT NULL,
      kind        TEXT NOT NULL,
      owner_pk    TEXT NOT NULL,
      asset_in    TEXT NOT NULL,
      asset_out   TEXT NOT NULL,
      units_in    TEXT NOT NULL,
      units_out   TEXT NOT NULL,
      fee_units   TEXT NOT NULL DEFAULT '0',
      fee_atomic  TEXT NOT NULL DEFAULT '0',
      shares      TEXT NOT NULL DEFAULT '0',
      ref         TEXT NOT NULL DEFAULT '',
      height      INTEGER NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pair_events_height ON pair_events(height);

    -- The dynamic LP fee's state per pair (server/lpfee.js), written in the
    -- same transaction as the swap that moves it. v_ref / v_acc are bps of
    -- log-price move; ref_a / ref_b the reserves whose ratio is the reference
    -- price; last_height the chain height of the last swap (-1: never).
    -- fee_growth_* is LP fee units per share, scaled by 1e18, and lp_fees_*
    -- the LP fee units kept in each reserve since this table existed.
    CREATE TABLE IF NOT EXISTS pair_fee_state (
      pair_id       TEXT PRIMARY KEY,
      v_ref         TEXT NOT NULL DEFAULT '0',
      v_acc         TEXT NOT NULL DEFAULT '0',
      ref_a         TEXT NOT NULL DEFAULT '0',
      ref_b         TEXT NOT NULL DEFAULT '0',
      last_height   INTEGER NOT NULL DEFAULT -1,
      fee_growth_a  TEXT NOT NULL DEFAULT '0',
      fee_growth_b  TEXT NOT NULL DEFAULT '0',
      lp_fees_a     TEXT NOT NULL DEFAULT '0',
      lp_fees_b     TEXT NOT NULL DEFAULT '0'
    );

    -- What each pair hop charged, part by part (receipts and audits read it).
    CREATE TABLE IF NOT EXISTS pair_swap_fees (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      pair_id         TEXT NOT NULL,
      ref             TEXT NOT NULL,
      hop             INTEGER NOT NULL,
      asset_in        TEXT NOT NULL,
      units_in        TEXT NOT NULL,
      platform_bps    TEXT NOT NULL,
      creator_bps     TEXT NOT NULL,
      base_bps        TEXT NOT NULL,
      variable_bps    TEXT NOT NULL,
      lp_units        TEXT NOT NULL,
      volatility_bps  TEXT NOT NULL,
      height          INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pair_swap_fees_pair ON pair_swap_fees(pair_id);

    -- The fee-growth mark of each pair position when it was made, and the LP
    -- fee units attributed to shares it has already withdrawn.
    CREATE TABLE IF NOT EXISTS pair_position_marks (
      owner_pk   TEXT NOT NULL,
      lp_rho     TEXT NOT NULL,
      pair_id    TEXT NOT NULL,
      growth_a   TEXT NOT NULL,
      growth_b   TEXT NOT NULL,
      earned_a   TEXT NOT NULL DEFAULT '0',
      earned_b   TEXT NOT NULL DEFAULT '0',
      PRIMARY KEY (owner_pk, lp_rho)
    );

    -- Signed receipts of pair swaps and route orders (receipts.js signPairReceipt).
    CREATE TABLE IF NOT EXISTS pair_receipts (
      ref         TEXT PRIMARY KEY,
      owner_pk    TEXT NOT NULL,
      body        TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );

    -- The base LP fee tier a pair request asked for (version 3 terms).
    CREATE TABLE IF NOT EXISTS pair_request_terms (
      request_id    TEXT PRIMARY KEY,
      base_fee_bps  TEXT NOT NULL
    );
  `)
}

const toFeeState = (row) =>
  row
    ? {
        vRef: BigInt(row.v_ref),
        vAcc: BigInt(row.v_acc),
        refA: BigInt(row.ref_a),
        refB: BigInt(row.ref_b),
        lastHeight: BigInt(row.last_height),
        growthA: BigInt(row.fee_growth_a),
        growthB: BigInt(row.fee_growth_b),
        lpFeesA: BigInt(row.lp_fees_a),
        lpFeesB: BigInt(row.lp_fees_b),
      }
    : { ...freshFeeState(), growthA: 0n, growthB: 0n, lpFeesA: 0n, lpFeesB: 0n }

export const hasPairSchema = (db) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pairs'").get())

const toPair = (row) =>
  row && {
    pairId: row.pair_id,
    assetA: row.asset_a,
    assetB: row.asset_b,
    reserveA: BigInt(row.reserve_a),
    reserveB: BigInt(row.reserve_b),
    lpShares: BigInt(row.lp_shares),
    terms: JSON.parse(row.terms_json),
    termsHash: row.terms_hash,
    requestId: row.request_id,
    feePaid: BigInt(row.fee_paid),
    createdHeight: row.created_height,
    createdAt: row.created_at,
  }

const id = () => crypto.randomBytes(16).toString('hex')

/**
 * The book's pair venue. Holds no state of its own: everything is rows in the
 * book's database, written under the book's per-coin locks, and every fee is
 * routed through the book's own fee paths (`hooks`).
 */
export class PairBook {
  constructor(book, hooks) {
    this.book = book
    this.db = book.db
    this.h = hooks
    this.E = hooks.HttpError
  }

  get schema() {
    if (this._schema) return true
    this._schema = hasPairSchema(this.db)
    return this._schema
  }

  /** Configured on, and in force under the active signed rules. */
  get enabled() {
    return Boolean(this.book.pairPools) && this.book.activeRules?.pairs?.mode === 'on'
  }

  #assertEnabled() {
    if (!this.book.pairPools) throw new this.E(404, 'coin-coin pools are not enabled on this book')
    if (this.book.activeRules?.pairs?.mode !== 'on') {
      const pending = this.book.rules.pending?.()
      const at = pending?.rules?.pairs?.mode === 'on' ? ` They take effect at ${new Date(pending.effectiveAt).toISOString()}.` : ''
      throw new this.E(409, `coin-coin pools are announced in the signed rules but not yet in force.${at}`)
    }
  }

  createFeeAtomic() {
    return BigInt(this.book.activeRules?.pairs?.createFeeAtomic ?? '0')
  }

  get(pairId) {
    if (!this.schema) return null
    return toPair(this.db.prepare('SELECT * FROM pairs WHERE pair_id = ?').get(String(pairId).toLowerCase())) ?? null
  }

  between(x, y) {
    let pairId
    try {
      pairId = pairIdFor(x, y)
    } catch (err) {
      throw new this.E(400, err.message)
    }
    return this.get(pairId)
  }

  /** Units of `assetId` held in pair reserves, across every pair. */
  unitsInPairs(assetId) {
    if (!this.schema) return 0n
    let total = 0n
    for (const r of this.db.prepare('SELECT reserve_a FROM pairs WHERE asset_a = ?').all(assetId)) total += BigInt(r.reserve_a)
    for (const r of this.db.prepare('SELECT reserve_b FROM pairs WHERE asset_b = ?').all(assetId)) total += BigInt(r.reserve_b)
    return total
  }

  /**
   * A pair is frozen whenever either coin is. `reorg` says whether either
   * freeze came from a chain reorganisation, which also stops withdrawals.
   */
  frozenState(pair) {
    const out = { frozen: false, reorg: false, reasons: [] }
    for (const assetId of [pair.assetA, pair.assetB]) {
      const m = this.book.market(assetId)
      if (m?.frozen) {
        out.frozen = true
        if (String(m.frozenReason).startsWith(REORG_FREEZE_PREFIX)) out.reorg = true
        out.reasons.push(`${m.symbol}: ${m.frozenReason}`)
      }
    }
    return out
  }

  /** Why a coin cannot be in a pair route right now, or null. */
  #coinClosed(market, { ignoreFrozen = false } = {}) {
    if (!market) return 'no such market'
    if (market.fillMode === 'sealed') {
      return `${market.symbol} clears its trades in sealed windows, so it cannot trade continuously in a coin-coin pool`
    }
    const reason = this.h.poolClosedReason(market)
    if (reason === null) return null
    if (ignoreFrozen && market.frozen && /frozen/.test(reason)) return null
    return `${market.symbol}: ${reason}`
  }

  /** The pair's dynamic-fee state and fee-growth counters (fresh if never swapped). */
  feeState(pairId) {
    let row = null
    try {
      row = this.db.prepare('SELECT * FROM pair_fee_state WHERE pair_id = ?').get(pairId)
    } catch {}
    return toFeeState(row)
  }

  /**
   * The newest chain height the pair venue has seen (every tick and every
   * pair op ask the wallet). A quote prices at this height; the fill prices
   * at the height it settles at, which is why a quote also states the most
   * the fee can be.
   */
  knownHeight() {
    const sim = this.book.wallet?.blockHeight
    const h = Math.max(Number(this.seenHeight ?? 0), typeof sim === 'number' ? sim : 0)
    return BigInt(h)
  }

  #see(height) {
    const h = Number(height)
    if (Number.isFinite(h) && h > Number(this.seenHeight ?? 0)) this.seenHeight = h
  }

  /** Current and maximum fee of a pair, each direction. */
  feeView(pair, height = this.knownHeight()) {
    const lpFee = pairLpFee(pair.terms)
    const cap = BigInt(pair.terms.capBps)
    const state = this.feeState(pair.pairId)
    const dir = (t) => {
      if (!lpFee) {
        const lp = pairLpBps(pair.terms)
        const P = BigInt(t.platformBps)
        let C = BigInt(t.creatorBps)
        if (P + lp + C > cap) C = cap - P - lp
        return { platformBps: P, creatorBps: C, baseFeeBps: lp, variableFeeBps: 0n, lpFeeBps: lp, totalBps: P + C + lp, maxLpFeeBps: lp, maxTotalBps: P + C + lp, volatilityBps: 0n }
      }
      return currentLpFee({ reserveA: pair.reserveA, reserveB: pair.reserveB, state, lpFee, height, platformBps: t.platformBps, creatorBps: t.creatorBps, capBps: cap })
    }
    return {
      kind: lpFee ? 'dynamic' : pairLpBps(pair.terms) > 0n ? 'fixed' : 'none',
      atHeight: height,
      sellA: dir(pair.terms.a),
      sellB: dir(pair.terms.b),
      volatility: { vRefBps: state.vRef, vAccBps: state.vAcc, lastSwapHeight: state.lastHeight },
      lpFeeUnitsKept: { a: state.lpFeesA, b: state.lpFeesB },
    }
  }

  view(pair) {
    const a = this.book.market(pair.assetA)
    const b = this.book.market(pair.assetB)
    const fz = this.frozenState(pair)
    const locked = this.db
      .prepare('SELECT shares FROM pair_positions WHERE pair_id = ? AND owner_pk = ?')
      .get(pair.pairId, LOCKED_OWNER)
    const dynamic = pairLpFee(pair.terms) !== null
    return {
      pairId: pair.pairId,
      assetA: pair.assetA,
      assetB: pair.assetB,
      symbolA: a?.symbol ?? '',
      symbolB: b?.symbol ?? '',
      reserveA: pair.reserveA,
      reserveB: pair.reserveB,
      totalShares: pair.lpShares,
      lockedShares: locked ? BigInt(locked.shares) : 0n,
      // Units of B per unit of A, scaled by 1e12, so a client needs no floats.
      priceBPerAScaled: pair.reserveA > 0n ? (pair.reserveB * 1_000_000_000_000n) / pair.reserveA : 0n,
      frozen: fz.frozen,
      frozenByReorg: fz.reorg,
      frozenReasons: fz.reasons,
      terms: pair.terms,
      // A version 2 pair's fixed LP cut (0 on every other pair).
      lpBps: pairLpBps(pair.terms),
      // The LP fee now and the most it can be, per direction (sellA: A is
      // the coin sold). On a version 3 pair the variable part moves with
      // recent price moves; on others it is fixed.
      fees: this.feeView(pair),
      termsHash: pair.termsHash,
      createdHeight: pair.createdHeight,
      note: dynamic
        ? `A coin-coin pool holds units only, never XMR. A swap pays the SOLD coin's locked platform fee and creator part, in its units, which the book sells into that coin's XMR pool and routes like any fee, plus this pool's LP fee, which stays in the pool. The LP fee is a base fee plus a part that rises after large price moves and falls back over blocks; everything together never exceeds ${Number(pair.terms.capBps) / 100}%. These terms were locked when the pair was created and never change.`
        : `A coin-coin pool holds units only, never XMR. A swap pays the SOLD coin its own locked platform fee and creator fee (at most ${Number(pair.terms.capBps) / 100}% together), in its units, which the book sells into that coin's XMR pool and routes like any fee. No fee stays in the pair. These terms were locked when the pair was created and never change.`,
    }
  }

  list() {
    if (!this.schema) return []
    return this.db.prepare('SELECT * FROM pairs ORDER BY created_at').all().map((r) => this.view(toPair(r)))
  }

  publicView(pairId) {
    this.#assertReadable()
    const pair = this.get(pairId)
    if (!pair) throw new this.E(404, 'no such pair')
    return this.view(pair)
  }

  #assertReadable() {
    if (!this.book.pairPools && !this.schema) throw new this.E(404, 'coin-coin pools are not enabled on this book')
  }

  // ---------------------------------------------------------- creation

  async requestPair({ assetA, assetB, refundTo, baseFeeBps = null }) {
    this.#assertEnabled()
    this.h.assertMoneyIn()
    // The base LP fee tier the pair will lock, from the active rules' list.
    let tier = null
    if (baseFeeBps !== null && baseFeeBps !== undefined && baseFeeBps !== '') {
      if (!/^\d+$/.test(String(baseFeeBps))) throw new this.E(400, 'baseFeeBps must be a whole number of bps')
      const lpRules = this.book.activeRules?.pairs?.lpFee
      if (!lpRules) throw new this.E(409, 'LP fee tiers are not in force under the active signed rules yet; a pair opened now has no LP fee')
      try {
        lpFeeTermsFromRules(this.book.activeRules, BigInt(baseFeeBps))
      } catch (err) {
        throw new this.E(400, String(err.message ?? err))
      }
      tier = BigInt(baseFeeBps)
    }
    let lo
    let hi
    try {
      ;[lo, hi] = orderPair(assetA, assetB)
    } catch (err) {
      throw new this.E(400, err.message)
    }
    for (const assetId of [lo, hi]) {
      const m = this.book.market(assetId)
      if (!m) throw new this.E(404, `no market ${assetId}`)
      const closed = this.#coinClosed(m)
      if (closed) throw new this.E(409, `both coins must be graduated, open and not frozen: ${closed}`)
    }
    const pairId = pairIdFor(lo, hi)
    if (this.get(pairId)) throw new this.E(409, `that pair already exists: ${pairId}`)
    if (!refundTo) {
      throw new this.E(400, 'a pair request must carry a refund address: if another request for the same pair is paid first, this fee is returned there')
    }
    const check = await this.h.vetAddress(String(refundTo))
    if (!check.ok) throw new this.E(400, `refund address rejected: ${check.reason}`)
    if (this.book.safety.allowlist.enabled) this.book.safety.allowlist.assertAddress(String(refundTo), 'refund')
    // No cap per pair or book-wide: an unpaid request blocks nobody (the
    // first PAID request wins), so a cap would only be a free way to stop
    // others creating a pair. Unpaid requests are limited per client in the
    // HTTP layer and by the expensive rate bucket, like market creation.
    const fee = this.createFeeAtomic()
    const symA = this.book.market(lo).symbol
    const symB = this.book.market(hi).symbol
    const sub = await this.book.wallet.createSubaddress(`pair-${symA}-${symB}`)
    const requestId = id()
    this.db
      .prepare(
        `INSERT INTO pair_requests (id, pair_id, asset_a, asset_b, fee_required, fee_address, fee_addr_index, refund_to, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(requestId, pairId, lo, hi, String(fee), sub.address, sub.addressIndex, String(refundTo), now())
    if (tier !== null) this.db.prepare('INSERT INTO pair_request_terms (request_id, base_fee_bps) VALUES (?, ?)').run(requestId, String(tier))
    const lpPreview = lpFeeTermsFromRules(this.book.activeRules, tier)
    return {
      requestId,
      pairId,
      assetA: lo,
      assetB: hi,
      payTo: sub.address,
      feeAtomic: fee,
      feeAddrIndex: sub.addressIndex,
      expiresAt: now() + CREATE_FEE_TTL_MS,
      confirmationsRequired: this.book.depositConfirmations,
      uriTemplate: this.h.moneroUri(sub.address, fee),
      // The LP fee the pair will lock if it opens under the rules now active.
      lpFee: lpPreview
        ? { baseFeeBps: lpPreview.baseFeeBps, variableCapBps: lpPreview.variableCapBps, variableControl: lpPreview.variableControl, halfLifeBlocks: lpPreview.halfLifeBlocks }
        : null,
      note: 'Pay the pair fee to this address. The pair opens when it confirms. If another request for the same pair is paid first, this fee is returned to the refund address, less the network fee.',
    }
  }

  pairRequest(requestId) {
    if (!this.schema) throw new this.E(404, 'no such pair request')
    const r = this.db.prepare('SELECT * FROM pair_requests WHERE id = ?').get(String(requestId))
    if (!r) throw new this.E(404, 'no such pair request')
    return {
      requestId: r.id,
      pairId: r.pair_id,
      assetA: r.asset_a,
      assetB: r.asset_b,
      feeRequired: BigInt(r.fee_required),
      feePaid: BigInt(r.fee_paid),
      status: r.status,
      reason: r.reason,
    }
  }

  /** Settle pair fees on the tick, like settleCreateFees for markets. */
  async settleFees() {
    if (!this.schema) return []
    const pending = this.db.prepare("SELECT * FROM pair_requests WHERE status = 'awaiting_fee'").all()
    // Quotes price the dynamic LP fee at the newest height seen; keep it fresh.
    if (pending.length === 0) {
      if (this.enabled) this.#see(await this.book.wallet.height())
      return []
    }
    const height = await this.book.wallet.height()
    this.#see(height)
    const out = []
    const exitFee = this.book.exitFeeQuote().atomic
    for (const r of pending) {
      const transfers = await this.book.wallet.incomingFor(r.fee_addr_index)
      const settled = transfers.filter((t) => t.confirmations >= this.book.depositConfirmations)
      const paid = settled.reduce((sum, t) => sum + t.amount, 0n)
      if (paid < BigInt(r.fee_required)) {
        // Expired after the create-fee time limit whatever arrived, so a
        // part-payment cannot keep a request open for ever. A settled part
        // payment worth more than the network fee goes back.
        if (now() - r.created_at >= CREATE_FEE_TTL_MS) {
          const payable = paid - exitFee
          const intent = transaction(this.db, () => {
            const moved = this.db
              .prepare(
                "UPDATE pair_requests SET status = 'expired', fee_paid = ?, refund_atomic = ?, reason = ? WHERE id = ? AND status = 'awaiting_fee'",
              )
              .run(
                String(paid),
                String(payable > 0n ? paid : 0n),
                payable > 0n
                  ? 'the pair fee was not paid in full within the allowed time; what arrived is returned less the network fee'
                  : 'the pair fee was not paid within the allowed time',
                r.id,
              )
            if (moved.changes !== 1 || payable <= 0n) return null
            return this.book.outbox.enqueue({ kind: 'refund', ref: `pair:${r.id}`, address: r.refund_to, amountAtomic: payable })
          })
          if (intent) await this.h.payIntent(intent)
          out.push({ requestId: r.id, status: 'expired' })
        }
        continue
      }
      const txid = settled.map((t) => t.txid).join(',')
      const result = await withLocks([`asset:${r.asset_a}`, `asset:${r.asset_b}`], async () =>
        transaction(this.db, () => {
          const still = this.db.prepare("SELECT 1 FROM pair_requests WHERE id = ? AND status = 'awaiting_fee'").get(r.id)
          if (!still) return { skip: true }
          const a = this.book.market(r.asset_a)
          const b = this.book.market(r.asset_b)
          const closed = this.#coinClosed(a, { ignoreFrozen: true }) ?? this.#coinClosed(b, { ignoreFrozen: true })
          const taken = this.get(r.pair_id)
          if (taken || closed) {
            const reason = taken ? 'another request for this pair was paid first' : `the pair can no longer open: ${closed}`
            const payable = paid - exitFee
            if (payable <= 0n) {
              this.db
                .prepare("UPDATE pair_requests SET status = 'refund_blocked', fee_paid = ?, fee_txid = ?, reason = ? WHERE id = ?")
                .run(String(paid), txid, `${reason}; the fee is too small to return on chain`, r.id)
              return { status: 'refund_blocked', reason }
            }
            this.db
              .prepare("UPDATE pair_requests SET status = 'refunded', fee_paid = ?, fee_txid = ?, refund_atomic = ?, reason = ? WHERE id = ?")
              .run(String(paid), txid, String(paid), `${reason}; the fee is returned less the network fee`, r.id)
            const intent = this.book.outbox.enqueue({ kind: 'refund', ref: `pair:${r.id}`, address: r.refund_to, amountAtomic: payable })
            return { status: 'refunded', reason, intent }
          }
          // A liquidity pool: the dynamic LP fee of the ACTIVE rules (version
          // 3), at the tier the request asked for if the rules still list it,
          // else their default tier. Rules without it: version 1, no LP fee.
          const asked = this.db.prepare('SELECT base_fee_bps FROM pair_request_terms WHERE request_id = ?').get(r.id)
          let lpFee = null
          try {
            lpFee = lpFeeTermsFromRules(this.book.activeRules, asked ? BigInt(asked.base_fee_bps) : null)
          } catch {
            lpFee = lpFeeTermsFromRules(this.book.activeRules, null)
          }
          const terms = pairTerms(a, b, this.book.poolLpBps ?? 0n, lpFee)
          this.db
            .prepare(
              `INSERT INTO pairs (pair_id, asset_a, asset_b, terms_json, terms_hash, request_id, fee_paid, created_height, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(r.pair_id, r.asset_a, r.asset_b, JSON.stringify(terms), termsHash(terms), r.id, String(paid), height, now())
          this.db
            .prepare("UPDATE pair_requests SET status = 'active', fee_paid = ?, fee_txid = ? WHERE id = ?")
            .run(String(paid), txid, r.id)
          return { status: 'active', pairId: r.pair_id }
        }),
      )
      if (result.skip) continue
      if (result.intent) await this.h.payIntent(result.intent)
      out.push({ requestId: r.id, pairId: r.pair_id, status: result.status, ...(result.reason ? { reason: result.reason } : {}) })
    }
    return out
  }

  // ---------------------------------------------------------- routing engine

  /**
   * Price a route against the book as it stands, threading state between
   * hops (a hop's fee conversion moves its coin's XMR pool before any later
   * hop reads it). Pure over a snapshot: nothing is written.
   *
   * `atomicIn` set: XMR -> assets[0] in its XMR pool, then pair hops.
   * `unitsIn` set: assets[0] units straight into the first pair.
   */
  /** Can this path trade at all right now (amounts aside)? Throws the reason. */
  checkPath(assets, { fromXmr }) {
    const path = assets.map((a) => String(a).toLowerCase())
    this.#checkShape(path, fromXmr)
    for (const assetId of path) {
      const closed = this.#coinClosed(this.book.market(assetId))
      if (closed) throw new this.E(409, closed)
    }
    for (let i = 1; i < path.length; i++) {
      const pair = this.between(path[i - 1], path[i])
      if (!pair) throw new this.E(404, `there is no pair between ${path[i - 1]} and ${path[i]}`)
      const fz = this.frozenState(pair)
      if (fz.frozen) throw new this.E(409, `that pair is frozen: ${fz.reasons.join('; ')}`)
      if (pair.lpShares === 0n) throw new this.E(409, 'that pair has no liquidity yet')
    }
  }

  #checkShape(path, fromXmr) {
    if (!path.every((a) => HEX64.test(a))) throw new this.E(400, 'a route names coins by their 64-hex asset ids')
    if (new Set(path).size !== path.length) throw new this.E(400, 'a route cannot pass through the same coin twice')
    const swaps = (fromXmr ? 1 : 0) + path.length - 1
    if (swaps < 1) throw new this.E(400, 'a route needs at least one swap')
    if (swaps > MAX_ROUTE_SWAPS) throw new this.E(400, `a route may make at most ${MAX_ROUTE_SWAPS} swaps`)
  }

  simulate({ atomicIn = null, unitsIn = null, assets, height = this.knownHeight() }) {
    const path = assets.map((a) => String(a).toLowerCase())
    const atHeight = BigInt(height)
    this.#checkShape(path, atomicIn !== null)
    const markets = new Map()
    const pairs = new Map()
    const m = (assetId) => {
      if (!markets.has(assetId)) {
        const mk = this.book.market(assetId, atHeight)
        const closed = this.#coinClosed(mk)
        if (closed) throw new this.E(409, closed)
        markets.set(assetId, { market: mk, reserveAtomic: mk.reserveAtomic, poolUnits: mk.poolUnits })
      }
      return markets.get(assetId)
    }
    const p = (x, y) => {
      const pairId = pairIdFor(x, y)
      if (!pairs.has(pairId)) {
        const pair = this.get(pairId)
        if (!pair) throw new this.E(404, `there is no pair between ${m(x).market.symbol} and ${m(y).market.symbol}`)
        const fz = this.frozenState(pair)
        if (fz.frozen) throw new this.E(409, `the ${m(x).market.symbol}-${m(y).market.symbol} pair is frozen: ${fz.reasons.join('; ')}`)
        pairs.set(pairId, { pair, reserveA: pair.reserveA, reserveB: pair.reserveB, fee: this.feeState(pairId), feeTouched: false })
      }
      return pairs.get(pairId)
    }
    const steps = []
    let coin = path[0]
    let units
    let spentAtomic = 0n
    let refundableAtomic = 0n
    try {
      if (atomicIn !== null) {
        const s = m(coin)
        // The first hop is an ordinary pool buy of the first coin, so it pays
        // that coin's pool terms: its fixed LP cut, or its dynamic LP fee
        // priced from its own fee state at this height (curve.js poolBuyFor).
        const fill = poolBuyFor(s.market, big(atomicIn, 'atomicIn'), { reserveAtomic: s.reserveAtomic, reserveUnits: s.poolUnits })
        s.reserveAtomic = fill.nextReserveAtomic
        s.poolUnits = fill.nextReserveUnits
        spentAtomic = fill.spentAtomic
        refundableAtomic = fill.refundableAtomic
        steps.push({
          kind: 'xmr-buy',
          assetId: coin,
          atomicIn: big(atomicIn, 'atomicIn'),
          spentAtomic: fill.spentAtomic,
          unitsOut: fill.unitsOut,
          platformBps: fill.platformBps,
          creatorBps: fill.creatorBps,
          lpBps: fill.lpBps,
          platformFeeAtomic: fill.platformFeeAtomic,
          creatorFeeAtomic: fill.creatorFeeAtomic,
          creatorParts: fill.creatorPartsAtomic,
          lpFeeAtomic: fill.lpFeeAtomic,
          // The dynamic LP fee of a launchpad pool, when this coin locked one.
          ...(fill.lpDynamic ? { lpDynamic: true, baseFeeBps: fill.baseFeeBps, variableFeeBps: fill.variableFeeBps, maxFeeBps: fill.maxFeeBps, lpFeeNextState: fill.lpFeeNextState, lpFeeHeight: fill.lpFeeHeight } : {}),
        })
        units = fill.unitsOut
      } else {
        units = big(unitsIn, 'unitsIn')
        m(coin)
      }
      for (let i = 1; i < path.length; i++) {
        const next = path[i]
        m(next)
        const ps = p(coin, next)
        const sellA = coin === ps.pair.assetA
        const t = sellA ? ps.pair.terms.a : ps.pair.terms.b
        const lpFee = pairLpFee(ps.pair.terms)
        let fill
        let dyn = null
        if (lpFee) {
          // Version 3: the dynamic LP fee, priced from this pair's fee state
          // at this height; each hop moves its own pair's state.
          dyn = dynamicPairHop({
            reserveA: ps.reserveA,
            reserveB: ps.reserveB,
            sellA,
            unitsIn: units,
            state: ps.fee,
            lpFee,
            height: atHeight,
            platformBps: BigInt(t.platformBps),
            creatorBps: BigInt(t.creatorBps),
            capBps: BigInt(ps.pair.terms.capBps),
          })
          fill = dyn.fill
          ps.fee = { ...ps.fee, ...dyn.nextState }
        } else {
          fill = pairSwapFill({
            reserveIn: sellA ? ps.reserveA : ps.reserveB,
            reserveOut: sellA ? ps.reserveB : ps.reserveA,
            unitsIn: units,
            platformBps: BigInt(t.platformBps),
            creatorBps: BigInt(t.creatorBps),
            lpBps: pairLpBps(ps.pair.terms),
            capBps: BigInt(ps.pair.terms.capBps),
          })
        }
        if (fill.lpUnits > 0n || dyn) {
          // LP fee units per share: attributed to positions in proportion to
          // their shares (the units themselves are already in the reserve).
          ps.feeTouched = true
          const g = ps.pair.lpShares > 0n ? (fill.lpUnits * FP) / ps.pair.lpShares : 0n
          if (sellA) ps.fee = { ...ps.fee, growthA: ps.fee.growthA + g, lpFeesA: ps.fee.lpFeesA + fill.lpUnits }
          else ps.fee = { ...ps.fee, growthB: ps.fee.growthB + g, lpFeesB: ps.fee.lpFeesB + fill.lpUnits }
        }
        if (sellA) {
          ps.reserveA = fill.nextReserveIn
          ps.reserveB = fill.nextReserveOut
        } else {
          ps.reserveB = fill.nextReserveIn
          ps.reserveA = fill.nextReserveOut
        }
        const sold = m(coin)
        const valueAtomic = sold.poolUnits > 0n ? (units * sold.reserveAtomic) / sold.poolUnits : 0n
        const conv = feeUnitsToXmr({
          reserveAtomic: sold.reserveAtomic,
          poolUnits: sold.poolUnits,
          platformFeeUnits: fill.platformFeeUnits,
          creatorFeeUnits: fill.creatorFeeUnits,
        })
        sold.reserveAtomic = conv.nextReserveAtomic
        sold.poolUnits = conv.nextPoolUnits
        steps.push({
          kind: 'pair-swap',
          pairId: ps.pair.pairId,
          assetIn: coin,
          assetOut: next,
          unitsIn: units,
          unitsOut: fill.unitsOut,
          feeUnits: fill.feeUnits,
          platformFeeUnits: fill.platformFeeUnits,
          creatorFeeUnits: fill.creatorFeeUnits,
          // Kept in the pair's reserve of the sold coin, never sold.
          lpUnits: fill.lpUnits,
          lpBps: fill.lpBps,
          platformBps: fill.platformBps,
          creatorBps: fill.creatorBps,
          // The LP fee in parts (version 3: base + variable; others: the
          // fixed cut as base), the volatility it was priced at, and the most
          // this hop could have charged under the pair's locked terms.
          lpFeeKind: dyn ? 'dynamic' : fill.lpBps > 0n ? 'fixed' : 'none',
          baseFeeBps: dyn ? dyn.baseFeeBps : fill.lpBps,
          variableFeeBps: dyn ? dyn.variableFeeBps : 0n,
          volatilityBps: dyn ? dyn.volatilityBps : 0n,
          maxFeeBps: dyn ? dyn.maxFeeBps : fill.platformBps + fill.creatorBps + fill.lpBps,
          atHeight,
          feeGrossAtomic: conv.grossAtomic,
          platformFeeAtomic: conv.platformAtomic,
          creatorFeeAtomic: conv.creatorAtomic,
          creatorParts: splitCreatorFee(conv.creatorAtomic, t.splits),
          valueAtomic,
        })
        units = fill.unitsOut
        coin = next
      }
    } catch (err) {
      if (err instanceof this.E) throw err
      throw new this.E(409, String(err.message ?? err))
    }
    return { steps, assetOut: coin, unitsOut: units, spentAtomic, refundableAtomic, markets, pairs }
  }

  /**
   * Write a simulated route. Synchronous, inside the caller's transaction and
   * under the locks of every coin it touches. Fees are routed BEFORE the
   * trader's new note exists, so holder rewards from a trade go to holders as
   * they stood before it.
   */
  #apply(sim, { traderPk, height, ref }) {
    const kept = new Map()
    const addKept = (assetId, v) => kept.set(assetId, (kept.get(assetId) ?? 0n) + v)
    for (const step of sim.steps) {
      if (step.kind === 'xmr-buy') {
        const market = sim.markets.get(step.assetId).market
        const referral = this.h.routePlatformFee(market, {
          traderPk,
          feeAtomic: step.platformFeeAtomic,
          volumeAtomic: step.spentAtomic,
          height,
          source: 'route',
        })
        addKept(step.assetId, referral.keptAtomic)
        this.h.routeCreatorFee(market, step.creatorParts, height, 'route')
        this.db
          .prepare(
            `INSERT INTO fills (asset_id, kind, venue, units, atomic, price_per_unit, height, created_at)
             VALUES (?, 'buy', 'pool', ?, ?, ?, ?, ?)`,
          )
          .run(step.assetId, String(step.unitsOut), String(step.spentAtomic), String(step.spentAtomic / step.unitsOut), height, now())
        // The hop's dynamic LP fee stays in that coin's XMR pool for its providers.
        if (step.lpDynamic) this.book.commitPoolLp(market, step, { kind: 'route', ref, height })
        continue
      }
      const market = sim.markets.get(step.assetIn).market
      const referral = this.h.routePlatformFee(market, {
        traderPk,
        feeAtomic: step.platformFeeAtomic,
        volumeAtomic: step.valueAtomic,
        height,
        source: 'pair',
      })
      addKept(step.assetIn, referral.keptAtomic)
      this.h.routeCreatorFee(market, step.creatorParts, height, 'pair')
      if (step.feeUnits > 0n && step.feeGrossAtomic > 0n) {
        // The book's sale of the fee units into the sold coin's XMR pool moved
        // its price, so the tape shows it.
        this.db
          .prepare(
            `INSERT INTO fills (asset_id, kind, venue, units, atomic, price_per_unit, height, created_at)
             VALUES (?, 'sell', 'pool', ?, ?, ?, ?, ?)`,
          )
          .run(step.assetIn, String(step.feeUnits), String(step.feeGrossAtomic), String(step.feeGrossAtomic / step.feeUnits), height, now())
      }
      this.db
        .prepare(
          `INSERT INTO pair_events (pair_id, kind, owner_pk, asset_in, asset_out, units_in, units_out, fee_units, fee_atomic, ref, height, created_at)
           VALUES (?, 'swap', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          step.pairId,
          traderPk,
          step.assetIn,
          step.assetOut,
          String(step.unitsIn),
          String(step.unitsOut),
          String(step.feeUnits),
          String(step.feeGrossAtomic),
          ref,
          height,
          now(),
        )
      this.db
        .prepare(
          `INSERT INTO pair_swap_fees (pair_id, ref, hop, asset_in, units_in, platform_bps, creator_bps, base_bps, variable_bps, lp_units, volatility_bps, height)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          step.pairId,
          ref,
          sim.steps.indexOf(step),
          step.assetIn,
          String(step.unitsIn),
          String(step.platformBps),
          String(step.creatorBps),
          String(step.baseFeeBps),
          String(step.variableFeeBps),
          String(step.lpUnits),
          String(step.volatilityBps),
          height,
        )
    }
    for (const [assetId, s] of sim.markets) {
      const fresh = this.book.market(assetId)
      this.db
        .prepare('UPDATE markets SET reserve_atomic = ?, pool_units = ?, fees_atomic = ? WHERE asset_id = ?')
        .run(String(s.reserveAtomic), String(s.poolUnits), String(fresh.feesAtomic + (kept.get(assetId) ?? 0n)), assetId)
    }
    for (const [pairId, s] of sim.pairs) {
      this.db.prepare('UPDATE pairs SET reserve_a = ?, reserve_b = ? WHERE pair_id = ?').run(String(s.reserveA), String(s.reserveB), pairId)
      if (!s.feeTouched) continue
      const f = s.fee
      this.db
        .prepare(
          `INSERT INTO pair_fee_state (pair_id, v_ref, v_acc, ref_a, ref_b, last_height, fee_growth_a, fee_growth_b, lp_fees_a, lp_fees_b)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(pair_id) DO UPDATE SET v_ref = excluded.v_ref, v_acc = excluded.v_acc, ref_a = excluded.ref_a,
             ref_b = excluded.ref_b, last_height = excluded.last_height, fee_growth_a = excluded.fee_growth_a,
             fee_growth_b = excluded.fee_growth_b, lp_fees_a = excluded.lp_fees_a, lp_fees_b = excluded.lp_fees_b`,
        )
        .run(pairId, String(f.vRef), String(f.vAcc), String(f.refA), String(f.refB), Number(f.lastHeight), String(f.growthA), String(f.growthB), String(f.lpFeesA), String(f.lpFeesB))
    }
  }

  /**
   * Sign and store the receipt of a settled swap or route, inside the
   * caller's transaction. Every pair hop's fee is signed part by part: the
   * platform and creator bps, the base and variable LP fee bps actually
   * charged, and the LP fee units left in the pool.
   */
  #issueReceipt({ kind, ref, ownerPk, rho, sim, height, paidAtomic = null, unitsIn = null }) {
    const key = this.book.receipts?.key
    if (!key) return null
    const fields = {
      kind,
      ref,
      ownerPk,
      rho,
      assetIn: sim.steps[0].kind === 'xmr-buy' ? 'xmr' : sim.steps[0].assetIn,
      assetOut: sim.assetOut,
      unitsOut: String(sim.unitsOut),
      height: String(height),
      hops: String(sim.steps.length),
      ...(paidAtomic !== null ? { paidAtomic: String(paidAtomic), spentAtomic: String(sim.spentAtomic) } : {}),
      ...(unitsIn !== null ? { unitsIn: String(unitsIn) } : {}),
      ...(this.book.activeRules ? { rulesVersion: String(this.book.rules?.active?.()?.version ?? '') } : {}),
    }
    sim.steps.forEach((s, i) => {
      const p = `hop${i}.`
      if (s.kind === 'xmr-buy') {
        Object.assign(fields, {
          [`${p}kind`]: 'xmr-buy',
          [`${p}assetOut`]: s.assetId,
          [`${p}spentAtomic`]: String(s.spentAtomic),
          [`${p}unitsOut`]: String(s.unitsOut),
          [`${p}platformBps`]: String(s.platformBps),
          [`${p}creatorBps`]: String(s.creatorBps),
          [`${p}lpBps`]: String(s.lpBps),
          [`${p}lpFeeAtomic`]: String(s.lpFeeAtomic),
        })
        return
      }
      const pair = sim.pairs.get(s.pairId)?.pair
      Object.assign(fields, {
        [`${p}kind`]: 'pair-swap',
        [`${p}pairId`]: s.pairId,
        [`${p}termsHash`]: pair?.termsHash ?? '',
        [`${p}assetIn`]: s.assetIn,
        [`${p}assetOut`]: s.assetOut,
        [`${p}unitsIn`]: String(s.unitsIn),
        [`${p}unitsOut`]: String(s.unitsOut),
        [`${p}platformBps`]: String(s.platformBps),
        [`${p}creatorBps`]: String(s.creatorBps),
        [`${p}baseFeeBps`]: String(s.baseFeeBps),
        [`${p}variableFeeBps`]: String(s.variableFeeBps),
        [`${p}maxFeeBps`]: String(s.maxFeeBps),
        [`${p}platformFeeUnits`]: String(s.platformFeeUnits),
        [`${p}creatorFeeUnits`]: String(s.creatorFeeUnits),
        // LP fee in the sold coin's atomic units (a coin's unit is indivisible).
        [`${p}lpFeeUnits`]: String(s.lpUnits),
        [`${p}platformFeeAtomic`]: String(s.platformFeeAtomic),
        [`${p}creatorFeeAtomic`]: String(s.creatorFeeAtomic),
      })
    })
    const receipt = signPairReceipt(fields, key)
    this.db
      .prepare('INSERT INTO pair_receipts (ref, owner_pk, body, created_at) VALUES (?, ?, ?, ?)')
      .run(ref, ownerPk, JSON.stringify(receipt), now())
    return receipt
  }

  /** A signed pair receipt by its swap id or route order id. */
  receiptFor(ref) {
    if (!this.schema) throw new this.E(404, 'no such receipt')
    let row = null
    try {
      row = this.db.prepare('SELECT body FROM pair_receipts WHERE ref = ?').get(String(ref))
    } catch {}
    if (!row) throw new this.E(404, 'no such receipt')
    return JSON.parse(row.body)
  }

  /** GET quote for a route: XMR in (`atomic`) or units in (`units`). */
  quoteRoute({ assets, atomic = null, units = null }) {
    this.#assertEnabled()
    if ((atomic === null) === (units === null)) throw new this.E(400, 'quote a route from either atomic (XMR in) or units (a note), not both')
    const height = this.knownHeight()
    const sim = this.simulate({ atomicIn: atomic, unitsIn: units, assets, height })
    const exitFee = this.book.exitFeeQuote().atomic
    const pairSteps = sim.steps.filter((s) => s.kind === 'pair-swap')
    const dynamic = pairSteps.some((s) => s.lpFeeKind === 'dynamic')
    return {
      assets: assets.map((a) => String(a).toLowerCase()),
      from: atomic !== null ? 'xmr' : 'units',
      assetOut: sim.assetOut,
      unitsOut: sim.unitsOut,
      spentAtomic: sim.spentAtomic,
      changeAtomic: sim.refundableAtomic,
      steps: sim.steps,
      exitFeeAtomic: exitFee,
      // The chain height this quote priced the LP fees at, each pair hop's
      // fee now (platform + creator + base + variable) and the most it can be
      // when the trade settles (its locked terms' ceiling).
      atHeight: height,
      fees: pairSteps.map((s) => ({
        pairId: s.pairId,
        assetIn: s.assetIn,
        nowBps: s.platformBps + s.creatorBps + s.baseFeeBps + s.variableFeeBps,
        baseFeeBps: s.baseFeeBps,
        variableFeeBps: s.variableFeeBps,
        maxBps: s.maxFeeBps,
      })),
      note: dynamic
        ? 'Each hop pays the coin it SELLS its locked platform fee and creator part, and each coin-coin pool its own LP fee, which stays in that pool. The LP fee has a base part and a part that rises after large price moves and falls back over blocks, so the fee at settlement can differ from this quote, never above maxBps per hop and never above the ceiling that pair locked (5%; 6% for pairs opened before 29 October 2026). Your protection is minUnitsOut: set it below unitsOut by what you accept; if the route would deliver less, it does not run (a route order\'s XMR comes back less only the network fee).'
        : 'Each hop pays the fee of the coin it SELLS: that coin\'s locked platform fee plus its creator fee, at most the ceiling that pair locked (5%; 6% for pairs opened before 29 October 2026). Set minUnitsOut below unitsOut to allow for the price moving before your order settles; if the route would deliver less, the XMR comes back less only the network fee.',
    }
  }

  // ---------------------------------------------------------- route orders (XMR in)

  async submitRoute(opBytes) {
    const parsed = this.h.verifyOp(opBytes)
    if (parsed.opcode !== OPCODE.ROUTE_ORDER) throw new this.E(400, 'that is not a route order op')
    this.book.safety.allowlist.assertOp(parsed)
    this.#assertEnabled()
    const f = parsed.fields
    const assets = f.assets.map(hex)
    const first = this.book.market(assets[0])
    if (!first) throw new this.E(404, 'no such market')
    this.h.assertMoneyIn()
    this.book.safety.assertMarketRoom(first)
    // A route whose coins or pairs cannot trade now is refused before money moves.
    this.checkPath(assets, { fromXmr: true })
    const buyerPk = hex(f.buyerPk)
    const rho = hex(f.rho)
    if (this.db.prepare('SELECT 1 FROM notes WHERE owner_pk = ? AND rho = ?').get(buyerPk, rho)) {
      throw new this.E(409, 'that note identifier is already used; generate a new one')
    }
    const check = await this.h.vetAddress(f.refundTo)
    if (!check.ok) throw new this.E(400, `refund address rejected: ${check.reason}`)
    const height = await this.book.wallet.height()
    if (BigInt(height) > f.notAfterHeight) {
      throw new this.E(409, `this route order expired at height ${f.notAfterHeight}; the chain is at ${height}`)
    }
    const sub = await this.book.wallet.createSubaddress(`route-${first.symbol}`)
    const orderId = id()
    const minBuy = this.book.minBuyQuote()
    const ttl = ORDER_TTL_BLOCKS
    try {
      transaction(this.db, () => {
        this.db
          .prepare(
            `INSERT INTO orders (id, asset_id, buyer_pk, rho, max_price, refund_to, account_index,
               address_index, subaddress, status, created_height, expires_height, op_hex, min_atomic, created_at, kind)
             VALUES (?, ?, ?, ?, '0', ?, ?, ?, ?, 'awaiting_payment', ?, ?, ?, ?, ?, 'route')`,
          )
          .run(orderId, assets[0], buyerPk, rho, f.refundTo, sub.accountIndex, sub.addressIndex, sub.address, height, height + ttl, hex(parsed.raw), String(minBuy.atomic), now())
        this.db
          .prepare('INSERT INTO route_orders (order_id, path_json, min_units_out, not_after) VALUES (?, ?, ?, ?)')
          .run(orderId, JSON.stringify(assets), String(f.minUnitsOut), Number(f.notAfterHeight))
      })
    } catch (err) {
      if (/UNIQUE|constraint/i.test(String(err.message ?? err))) throw new this.E(409, 'an order already exists for that note identifier')
      throw err
    }
    return {
      orderId,
      kind: 'route',
      assets,
      minUnitsOut: f.minUnitsOut,
      payTo: sub.address,
      minAtomic: minBuy.atomic,
      confirmationsRequired: this.book.depositConfirmations,
      sellableAfterConfirmations: this.book.exitFinality,
      expiresHeight: height + ttl,
      currentHeight: height,
      uriTemplate: this.h.moneroUri(sub.address, null),
      note: 'Send XMR to this address. When it confirms, the whole route runs at once. If the final coin would come out below your limit, the XMR is refunded less only the network fee.',
    }
  }

  /** Called by the book's watcher for an order of kind 'route' with settled money. */
  async settleRoute(order, received, txid, height, orderMin) {
    const route = this.schema ? this.db.prepare('SELECT * FROM route_orders WHERE order_id = ?').get(order.id) : null
    if (!route) return this.h.refundOrder(order, received, txid, 'this route order has no route on record', height)
    if (!this.enabled) return this.h.refundOrder(order, received, txid, 'coin-coin pools are switched off on this book', height)
    if (received < orderMin) return this.h.refundOrder(order, received, txid, 'payment is below the minimum buy', height)
    if (this.book.safety.overCap(received)) {
      return this.h.refundOrder(order, received, txid, `payment is above the per-order cap of ${this.book.safety.maxOrderAtomic} atomic`, height)
    }
    const assets = JSON.parse(route.path_json)
    for (const assetId of assets) {
      const m = this.book.market(assetId)
      if (m?.frozen) return { orderId: order.id, status: 'confirming', receivedAtomic: received, frozen: true }
    }
    const held = this.book.safety.holdFills()
    if (held) return { orderId: order.id, status: 'confirming', receivedAtomic: received, halted: true, reason: held }
    const minOut = BigInt(route.min_units_out)

    const applied = await withLocks(assets.map((a) => `asset:${a}`), async () => {
      const current = this.db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id)
      if (current?.status !== order.status) return { skip: true }
      let sim
      try {
        this.#see(height)
        sim = this.simulate({ atomicIn: received, assets, height })
      } catch (err) {
        return { refund: String(err.message ?? err) }
      }
      if (sim.unitsOut < minOut) {
        return { refund: `the route would deliver ${sim.unitsOut} units, below the ${minOut} limit set in the order` }
      }
      const first = sim.markets.get(assets[0])
      const room = this.book.safety.marketHeadroom(first.market)
      if (room !== null && first.reserveAtomic - first.market.reserveAtomic > room) {
        return { refund: `this order would take the market past its cap of ${this.book.safety.maxMarketAtomic} atomic` }
      }
      const change = transaction(this.db, () => {
        this.#apply(sim, { traderPk: order.buyerPk, height, ref: order.id })
        const refundable = received - sim.spentAtomic
        let refundPaid = 0n
        let residue = 0n
        if (refundable > 0n) {
          if (order.refundTo && refundable > this.book.exitFeeQuote().atomic) refundPaid = refundable
          else residue = refundable
        }
        if (residue > 0n) {
          this.db
            .prepare(`UPDATE markets SET residue_atomic = CAST((CAST(residue_atomic AS INTEGER) + ?) AS TEXT) WHERE asset_id = ?`)
            .run(String(residue), assets[0])
        }
        this.db
          .prepare(
            `INSERT INTO notes (id, asset_id, owner_pk, rho, units, order_id, spent, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
          )
          .run(id(), sim.assetOut, order.buyerPk, order.rho, String(sim.unitsOut), order.id, now())
        this.h.syncDividendShare(sim.assetOut, order.buyerPk)
        this.book.rewards.onBuy({ ownerPk: order.buyerPk, assetId: assets[0], spentAtomic: sim.spentAtomic })
        this.db
          .prepare(
            `UPDATE orders SET status = 'filled', received_atomic = ?, txid = ?, units_filled = ?,
               spent_atomic = ?, refund_atomic = ?, filled_at = ?, reason = ? WHERE id = ?`,
          )
          .run(
            String(received),
            txid,
            String(sim.unitsOut),
            String(sim.spentAtomic),
            String(refundPaid),
            now(),
            residue > 0n ? `${residue} atomic units could not be returned economically and is listed as an obligation` : '',
            order.id,
          )
        this.db
          .prepare('UPDATE route_orders SET units_out = ?, result_json = ? WHERE order_id = ?')
          .run(String(sim.unitsOut), JSON.stringify(sim.steps, (k, v) => (typeof v === 'bigint' ? String(v) : v)), order.id)
        this.#issueReceipt({ kind: 'pair-route', ref: order.id, ownerPk: order.buyerPk, rho: order.rho, sim, height, paidAtomic: received })
        return refundPaid > 0n
          ? this.book.outbox.enqueue({ kind: 'change', ref: order.id, address: order.refundTo, amountAtomic: refundPaid })
          : null
      })
      return { sim, change }
    })
    if (applied.skip) return null
    if (applied.refund) return this.h.refundOrder(order, received, txid, applied.refund, height)
    if (applied.change) await this.h.payIntent(applied.change)
    return {
      orderId: order.id,
      status: 'filled',
      kind: 'route',
      assetOut: applied.sim.assetOut,
      unitsOut: applied.sim.unitsOut,
      spentAtomic: applied.sim.spentAtomic,
    }
  }

  // ---------------------------------------------------------- unit-in swaps

  #note(ownerPk, rho, assetId) {
    const row = this.db.prepare('SELECT * FROM notes WHERE owner_pk = ? AND rho = ? AND asset_id = ?').get(ownerPk, rho, assetId)
    return row ? toNote(row) : null
  }

  #rhoTaken(ownerPk, rho) {
    return Boolean(
      this.db.prepare('SELECT 1 FROM notes WHERE owner_pk = ? AND rho = ?').get(ownerPk, rho) ||
        this.db.prepare("SELECT 1 FROM orders WHERE buyer_pk = ? AND rho = ? AND status != 'expired'").get(ownerPk, rho) ||
        this.db.prepare('SELECT 1 FROM pair_positions WHERE owner_pk = ? AND lp_rho = ?').get(ownerPk, rho) ||
        this.db.prepare('SELECT 1 FROM lp_positions WHERE owner_pk = ? AND lp_rho = ?').get(ownerPk, rho) ||
        this.db.prepare('SELECT 1 FROM pair_swaps WHERE owner_pk = ? AND new_rho = ?').get(ownerPk, rho) ||
        this.db.prepare('SELECT 1 FROM pair_removals WHERE owner_pk = ? AND (new_rho_a = ? OR new_rho_b = ?)').get(ownerPk, rho, rho),
    )
  }

  /** Check a note an op spends: the signer's, unspent, the value and marker it claims. */
  async #checkNote(ownerPk, rhoBytes, value, marker, assetId) {
    const rho = hex(rhoBytes)
    const note = this.#note(ownerPk, rho, assetId)
    if (!note) throw new this.E(404, 'no note of yours matches that identifier')
    if (note.spent) throw new this.E(409, 'that note is already spent')
    if (note.units !== value) throw new this.E(400, `the op claims a note of ${value} units; the book holds ${note.units}`)
    if (!markersEqual(spendMarkerFor(rhoBytes, unhex(ownerPk)), marker)) {
      throw new this.E(400, 'the spend marker is not the one this note derives')
    }
    // Units from a deposit that could still be reorganised away must not move
    // into a pool other people trade against.
    const row = this.db.prepare('SELECT order_id FROM notes WHERE id = ?').get(note.id)
    await this.h.assertDepositFinal(row.order_id)
    return { ...note, orderId: row.order_id }
  }

  #spend(note, ownerPk) {
    const spent = this.db.prepare('UPDATE notes SET spent = 1 WHERE id = ? AND spent = 0').run(note.id)
    if (spent.changes !== 1) throw new this.E(409, 'the note was spent while this op settled')
    const marker = hex(spendMarkerFor(unhex(note.rho), unhex(ownerPk)))
    this.db.prepare('INSERT OR IGNORE INTO spend_markers (marker, asset_id, created_at) VALUES (?, ?, ?)').run(marker, note.assetId, now())
    this.h.syncDividendShare(note.assetId, ownerPk)
  }

  async submitSwap(opBytes, auth = {}) {
    const parsed = this.h.verifyOp(opBytes)
    if (parsed.opcode !== OPCODE.PAIR_SWAP) throw new this.E(400, 'that is not a pair swap op')
    this.book.safety.allowlist.assertOp(parsed)
    // Spends notes the book holds for the key: account freeze and second factor.
    await this.book.protections?.guardOp(parsed, auth?.secondFactor ?? null)
    this.#assertEnabled()
    const f = parsed.fields
    const assets = f.assets.map(hex)
    const ownerPk = hex(f.ownerPk)
    const newRho = hex(f.newRho)
    if (this.#rhoTaken(ownerPk, newRho)) throw new this.E(409, 'that swap was already made, or its new note identifier is in use')
    const note = await this.#checkNote(ownerPk, f.noteRho, f.noteValue, f.spendMarker, assets[0])
    const height = await this.book.wallet.height()
    if (BigInt(height) > f.notAfterHeight) throw new this.E(409, `this swap expired at height ${f.notAfterHeight}; the chain is at ${height}`)
    const held = this.book.safety.holdFills()
    if (held) throw new this.E(409, `trading is paused: ${held}`)

    return withLocks(assets.map((a) => `asset:${a}`), async () => {
      const fresh = this.#note(ownerPk, note.rho, assets[0])
      if (!fresh || fresh.spent) throw new this.E(409, 'that note is already spent')
      this.#see(height)
      // Priced at the settlement height: the dynamic LP fee is whatever the
      // pair's state gives now. minUnitsOut, signed in the op, is the
      // trader's bound on everything, the fee included.
      const sim = this.simulate({ unitsIn: fresh.units, assets, height })
      if (sim.unitsOut < f.minUnitsOut) {
        throw new this.E(409, `the swap would deliver ${sim.unitsOut} units, below the ${f.minUnitsOut} limit set in the op`)
      }
      const swapId = id()
      let receipt = null
      transaction(this.db, () => {
        this.#spend(fresh, ownerPk)
        this.#apply(sim, { traderPk: ownerPk, height, ref: swapId })
        this.db
          .prepare(
            `INSERT INTO notes (id, asset_id, owner_pk, rho, units, order_id, spent, created_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
          )
          .run(id(), sim.assetOut, ownerPk, newRho, String(sim.unitsOut), note.orderId, now())
        this.h.syncDividendShare(sim.assetOut, ownerPk)
        this.db
          .prepare(
            `INSERT INTO pair_swaps (id, owner_pk, note_rho, new_rho, path_json, units_in, units_out, height, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(swapId, ownerPk, note.rho, newRho, JSON.stringify(assets), String(fresh.units), String(sim.unitsOut), height, now())
        receipt = this.#issueReceipt({ kind: 'pair-swap', ref: swapId, ownerPk, rho: newRho, sim, height, unitsIn: fresh.units })
      })
      return {
        swapId,
        assets,
        unitsIn: fresh.units,
        assetOut: sim.assetOut,
        unitsOut: sim.unitsOut,
        newRho,
        steps: sim.steps,
        height,
        receipt,
      }
    })
  }

  // ---------------------------------------------------------- liquidity

  quoteLpAdd(pairId, unitsA, unitsB) {
    this.#assertEnabled()
    const pair = this.get(pairId)
    if (!pair) throw new this.E(404, 'no such pair')
    try {
      const q = pairAdd({ reserveA: pair.reserveA, reserveB: pair.reserveB, totalShares: pair.lpShares, unitsA: BigInt(unitsA), unitsB: BigInt(unitsB) })
      return { ...q, shareOfPoolBps: (q.shares * 10_000n) / q.nextTotalShares, warning: this.ilWarning(pair) }
    } catch (err) {
      throw new this.E(400, String(err.message ?? err))
    }
  }

  quoteLpRemove(pairId, shares) {
    if (!this.schema) throw new this.E(404, 'no such pair')
    const pair = this.get(pairId)
    if (!pair) throw new this.E(404, 'no such pair')
    try {
      return pairRemove({ reserveA: pair.reserveA, reserveB: pair.reserveB, totalShares: pair.lpShares, shares: BigInt(shares) })
    } catch (err) {
      throw new this.E(400, String(err.message ?? err))
    }
  }

  /** Plain-words impermanent-loss warning; the UI shows it verbatim. */
  ilWarning(pair) {
    const a = this.book.market(pair.assetA)?.symbol ?? 'A'
    const b = this.book.market(pair.assetB)?.symbol ?? 'B'
    return (
      `Read this before you add liquidity. A ${a}-${b} pool holds two coins whose prices both move against XMR and against each other. ` +
      `When one rises relative to the other, the pool sells the riser and buys the faller, so you get back MORE of the coin that fell and LESS of the one that rose. ` +
      `That is impermanent loss, and with two volatile coins it is larger and more likely than in a pool against XMR: if either coin's price halves or doubles against the other, you can end up worth noticeably less than if you had just held both. ` +
      (pairLpFee(pair.terms) || pairLpBps(pair.terms) > 0n
        ? `Every swap leaves an LP fee in this pool, which adds to what every share redeems for. It depends on how much is swapped here and can be far smaller than that loss; nothing guarantees it covers it. `
        : `No fee stays in this pool to make up for it; providers earn nothing from swaps. `) +
      `You get back your share of whatever the pool holds when you withdraw, in units of both coins, never XMR.`
    )
  }

  async submitLpAdd(opBytes, auth = {}) {
    const parsed = this.h.verifyOp(opBytes)
    if (parsed.opcode !== OPCODE.PAIR_LP_ADD) throw new this.E(400, 'that is not a pair liquidity deposit op')
    this.book.safety.allowlist.assertOp(parsed)
    // Spends notes the book holds for the key: account freeze and second factor.
    await this.book.protections?.guardOp(parsed, auth?.secondFactor ?? null)
    this.#assertEnabled()
    const f = parsed.fields
    const pairId = hex(f.pairId)
    const ownerPk = hex(f.ownerPk)
    const lpRho = hex(f.lpRho)
    const pair = this.get(pairId)
    if (!pair) throw new this.E(404, 'no such pair')
    const fz = this.frozenState(pair)
    if (fz.frozen) throw new this.E(409, `this pair is frozen: ${fz.reasons.join('; ')}`)
    for (const assetId of [pair.assetA, pair.assetB]) {
      const closed = this.#coinClosed(this.book.market(assetId))
      if (closed) throw new this.E(409, closed)
    }
    if (this.#rhoTaken(ownerPk, lpRho)) throw new this.E(409, 'that position identifier is already used; generate a new one')
    for (const side of ['a', 'b']) {
      if (this.#rhoTaken(ownerPk, pairChangeRho(lpRho, side))) throw new this.E(409, 'that position identifier is already used; generate a new one')
    }
    const noteA = await this.#checkNote(ownerPk, f.noteRhoA, f.noteValueA, f.spendMarkerA, pair.assetA)
    const noteB = await this.#checkNote(ownerPk, f.noteRhoB, f.noteValueB, f.spendMarkerB, pair.assetB)
    const height = await this.book.wallet.height()
    if (BigInt(height) > f.notAfterHeight) throw new this.E(409, `this deposit op expired at height ${f.notAfterHeight}; the chain is at ${height}`)
    const held = this.book.safety.holdFills()
    if (held) throw new this.E(409, `trading is paused: ${held}`)

    return withLocks([`asset:${pair.assetA}`, `asset:${pair.assetB}`], async () => {
      const p = this.get(pairId)
      const a = this.#note(ownerPk, noteA.rho, p.assetA)
      const b = this.#note(ownerPk, noteB.rho, p.assetB)
      if (!a || a.spent || !b || b.spent) throw new this.E(409, 'a note named in this deposit was spent before it settled')
      let q
      try {
        q = pairAdd({ reserveA: p.reserveA, reserveB: p.reserveB, totalShares: p.lpShares, unitsA: a.units, unitsB: b.units })
      } catch (err) {
        throw new this.E(400, String(err.message ?? err))
      }
      if (f.minShares > 0n && q.shares < f.minShares) {
        throw new this.E(409, `the pair moved: this deposit would mint ${q.shares} shares, below the ${f.minShares} floor set in the op`)
      }
      transaction(this.db, () => {
        this.#spend(a, ownerPk)
        this.#spend(b, ownerPk)
        if (q.lockedShares > 0n) {
          this.db
            .prepare(
              `INSERT INTO pair_positions (pair_id, owner_pk, lp_rho, shares, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(pairId, LOCKED_OWNER, pairId, String(q.lockedShares), now(), now())
        }
        this.db
          .prepare(
            `INSERT INTO pair_positions (pair_id, owner_pk, lp_rho, shares, order_id_a, order_id_b, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(pairId, ownerPk, lpRho, String(q.shares), noteA.orderId, noteB.orderId, now(), now())
        // Fee-growth mark: this position is attributed only LP fees from swaps after now.
        const fs = this.feeState(pairId)
        this.db
          .prepare('INSERT INTO pair_position_marks (owner_pk, lp_rho, pair_id, growth_a, growth_b) VALUES (?, ?, ?, ?, ?)')
          .run(ownerPk, lpRho, pairId, String(fs.growthA), String(fs.growthB))
        const moved = this.db
          .prepare('UPDATE pairs SET reserve_a = ?, reserve_b = ?, lp_shares = ? WHERE pair_id = ? AND lp_shares = ?')
          .run(String(q.nextReserveA), String(q.nextReserveB), String(q.nextTotalShares), pairId, String(p.lpShares))
        if (moved.changes !== 1) throw new this.E(409, 'the pair changed; try again')
        for (const [side, assetId, units, orderId] of [
          ['a', p.assetA, q.changeA, noteA.orderId],
          ['b', p.assetB, q.changeB, noteB.orderId],
        ]) {
          if (units <= 0n) continue
          this.db
            .prepare(
              `INSERT INTO notes (id, asset_id, owner_pk, rho, units, order_id, spent, created_at)
               VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
            )
            .run(id(), assetId, ownerPk, pairChangeRho(lpRho, side), String(units), orderId, now())
          this.h.syncDividendShare(assetId, ownerPk)
        }
        this.db
          .prepare(
            `INSERT INTO pair_events (pair_id, kind, owner_pk, asset_in, asset_out, units_in, units_out, shares, ref, height, created_at)
             VALUES (?, 'add', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(pairId, ownerPk, p.assetA, p.assetB, String(q.usedA), String(q.usedB), String(q.shares + q.lockedShares), lpRho, height, now())
      })
      return {
        pairId,
        lpRho,
        shares: q.shares,
        lockedShares: q.lockedShares,
        usedA: q.usedA,
        usedB: q.usedB,
        changeA: q.changeA,
        changeB: q.changeB,
        changeRhoA: q.changeA > 0n ? pairChangeRho(lpRho, 'a') : '',
        changeRhoB: q.changeB > 0n ? pairChangeRho(lpRho, 'b') : '',
        warning: this.ilWarning(p),
      }
    })
  }

  /**
   * Withdraw. Allowed while a pair is frozen by an operator freeze (and even
   * with the flag switched off: units must never be trapped), but refused
   * while either coin is frozen by a reorg incident, because the units in the
   * pool may rest on deposits the chain no longer has.
   */
  async submitLpRemove(opBytes, auth = {}) {
    const parsed = this.h.verifyOp(opBytes)
    if (parsed.opcode !== OPCODE.PAIR_LP_REMOVE) throw new this.E(400, 'that is not a pair withdrawal op')
    this.book.safety.allowlist.assertOp(parsed)
    // Spends notes the book holds for the key: account freeze and second factor.
    await this.book.protections?.guardOp(parsed, auth?.secondFactor ?? null)
    if (!this.schema) throw new this.E(404, 'coin-coin pools are not enabled on this book')
    const f = parsed.fields
    const pairId = hex(f.pairId)
    const ownerPk = hex(f.ownerPk)
    const lpRho = hex(f.lpRho)
    const newRhoA = hex(f.newRhoA)
    const newRhoB = hex(f.newRhoB)
    const pair = this.get(pairId)
    if (!pair) throw new this.E(404, 'no such pair')
    const position = this.db.prepare('SELECT * FROM pair_positions WHERE owner_pk = ? AND lp_rho = ? AND pair_id = ?').get(ownerPk, lpRho, pairId)
    if (!position) throw new this.E(404, 'no pair position of yours matches that identifier')
    if (this.#rhoTaken(ownerPk, newRhoA) || this.#rhoTaken(ownerPk, newRhoB)) {
      throw new this.E(409, 'that withdrawal was already made, or a new note identifier is in use')
    }
    const height = await this.book.wallet.height()
    if (BigInt(height) > f.notAfterHeight) throw new this.E(409, `this withdrawal expired at height ${f.notAfterHeight}; the chain is at ${height}`)

    return withLocks([`asset:${pair.assetA}`, `asset:${pair.assetB}`], async () => {
      const fz = this.frozenState(pair)
      if (fz.reorg) {
        throw new this.E(409, `withdrawals from this pair wait while a chain reorganisation is reviewed: ${fz.reasons.join('; ')}`)
      }
      const p = this.get(pairId)
      const pos = this.db.prepare('SELECT * FROM pair_positions WHERE owner_pk = ? AND lp_rho = ?').get(ownerPk, lpRho)
      const held = BigInt(pos.shares)
      if (f.shares > held) throw new this.E(409, `the position holds ${held} shares; the op withdraws ${f.shares}`)
      let r
      try {
        r = pairRemove({ reserveA: p.reserveA, reserveB: p.reserveB, totalShares: p.lpShares, shares: f.shares })
      } catch (err) {
        throw new this.E(400, String(err.message ?? err))
      }
      if (r.outA < f.minUnitsA) throw new this.E(409, `the withdrawal would return ${r.outA} units of the first coin, below the ${f.minUnitsA} floor set in the op`)
      if (r.outB < f.minUnitsB) throw new this.E(409, `the withdrawal would return ${r.outB} units of the second coin, below the ${f.minUnitsB} floor set in the op`)
      const removalId = id()
      transaction(this.db, () => {
        const moved = this.db
          .prepare('UPDATE pair_positions SET shares = ?, updated_at = ? WHERE owner_pk = ? AND lp_rho = ? AND shares = ?')
          .run(String(held - f.shares), now(), ownerPk, lpRho, String(held))
        if (moved.changes !== 1) throw new this.E(409, 'the position changed; try again')
        // LP fees attributed to the withdrawn shares stay counted as earned.
        if (this.#hasTable('pair_position_marks')) {
          const mark = this.db.prepare('SELECT * FROM pair_position_marks WHERE owner_pk = ? AND lp_rho = ?').get(ownerPk, lpRho)
          if (mark) {
            const fs = this.feeState(pairId)
            const da = (f.shares * (fs.growthA - BigInt(mark.growth_a))) / FP
            const dbUnits = (f.shares * (fs.growthB - BigInt(mark.growth_b))) / FP
            this.db
              .prepare('UPDATE pair_position_marks SET earned_a = ?, earned_b = ? WHERE owner_pk = ? AND lp_rho = ?')
              .run(String(BigInt(mark.earned_a) + da), String(BigInt(mark.earned_b) + dbUnits), ownerPk, lpRho)
          }
        }
        const upd = this.db
          .prepare('UPDATE pairs SET reserve_a = ?, reserve_b = ?, lp_shares = ? WHERE pair_id = ? AND lp_shares = ?')
          .run(String(r.nextReserveA), String(r.nextReserveB), String(r.nextTotalShares), pairId, String(p.lpShares))
        if (upd.changes !== 1) throw new this.E(409, 'the pair changed; try again')
        for (const [assetId, units, rho, orderId] of [
          [p.assetA, r.outA, newRhoA, pos.order_id_a],
          [p.assetB, r.outB, newRhoB, pos.order_id_b],
        ]) {
          if (units <= 0n) continue
          this.db
            .prepare(
              `INSERT INTO notes (id, asset_id, owner_pk, rho, units, order_id, spent, created_at)
               VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
            )
            .run(id(), assetId, ownerPk, rho, String(units), orderId, now())
          this.h.syncDividendShare(assetId, ownerPk)
        }
        this.db
          .prepare(
            `INSERT INTO pair_removals (id, pair_id, owner_pk, lp_rho, new_rho_a, new_rho_b, shares, units_a, units_b, height, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(removalId, pairId, ownerPk, lpRho, newRhoA, newRhoB, String(f.shares), String(r.outA), String(r.outB), height, now())
        this.db
          .prepare(
            `INSERT INTO pair_events (pair_id, kind, owner_pk, asset_in, asset_out, units_in, units_out, shares, ref, height, created_at)
             VALUES (?, 'remove', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(pairId, ownerPk, p.assetA, p.assetB, String(r.outA), String(r.outB), String(f.shares), removalId, height, now())
      })
      return {
        removalId,
        pairId,
        shares: f.shares,
        sharesLeft: held - f.shares,
        unitsA: r.outA,
        unitsB: r.outB,
        newRhoA: r.outA > 0n ? newRhoA : '',
        newRhoB: r.outB > 0n ? newRhoB : '',
      }
    })
  }

  #hasTable(name) {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
  }

  /**
   * LP fee units attributed to a position so far, per coin: its shares times
   * the fee growth per share since it was made, plus what was attributed to
   * shares it already withdrew. These units are already inside the pool (and
   * inside what the position withdraws); the figure says how much of that
   * came from fees. Counted from the build that added it; a position made
   * before has no mark and shows nothing.
   */
  feesEarned(ownerPk, lpRho, pairId, shares) {
    if (!this.#hasTable('pair_position_marks')) return { a: 0n, b: 0n, tracked: false }
    const mark = this.db.prepare('SELECT * FROM pair_position_marks WHERE owner_pk = ? AND lp_rho = ?').get(String(ownerPk), String(lpRho))
    if (!mark) return { a: 0n, b: 0n, tracked: false }
    const fs = this.feeState(pairId)
    return {
      a: BigInt(mark.earned_a) + (shares * (fs.growthA - BigInt(mark.growth_a))) / FP,
      b: BigInt(mark.earned_b) + (shares * (fs.growthB - BigInt(mark.growth_b))) / FP,
      tracked: true,
    }
  }

  positionsOf(ownerPk) {
    if (!this.schema) return []
    return this.db
      .prepare("SELECT * FROM pair_positions WHERE owner_pk = ? AND shares != '0' ORDER BY created_at")
      .all(String(ownerPk))
      .map((r) => {
        const pair = this.get(r.pair_id)
        const shares = BigInt(r.shares)
        const a = positionValue({ reserveAtomic: pair.reserveA, poolUnits: pair.reserveB, totalShares: pair.lpShares, shares })
        const earned = this.feesEarned(r.owner_pk, r.lp_rho, r.pair_id, shares)
        return {
          // LP fee units this position has been attributed so far, in units
          // of each coin. Not a rate and not a promise: past swaps only.
          lpFeesEarnedA: earned.a,
          lpFeesEarnedB: earned.b,
          pairId: r.pair_id,
          ownerPk: r.owner_pk,
          lpRho: r.lp_rho,
          shares,
          unitsA: a.atomic,
          unitsB: a.units,
          assetA: pair.assetA,
          assetB: pair.assetB,
          shareOfPoolBps: pair.lpShares > 0n ? (shares * 10_000n) / pair.lpShares : 0n,
        }
      })
  }

  /** Proofs that a position's two leaves are in the published liability root. */
  proof(ownerPk, lpRho) {
    if (!this.schema) return null
    const pos = this.db.prepare('SELECT * FROM pair_positions WHERE owner_pk = ? AND lp_rho = ?').get(String(ownerPk), String(lpRho))
    if (!pos) return null
    const pair = this.get(pos.pair_id)
    const leaves = [pair.assetA, pair.assetB]
      .map((assetId) => this.book.receipts.proofFor(String(ownerPk), `pair:${lpRho}`, assetId))
      .filter(Boolean)
      .map((p) => ({ assetId: p.note.assetId, units: BigInt(p.note.units), leaf: p.leaf, proof: p.path, root: p.root, leafCount: p.leafCount }))
    return {
      pairId: pair.pairId,
      ownerPk,
      lpRho,
      shares: BigInt(pos.shares),
      leaves,
      note: 'A pair position is owed its units of each coin. At a recovery each coin\'s units are paid pro-rata from that coin\'s own reserve, like any note, never at a pair price.',
    }
  }
}
