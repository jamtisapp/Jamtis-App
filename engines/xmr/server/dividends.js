// Holder dividends, ported from the EVM distributor in
// hoodstonk/contracts/besc-build/src/BescDividendDistributor.sol
//
// The accounting model is the magnified-per-share pattern, and it is far better
// than the snapshot approach I originally specified in docs/hooks.md. Worth
// stating why, because the difference is structural rather than stylistic.
//
//   SNAPSHOT (what I proposed)        PER-SHARE (this)
//   ---------------------------       --------------------------------
//   freeze holders at a height        no snapshot at all
//   iterate every holder to pay       O(1) to distribute, any number of
//                                     holders
//   concurrent cranks race            distribution is a single number bump
//   a holder who buys mid-run is      entitlement is exact at every instant
//   ambiguous
//
// The idea: keep one running number per market, `magnifiedPerUnit`. Paying out
// X across N units adds X*MAGNITUDE/N to it. A holder's entitlement is their
// units times that number, adjusted by a correction recorded whenever their
// holding changed. Nobody is iterated, ever.
//
// MAGNITUDE exists because integer division would otherwise throw away the
// remainder on every distribution, and those crumbs are somebody's money.
// Scaling by 2^64 before dividing keeps the precision, and the scale is undone
// on the way out.
//
// Three lessons were carried over from the EVM version, each of which was
// clearly learned the hard way:
//
//   1. `totalOwed` is deliberately an UPPER BOUND. Per-unit is floored on the
//      way in and each entitlement is floored again on the way out, so the true
//      sum of what holders can claim is always <= totalOwed. That means
//      "reserve >= totalOwed" is a SAFE test for solvency, and it costs O(1)
//      instead of an unbounded loop.
//
//   2. Distribution credits what was ACTUALLY received, never what was
//      intended. Anything else quietly creates entitlement out of nothing.
//
//   3. Updating a holder's share and claiming on their behalf are separate
//      permissions. Collapsing them means whoever can pay can also rewrite who
//      is owed.

import crypto from 'node:crypto'

/** Scale factor. 2^64 is ample for piconero amounts and stays well inside BigInt comfort. */
export const MAGNITUDE = 1n << 64n

