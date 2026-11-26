// The rewards layer. Works with every launch mode, because it only ever
// reacts to fills and never touches pricing.
//
// One rule governs the whole design:
//
//   A reward is either a FEE DISCOUNT, which costs us revenue we already
//   earned, or it is COSMETIC. Nothing here is redeemable for Monero.
//
// That is not timidity, it is solvency. The moment points can be cashed out,
// every point issued is a debt against a reserve that backs somebody else's
// tokens, and `/api/solvency` would have to carry it. There is deliberately no
// redeem path in this file for that debt to enter through.
//
// Fee discounts are safe because the fee is ours: waiving part of it reduces
// income, and income reaching zero is a bad quarter, not an insolvent book.

import crypto from 'node:crypto'
import { BPS, FEES } from './config.js'
import { ReferralAliases } from './referral-aliases.js'

/** Points per 0.001 XMR spent. Integer maths, no floats near the ledger. */
export const POINTS_PER_MILLI_XMR = 10n
const MILLI_XMR = 1_000_000_000n

/** Consecutive-day buying streaks, capped so it stays a nudge, not a job. */
export const STREAK_BONUS_BPS = 500n // +5% per day of streak
export const STREAK_CAP_DAYS = 7

/** A referrer earns this share of what they refer, minted fresh, not taken. */
export const REFERRAL_BPS = 1_000n // 10%

/**
 * Tiers are cosmetic, except for the fee discount.
 *
 * The discount is a PERCENTAGE OF THE FEE, not an absolute basis-point figure.
 * That distinction is not stylistic: discounts were originally absolute, and
 * when the platform fee was cut from 3% to 1% the veteran tier's 100 bps became
 * the entire fee and founder's 150 bps went past it — meaning the book would
 * have PAID people to trade. A test caught it, but only by luck of the numbers.
 *
 * Expressed as a fraction of the fee, inversion is structurally impossible: no
 * matter what the fee is set to, a discount can never exceed it.
 */
export const MAX_DISCOUNT_PCT = 50n

export const TIERS = [
  { name: 'newcomer', minPoints: 0n, feeDiscountPct: 0n },
  { name: 'regular', minPoints: 1_000n, feeDiscountPct: 10n },
  { name: 'trusted', minPoints: 10_000n, feeDiscountPct: 20n },
  { name: 'veteran', minPoints: 50_000n, feeDiscountPct: 35n },
  { name: 'founder', minPoints: 250_000n, feeDiscountPct: MAX_DISCOUNT_PCT },
]

/** Basis points waived at a tier, given the fee currently in force. */
export const discountBpsFor = (tier, buyBps = FEES.buyBps) =>
  (BigInt(buyBps) * BigInt(tier.feeDiscountPct)) / 100n

const DAY_MS = 24 * 60 * 60 * 1000

