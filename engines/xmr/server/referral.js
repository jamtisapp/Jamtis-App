// XMR referral payouts.
//
// A key may name, once and for ever, the key that referred it: a
// REFERRAL_BIND op signed by the REFERRED key (shared/ops-codec.js). From then
// on every trade that key signs pays its referrer a share of the platform fee
// that trade was actually charged, and a market it launches pays its referrer
// a share of the create fee it actually paid. Both shares are taken from the
// platform's own cut: what the trader pays is identical with or without a
// referrer, only who keeps the platform's part changes.
//
// Identity. The book has no accounts; it has keys. A trade is attributed to
// the key that signed it: an order's buyerPk, an exit's or LP withdrawal's
// ownerPk, an LP deposit's ownerPk, a launch's identity.creator.pubkey. A
// binding covers exactly one key. A wallet that uses a fresh key per order
// must bind each key it generates (the web wallet does this automatically
// while a referral code is set), and a key that was never bound earns its
// referrer nothing.
//
// Set at first use. A binding is accepted only before the key's first trade
// (any order, note, exit, liquidity position or launch under it), so a
// trader cannot shop for a referrer after the fact, and a stranger who
// learns a key cannot bind it: only its own signature can. The bindings table
// is append-only: triggers refuse every UPDATE and DELETE, so a binding can
// never be overwritten, by the book or by a tool that forgets the rule.
//
// Money. From the moment a share is credited it is a liability, like a
// creator balance: counted in liabilitiesAtomic(), per-market solvency, the
// reserve proof's liability figure and the recovery manifest. Inflows carry
// the chain height they arrived at, so a claim holds back what came from
// deposits that are not yet final, and an escrow launch's trade inflows are
// held until it succeeds and voided if it fails (its buyers are refunded the
// fee). A claim is paid across markets, and each claim records which
// markets' balances it drew from, so the balance owed per market stays exact.

import crypto from 'node:crypto'
import { BPS } from './config.js'
import { assertAcyclicBinding } from './referral-v2.js'