export function migrateDividends(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dividend_pots (
      asset_id           TEXT PRIMARY KEY,
      magnified_per_unit TEXT NOT NULL DEFAULT '0',
      total_units        TEXT NOT NULL DEFAULT '0',
      total_distributed  TEXT NOT NULL DEFAULT '0',
      total_claimed      TEXT NOT NULL DEFAULT '0',
      undistributed      TEXT NOT NULL DEFAULT '0',
      -- A pause stops money moving without freezing share accounting. Holdings
      -- must keep tracking through a pause, or unpausing would pay people for
      -- a period they did not hold through.
      paused             INTEGER NOT NULL DEFAULT 0,
      pause_reason       TEXT NOT NULL DEFAULT '',
      updated_at         INTEGER NOT NULL
    );

    -- One row per holder key per market. 'correction' is what makes changing a
    -- holding safe: it cancels the entitlement the new unit count would
    -- otherwise imply for distributions that happened before the change.
    CREATE TABLE IF NOT EXISTS dividend_shares (
      asset_id    TEXT NOT NULL,
      owner_pk    TEXT NOT NULL,
      units       TEXT NOT NULL DEFAULT '0',
      correction  TEXT NOT NULL DEFAULT '0',
      claimed     TEXT NOT NULL DEFAULT '0',
      PRIMARY KEY (asset_id, owner_pk)
    );

    CREATE TABLE IF NOT EXISTS dividend_payouts (
      id          TEXT PRIMARY KEY,
      asset_id    TEXT NOT NULL,
      owner_pk    TEXT NOT NULL,
      amount      TEXT NOT NULL,
      address     TEXT NOT NULL,
      txid        TEXT NOT NULL DEFAULT '',
      status      TEXT NOT NULL DEFAULT 'pending',
      reason      TEXT NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS payouts_owner ON dividend_payouts(owner_pk, created_at DESC);

    -- Claim nonces already used (red team M3). A claim op names no note, so
    -- without this one signature could be replayed until it expired. Rows are
    -- pruned once their op has expired, because an expired op is refused anyway.
    CREATE TABLE IF NOT EXISTS dividend_claim_nonces (
      owner_pk         TEXT NOT NULL,
      nonce            TEXT NOT NULL,
      asset_id         TEXT NOT NULL,
      not_after_height INTEGER NOT NULL,
      used_at          INTEGER NOT NULL,
      PRIMARY KEY (owner_pk, nonce)
    );
  `)
}

/**
 * The furthest ahead a claim may set its expiry. A day of blocks at the
 * two-minute target: long enough for a holder to sign and submit, short
 * enough that an intercepted claim op is not a standing authorisation.
 */
export const CLAIM_MAX_EXPIRY_BLOCKS = 720

export class DividendError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export class Dividends {
  constructor(db) {
    this.db = db
    migrateDividends(db)
  }

  pot(assetId) {
    const row = this.db.prepare('SELECT * FROM dividend_pots WHERE asset_id = ?').get(assetId)
    if (!row) {
      return {
        assetId,
        magnifiedPerUnit: 0n,
        totalUnits: 0n,
        totalDistributed: 0n,
        totalClaimed: 0n,
        undistributed: 0n,
      }
    }
    return {
      assetId,
      magnifiedPerUnit: BigInt(row.magnified_per_unit),
      totalUnits: BigInt(row.total_units),
      totalDistributed: BigInt(row.total_distributed),
      totalClaimed: BigInt(row.total_claimed),
      undistributed: BigInt(row.undistributed),
    }
  }

  #savePot(p) {
    this.db
      .prepare(
        `INSERT INTO dividend_pots (asset_id, magnified_per_unit, total_units, total_distributed,
           total_claimed, undistributed, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(asset_id) DO UPDATE SET
           magnified_per_unit = excluded.magnified_per_unit,
           total_units = excluded.total_units,
           total_distributed = excluded.total_distributed,
           total_claimed = excluded.total_claimed,
           undistributed = excluded.undistributed,
           updated_at = excluded.updated_at`,
      )
      .run(
        p.assetId,
        String(p.magnifiedPerUnit),
        String(p.totalUnits),
        String(p.totalDistributed),
        String(p.totalClaimed),
        String(p.undistributed),
        Date.now(),
      )
  }

  share(assetId, ownerPk) {
    const row = this.db
      .prepare('SELECT * FROM dividend_shares WHERE asset_id = ? AND owner_pk = ?')
      .get(assetId, ownerPk)
    return {
      units: BigInt(row?.units ?? 0),
      correction: BigInt(row?.correction ?? 0),
      claimed: BigInt(row?.claimed ?? 0),
    }
  }

  /**
   * Record that a holder's unit count changed.
   *
   * Called when a note is minted or spent. The correction is the whole trick:
   * without it, someone who buys after a distribution would appear entitled to
   * a share of it, and someone who sells would lose entitlement they had
   * already earned.
   */
  setUnits({ assetId, ownerPk, units }) {
    const next = BigInt(units)
    if (next < 0n) throw new DividendError(400, 'units cannot be negative')
    const pot = this.pot(assetId)
    const current = this.share(assetId, ownerPk)
    if (current.units === next) return

    // Cancel the entitlement the new unit count would imply for distributions
    // that happened BEFORE this change, and restore what the old count earned.
    const correction =
      current.correction +
      pot.magnifiedPerUnit * current.units -
      pot.magnifiedPerUnit * next

    pot.totalUnits = pot.totalUnits - current.units + next
    this.#savePot(pot)

    this.db
      .prepare(
        `INSERT INTO dividend_shares (asset_id, owner_pk, units, correction, claimed)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(asset_id, owner_pk) DO UPDATE SET
           units = excluded.units, correction = excluded.correction`,
      )
      .run(assetId, ownerPk, String(next), String(correction), String(current.claimed))
  }

  /**
   * Credit an amount to every current holder, proportionally.
   *
   * O(1) regardless of holder count. If nobody holds anything yet the amount is
   * parked in `undistributed` rather than dropped — money arriving before there
   * is anyone to receive it is still money.
   */
  distribute({ assetId, amountAtomic, heldAtomic = null }) {
    const amount = BigInt(amountAtomic)
    if (amount <= 0n) return { credited: 0n, parked: 0n }
    this.#assertNotPaused(assetId)
    // If the caller can tell us what the pot actually holds, check it before
    // creating more entitlement against it.
    if (heldAtomic !== null) this.assertSolvent(assetId, heldAtomic)
    const pot = this.pot(assetId)

    if (pot.totalUnits === 0n) {
      pot.undistributed += amount
      this.#savePot(pot)
      return { credited: 0n, parked: amount }
    }

    const toShare = amount + pot.undistributed

    // Obligation is measured as the difference in what the ACCUMULATED
    // per-unit implies, not as a per-distribution figure summed up.
    //
    // The distinction is not academic. A holder's entitlement is
    // floor(accumulated * units / MAGNITUDE), computed once from the running
    // total — and floor(a + b) can exceed floor(a) + floor(b). Crediting each
    // distribution separately therefore undercounts what holders can actually
    // claim, and the gap is real money: a conservation test caught this
    // creating 3 atomic units out of nothing across five distributions.
    const impliedBefore = (pot.magnifiedPerUnit * pot.totalUnits) / MAGNITUDE
    const implied = (perUnit) => ((pot.magnifiedPerUnit + perUnit) * pot.totalUnits) / MAGNITUDE - impliedBefore

    let perUnit = (toShare * MAGNITUDE) / pot.totalUnits
    // Flooring keeps this at or under budget, but the boundary case where the
    // accumulated total rolls over costs one more unit than the delta implies,
    // so step down until the obligation genuinely fits what we were handed.
    while (perUnit > 0n && implied(perUnit) > toShare) perUnit -= 1n
    const credited = implied(perUnit)

    pot.magnifiedPerUnit += perUnit
    pot.totalDistributed += credited
    // Whatever the flooring could not express stays parked for next time
    // rather than vanishing into rounding.
    pot.undistributed = toShare - credited
    this.#savePot(pot)
    return { credited, parked: pot.undistributed }
  }

  /** What this holder has accrued in total, claimed or not. */
  accumulated(assetId, ownerPk) {
    const pot = this.pot(assetId)
    const s = this.share(assetId, ownerPk)
    const magnified = pot.magnifiedPerUnit * s.units + s.correction
    return magnified <= 0n ? 0n : magnified / MAGNITUDE
  }

  /**
   * An upper bound on what `units` units can have accrued since the per-unit
   * accumulator stood at `perUnitSince`. Rounded up, so it never undercounts.
   */
  accrualBound({ assetId, perUnitSince, units }) {
    const delta = this.pot(assetId).magnifiedPerUnit - BigInt(perUnitSince)
    if (delta <= 0n || units <= 0n) return 0n
    return (delta * BigInt(units)) / MAGNITUDE + 1n
  }

  /** What they can take right now. */
  claimable(assetId, ownerPk) {
    const owed = this.accumulated(assetId, ownerPk) - this.share(assetId, ownerPk).claimed
    return owed > 0n ? owed : 0n
  }

  /**
   * An upper bound on everything owed across all holders of a market.
   *
   * Deliberately an upper bound: per-unit is floored on the way in and each
   * holder's entitlement is floored again on the way out, so the true sum is
   * always at most this. `reserve >= totalOwed` is therefore a SAFE test, and
   * it costs O(1) instead of iterating every holder.
   */
  totalOwed(assetId) {
    const pot = this.pot(assetId)
    return pot.totalDistributed - pot.totalClaimed + pot.undistributed
  }

  /**
   * Void every unclaimed entitlement on a market whose launch failed. Its
   * buyers are refunded what they sent, fee included, so the rewards share of
   * that fee is no longer held for holders. What was already claimed stays on
   * record; nothing further can be claimed and nothing further is owed.
   * Must run inside the caller's transaction.
   */
  voidAsset(assetId) {
    const pot = this.pot(assetId)
    const shares = this.db
      .prepare('SELECT owner_pk, claimed FROM dividend_shares WHERE asset_id = ?')
      .all(assetId)
    // With no units and a correction equal to what was claimed, each holder's
    // accrual is exactly their claimed total, so claimable is zero.
    const zero = this.db.prepare(
      "UPDATE dividend_shares SET units = '0', correction = ? WHERE asset_id = ? AND owner_pk = ?",
    )
    for (const s of shares) zero.run(String(BigInt(s.claimed) * MAGNITUDE), assetId, s.owner_pk)
    pot.magnifiedPerUnit = 0n
    pot.totalUnits = 0n
    pot.totalDistributed = pot.totalClaimed
    pot.undistributed = 0n
    this.#savePot(pot)
  }

  /**
   * Settle a claim. Records the payout as pending; the caller performs the
   * transfer and confirms it, so a failed send can never look like a paid one.
   */
  claim({ assetId, ownerPk, address, minAtomic = 0n, heldAtomic = null, maxAtomic = null }) {
    this.#assertNotPaused(assetId)
    if (heldAtomic !== null) this.assertSolvent(assetId, heldAtomic)
    const full = this.claimable(assetId, ownerPk)
    if (full <= 0n) throw new DividendError(409, 'there is nothing to claim')
    // A caller may hold part of the entitlement back (money not yet final on
    // chain). What is held back stays claimable later; nothing is forfeited.
    const amount = maxAtomic !== null && BigInt(maxAtomic) < full ? BigInt(maxAtomic) : full
    if (amount <= 0n) {
      throw new DividendError(409, 'everything claimable right now is still being held until it is final')
    }
    if (amount < BigInt(minAtomic)) {
      throw new DividendError(
        409,
        `claimable ${amount} is below the ${minAtomic} floor, which exists so a claim is never worth less than the network fee to send it`,
      )
    }
    if (!address) throw new DividendError(400, 'a claim must name where the Monero goes')

    const s = this.share(assetId, ownerPk)
    const pot = this.pot(assetId)
    pot.totalClaimed += amount
    this.#savePot(pot)
    this.db
      .prepare('UPDATE dividend_shares SET claimed = ? WHERE asset_id = ? AND owner_pk = ?')
      .run(String(s.claimed + amount), assetId, ownerPk)

    const id = crypto.randomBytes(12).toString('hex')
    this.db
      .prepare(
        `INSERT INTO dividend_payouts (id, asset_id, owner_pk, amount, address, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(id, assetId, ownerPk, String(amount), address, Date.now())
    return { id, amount, address }
  }

  settlePayout({ id, txid = '', status = 'paid', reason = '' }) {
    this.db
      .prepare('UPDATE dividend_payouts SET status = ?, txid = ?, reason = ? WHERE id = ?')
      .run(status, txid, reason, id)
  }

  /**
   * Reverse a claim whose payout could not be sent.
   *
   * Only a still-pending payout can be reversed. Without that check, calling
   * this twice would credit the holder twice — a retry loop around a failed
   * send would mint entitlement on every attempt.
   */
  unclaim(id) {
    const row = this.db.prepare('SELECT * FROM dividend_payouts WHERE id = ?').get(id)
    if (!row || row.status !== 'pending') return false
    const amount = BigInt(row.amount)
    const pot = this.pot(row.asset_id)
    pot.totalClaimed -= amount
    this.#savePot(pot)
    const s = this.share(row.asset_id, row.owner_pk)
    this.db
      .prepare('UPDATE dividend_shares SET claimed = ? WHERE asset_id = ? AND owner_pk = ?')
      .run(String(s.claimed - amount), row.asset_id, row.owner_pk)
    this.settlePayout({ id, status: 'reversed', reason: 'the payout could not be sent' })
    return true
  }

  /**
   * Admit a signed claim op exactly once, and only inside its expiry window.
   *
   * Call inside the same transaction as `claim`, so a claim that fails to
   * commit does not burn the nonce. Refuses, with 409:
   *   - no expiry (notAfterHeight 0): a claim must not be valid for ever
   *   - an expiry already passed
   *   - an expiry more than CLAIM_MAX_EXPIRY_BLOCKS ahead of `height`
   *   - a nonce this key has already used
   */
  admitClaim({ assetId, ownerPk, nonce, notAfterHeight, height }) {
    const expiry = BigInt(notAfterHeight ?? 0)
    const now = BigInt(height)
    if (expiry <= 0n) throw new DividendError(409, 'a claim must carry an expiry height')
    if (now > expiry) {
      throw new DividendError(409, `this claim expired at height ${expiry}; the chain is at ${now}`)
    }
    if (expiry - now > BigInt(CLAIM_MAX_EXPIRY_BLOCKS)) {
      throw new DividendError(
        409,
        `a claim may expire at most ${CLAIM_MAX_EXPIRY_BLOCKS} blocks ahead; this one expires at ${expiry}, ${expiry - now} ahead of ${now}`,
      )
    }
    if (typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce)) {
      throw new DividendError(400, 'a claim nonce must be 32 bytes')
    }
    this.db.prepare('DELETE FROM dividend_claim_nonces WHERE not_after_height < ?').run(Number(now))
    const used = this.db
      .prepare('SELECT 1 FROM dividend_claim_nonces WHERE owner_pk = ? AND nonce = ?')
      .get(ownerPk, nonce)
    if (used) throw new DividendError(409, 'this claim has already been submitted; sign a new one')
    this.db
      .prepare(
        `INSERT INTO dividend_claim_nonces (owner_pk, nonce, asset_id, not_after_height, used_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(ownerPk, nonce, assetId, Number(expiry), Date.now())
  }

  /**
   * Make a claim nonce usable again. Only for a claim the wallet refused
   * before sending (money provably never left), so the holder can resubmit
   * the same signed op. Never call it after an ambiguous send.
   */
  releaseClaimNonce({ ownerPk, nonce }) {
    return (
      this.db
        .prepare('DELETE FROM dividend_claim_nonces WHERE owner_pk = ? AND nonce = ?')
        .run(ownerPk, nonce).changes > 0
    )
  }

  // ---------------------------------------------------------------- safety
  //
  // The three below are ported from BescDividendDistributor.t.sol, whose test
  // names read as a list of things that went wrong in production:
  // SolvencyAssertionFiresOnDistributeAfterSeizure,
  // RescueCannotTakeASingleWeiOfHolderEntitlement, PauseThenDrainIsImpossible.
  // None of them were in my original design.

  /**
   * Refuse to operate if the pot does not actually hold what it owes.
   *
   * `totalOwed` is an upper bound, so `held >= owed` is a conservative test:
   * passing it guarantees every holder can be paid. Checked on distribute and
   * on claim, because the money can go missing between the two.
   */
  assertSolvent(assetId, heldAtomic) {
    const owed = this.totalOwed(assetId)
    const held = BigInt(heldAtomic)
    if (held < owed) {
      throw new DividendError(
        500,
        `the holder-rewards pot for ${assetId} holds ${held} but owes ${owed}. Refusing to operate on an insolvent pot.`,
      )
    }
    return { held, owed, surplus: held - owed }
  }

  /**
   * How much of the held balance the operator may take.
   *
   * Only the surplus above what holders are owed. The EVM version fuzzes this
   * invariant precisely because "take the leftover" is where an operator
   * accidentally takes somebody's dividend — and the mistake is invisible
   * until the last holder tries to claim.
   */
  rescuableSurplus(assetId, heldAtomic) {
    const held = BigInt(heldAtomic)
    const owed = this.totalOwed(assetId)
    return held > owed ? held - owed : 0n
  }

  /** Pause a pot. Distribution and claiming stop; share accounting does not. */
  setPaused(assetId, paused, reason = '') {
    this.db
      .prepare(
        `INSERT INTO dividend_pots (asset_id, paused, pause_reason, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(asset_id) DO UPDATE SET paused = excluded.paused,
           pause_reason = excluded.pause_reason, updated_at = excluded.updated_at`,
      )
      .run(assetId, paused ? 1 : 0, reason, Date.now())
  }

  isPaused(assetId) {
    const row = this.db.prepare('SELECT paused FROM dividend_pots WHERE asset_id = ?').get(assetId)
    return row?.paused === 1
  }

  #assertNotPaused(assetId) {
    if (this.isPaused(assetId)) {
      const row = this.db
        .prepare('SELECT pause_reason FROM dividend_pots WHERE asset_id = ?')
        .get(assetId)
      throw new DividendError(
        503,
        `holder rewards for this market are paused${row?.pause_reason ? `: ${row.pause_reason}` : ''}`,
      )
    }
  }

  summary(assetId) {
    const pot = this.pot(assetId)
    return {
      assetId,
      totalUnits: pot.totalUnits,
      distributedAtomic: pot.totalDistributed,
      claimedAtomic: pot.totalClaimed,
      undistributedAtomic: pot.undistributed,
      owedAtomic: this.totalOwed(assetId),
      note: 'Holder rewards accrue per unit held, from the holders as they stood before each trade, and are claimed, not pushed. A pushed payout costs a Monero network fee per holder, which destroys value for small holders.',
    }
  }
}