export function migrateRewards(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS reward_events (
      id         TEXT PRIMARY KEY,
      owner_pk   TEXT NOT NULL,
      kind       TEXT NOT NULL,
      points     TEXT NOT NULL,
      asset_id   TEXT NOT NULL DEFAULT '',
      detail     TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS reward_owner ON reward_events(owner_pk, created_at DESC);

    CREATE TABLE IF NOT EXISTS referrals (
      code        TEXT PRIMARY KEY,
      owner_pk    TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS referral_owner ON referrals(owner_pk);

    CREATE TABLE IF NOT EXISTS referred_by (
      owner_pk    TEXT PRIMARY KEY,
      code        TEXT NOT NULL,
      referrer_pk TEXT NOT NULL,
      created_at  INTEGER NOT NULL
    );
  `)
}

export const tierFor = (points) => {
  let found = TIERS[0]
  for (const tier of TIERS) if (BigInt(points) >= tier.minPoints) found = tier
  return found
}

export class Rewards {
  constructor(db) {
    this.db = db
    migrateRewards(db)
    this.aliases = new ReferralAliases(db)
    // Where a buyer's referrer comes from. A book points this at the SIGNED
    // referral bindings (server/referral.js), so points follow the same
    // binding XMR referral payouts do and the unsigned referred_by rows are
    // never read (self-audit V-REF1: anyone could bind anyone's key). A
    // standalone Rewards, with no book, falls back to referred_by.
    this.referralSource = null
    this.referralCount = null
  }

  /** The referrer this key is bound to, from the signed bindings when a book set them up. */
  referrerOf(ownerPk) {
    if (this.referralSource) return this.referralSource(ownerPk)
    return this.db.prepare('SELECT referrer_pk FROM referred_by WHERE owner_pk = ?').get(ownerPk)?.referrer_pk ?? null
  }

  #referredCount(ownerPk) {
    if (this.referralCount) return this.referralCount(ownerPk)
    return this.db.prepare('SELECT COUNT(*) AS n FROM referred_by WHERE referrer_pk = ?').get(ownerPk).n
  }

  points(ownerPk) {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(CAST(points AS INTEGER)), 0) AS p FROM reward_events WHERE owner_pk = ?')
      .get(ownerPk)
    return BigInt(row.p ?? 0)
  }

  /**
   * A holder's tier and what it does to the platform fee. Each market's
   * platform fee is locked at its creation, so the fee figures are only
   * exact for one market: pass that market's stored fee as `platformBps`
   * (curve.js platformBpsFor). Without it they are computed on the fee new
   * markets are created with, and `feeBasis` says so.
   */
  profile(ownerPk, { platformBps = null } = {}) {
    const points = this.points(ownerPk)
    const tier = tierFor(points)
    const next = TIERS.find((t) => t.minPoints > points) ?? null
    const basis = platformBps === null || platformBps === undefined ? FEES.buyBps : BigInt(platformBps)
    const discountBps = discountBpsFor(tier, basis)
    return {
      ownerPk,
      points,
      tier: tier.name,
      feeDiscountPct: tier.feeDiscountPct,
      feeDiscountBps: discountBps,
      platformBps: basis,
      feeBasis: platformBps === null || platformBps === undefined ? 'new-markets' : 'market',
      feeBasisNote:
        platformBps === null || platformBps === undefined
          ? 'Computed on the platform fee new markets are created with. Each market keeps the fee it was created with; ask with ?asset= for one market.'
          : "Computed on this market's own platform fee, fixed when it was created.",
      effectiveBuyFeeBps: basis - discountBps,
      nextTier: next?.name ?? null,
      pointsToNextTier: next ? next.minPoints - points : 0n,
      streakDays: this.streakDays(ownerPk),
      referralCode: this.codeFor(ownerPk),
      referredCount: this.#referredCount(ownerPk),
      redeemable: false,
      note: 'Points are not redeemable for Monero. They set your fee discount and your tier, nothing else.',
    }
  }

  history(ownerPk, limit = 50) {
    return this.db
      .prepare('SELECT * FROM reward_events WHERE owner_pk = ? ORDER BY created_at DESC LIMIT ?')
      .all(ownerPk, Math.min(200, limit))
      .map((r) => ({
        kind: r.kind,
        points: BigInt(r.points),
        assetId: r.asset_id,
        detail: r.detail,
        at: r.created_at,
      }))
  }

  /** Consecutive days with at least one buy, counting back from today. */
  streakDays(ownerPk, at = Date.now()) {
    const days = new Set(
      this.db
        .prepare("SELECT created_at FROM reward_events WHERE owner_pk = ? AND kind = 'buy'")
        .all(ownerPk)
        .map((r) => Math.floor(r.created_at / DAY_MS)),
    )
    const today = Math.floor(at / DAY_MS)
    if (!days.has(today) && !days.has(today - 1)) return 0
    let streak = 0
    let cursor = days.has(today) ? today : today - 1
    while (days.has(cursor)) {
      streak++
      cursor--
    }
    return streak
  }

  /** The percent of the platform fee this buyer's tier waives right now. */
  discountPctFor(ownerPk) {
    return tierFor(this.points(ownerPk)).feeDiscountPct
  }

  /**
   * The platform fee rate this buyer pays on a market whose own platform fee
   * is `platformBps` (default: the fee new markets are created with).
   */
  buyFeeBpsFor(ownerPk, platformBps = FEES.buyBps) {
    const base = BigInt(platformBps)
    const bps = base - discountBpsFor(tierFor(this.points(ownerPk)), base)
    return bps < 0n ? 0n : bps
  }

  #award({ ownerPk, kind, points, assetId = '', detail = '' }) {
    if (points <= 0n) return 0n
    this.db
      .prepare(
        'INSERT INTO reward_events (id, owner_pk, kind, points, asset_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        crypto.randomBytes(12).toString('hex'),
        ownerPk,
        kind,
        String(points),
        assetId,
        detail,
        Date.now(),
      )
    return points
  }

  /**
   * Called once per filled buy. Returns what was awarded so the caller can show
   * it, and so a test can assert it rather than infer it.
   */
  onBuy({ ownerPk, assetId, spentAtomic }) {
    const base = (BigInt(spentAtomic) / MILLI_XMR) * POINTS_PER_MILLI_XMR
    if (base <= 0n) return { base: 0n, streak: 0n, referral: 0n, streakDays: 0 }

    const streakDays = Math.min(STREAK_CAP_DAYS, this.streakDays(ownerPk) + 1)
    const streakBonus = (base * STREAK_BONUS_BPS * BigInt(streakDays - 1)) / BPS

    this.#award({ ownerPk, kind: 'buy', points: base, assetId, detail: 'points for a filled buy' })
    if (streakBonus > 0n) {
      this.#award({
        ownerPk,
        kind: 'streak',
        points: streakBonus,
        assetId,
        detail: `day ${streakDays} of a buying streak`,
      })
    }

    // The referrer's cut is minted, never deducted from the buyer.
    let referral = 0n
    const referrerPk = this.referrerOf(ownerPk)
    if (referrerPk && referrerPk !== ownerPk) {
      referral = (base * REFERRAL_BPS) / BPS
      this.#award({
        ownerPk: referrerPk,
        kind: 'referral',
        points: referral,
        assetId,
        detail: 'a referred buyer filled an order',
      })
    }

    return { base, streak: streakBonus, referral, streakDays }
  }

  // ---------- referrals ----------

  codeFor(ownerPk) {
    return this.aliases.generatedFor(ownerPk)
  }

  /** The key a referral code belongs to, or null. */
  ownerOfCode(code) {
    return this.aliases.resolve(code)
  }

  /**
   * Bind a buyer to a referrer, UNSIGNED. Kept for a standalone Rewards
   * only: a book reads its referrers from the signed REFERRAL_BIND bindings
   * (referralSource) and no HTTP route reaches this any more, because it
   * proves nothing about who asked. Refused for self-referral, for a second
   * binding, and for a code that does not exist.
   */
  useCode({ ownerPk, code }) {
    const owner = this.ownerOfCode(code)
    const row = owner ? { owner_pk: owner } : null
    if (!row) throw new RewardsError(404, 'no such referral code')
    if (row.owner_pk === ownerPk) throw new RewardsError(400, 'a referral code cannot refer its own owner')
    const already = this.db.prepare('SELECT code FROM referred_by WHERE owner_pk = ?').get(ownerPk)
    if (already) throw new RewardsError(409, 'this account already used a referral code')
    this.db
      .prepare('INSERT INTO referred_by (owner_pk, code, referrer_pk, created_at) VALUES (?, ?, ?, ?)')
      .run(ownerPk, String(code).trim(), row.owner_pk, Date.now())
    return { ownerPk, referrerPk: row.owner_pk }
  }

  leaderboard(limit = 20) {
    // Aggregate only: tiers and counts, never a per-holder balance or a wallet.
    // Whale-watching is the thing a private launchpad should not reintroduce.
    const rows = this.db
      .prepare(
        `SELECT owner_pk, SUM(CAST(points AS INTEGER)) AS p FROM reward_events
         GROUP BY owner_pk ORDER BY p DESC LIMIT ?`,
      )
      .all(Math.min(100, limit))
    const buckets = new Map()
    for (const r of rows) {
      const tier = tierFor(BigInt(r.p)).name
      buckets.set(tier, (buckets.get(tier) ?? 0) + 1)
    }
    return {
      participants: rows.length,
      byTier: [...buckets].map(([tier, count]) => ({ tier, count })),
      note: 'Aggregate only. This launchpad does not publish per-holder balances.',
    }
  }
}

export class RewardsError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}