export class ReferralError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function migrateReferrals(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS referral_bindings (
      referred_pk      TEXT PRIMARY KEY,
      referrer_pk      TEXT NOT NULL,
      nonce            TEXT NOT NULL,
      not_after_height INTEGER NOT NULL,
      height           INTEGER NOT NULL,
      op_digest        TEXT NOT NULL UNIQUE,
      op_hex           TEXT NOT NULL,
      created_at       INTEGER NOT NULL,
      CHECK (referred_pk != referrer_pk)
    );
    CREATE INDEX IF NOT EXISTS referral_bindings_referrer ON referral_bindings(referrer_pk);
    CREATE TRIGGER IF NOT EXISTS referral_bindings_no_update BEFORE UPDATE ON referral_bindings
      BEGIN SELECT RAISE(ABORT, 'referral bindings are permanent: append-only'); END;
    CREATE TRIGGER IF NOT EXISTS referral_bindings_no_delete BEFORE DELETE ON referral_bindings
      BEGIN SELECT RAISE(ABORT, 'referral bindings are permanent: append-only'); END;

    CREATE TABLE IF NOT EXISTS referral_inflows (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      referrer_pk    TEXT NOT NULL,
      referred_pk    TEXT NOT NULL,
      asset_id       TEXT NOT NULL,
      kind           TEXT NOT NULL CHECK (kind IN ('trade', 'create')),
      source         TEXT NOT NULL DEFAULT '',
      height         INTEGER NOT NULL,
      volume_atomic  TEXT NOT NULL,
      fee_atomic     TEXT NOT NULL,
      share_bps      TEXT NOT NULL,
      amount_atomic  TEXT NOT NULL,
      voided         INTEGER NOT NULL DEFAULT 0,
      created_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS referral_inflows_referrer ON referral_inflows(referrer_pk, asset_id);
    CREATE INDEX IF NOT EXISTS referral_inflows_asset ON referral_inflows(asset_id);

    CREATE TABLE IF NOT EXISTS referral_payouts (
      id          TEXT PRIMARY KEY,
      referrer_pk TEXT NOT NULL,
      amount      TEXT NOT NULL,
      address     TEXT NOT NULL,
      txid        TEXT NOT NULL DEFAULT '',
      status      TEXT NOT NULL DEFAULT 'pending',
      reason      TEXT NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS referral_payouts_referrer ON referral_payouts(referrer_pk, created_at DESC);

    CREATE TABLE IF NOT EXISTS referral_payout_parts (
      payout_id TEXT NOT NULL,
      asset_id  TEXT NOT NULL,
      amount    TEXT NOT NULL,
      PRIMARY KEY (payout_id, asset_id)
    );
    CREATE INDEX IF NOT EXISTS referral_payout_parts_asset ON referral_payout_parts(asset_id);
  `)
  if (!db.prepare('PRAGMA table_info(referral_inflows)').all().some(c => c.name === 'tier')) {
    db.exec('ALTER TABLE referral_inflows ADD COLUMN tier INTEGER NOT NULL DEFAULT 1 CHECK (tier BETWEEN 1 AND 3)')
  }
  if (!db.prepare('PRAGMA table_info(referral_inflows)').all().some(c => c.name === 'revenue_id')) {
    db.exec('ALTER TABLE referral_inflows ADD COLUMN revenue_id INTEGER')
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS referral_inflows_revenue_tier ON referral_inflows(revenue_id, tier) WHERE revenue_id IS NOT NULL')
}

/** Sum TEXT amounts in BigInt; SQL SUM goes through a float above 2^53. */
const sum = (rows, key) => rows.reduce((total, r) => total + BigInt(r[key] || '0'), 0n)

/** A share of a fee, floored. What the floor drops stays with the platform. */
export const referralShare = (feeAtomic, bps) => {
  const fee = BigInt(feeAtomic ?? 0n)
  const share = BigInt(bps ?? 0n)
  if (fee <= 0n || share <= 0n) return 0n
  return (fee * (share > BPS ? BPS : share)) / BPS
}

/** The referral share of the platform fee a market locked at its creation. */
export const referralBpsFor = (market) => (market?.referralBps === null || market?.referralBps === undefined ? 0n : BigInt(market.referralBps))

/** The referral share of the create fee a market locked at its creation. */
export const referralCreateBpsFor = (market) =>
  market?.referralCreateBps === null || market?.referralCreateBps === undefined ? 0n : BigInt(market.referralCreateBps)

const HEX64 = /^[0-9a-f]{64}$/

export class Referrals {
  constructor(db) {
    this.db = db
    migrateReferrals(db)
  }

  /** The referrer a key bound to, or null. */
  referrerOf(referredPk) {
    if (!referredPk) return null
    return this.db.prepare('SELECT referrer_pk FROM referral_bindings WHERE referred_pk = ?').get(String(referredPk))?.referrer_pk ?? null
  }

  binding(referredPk) {
    const r = this.db.prepare('SELECT * FROM referral_bindings WHERE referred_pk = ?').get(String(referredPk))
    return r
      ? { referredPk: r.referred_pk, referrerPk: r.referrer_pk, height: r.height, at: r.created_at, op: r.op_hex }
      : null
  }

  /**
   * Record a binding. Synchronous: the caller runs it inside a transaction
   * together with its "has this key traded" check, so nothing can slip a
   * first trade in between. `hasTraded` is that check's answer.
   */
  bind({ referredPk, referrerPk, nonce, notAfterHeight, height, digest, opHex, hasTraded }) {
    if (!HEX64.test(referredPk) || !HEX64.test(referrerPk)) throw new ReferralError(400, 'a referral binding names two 32-byte keys')
    if (referredPk === referrerPk) throw new ReferralError(400, 'a key cannot refer itself')
    if (/^0+$/.test(referrerPk)) throw new ReferralError(400, 'the referrer key is empty')
    const existing = this.referrerOf(referredPk)
    if (existing) {
      throw new ReferralError(
        409,
        existing === referrerPk
          ? 'this key is already bound to that referrer'
          : 'this key is already bound to another referrer; a referral binding is permanent and can never be changed',
      )
    }
    if (hasTraded) {
      throw new ReferralError(
        409,
        'this key has already traded on this book; a referral can only be bound before a key is first used, so it cannot be chosen after the fact',
      )
    }
    // Permanent links must form a forest. Check the full ancestry, including
    // ancestors beyond the three paid levels, before writing this edge.
    try {
      assertAcyclicBinding((key) => this.referrerOf(key), referredPk, referrerPk)
    } catch (err) {
      throw new ReferralError(400, err.message)
    }
    this.db
      .prepare(
        `INSERT INTO referral_bindings (referred_pk, referrer_pk, nonce, not_after_height, height, op_digest, op_hex, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(referredPk, referrerPk, nonce, Number(notAfterHeight), Number(height), digest, opHex, Date.now())
    return { referredPk, referrerPk, height }
  }

  /** Record a referrer's share. Call inside the trade's transaction. */
  credit({ referrerPk, referredPk, assetId, kind = 'trade', source = '', height = 0, volumeAtomic = 0n, feeAtomic, shareBps, amountAtomic, tier = 1, revenueId = null }) {
    const amount = BigInt(amountAtomic)
    if (!Number.isInteger(tier) || tier < 1 || tier > 3) throw new ReferralError(400, 'referral tier must be 1, 2 or 3')
    if (tier > 1 && revenueId === null) throw new ReferralError(400, 'upper-tier credits must name their platform fee event')
    if (amount <= 0n) return 0n
    this.db
      .prepare(
        `INSERT INTO referral_inflows (referrer_pk, referred_pk, asset_id, kind, source, height, volume_atomic, fee_atomic,
           share_bps, amount_atomic, created_at, tier, revenue_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        referrerPk,
        referredPk,
        assetId,
        kind,
        String(source),
        Number(height ?? 0),
        String(BigInt(volumeAtomic ?? 0n)),
        String(BigInt(feeAtomic)),
        String(BigInt(shareBps)),
        String(amount),
        Date.now(),
        tier,
        revenueId,
      )
    return amount
  }

  // ---------------------------------------------------------- balances

  /** Per market: what this referrer earned there (not voided) less what claims drew from there. */
  owedByAsset(referrerPk) {
    const out = new Map()
    for (const r of this.db
      .prepare('SELECT asset_id, amount_atomic FROM referral_inflows WHERE referrer_pk = ? AND voided = 0')
      .all(referrerPk)) {
      out.set(r.asset_id, (out.get(r.asset_id) ?? 0n) + BigInt(r.amount_atomic))
    }
    for (const r of this.db
      .prepare(
        `SELECT p.asset_id, p.amount FROM referral_payout_parts p JOIN referral_payouts o ON o.id = p.payout_id
         WHERE o.referrer_pk = ? AND o.status != 'reversed'`,
      )
      .all(referrerPk)) {
      out.set(r.asset_id, (out.get(r.asset_id) ?? 0n) - BigInt(r.amount))
    }
    for (const [k, v] of out) if (v <= 0n) out.delete(k)
    return out
  }

  earnedAtomic(referrerPk) {
    return sum(
      this.db.prepare('SELECT amount_atomic FROM referral_inflows WHERE referrer_pk = ? AND voided = 0').all(referrerPk),
      'amount_atomic',
    )
  }

  claimedAtomic(referrerPk) {
    return sum(
      this.db.prepare("SELECT amount FROM referral_payouts WHERE referrer_pk = ? AND status != 'reversed'").all(referrerPk),
      'amount',
    )
  }

  owedAtomic(referrerPk) {
    const owed = this.earnedAtomic(referrerPk) - this.claimedAtomic(referrerPk)
    return owed > 0n ? owed : 0n
  }

  /** What every referrer is owed out of one market: earned there less claimed from there. */
  owedForAsset(assetId) {
    const earned = sum(
      this.db.prepare('SELECT amount_atomic FROM referral_inflows WHERE asset_id = ? AND voided = 0').all(assetId),
      'amount_atomic',
    )
    const drawn = sum(
      this.db
        .prepare(
          `SELECT p.amount FROM referral_payout_parts p JOIN referral_payouts o ON o.id = p.payout_id
           WHERE p.asset_id = ? AND o.status != 'reversed'`,
        )
        .all(assetId),
      'amount',
    )
    return earned > drawn ? earned - drawn : 0n
  }

  /** Every referrer's unclaimed balance, book-wide. */
  totalOwedAtomic() {
    let total = 0n
    for (const r of this.db.prepare('SELECT DISTINCT referrer_pk FROM referral_inflows').all()) total += this.owedAtomic(r.referrer_pk)
    return total
  }

  /** Every referrer with a balance, for the recovery manifest. Sorted by key. */
  owedRows() {
    return this.db
      .prepare('SELECT DISTINCT referrer_pk FROM referral_inflows ORDER BY referrer_pk')
      .all()
      .map((r) => ({ referrerPk: r.referrer_pk, owedAtomic: this.owedAtomic(r.referrer_pk), payoutAddress: this.lastAddress(r.referrer_pk) }))
      .filter((r) => r.owedAtomic > 0n)
  }

  /**
   * Per market, what may not be paid yet: inflows above `finalHeight` (their
   * deposits are not final), and every trade inflow of a market in `blocked`
   * (an undecided escrow, a frozen market). Capped at what is owed there.
   */
  heldByAsset(referrerPk, finalHeight, blocked = new Set()) {
    const owed = this.owedByAsset(referrerPk)
    const held = new Map()
    // A claim's fee can be reversed on a proven preflight refusal. Never let
    // its ancestors withdraw that allocation until the source payout is sent.
    const pendingWithdrawals = new Set(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'withdrawal_charges'").get()
      ? this.db.prepare(`SELECT w.revenue_id FROM withdrawal_charges w
          LEFT JOIN payout_intents p ON p.kind = w.kind AND p.ref = w.ref
          WHERE w.voided = 0 AND (p.status IS NULL OR p.status != 'sent')`).all().map(r => r.revenue_id) : [])
    for (const r of this.db
      .prepare('SELECT asset_id, kind, height, amount_atomic, revenue_id FROM referral_inflows WHERE referrer_pk = ? AND voided = 0')
      .all(referrerPk)) {
      if (!owed.has(r.asset_id)) continue
      const hold = blocked.has(r.asset_id) || r.height > Number(finalHeight) || pendingWithdrawals.has(r.revenue_id)
      if (hold) held.set(r.asset_id, (held.get(r.asset_id) ?? 0n) + BigInt(r.amount_atomic))
    }
    for (const [asset, h] of held) {
      const o = owed.get(asset) ?? 0n
      held.set(asset, h > o ? o : h)
    }
    return { owed, held }
  }

  /**
   * Debit a claim: everything releasable across markets, or nothing. Call
   * inside the same transaction as the nonce and the outbox intent.
   */
  claim({ referrerPk, address, minAtomic = 0n, owedByAsset, heldByAsset, coverAtomic = null }) {
    if (!address) throw new ReferralError(400, 'a claim must name where the Monero goes')
    let owed = 0n
    let held = 0n
    const parts = []
    for (const [asset, o] of [...owedByAsset].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const h = heldByAsset.get(asset) ?? 0n
      owed += o
      held += h
      if (o - h > 0n) parts.push([asset, o - h])
    }
    if (owed <= 0n) throw new ReferralError(409, 'there are no referral earnings to claim')
    const amount = owed - held
    if (amount <= 0n) {
      throw new ReferralError(409, 'everything earned so far is still being held until the deposits behind it are final')
    }
    if (amount < BigInt(minAtomic)) {
      throw new ReferralError(
        409,
        `claimable ${amount} is below the ${minAtomic} floor, which exists so a claim is never worth less than the network fee to send it` +
          (held > 0n ? ` (${held} more is held until the deposits behind it are final)` : ''),
      )
    }
    if (coverAtomic !== null && BigInt(coverAtomic) < owed) {
      throw new ReferralError(
        503,
        `the book does not currently hold enough to cover this referral balance (${coverAtomic} against ${owed}); no claim is paid from an unbacked balance`,
      )
    }
    const id = crypto.randomBytes(12).toString('hex')
    this.db
      .prepare(
        `INSERT INTO referral_payouts (id, referrer_pk, amount, address, status, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
      )
      .run(id, referrerPk, String(amount), address, Date.now())
    const part = this.db.prepare('INSERT INTO referral_payout_parts (payout_id, asset_id, amount) VALUES (?, ?, ?)')
    for (const [asset, a] of parts) part.run(id, asset, String(a))
    return { id, amount, address, heldBackAtomic: held }
  }

  markPaid(id, txid) {
    return this.db
      .prepare("UPDATE referral_payouts SET status = 'paid', txid = ?, reason = '' WHERE id = ? AND status = 'pending'")
      .run(txid ?? '', id).changes
  }

  /** Give a claim back. Only for a payout provably never sent, and only once. */
  reverse(id, reason) {
    return (
      this.db
        .prepare("UPDATE referral_payouts SET status = 'reversed', reason = ? WHERE id = ? AND status = 'pending'")
        .run(String(reason ?? ''), id).changes > 0
    )
  }

  note(id, reason) {
    this.db.prepare("UPDATE referral_payouts SET reason = ? WHERE id = ? AND status = 'pending'").run(String(reason), id)
  }

  /** A failed escrow launch refunds its buyers the fee, so the trade shares from it are void. */
  voidAsset(assetId) {
    return this.db
      .prepare("UPDATE referral_inflows SET voided = 1 WHERE asset_id = ? AND kind = 'trade' AND voided = 0")
      .run(assetId).changes
  }

  payouts(referrerPk, limit = 20) {
    return this.db
      .prepare('SELECT * FROM referral_payouts WHERE referrer_pk = ? ORDER BY created_at DESC LIMIT ?')
      .all(referrerPk, limit)
      .map((r) => ({
        id: r.id,
        amountAtomic: BigInt(r.amount),
        address: r.address,
        txid: r.txid,
        status: r.status,
        reason: r.reason,
        at: r.created_at,
      }))
  }

  lastAddress(referrerPk) {
    return (
      this.db
        .prepare(
          "SELECT address FROM referral_payouts WHERE referrer_pk = ? AND status != 'reversed' ORDER BY created_at DESC LIMIT 1",
        )
        .get(referrerPk)?.address ?? ''
    )
  }

  referredCount(referrerPk) {
    return this.db.prepare('SELECT COUNT(*) AS n FROM referral_bindings WHERE referrer_pk = ?').get(referrerPk).n
  }

  /** Counts and past earnings only: never publishes the downline's keys. */
  tierStats(referrerPk) {
    let frontier = [referrerPk]
    const seen = new Set(frontier)
    const tiers = []
    for (let tier = 1; tier <= 3; tier++) {
      const next = []
      for (const parent of frontier) {
        for (const row of this.db.prepare('SELECT referred_pk FROM referral_bindings WHERE referrer_pk = ?').all(parent)) {
          if (!seen.has(row.referred_pk)) { seen.add(row.referred_pk); next.push(row.referred_pk) }
        }
      }
      const earnedAtomic = sum(this.db.prepare('SELECT amount_atomic FROM referral_inflows WHERE referrer_pk = ? AND tier = ? AND kind = ? AND voided = 0').all(referrerPk, tier, 'trade'), 'amount_atomic')
      tiers.push({ tier, accounts: next.length, earnedAtomic })
      frontier = next
    }
    return tiers
  }

  /** Volume and fees of referred trades, not voided. */
  stats(referrerPk) {
    const rows = this.db
      .prepare('SELECT kind, volume_atomic, fee_atomic, amount_atomic FROM referral_inflows WHERE referrer_pk = ? AND voided = 0')
      .all(referrerPk)
    const trades = rows.filter((r) => r.kind === 'trade')
    const creates = rows.filter((r) => r.kind === 'create')
    return {
      referredTrades: trades.length,
      referredVolumeAtomic: sum(trades, 'volume_atomic'),
      referredPlatformFeesAtomic: sum(trades, 'fee_atomic'),
      tradeEarnedAtomic: sum(trades, 'amount_atomic'),
      referredLaunches: creates.length,
      referredCreateFeesAtomic: sum(creates, 'fee_atomic'),
      createEarnedAtomic: sum(creates, 'amount_atomic'),
    }
  }
}
