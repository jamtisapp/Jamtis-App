// Auto-compound: the share (0-100%) of what one position earns that is added
// back to that same position automatically (tasks/lp-ui-autocompound-wallets.md
// section 2; docs/auto-compound.md is the plain-words version).
//
// Three kinds of position have something to compound. A launchpad pool (a
// coin against XMR) pays its providers an LP fee only on a market that locked
// the dynamic LP fee (owner decision 20 Oct 2026, server/poollp.js); a market
// without it has nothing to compound and refuses a setting.
//
// LAUNCHPAD POOL POSITION (kind 'pool', server/poollp.js). Exactly the pair
// model on one XMR pool: the LP fee is XMR kept in the reserve, counted with
// the market's fee growth per share (market_lp_fee_state.fee_growth) against
// a mark of the position's own (ac_pool_marks). Default 100%: nothing is
// written and nothing moves. With X% < 100, each cycle:
//
//   e = shares * (growth - mark) / 1e18                (XMR earned since the mark)
//   c = floor(e * (100 - X) / 100)                     (the part to take out)
//   s = floor(S * c / (2 * R))                         shares worth c at the pool's ratio
//                                                      (R the XMR reserve; a share is
//                                                      R/S XMR plus as much in units)
//
// and `s` of the position's OWN shares are redeemed exactly like a withdrawal
// (amm.js removeShares, rounded down): the XMR part is credited to the
// position key's in-app balance (server/balances.js; a book without balances
// refuses a setting below 100%) and the units part becomes a note of that
// key. Frozen by an operator, or a closed market: everything earned is taken
// out (applied as 0%). Frozen by a reorganisation: it waits, like a
// withdrawal.
//
// LIQUID NFT (server/characters.js). Collector rewards accrue per NFT through
// the collection accumulator (acc_atomic - reward_debt). Default 0%: exactly
// today's behaviour, every reward claimable. With X% set, each cycle takes the
// NFT's newly accrued rewards `d`:
//
//   compounded = floor(d * X / 100)   added to the NFT's backing_atomic
//   claimable  = d - compounded       settled to the holder's reward balance
//
// in one transaction that also moves reward_debt to the accumulator, so the
// same accrual can never be compounded twice. Backing is locked for ever and
// moves with the NFT; turning the slider down never lowers it. Nothing here
// ever lowers a backing.
//
// PAIR POSITION (server/pairs.js). A pair's LP fee is kept in its reserve, so
// every share redeems for more: 100% compounding, by construction, for every
// position. Default 100%: exactly today's behaviour, nothing is written and
// nothing moves. With X% < 100 set, the position's earned LP fee is tracked
// with the pair's fee growth per share (pair_fee_state.fee_growth_*, the same
// accumulator per pair per coin the positions page already reads) against a
// mark of its own (ac_pair_marks). Each cycle, earned since the mark:
//
//   eA = shares * (growthA - markA) / 1e18, eB likewise
//   cA = floor(eA * (100 - X) / 100),      cB likewise      (the part to take out)
//   s  = floor(S * (cA * RB + cB * RA) / (2 * RA * RB))     shares worth cA + cB
//
// and `s` of the position's OWN shares are redeemed exactly like a withdrawal
// (pairRemove, rounded down) into two notes of the owner's key. X% stays in
// the pool as the part of the position's value it already was. A position's
// own shares are the only thing that moves, at the pool's own ratio, so no
// price and no rounding can take anything from any other provider: every
// floor rounds toward the pool.
//
// Both: a minimum per compound (dust waits and keeps adding up), one pass per
// block (runCycle), idempotent (every event is unique on its target and the
// accumulator mark it started from, and each update is a compare-and-set),
// signed receipts, and no new liability kind: compounded backing is backing
// (liabilities, liability root leaf char:<id>, reserve proof, recovery
// manifest), and realised pair fees are ordinary notes.

import crypto from 'node:crypto'
import { FP } from './lpfee.js'
import { LOCKED_OWNER, removeShares } from './amm.js'
import { REORG_FREEZE_PREFIX, pairRemove, withLocks } from './pairs.js'
import { poolLpFeeTermsFor } from './curve.js'
import { hasPoolLpSchema, poolLpState, settleMarkFor } from './poollp.js'
import { CHAR_OP_MAX_BLOCKS } from './characters.js'
import { hex, opDigest } from './ops.js'
import { AUTOCOMPOUND_TARGET, OPCODE } from '../shared/ops-codec.js'
import { now } from './db.js'
import { withLock } from './mutex.js'
import { transaction } from './outbox.js'
import { signCharacterReceipt, signPairReceipt } from './receipts.js'

export const AC_RHO_DOMAIN = 'XPAD-AC-RHO-V1'
/** What a position compounds when its owner never set the slider: today's behaviour. */
export const AC_DEFAULT_PCT = Object.freeze({ pair: 100, nft: 0, pool: 100 })
/** Smallest launchpad realisation, atomic XMR value of what leaves (0.000001): below it the fee keeps adding up. */
export const AC_MIN_POOL_ATOMIC = 1_000_000n
/** Smallest NFT compound, atomic XMR (0.000001): below it the accrual waits and adds up. */
export const AC_MIN_NFT_ATOMIC = 1_000_000n
/** Smallest pair realisation, in units of the pair's first coin (a unit is about 0.0002 XMR at graduation). */
export const AC_MIN_PAIR_UNITS = 5n

const KIND_NAME = { [AUTOCOMPOUND_TARGET.PAIR]: 'pair', [AUTOCOMPOUND_TARGET.NFT]: 'nft', [AUTOCOMPOUND_TARGET.POOL]: 'pool' }
const HEX64 = /^[0-9a-f]{64}$/

export const AC_NOTE = {
  nft: 'X% of what this earns is added back to it automatically. For Liquid NFTs this becomes backing and is locked forever: it moves with the NFT when it is sold and nobody, not even you, can take it out. Turning the slider down later never unlocks what was already added. The rest stays claimable.',
  pair: 'X% of what this earns is added back to it automatically: it stays in the pool as part of your position. The rest is taken out of your position each block, at the pool\'s ratio, as units of both coins in your wallet. Pools add fees back by default (100%).',
  pool: 'X% of the LP fees this earns is added back to it automatically: it stays in the pool as part of your position. The rest is taken out of your position each block, at the pool\'s ratio: the XMR part to your in-app balance, the coin part as a note in your wallet. Pools add fees back by default (100%).',
}

