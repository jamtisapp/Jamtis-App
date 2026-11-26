// Creator fee balances.
//
// A creator may add up to 4% on top of the platform fee (config.js,
// MAX_CREATOR_BPS; 5% for markets launched before 2026-10-29, which keep it). The 'rewards' split of that fee goes to holder dividends;
// every other split ('creator', 'dev', 'buyback', ...) accrues here, to one
// balance per market, claimable by the key the market published as
// identity.creator.pubkey. The split names are kept for display only: the
// book has no way to pay a 'buyback' that is not the creator's own decision,
// so it pays the creator and says so.
//
// From the moment it is collected this money is a liability, the same as a
// dividend: counted in liabilitiesAtomic(), in per-market solvency, and in
// the recovery manifest.
//
// Inflows are recorded with the chain height they arrived at, so a claim can
// hold back money whose source deposit is not yet final (the same reorg hold
// as a dividend claim). An escrow launch's inflows are not claimable until it
// succeeds, and are voided if it fails, because a failed launch refunds every
// buyer the full amount they sent, fee included.

import crypto from 'node:crypto'

export class CreatorError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function migrateCreatorFees(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS creator_inflows (
      asset_id      TEXT NOT NULL,
      height        INTEGER NOT NULL,
      amount_atomic TEXT NOT NULL,
      source        TEXT NOT NULL DEFAULT '',
      voided        INTEGER NOT NULL DEFAULT 0,
      created_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS creator_inflows_asset ON creator_inflows(asset_id, height);

    CREATE TABLE IF NOT EXISTS creator_payouts (
      id          TEXT PRIMARY KEY,
      asset_id    TEXT NOT NULL,
      creator_pk  TEXT NOT NULL,
      amount      TEXT NOT NULL,
      address     TEXT NOT NULL,
      txid        TEXT NOT NULL DEFAULT '',
      status      TEXT NOT NULL DEFAULT 'pending',
      reason      TEXT NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS creator_payouts_asset ON creator_payouts(asset_id, created_at DESC);
  `)
}

/** Sum TEXT amounts in BigInt; SQL SUM goes through a float above 2^53. */
const sum = (rows, key) => rows.reduce((total, r) => total + BigInt(r[key] || '0'), 0n)

export class CreatorFees {
  constructor(db) {
    this.db = db
    // The clock an inflow is stamped with. Which creator key an inflow belongs
    // to after a role handover is decided by this stamp (creator-transfer.js),
    // so tests drive it; the handover clock reads the same function.
    this.now = () => Date.now()
    migrateCreatorFees(db)
  }

  /** Record creator money collected at `height`. Call inside the fill's transaction. */
  credit({ assetId, height, amountAtomic, source = '' }) {
    const amount = BigInt(amountAtomic)
    if (amount <= 0n) return 0n
    this.db
      .prepare(
        `INSERT INTO creator_inflows (asset_id, height, amount_atomic, source, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(assetId, Number(height ?? 0), String(amount), String(source), this.now())
    return amount
  }

  /**
   * Inflows credited inside the given windows ([from, to) in ms, `to` null
   * for open-ended), less voided ones. With `finalHeight`, only those whose
   * deposits are not final yet. This is how a balance is split between the
   * keys that have held the creator role (creator-transfer.js epochs).
   */
  earnedInAtomic(assetId, windows, finalHeight = null) {
    let total = 0n
    for (const w of windows) {
      const rows = this.db
        .prepare(
          `SELECT amount_atomic FROM creator_inflows
           WHERE asset_id = ? AND voided = 0 AND created_at >= ? AND created_at < ?
             AND (? IS NULL OR height > ?)`,
        )
        .all(assetId, Number(w.from), w.to === null ? Number.MAX_SAFE_INTEGER : Number(w.to), finalHeight, finalHeight)
      total += sum(rows, 'amount_atomic')
    }
    return total
  }

  /** Claimed so far by one key: paid, or pending delivery. */
  claimedByAtomic(assetId, creatorPk) {
    return sum(
      this.db
        .prepare("SELECT amount FROM creator_payouts WHERE asset_id = ? AND creator_pk = ? AND status != 'reversed'")
        .all(assetId, creatorPk),
      'amount',
    )
  }

  /**
   * What each key that has held the creator role is owed, from the role's
   * epochs ([{ pk, from, to }], creator-transfer.js). Summed over keys this
   * equals owedAtomic(assetId): every inflow falls in exactly one epoch and a
   * key can only ever claim what its own epochs earned.
   */
  entitlements(assetId, epochs) {
    const byPk = new Map()
    for (const e of epochs) {
      if (!byPk.has(e.pk)) byPk.set(e.pk, [])
      byPk.get(e.pk).push(e)
    }
    return [...byPk].map(([pk, windows]) => {
      const earned = this.earnedInAtomic(assetId, windows)
      const claimed = this.claimedByAtomic(assetId, pk)
      return { pk, windows, earnedAtomic: earned, claimedAtomic: claimed, owedAtomic: earned > claimed ? earned - claimed : 0n }
    })
  }

  /** Everything ever collected for this market's creator, less voided inflows. */
  earnedAtomic(assetId) {
    return sum(
      this.db.prepare('SELECT amount_atomic FROM creator_inflows WHERE asset_id = ? AND voided = 0').all(assetId),
      'amount_atomic',
    )
  }

  /** Claimed so far: paid, or pending delivery. A reversed claim is not counted. */
  claimedAtomic(assetId) {
    return sum(
      this.db.prepare("SELECT amount FROM creator_payouts WHERE asset_id = ? AND status != 'reversed'").all(assetId),
      'amount',
    )
  }

  /** The unclaimed balance: a liability until it is claimed. */
  owedAtomic(assetId) {
    const owed = this.earnedAtomic(assetId) - this.claimedAtomic(assetId)
    return owed > 0n ? owed : 0n
  }

  /** Unclaimed creator balances across every market. */
  totalOwedAtomic() {
    let total = 0n
    for (const r of this.db.prepare('SELECT DISTINCT asset_id FROM creator_inflows').all()) {
      total += this.owedAtomic(r.asset_id)
    }
    return total
  }

  /** Inflows that arrived above `finalHeight`, so their deposits are not final yet. */
  unfinalAtomic(assetId, finalHeight) {
    return sum(
      this.db
        .prepare('SELECT amount_atomic FROM creator_inflows WHERE asset_id = ? AND voided = 0 AND height > ?')
        .all(assetId, Number(finalHeight)),
      'amount_atomic',
    )
  }

  /**
   * Debit a claim. Synchronous: call inside the same transaction as the
   * outbox intent and the nonce, so none of the three can exist without the
   * others. Pays everything releasable, or refuses.
   */
  claim({ assetId, creatorPk, address, minAtomic = 0n, heldBackAtomic = 0n, coverAtomic = null, owedAtomic = null }) {
    if (!address) throw new CreatorError(400, 'a claim must name where the Monero goes')
    // `owedAtomic` is this key's share when the role has changed hands
    // (entitlements); without it, the market's whole balance.
    const owed = owedAtomic === null ? this.owedAtomic(assetId) : BigInt(owedAtomic)
    if (owed <= 0n) throw new CreatorError(409, 'there are no creator earnings to claim')
    const held = BigInt(heldBackAtomic) > owed ? owed : BigInt(heldBackAtomic)
    const amount = owed - held
    if (amount <= 0n) {
      throw new CreatorError(409, 'everything earned so far is still being held until the deposits behind it are final')
    }
    if (amount < BigInt(minAtomic)) {
      throw new CreatorError(
        409,
        `claimable ${amount} is below the ${minAtomic} floor, which exists so a claim is never worth less than the network fee to send it` +
          (held > 0n ? ` (${held} more is held until the deposits behind it are final)` : ''),
      )
    }
    if (coverAtomic !== null && BigInt(coverAtomic) < owed) {
      throw new CreatorError(
        503,
        `the book does not currently hold enough to cover this creator balance (${coverAtomic} against ${owed}); no claim is paid from an unbacked balance`,
      )
    }
    const id = crypto.randomBytes(12).toString('hex')
    this.db
      .prepare(
        `INSERT INTO creator_payouts (id, asset_id, creator_pk, amount, address, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(id, assetId, creatorPk, String(amount), address, Date.now())
    return { id, amount, address, heldBackAtomic: held }
  }

  markPaid(id, txid) {
    return this.db
      .prepare("UPDATE creator_payouts SET status = 'paid', txid = ?, reason = '' WHERE id = ? AND status = 'pending'")
      .run(txid ?? '', id).changes
  }

  /** Give a claim back. Only for a payout provably never sent, and only once. */
  reverse(id, reason) {
    return (
      this.db
        .prepare("UPDATE creator_payouts SET status = 'reversed', reason = ? WHERE id = ? AND status = 'pending'")
        .run(String(reason ?? ''), id).changes > 0
    )
  }

  note(id, reason) {
    this.db.prepare("UPDATE creator_payouts SET reason = ? WHERE id = ? AND status = 'pending'").run(String(reason), id)
  }

  /** A failed escrow launch refunds buyers in full, fee included. */
  voidAsset(assetId) {
    return this.db.prepare('UPDATE creator_inflows SET voided = 1 WHERE asset_id = ? AND voided = 0').run(assetId).changes
  }

  payouts(assetId, limit = 20) {
    return this.db
      .prepare('SELECT * FROM creator_payouts WHERE asset_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(assetId, limit)
      .map((r) => ({
        id: r.id,
        creatorPk: r.creator_pk,
        amountAtomic: BigInt(r.amount),
        address: r.address,
        txid: r.txid,
        status: r.status,
        reason: r.reason,
        at: r.created_at,
      }))
  }

  /** Where the creator last asked to be paid, for the recovery manifest. */
  lastAddress(assetId, creatorPk = null) {
    return (
      this.db
        .prepare(
          `SELECT address FROM creator_payouts WHERE asset_id = ? AND (? IS NULL OR creator_pk = ?) AND status != 'reversed'
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(assetId, creatorPk, creatorPk)?.address ?? ''
    )
  }
}