export function ensureAutocompoundSchema(db) {
  db.exec(`
    -- Every slider change, append-only. The newest row for a target is the
    -- one in force; a row whose owner is not the target's owner now is void.
    CREATE TABLE IF NOT EXISTS ac_settings (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      kind        TEXT NOT NULL,
      owner_pk    TEXT NOT NULL,
      target      TEXT NOT NULL,
      pct         INTEGER NOT NULL,
      op_digest   TEXT NOT NULL UNIQUE,
      nonce       TEXT NOT NULL,
      height      INTEGER NOT NULL,
      receipt     TEXT NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL,
      UNIQUE (owner_pk, nonce)
    );
    CREATE INDEX IF NOT EXISTS ac_settings_target ON ac_settings(kind, target, id);

    -- A pair position's fee-growth mark at its last cycle (per coin, 1e18).
    CREATE TABLE IF NOT EXISTS ac_pair_marks (
      owner_pk  TEXT NOT NULL,
      lp_rho    TEXT NOT NULL,
      pair_id   TEXT NOT NULL,
      growth_a  TEXT NOT NULL,
      growth_b  TEXT NOT NULL,
      PRIMARY KEY (owner_pk, lp_rho)
    );

    -- One row per compound or realisation. UNIQUE (target, from_mark) is the
    -- at-most-once guard: an accrual starts from exactly one mark.
    --   nft-compound   accrued = compounded (to backing) + claimable_a (to the reward balance)
    --   nft-claimable  the same with compounded 0 (frozen or switched-off collection)
    --   pair-claim     shares of the position redeemed into units_a / units_b notes
    CREATE TABLE IF NOT EXISTS ac_events (
      id           TEXT PRIMARY KEY,
      kind         TEXT NOT NULL,
      owner_pk     TEXT NOT NULL,
      target       TEXT NOT NULL,
      scope        TEXT NOT NULL,
      from_mark    TEXT NOT NULL,
      to_mark      TEXT NOT NULL,
      pct          INTEGER NOT NULL,
      accrued_a    TEXT NOT NULL DEFAULT '0',
      accrued_b    TEXT NOT NULL DEFAULT '0',
      compounded   TEXT NOT NULL DEFAULT '0',
      claimable_a  TEXT NOT NULL DEFAULT '0',
      claimable_b  TEXT NOT NULL DEFAULT '0',
      shares       TEXT NOT NULL DEFAULT '0',
      reserve_a    TEXT NOT NULL DEFAULT '0',
      reserve_b    TEXT NOT NULL DEFAULT '0',
      total_shares TEXT NOT NULL DEFAULT '0',
      rho_a        TEXT NOT NULL DEFAULT '',
      rho_b        TEXT NOT NULL DEFAULT '',
      reason       TEXT NOT NULL DEFAULT '',
      height       INTEGER NOT NULL,
      receipt      TEXT NOT NULL DEFAULT '',
      created_at   INTEGER NOT NULL,
      UNIQUE (target, from_mark)
    );
    CREATE INDEX IF NOT EXISTS ac_events_target ON ac_events(target);

    -- A launchpad pool position's fee-growth mark at its last cycle (XMR, 1e18).
    CREATE TABLE IF NOT EXISTS ac_pool_marks (
      owner_pk  TEXT NOT NULL,
      lp_rho    TEXT NOT NULL,
      asset_id  TEXT NOT NULL,
      growth    TEXT NOT NULL,
      PRIMARY KEY (owner_pk, lp_rho)
    );
  `)
}

/**
 * The launchpad pool maths of one cycle, pure. `reserveAtomic` is the pool's
 * XMR side: one share is worth reserve/S XMR plus as much again in units at
 * the pool's own price, so the shares worth `claim` XMR are S*claim/(2R).
 */
export function poolCycleMaths({ shares, growth, mark, pct, reserveAtomic, totalShares }) {
  const s = BigInt(shares)
  const earned = (s * (BigInt(growth) - BigInt(mark))) / FP
  const claim = (earned * (100n - BigInt(pct))) / 100n
  const R = BigInt(reserveAtomic)
  const S = BigInt(totalShares)
  let burn = R > 0n && S > 0n ? (S * claim) / (2n * R) : 0n
  if (burn > s) burn = s
  return { earned, claim, burn }
}

export const hasAutocompoundSchema = (db) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ac_settings'").get())

/** The note identifier a realised pair fee lands in: derived, so the owner's browser can find and spend it. */
export function acNoteRho(lpRho, side, fromMark) {
  return crypto.createHash('sha256').update(`${AC_RHO_DOMAIN}\n${lpRho}\n${side}\n${fromMark}`, 'utf8').digest('hex')
}

/** The pair maths of one cycle, pure. Gives nothing to do when the shares worth the claim round to 0. */
export function pairCycleMaths({ shares, growthA, growthB, markA, markB, pct, reserveA, reserveB, totalShares }) {
  const s = BigInt(shares)
  const earnedA = (s * (BigInt(growthA) - BigInt(markA))) / FP
  const earnedB = (s * (BigInt(growthB) - BigInt(markB))) / FP
  const keep = 100n - BigInt(pct)
  const claimA = (earnedA * keep) / 100n
  const claimB = (earnedB * keep) / 100n
  const RA = BigInt(reserveA)
  const RB = BigInt(reserveB)
  const S = BigInt(totalShares)
  let burn = 0n
  if (RA > 0n && RB > 0n && S > 0n) burn = (S * (claimA * RB + claimB * RA)) / (2n * RA * RB)
  if (burn > s) burn = s
  return { earnedA, earnedB, claimA, claimB, burn }
}

/** The NFT maths of one cycle, pure: rounding goes to the claimable side, never to the lock. */
export function nftCycleMaths(accrued, pct) {
  const d = BigInt(accrued)
  const compounded = (d * BigInt(pct)) / 100n
  return { compounded, claimable: d - compounded }
}

export class AutoCompound {
  constructor(book, hooks, { minNftAtomic = AC_MIN_NFT_ATOMIC, minPairUnits = AC_MIN_PAIR_UNITS, minPoolAtomic = AC_MIN_POOL_ATOMIC } = {}) {
    this.book = book
    this.db = book.db
    this.h = hooks
    this.E = hooks.HttpError
    this.minNftAtomic = BigInt(minNftAtomic)
    this.minPairUnits = BigInt(minPairUnits)
    this.minPoolAtomic = BigInt(minPoolAtomic)
    this.lastCycleHeight = -1
  }

  // ------------------------------------------------------------ settings

  /** The newest setting row for a target that its current owner signed, or null. */
  #settingRow(kind, target, ownerPk) {
    const row = this.db.prepare('SELECT * FROM ac_settings WHERE kind = ? AND target = ? ORDER BY id DESC LIMIT 1').get(kind, target)
    if (!row || row.owner_pk !== ownerPk) return null
    return row
  }

  /** The share in force for a target held by `ownerPk`, and whether it is the default. */
  pctFor(kind, target, ownerPk) {
    const row = this.#settingRow(kind, String(target), String(ownerPk))
    return row ? { pct: Number(row.pct), isDefault: false, setHeight: Number(row.height) } : { pct: AC_DEFAULT_PCT[kind], isDefault: true, setHeight: null }
  }

  #receipt(sign, fields) {
    return sign(
      {
        receiptVersion: '1',
        network: String(this.book.activeRules?.network ?? ''),
        rulesVersion: String(this.book.rulesVersion ?? ''),
        issuedAt: String(now()),
        ...fields,
      },
      this.book.receipts.key,
    )
  }

  /**
   * POST /api/autocompound/set. Checks in the order every spend uses:
   * signature and codec (400), team allowlist, account protections (frozen,
   * second factor) before any state is read, expiry, then the target and
   * its owner. Under the target's lock and in one transaction: whatever
   * accrued since the last cycle is settled under the OLD share (dust below
   * the minimum: an NFT's is made claimable, a pair's stays in the position),
   * then the new share is recorded. It applies from the next cycle.
   */
  async submitSet(opBytes, auth = {}) {
    const parsed = this.h.verifyOp(opBytes)
    if (parsed.opcode !== OPCODE.AUTOCOMPOUND_SET) throw new this.E(400, 'that is not an auto-compound setting op')
    this.book.safety.allowlist.assertOp(parsed)
    const guard = (await this.book.protections?.guardOp(parsed, auth?.secondFactor ?? null)) ?? null
    const f = parsed.fields
    const kind = KIND_NAME[f.targetKind]
    const ownerPk = hex(f.ownerPk)
    const target = hex(f.target)
    const pct = Number(f.pct)
    const nonce = hex(f.nonce)
    const digest = hex(opDigest(parsed.raw, parsed.bodyLen))
    const height = Number(await this.book.wallet.height())
    if (BigInt(height) > f.notAfterHeight) throw new this.E(409, `this setting expired at height ${f.notAfterHeight}; the chain is at ${height}`)
    if (f.notAfterHeight > BigInt(height) + BigInt(CHAR_OP_MAX_BLOCKS)) {
      throw new this.E(400, `an auto-compound setting may be valid for at most ${CHAR_OP_MAX_BLOCKS} blocks; sign one with an earlier expiry`)
    }
    if (this.db.prepare('SELECT 1 FROM ac_settings WHERE op_digest = ? OR (owner_pk = ? AND nonce = ?)').get(digest, ownerPk, nonce)) {
      throw new this.E(409, 'this setting was already used; sign a fresh one')
    }

    if (kind === 'nft') {
      const chars = this.book.characters
      const ch = chars?.schema ? chars.character(target) : null
      if (!ch) throw new this.E(404, 'no Liquid NFT matches that identifier')
      if (ch.ownerPk !== ownerPk) throw new this.E(403, 'that Liquid NFT is not held by the key that signed this setting')
      return withLock(`char:${ch.collectionId}`, async () =>
        transaction(this.db, () => {
          const cur = chars.character(target)
          if (!cur || cur.ownerPk !== ownerPk) throw new this.E(409, 'the NFT changed hands while this setting was made')
          this.book.protections?.assertSpend(guard)
          const before = this.pctFor('nft', target, ownerPk)
          // What accrued under the old share is settled under it.
          const settled = this.#cycleNft(cur, before.pct, height, { flush: true })
          const receipt = this.#writeSetting({ kind, ownerPk, target, pct, digest, nonce, height, previousPct: before.pct, scope: cur.collectionId })
          return this.#setResult({ kind, target, pct, before, height, receipt, settled })
        }),
      )
    }

    if (kind === 'pool') return this.#submitPoolSet({ ownerPk, target, pct, digest, nonce, height, guard })

    const pos = this.book.pairs?.schema ? this.db.prepare('SELECT * FROM pair_positions WHERE owner_pk = ? AND lp_rho = ?').get(ownerPk, target) : null
    if (!pos || pos.owner_pk === LOCKED_OWNER || pos.shares === '0') throw new this.E(404, 'no pair position of yours matches that identifier')
    const pair = this.book.pairs.get(pos.pair_id)
    return withLocks([`asset:${pair.assetA}`, `asset:${pair.assetB}`], async () =>
      transaction(this.db, () => {
        this.book.protections?.assertSpend(guard)
        const before = this.pctFor('pair', target, ownerPk)
        const fresh = this.db.prepare('SELECT * FROM pair_positions WHERE owner_pk = ? AND lp_rho = ?').get(ownerPk, target)
        const settled = this.#hasMark(ownerPk, target) ? this.#cyclePair(fresh, before.pct, height) : null
        // From now on: fees after this point are booked under the new share.
        // At 100% there is nothing to book (the reserve already compounds it).
        if (pct >= 100) {
          this.db.prepare('DELETE FROM ac_pair_marks WHERE owner_pk = ? AND lp_rho = ?').run(ownerPk, target)
        } else {
          const fs = this.book.pairs.feeState(pos.pair_id)
          this.db
            .prepare(
              `INSERT INTO ac_pair_marks (owner_pk, lp_rho, pair_id, growth_a, growth_b) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(owner_pk, lp_rho) DO UPDATE SET growth_a = excluded.growth_a, growth_b = excluded.growth_b`,
            )
            .run(ownerPk, target, pos.pair_id, String(fs.growthA), String(fs.growthB))
        }
        const receipt = this.#writeSetting({ kind, ownerPk, target, pct, digest, nonce, height, previousPct: before.pct, scope: pos.pair_id })
        return this.#setResult({ kind, target, pct, before, height, receipt, settled })
      }),
    )
  }

  /** The launchpad position a key holds under `lpRho`, refusing an ambiguous one. */
  #poolPosition(ownerPk, lpRho) {
    const rows = this.db.prepare("SELECT * FROM lp_positions WHERE owner_pk = ? AND lp_rho = ? AND shares != '0'").all(ownerPk, lpRho)
    if (rows.length > 1) throw new this.E(409, 'that identifier names positions in more than one pool; it cannot be set by identifier alone')
    return rows[0] ?? null
  }

  /** AUTOCOMPOUND_SET for a launchpad pool position (kind 3). Same order of checks as a pair position. */
  async #submitPoolSet({ ownerPk, target, pct, digest, nonce, height, guard }) {
    const pos = ownerPk === LOCKED_OWNER ? null : this.#poolPosition(ownerPk, target)
    if (!pos) throw new this.E(404, 'no launchpad pool position of yours matches that identifier')
    const market = this.book.market(pos.asset_id)
    if (!poolLpFeeTermsFor(market) || !hasPoolLpSchema(this.db)) {
      throw new this.E(409, 'this market was created without an LP fee, so its pool earns its providers nothing to compound')
    }
    if (pct < 100 && !this.book.balances) {
      throw new this.E(409, "taking LP fees out of a launchpad pool position credits their XMR part to your in-app balance, and this book has in-app balances switched off; leave it at 100% (the fees stay in your position)")
    }
    return withLock(`asset:${pos.asset_id}`, async () =>
      transaction(this.db, () => {
        this.book.protections?.assertSpend(guard)
        const before = this.pctFor('pool', target, ownerPk)
        const fresh = this.#poolPosition(ownerPk, target)
        if (!fresh) throw new this.E(409, 'the position changed while this setting was made')
        const settled = this.#hasPoolMark(ownerPk, target) ? this.#cyclePool(fresh, before.pct, height) : null
        if (pct >= 100) {
          this.db.prepare('DELETE FROM ac_pool_marks WHERE owner_pk = ? AND lp_rho = ?').run(ownerPk, target)
        } else {
          const st = poolLpState(this.db, pos.asset_id)
          this.db
            .prepare(
              `INSERT INTO ac_pool_marks (owner_pk, lp_rho, asset_id, growth) VALUES (?, ?, ?, ?)
               ON CONFLICT(owner_pk, lp_rho) DO UPDATE SET growth = excluded.growth, asset_id = excluded.asset_id`,
            )
            .run(ownerPk, target, pos.asset_id, String(st.growth))
        }
        const receipt = this.#writeSetting({ kind: 'pool', ownerPk, target, pct, digest, nonce, height, previousPct: before.pct, scope: pos.asset_id })
        return this.#setResult({ kind: 'pool', target, pct, before, height, receipt, settled })
      }),
    )
  }

  #hasPoolMark(ownerPk, lpRho) {
    return Boolean(this.db.prepare('SELECT 1 FROM ac_pool_marks WHERE owner_pk = ? AND lp_rho = ?').get(ownerPk, lpRho))
  }

  #setResult({ kind, target, pct, before, height, receipt, settled }) {
    return {
      kind,
      target,
      pct,
      previousPct: before.pct,
      height,
      effectiveFrom: 'the next cycle (the next block the book processes)',
      settledUnderPrevious: settled ?? null,
      receipt,
      note: AC_NOTE[kind].replace('X%', `${pct}%`),
    }
  }

  #writeSetting({ kind, ownerPk, target, pct, digest, nonce, height, previousPct, scope }) {
    const sign = kind === 'nft' ? signCharacterReceipt : signPairReceipt
    const receipt = this.#receipt(sign, {
      kind: kind === 'nft' ? 'character-autocompound-setting' : kind === 'pool' ? 'pool-autocompound-setting' : 'pair-autocompound-setting',
      ownerPk,
      target,
      scope,
      pct: String(pct),
      previousPct: String(previousPct),
      opDigest: digest,
      height: String(height),
    })
    try {
      this.db
        .prepare('INSERT INTO ac_settings (kind, owner_pk, target, pct, op_digest, nonce, height, receipt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(kind, ownerPk, target, pct, digest, nonce, height, JSON.stringify(receipt), now())
    } catch (err) {
      if (/UNIQUE|constraint/i.test(String(err.message ?? err))) throw new this.E(409, 'this setting was already used; sign a fresh one')
      throw err
    }
    return receipt
  }

  /**
   * A Liquid NFT changed hands (a sale or a transfer, inside that caller's
   * transaction): the seller's setting must never bind the buyer, who
   * starts at the default (0%, nothing locked) until they sign their own.
   */
  onCharacterMoved(characterId, newOwnerPk, ref) {
    const last = this.db.prepare("SELECT * FROM ac_settings WHERE kind = 'nft' AND target = ? ORDER BY id DESC LIMIT 1").get(characterId)
    if (!last || Number(last.pct) === AC_DEFAULT_PCT.nft) return
    this.db
      .prepare('INSERT INTO ac_settings (kind, owner_pk, target, pct, op_digest, nonce, height, receipt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('nft', newOwnerPk, characterId, AC_DEFAULT_PCT.nft, `moved:${characterId}:${ref}`, `moved:${characterId}:${ref}`, Number(this.book.wallet?.blockHeight ?? 0), '', now())
  }

  #hasMark(ownerPk, lpRho) {
    return Boolean(this.db.prepare('SELECT 1 FROM ac_pair_marks WHERE owner_pk = ? AND lp_rho = ?').get(ownerPk, lpRho))
  }

  // ------------------------------------------------------------ the cycle

  /**
   * One pass per block, from the book's tick. Each target settles in its own
   * transaction; a pass interrupted part way is simply run again (every step
   * is a compare-and-set against a mark, so a finished target is a no-op).
   */
  async runCycle(height) {
    const h = Number(height)
    if (!(h > this.lastCycleHeight)) return null
    const events = []
    const skipped = []
    const chars = this.book.characters
    if (chars?.schema) {
      const rows = this.db.prepare("SELECT s.* FROM ac_settings s WHERE s.kind = 'nft' AND s.id = (SELECT MAX(id) FROM ac_settings t WHERE t.kind = 'nft' AND t.target = s.target) AND s.pct > 0").all()
      for (const s of rows) {
        const ch = chars.character(s.target)
        if (!ch || ch.ownerPk !== s.owner_pk) continue
        await withLock(`char:${ch.collectionId}`, async () => {
          const out = this.#guarded(s.target, () =>
            transaction(this.db, () => {
              const cur = chars.character(s.target)
              if (!cur || cur.ownerPk !== s.owner_pk) return null
              return this.#cycleNft(cur, Number(s.pct), h, { flush: false })
            }),
          )
          if (out?.id) events.push(out)
          else if (out?.skipped) skipped.push(out)
        })
      }
    }
    if (this.book.pairs?.schema) {
      const marks = this.db.prepare('SELECT * FROM ac_pair_marks').all()
      for (const m of marks) {
        const { pct } = this.pctFor('pair', m.lp_rho, m.owner_pk)
        const pair = this.book.pairs.get(m.pair_id)
        if (!pair) continue
        await withLocks([`asset:${pair.assetA}`, `asset:${pair.assetB}`], async () => {
          const out = this.#guarded(m.lp_rho, () =>
            transaction(this.db, () => {
              const pos = this.db.prepare('SELECT * FROM pair_positions WHERE owner_pk = ? AND lp_rho = ?').get(m.owner_pk, m.lp_rho)
              if (!pos || pos.shares === '0') return null
              return this.#cyclePair(pos, pct, h)
            }),
          )
          if (out?.id) events.push(out)
          else if (out?.skipped) skipped.push(out)
        })
      }
    }
    if (hasPoolLpSchema(this.db)) {
      for (const m of this.db.prepare('SELECT * FROM ac_pool_marks').all()) {
        const { pct } = this.pctFor('pool', m.lp_rho, m.owner_pk)
        await withLock(`asset:${m.asset_id}`, async () => {
          const out = this.#guarded(m.lp_rho, () =>
            transaction(this.db, () => {
              const pos = this.db.prepare("SELECT * FROM lp_positions WHERE asset_id = ? AND owner_pk = ? AND lp_rho = ? AND shares != '0'").get(m.asset_id, m.owner_pk, m.lp_rho)
              if (!pos) return null
              return this.#cyclePool(pos, pct, h)
            }),
          )
          if (out?.id) events.push(out)
          else if (out?.skipped) skipped.push(out)
        })
      }
    }
    this.lastCycleHeight = h
    return { height: h, events, skipped }
  }

  /** One launchpad pool position, inside the caller's transaction (see the header). */
  #cyclePool(pos, pct, height) {
    const mark = this.db.prepare('SELECT * FROM ac_pool_marks WHERE owner_pk = ? AND lp_rho = ?').get(pos.owner_pk, pos.lp_rho)
    if (!mark || mark.asset_id !== pos.asset_id) return null
    const market = this.book.market(pos.asset_id)
    if (!market) return null
    const st = poolLpState(this.db, pos.asset_id)
    const fromMark = String(mark.growth)
    const toMark = String(st.growth)
    if (fromMark === toMark) return null
    let share = pct
    let reason = ''
    if (market.frozen && String(market.frozenReason).startsWith(REORG_FREEZE_PREFIX)) {
      return { skipped: true, target: pos.lp_rho, reason: 'withdrawals from this pool wait while a chain reorganisation is reviewed' }
    }
    const closed = this.h.poolClosedReason?.(market) ?? null
    if (closed) {
      // Never compound into a frozen or closed market: what was earned is taken out instead.
      share = 0
      reason = closed
    }
    const advance = () =>
      this.db.prepare('UPDATE ac_pool_marks SET growth = ? WHERE owner_pk = ? AND lp_rho = ? AND growth = ?').run(toMark, pos.owner_pk, pos.lp_rho, fromMark)
    if (share >= 100) {
      advance()
      return null
    }
    if (!this.book.balances) return { skipped: true, target: pos.lp_rho, reason: 'in-app balances are switched off, so the XMR part has nowhere to go; it stays in the position' }
    const shares = BigInt(pos.shares)
    const R = market.reserveAtomic
    const Y = market.poolUnits
    const S = market.lpShares
    const m = poolCycleMaths({ shares, growth: st.growth, mark: mark.growth, pct: share, reserveAtomic: R, totalShares: S })
    if (m.burn <= 0n) return { skipped: true, target: pos.lp_rho, reason: 'below the minimum; it keeps adding up' }
    const r = removeShares({ reserveAtomic: R, poolUnits: Y, totalShares: S, shares: m.burn })
    const value = r.atomicOut + (Y > 0n ? (r.unitsOut * R) / Y : 0n)
    if (value < this.minPoolAtomic || r.atomicOut === 0n) return { skipped: true, target: pos.lp_rho, reason: 'below the minimum; it keeps adding up' }
    const rhoU = acNoteRho(pos.lp_rho, 'u', `${pos.asset_id}:${fromMark}`)
    if (this.db.prepare('SELECT 1 FROM notes WHERE owner_pk = ? AND rho = ?').get(pos.owner_pk, rhoU)) throw new Error('an auto-compound note identifier is already in use')
    const id = crypto.randomBytes(16).toString('hex')
    const moved = this.db
      .prepare('UPDATE lp_positions SET shares = ?, updated_at = ? WHERE asset_id = ? AND owner_pk = ? AND lp_rho = ? AND shares = ?')
      .run(String(shares - m.burn), now(), pos.asset_id, pos.owner_pk, pos.lp_rho, pos.shares)
    if (moved.changes !== 1) throw new Error('the position changed while its fees were taken out')
    // The fee attribution the positions page shows follows the redeemed shares.
    settleMarkFor(this.db, { assetId: pos.asset_id, ownerPk: pos.owner_pk, lpRho: pos.lp_rho, shares: m.burn })
    const upd = this.db
      .prepare('UPDATE markets SET reserve_atomic = ?, pool_units = ?, lp_shares = ? WHERE asset_id = ? AND reserve_atomic = ? AND pool_units = ? AND lp_shares = ?')
      .run(String(r.nextReserveAtomic), String(r.nextPoolUnits), String(r.nextTotalShares), pos.asset_id, String(R), String(Y), String(S))
    if (upd.changes !== 1) throw new Error("the pool changed while a position's fees were taken out")
    if (r.unitsOut > 0n) {
      this.db
        .prepare('INSERT INTO notes (id, asset_id, owner_pk, rho, units, order_id, spent, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
        .run(crypto.randomBytes(16).toString('hex'), pos.asset_id, pos.owner_pk, rhoU, String(r.unitsOut), pos.order_id, now())
      this.h.syncDividendShare?.(pos.asset_id, pos.owner_pk)
    }
    this.book.balances.creditLpFees(pos.owner_pk, r.atomicOut, id)
    this.db
      .prepare(`INSERT INTO lp_events (asset_id, kind, owner_pk, shares, atomic, units, height, created_at) VALUES (?, 'remove', ?, ?, ?, ?, ?, ?)`)
      .run(pos.asset_id, pos.owner_pk, String(m.burn), String(r.atomicOut), String(r.unitsOut), height, now())
    if (advance().changes !== 1) throw new Error("the position's fee mark changed while its fees were taken out")
    const receipt = this.#receipt(signPairReceipt, {
      kind: 'pool-autocompound',
      eventId: id,
      assetId: pos.asset_id,
      lpRho: pos.lp_rho,
      ownerPk: pos.owner_pk,
      pct: String(pct),
      appliedPct: String(share),
      earnedAtomic: String(m.earned),
      claimAtomic: String(m.claim),
      sharesRedeemed: String(m.burn),
      atomicToBalance: String(r.atomicOut),
      units: String(r.unitsOut),
      noteRho: r.unitsOut > 0n ? rhoU : '',
      reserveAtomic: String(R),
      poolUnits: String(Y),
      totalShares: String(S),
      fromMark,
      toMark,
      reason,
      height: String(height),
    })
    this.db
      .prepare(
        `INSERT INTO ac_events (id, kind, owner_pk, target, scope, from_mark, to_mark, pct, accrued_a, claimable_a, claimable_b, shares,
           reserve_a, reserve_b, total_shares, rho_b, reason, height, receipt, created_at)
         VALUES (?, 'pool-claim', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, pos.owner_pk, pos.lp_rho, pos.asset_id, fromMark, toMark, share, String(m.earned), String(r.atomicOut), String(r.unitsOut), String(m.burn),
        String(R), String(Y), String(S), r.unitsOut > 0n ? rhoU : '', reason, height, JSON.stringify(receipt), now(),
      )
    return { id, kind: 'pool-claim', target: pos.lp_rho, sharesRedeemed: m.burn, atomicToBalance: r.atomicOut, units: r.unitsOut, receipt }
  }

  /**
   * One target's transaction. A refusal (a replayed mark, a row that moved
   * under it) rolls back that target alone and is reported; it never stops
   * the tick or another target's cycle.
   */
  #guarded(target, fn) {
    try {
      return fn()
    } catch (err) {
      const reason = String(err.message ?? err)
      console.error(`[xmrpad] auto-compound ${target}: ${reason}`)
      return { skipped: true, target, reason, error: true }
    }
  }

  /** Why compounding into this collection is refused now ('' when it is not). */
  #nftHold(c, height) {
    if (c.frozen) return { claimable: true, reason: `the collection is frozen: ${c.frozenReason}` }
    if (!this.book.characters.enabled) return { claimable: true, reason: 'Liquid NFTs are switched off on this book' }
    // Backing is locked for ever, so it is only ever added from rewards whose
    // sales can no longer be reorganised away (the same finality claims wait for).
    const gap = this.book.exitFinality - this.book.depositConfirmations
    const recent = this.db.prepare("SELECT MAX(height) AS h FROM char_events WHERE collection_id = ? AND kind IN ('mint', 'sale')").get(c.collectionId)?.h
    if (recent !== null && recent !== undefined && Number(recent) > height - gap) return { wait: true, reason: 'the latest mint or sale in this collection is not final yet' }
    return null
  }

  /**
   * One NFT, inside the caller's transaction. `flush` (a slider change):
   * whatever is left below the minimum is settled claimable rather than
   * waiting, so it is never locked under a share the owner has replaced.
   */
  #cycleNft(ch, pct, height, { flush }) {
    const chars = this.book.characters
    const c = chars.collection(ch.collectionId)
    const accrued = c.accAtomic - ch.rewardDebt
    if (accrued <= 0n || pct <= 0 && !flush) return null
    const hold = this.#nftHold(c, height)
    let { compounded, claimable } = nftCycleMaths(accrued, pct)
    let kind = 'nft-compound'
    let reason = ''
    if (hold?.wait) {
      if (!flush) return { skipped: true, target: ch.characterId, reason: hold.reason }
      // A change while the last sale is not final: nothing is locked, it is all claimable.
      compounded = 0n
      claimable = accrued
      kind = 'nft-claimable'
      reason = hold.reason
    } else if (hold?.claimable) {
      compounded = 0n
      claimable = accrued
      kind = 'nft-claimable'
      reason = hold.reason
    } else if (compounded < this.minNftAtomic) {
      if (!flush) return { skipped: true, target: ch.characterId, reason: 'below the minimum compound; it keeps adding up' }
      reason = pct > 0 ? 'below the minimum compound, settled claimable at a slider change' : 'settled claimable at a slider change'
      compounded = 0n
      claimable = accrued
      kind = 'nft-claimable'
    }
    const id = crypto.randomBytes(16).toString('hex')
    const moved = this.db
      .prepare('UPDATE char_characters SET backing_atomic = ?, reward_debt = ?, updated_at = ? WHERE character_id = ? AND reward_debt = ? AND owner_pk = ?')
      .run(String(ch.backingAtomic + compounded), String(c.accAtomic), now(), ch.characterId, String(ch.rewardDebt), ch.ownerPk)
    if (moved.changes !== 1) throw new Error('the NFT changed while its rewards were compounded')
    if (claimable > 0n) {
      this.db.prepare("INSERT OR IGNORE INTO char_reward_balances (owner_pk, collection_id, earned_atomic) VALUES (?, ?, '0')").run(ch.ownerPk, c.collectionId)
      const bal = this.db.prepare('SELECT earned_atomic FROM char_reward_balances WHERE owner_pk = ? AND collection_id = ?').get(ch.ownerPk, c.collectionId)
      this.db
        .prepare('UPDATE char_reward_balances SET earned_atomic = ? WHERE owner_pk = ? AND collection_id = ?')
        .run(String(BigInt(bal.earned_atomic) + claimable), ch.ownerPk, c.collectionId)
    }
    const receipt = this.#receipt(signCharacterReceipt, {
      kind: 'character-autocompound',
      eventId: id,
      characterId: ch.characterId,
      collectionId: c.collectionId,
      ownerPk: ch.ownerPk,
      pct: String(pct),
      accruedAtomic: String(accrued),
      compoundedAtomic: String(compounded),
      claimableAtomic: String(claimable),
      backingBeforeAtomic: String(ch.backingAtomic),
      backingAfterAtomic: String(ch.backingAtomic + compounded),
      fromMark: String(ch.rewardDebt),
      toMark: String(c.accAtomic),
      reason,
      height: String(height),
    })
    this.db
      .prepare(
        `INSERT INTO ac_events (id, kind, owner_pk, target, scope, from_mark, to_mark, pct, accrued_a, compounded, claimable_a, reason, height, receipt, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, kind, ch.ownerPk, ch.characterId, c.collectionId, String(ch.rewardDebt), String(c.accAtomic), pct, String(accrued), String(compounded), String(claimable), reason, height, JSON.stringify(receipt), now())
    // Also among the holder's character receipts (GET /api/character/receipts).
    this.db
      .prepare('INSERT INTO char_receipts (id, kind, owner_pk, collection_id, ref, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(crypto.randomBytes(16).toString('hex'), 'character-autocompound', ch.ownerPk, c.collectionId, id, JSON.stringify(receipt), now())
    return { id, kind, target: ch.characterId, accrued, compounded, claimable, receipt }
  }

  /** One pair position, inside the caller's transaction. */
  #cyclePair(pos, pct, height) {
    const pairs = this.book.pairs
    const mark = this.db.prepare('SELECT * FROM ac_pair_marks WHERE owner_pk = ? AND lp_rho = ?').get(pos.owner_pk, pos.lp_rho)
    if (!mark) return null
    const pair = pairs.get(pos.pair_id)
    const fs = pairs.feeState(pos.pair_id)
    const fromMark = `${mark.growth_a}:${mark.growth_b}`
    const toMark = `${fs.growthA}:${fs.growthB}`
    if (fromMark === toMark) return null
    let share = pct
    let reason = ''
    const fz = pairs.frozenState(pair)
    if (fz.reorg) return { skipped: true, target: pos.lp_rho, reason: 'withdrawals from this pair wait while a chain reorganisation is reviewed' }
    if (fz.frozen) {
      // Never compound into a frozen market: what was earned is taken out instead.
      share = 0
      reason = `the pair is frozen: ${fz.reasons.join('; ')}`
    } else {
      for (const assetId of [pair.assetA, pair.assetB]) {
        const r = pairs.h.poolClosedReason(this.book.market(assetId))
        if (r) {
          share = 0
          reason = `${this.book.market(assetId)?.symbol ?? assetId}: ${r}`
        }
      }
    }
    const shares = BigInt(pos.shares)
    const m = pairCycleMaths({ shares, growthA: fs.growthA, growthB: fs.growthB, markA: mark.growth_a, markB: mark.growth_b, pct: share, reserveA: pair.reserveA, reserveB: pair.reserveB, totalShares: pair.lpShares })
    const advance = () =>
      this.db
        .prepare('UPDATE ac_pair_marks SET growth_a = ?, growth_b = ? WHERE owner_pk = ? AND lp_rho = ? AND growth_a = ? AND growth_b = ?')
        .run(String(fs.growthA), String(fs.growthB), pos.owner_pk, pos.lp_rho, mark.growth_a, mark.growth_b)
    if (share >= 100) {
      // Everything compounds: it is already in the reserve. Move the mark on.
      advance()
      return null
    }
    if (m.burn <= 0n) return { skipped: true, target: pos.lp_rho, reason: 'below the minimum; it keeps adding up' }
    const r = pairRemove({ reserveA: pair.reserveA, reserveB: pair.reserveB, totalShares: pair.lpShares, shares: m.burn })
    const valueA = r.outA + (r.outB * pair.reserveA) / pair.reserveB
    if (valueA < this.minPairUnits || r.outA + r.outB === 0n) return { skipped: true, target: pos.lp_rho, reason: 'below the minimum; it keeps adding up' }
    const rhoA = acNoteRho(pos.lp_rho, 'a', fromMark)
    const rhoB = acNoteRho(pos.lp_rho, 'b', fromMark)
    for (const rho of [rhoA, rhoB]) {
      if (this.db.prepare('SELECT 1 FROM notes WHERE owner_pk = ? AND rho = ?').get(pos.owner_pk, rho)) throw new Error('an auto-compound note identifier is already in use')
    }
    const id = crypto.randomBytes(16).toString('hex')
    const moved = this.db
      .prepare('UPDATE pair_positions SET shares = ?, updated_at = ? WHERE owner_pk = ? AND lp_rho = ? AND shares = ?')
      .run(String(shares - m.burn), now(), pos.owner_pk, pos.lp_rho, pos.shares)
    if (moved.changes !== 1) throw new Error('the position changed while its fees were taken out')
    // The fee attribution the positions page shows follows the withdrawn shares (as submitLpRemove does).
    const pm = this.db.prepare('SELECT * FROM pair_position_marks WHERE owner_pk = ? AND lp_rho = ?').get(pos.owner_pk, pos.lp_rho)
    if (pm) {
      const da = (m.burn * (fs.growthA - BigInt(pm.growth_a))) / FP
      const dbu = (m.burn * (fs.growthB - BigInt(pm.growth_b))) / FP
      this.db
        .prepare('UPDATE pair_position_marks SET earned_a = ?, earned_b = ? WHERE owner_pk = ? AND lp_rho = ?')
        .run(String(BigInt(pm.earned_a) + da), String(BigInt(pm.earned_b) + dbu), pos.owner_pk, pos.lp_rho)
    }
    const upd = this.db
      .prepare('UPDATE pairs SET reserve_a = ?, reserve_b = ?, lp_shares = ? WHERE pair_id = ? AND lp_shares = ? AND reserve_a = ? AND reserve_b = ?')
      .run(String(r.nextReserveA), String(r.nextReserveB), String(r.nextTotalShares), pair.pairId, String(pair.lpShares), String(pair.reserveA), String(pair.reserveB))
    if (upd.changes !== 1) throw new Error('the pair changed while a position\'s fees were taken out')
    for (const [assetId, units, rho, orderId] of [
      [pair.assetA, r.outA, rhoA, pos.order_id_a],
      [pair.assetB, r.outB, rhoB, pos.order_id_b],
    ]) {
      if (units <= 0n) continue
      this.db
        .prepare('INSERT INTO notes (id, asset_id, owner_pk, rho, units, order_id, spent, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
        .run(crypto.randomBytes(16).toString('hex'), assetId, pos.owner_pk, rho, String(units), orderId, now())
      pairs.h.syncDividendShare(assetId, pos.owner_pk)
    }
    this.db
      .prepare(
        `INSERT INTO pair_events (pair_id, kind, owner_pk, asset_in, asset_out, units_in, units_out, shares, ref, height, created_at)
         VALUES (?, 'remove', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(pair.pairId, pos.owner_pk, pair.assetA, pair.assetB, String(r.outA), String(r.outB), String(m.burn), `ac:${id}`, height, now())
    if (advance().changes !== 1) throw new Error('the position\'s fee mark changed while its fees were taken out')
    const receipt = this.#receipt(signPairReceipt, {
      kind: 'pair-autocompound',
      eventId: id,
      pairId: pair.pairId,
      lpRho: pos.lp_rho,
      ownerPk: pos.owner_pk,
      pct: String(pct),
      appliedPct: String(share),
      earnedA: String(m.earnedA),
      earnedB: String(m.earnedB),
      claimA: String(m.claimA),
      claimB: String(m.claimB),
      sharesRedeemed: String(m.burn),
      unitsA: String(r.outA),
      unitsB: String(r.outB),
      noteRhoA: r.outA > 0n ? rhoA : '',
      noteRhoB: r.outB > 0n ? rhoB : '',
      reserveA: String(pair.reserveA),
      reserveB: String(pair.reserveB),
      totalShares: String(pair.lpShares),
      fromMark,
      toMark,
      reason,
      height: String(height),
    })
    this.db
      .prepare(
        `INSERT INTO ac_events (id, kind, owner_pk, target, scope, from_mark, to_mark, pct, accrued_a, accrued_b, claimable_a, claimable_b, shares,
           reserve_a, reserve_b, total_shares, rho_a, rho_b, reason, height, receipt, created_at)
         VALUES (?, 'pair-claim', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, pos.owner_pk, pos.lp_rho, pair.pairId, fromMark, toMark, share, String(m.earnedA), String(m.earnedB), String(r.outA), String(r.outB), String(m.burn),
        String(pair.reserveA), String(pair.reserveB), String(pair.lpShares), r.outA > 0n ? rhoA : '', r.outB > 0n ? rhoB : '', reason, height, JSON.stringify(receipt), now(),
      )
    this.db.prepare('INSERT OR IGNORE INTO pair_receipts (ref, owner_pk, body, created_at) VALUES (?, ?, ?, ?)').run(`ac:${id}`, pos.owner_pk, JSON.stringify(receipt), now())
    return { id, kind: 'pair-claim', target: pos.lp_rho, sharesRedeemed: m.burn, unitsA: r.outA, unitsB: r.outB, receipt }
  }

  // ------------------------------------------------------------ reads

  /** What the positions page shows for one Liquid NFT. */
  viewNft(characterId, ownerPk) {
    const p = this.pctFor('nft', characterId, ownerPk)
    const compounded = this.db
      .prepare("SELECT compounded FROM ac_events WHERE kind = 'nft-compound' AND target = ?")
      .all(String(characterId))
      .reduce((t, r) => t + BigInt(r.compounded), 0n)
    return { pct: p.pct, isDefault: p.isDefault, compoundedAtomic: compounded, note: AC_NOTE.nft.replace('X%', `${p.pct}%`) }
  }

  /** What the positions page shows for one pair position. */
  viewPair(ownerPk, lpRho) {
    const p = this.pctFor('pair', lpRho, ownerPk)
    let takenA = 0n
    let takenB = 0n
    for (const r of this.db.prepare("SELECT claimable_a, claimable_b FROM ac_events WHERE kind = 'pair-claim' AND owner_pk = ? AND target = ?").all(String(ownerPk), String(lpRho))) {
      takenA += BigInt(r.claimable_a)
      takenB += BigInt(r.claimable_b)
    }
    return { pct: p.pct, isDefault: p.isDefault, takenOutA: takenA, takenOutB: takenB, note: AC_NOTE.pair.replace('X%', `${p.pct}%`) }
  }

  /** What the positions page shows for one launchpad pool position. */
  viewPool(ownerPk, lpRho) {
    const p = this.pctFor('pool', lpRho, ownerPk)
    let takenAtomic = 0n
    let takenUnits = 0n
    for (const r of this.db.prepare("SELECT claimable_a, claimable_b FROM ac_events WHERE kind = 'pool-claim' AND owner_pk = ? AND target = ?").all(String(ownerPk), String(lpRho))) {
      takenAtomic += BigInt(r.claimable_a)
      takenUnits += BigInt(r.claimable_b)
    }
    return { pct: p.pct, isDefault: p.isDefault, takenOutAtomic: takenAtomic, takenOutUnits: takenUnits, needsBalances: !this.book.balances, note: AC_NOTE.pool.replace('X%', `${p.pct}%`) }
  }

  /** Every event for a key (GET /api/autocompound?owner=). */
  historyOf(ownerPk) {
    const pk = String(ownerPk).toLowerCase()
    if (!HEX64.test(pk)) throw new this.E(400, 'owner must be a 64-hex public key')
    return {
      ownerPk: pk,
      settings: this.db.prepare("SELECT kind, target, pct, height FROM ac_settings WHERE owner_pk = ? AND op_digest NOT LIKE 'moved:%' ORDER BY id").all(pk),
      events: this.db.prepare('SELECT * FROM ac_events WHERE owner_pk = ? ORDER BY height, rowid').all(pk).map(({ receipt, ...e }) => ({ ...e, receipt: receipt ? JSON.parse(receipt) : null })),
    }
  }
}
