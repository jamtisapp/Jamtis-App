// What a payout actually costs, learned from payouts we actually made.
//
// The book charged a flat 0.0005 XMR exit fee to cover the network fee on a
// payout. The 100-buyer drill measured the real cost on chain: an average
// payout is 1510 bytes and costs 0.001812 XMR. So every sell has been
// subsidised by roughly 0.0013 XMR, at ORDINARY fee levels. Not a spike risk;
// a standing loss on every trade.
//
// The obvious fix is to ask the wallet for an estimate before each payout, and
// it is a trap. `transfer` with `do_not_relay` does return a real fee, but it
// also reserves key images in the wallet cache, so a dry run that is never
// relayed can leave outputs marked spent and produce "double spend" failures
// on the next genuine send. Estimating by pretending to spend is not free.
//
// So this learns instead. Every real payout already reports its fee; record
// them and charge from what they cost. It is self correcting: when the
// network gets expensive the observed fees rise and the charge follows,
// without ever touching the wallet to find out.
//
// WHAT to charge from went wrong once and is worth recording. The first
// version charged the 90th percentile of the last 50 payouts, reasoning that
// most payouts should overcharge slightly so the pot absorbs the expensive
// ones. Measured on chain it did far worse than that: payout fees are almost
// constant (0.001813-0.001823 XMR across 283 of 300 records) with rare bursts
// of very expensive ones — payouts that had to spend many small outputs, up
// to 0.053 XMR. A burst of 6-10 of those lifted the p90 from 0.00182 to
// 0.00582, and every seller paid over twice the real cost until the burst
// aged out; the drill measured 0.00449 charged against 0.00226 spent.
//
// The target is now break-even in aggregate, plus a margin, made robust:
//
//   recent median (last 50)    the PRICE LEVEL. Follows a real change in
//                              network fees within a few dozen payouts, and
//                              a burst of outliers cannot move it.
//   outlier premium (last 500) long-run mean / long-run median, never below
//                              1. How much the occasional expensive payout
//                              adds on top of a typical one, so those are
//                              paid for in TOTAL — the property the p90 was
//                              reaching for — as a modest multiplier.
//
// Charge = recent median x premium, plus the margin. A plain long-run mean
// was tried first and failed its own test: after a sustained fee spike ends
// it keeps charging the spike level until 500 payouts age out. As a RATIO
// the long window only ever describes outliers relative to their own era,
// so when fees fall the charge falls with the recent median immediately.

export const FEE_WINDOW = 50
export const LONG_WINDOW = 500

/**
 * Observed payouts needed before they outrank the daemon's estimate. One
 * payout that happened to spend many small outputs can cost 10-30x a typical
 * one; the median of three is the first figure one outlier cannot set. With no
 * estimate to fall back on, even one observation still beats the constant.
 */
export const MIN_OBSERVED_SAMPLES = 3

export function migrateFeeMeter(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS payout_fees (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      kind       TEXT NOT NULL,
      fee_atomic TEXT NOT NULL,
      bytes      INTEGER NOT NULL DEFAULT 0,
      observed_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS payout_fees_time ON payout_fees(id DESC);
  `)
}

/** Transaction kinds that look like the payout an exit fee pays for. 'change'
 *  (excess returned on an order or LP deposit) is the same one-destination
 *  send; leaving it out silently dropped real payouts from the sample. */
export const PAYOUT_KINDS = ['payout', 'exit', 'refund', 'escrow-refund', 'change', 'dividend', 'creator', 'referral', 'character', 'balance', 'balance-refund']

export class FeeMeter {
  /**
   * @param db             SQLite handle
   * @param floorAtomic    never charge less than this, whatever the source.
   *                       A sanity bound against a lying daemon, NOT a price:
   *                       it must sit below what a real payout costs, or it
   *                       silently replaces both derived tiers
   * @param fallbackAtomic charged only when there is neither an observation
   *                       nor a live estimate (defaults to the floor)
   * @param ceilingAtomic  never charge more, so a malfunctioning feed or one
   *                       absurd observation cannot make exiting unaffordable
   * @param marginBps      safety margin on top
   */
  constructor(db, { floorAtomic, fallbackAtomic, ceilingAtomic, marginBps = 2_000n } = {}) {
    this.db = db
    this.floor = BigInt(floorAtomic ?? 200_000_000n)
    this.fallback = BigInt(fallbackAtomic ?? this.floor)
    this.ceiling = BigInt(ceilingAtomic ?? 20_000_000_000n)
    this.marginBps = BigInt(marginBps)
    /** Live network estimate, refreshed by the caller. See `setEstimate`. */
    this.estimateAtomic = null
    migrateFeeMeter(db)
  }

  /**
   * Tell the meter what the network currently charges for a payout.
   *
   * Used only before any payout has been observed. Observed reality always wins
   * once it exists, because it includes whatever the daemon's estimate misses.
   *
   * The caller refreshes this rather than the meter fetching it, so that
   * quoting stays synchronous and a slow daemon can never stall an exit.
   */
  setEstimate(atomic) {
    this.estimateAtomic = atomic === null || atomic === undefined ? null : BigInt(atomic)
  }

  /** Record what a real transfer cost. Called after every payout. */
  record({ kind = 'payout', feeAtomic, bytes = 0 }) {
    const fee = BigInt(feeAtomic ?? 0)
    if (fee <= 0n) return
    this.db
      .prepare('INSERT INTO payout_fees (kind, fee_atomic, bytes, observed_at) VALUES (?, ?, ?, ?)')
      .run(kind, String(fee), bytes, Date.now())
  }

  /**
   * Recent fees for transactions SHAPED LIKE AN EXIT PAYOUT: one destination,
   * a handful of inputs. Vault sweeps are recorded in the same table for the
   * record, but excluded here: a sweep spends thousands of small outputs and
   * its fee is two orders of magnitude larger, so letting it into the window
   * priced every exit off the cost of moving the whole reserve. Measured when
   * custody went live: the quote jumped from 0.00218 to 0.00793 XMR.
   */
  recent(limit = FEE_WINDOW) {
    return this.db
      .prepare(
        `SELECT fee_atomic, bytes, observed_at FROM payout_fees
         WHERE kind IN (${PAYOUT_KINDS.map(() => '?').join(',')})
         ORDER BY id DESC LIMIT ?`,
      )
      .all(...PAYOUT_KINDS, limit)
      .map((r) => ({ fee: BigInt(r.fee_atomic), bytes: r.bytes, at: r.observed_at }))
  }

  /**
   * How much the occasional expensive payout adds on top of a typical one,
   * in bps (10,000 = no premium). Never below 10,000.
   *
   * Each payout in the long window is divided by the median of the payouts
   * AROUND it — before and after, the typical fee of its own era — and those
   * ratios are averaged. Two earlier versions each failed a measured case:
   *
   *   long mean / long median   compared eras against each other. After a
   *                             long spike ended, with the window half spike
   *                             and half calm, it read the old era as
   *                             outliers and charged up to 10x the real cost.
   *   vs the median BEFORE it   fixed that, but at the START of a spike the
   *                             first ~25 payouts of the new, higher era were
   *                             measured against the calm era and counted as
   *                             outliers, charging ~2x for 500 payouts after.
   *
   * A new era persists; a burst reverts. Looking both ways tells them apart:
   * a payout at the edge of a lasting change has its own era on one side,
   * while an outlier in a burst is surrounded by normal payouts.
   */
  #outlierPremiumBps() {
    const chrono = this.recent(LONG_WINDOW)
      .map((s) => s.fee)
      .reverse()
    if (chrono.length === 0) return 10_000n
    const half = Math.floor(FEE_WINDOW / 2)
    let sumRatio = 0n
    for (let i = 0; i < chrono.length; i++) {
      const around = [
        ...chrono.slice(Math.max(0, i - half), i),
        ...chrono.slice(i + 1, i + 1 + half),
      ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      const local = around.length ? around[Math.floor(around.length / 2)] : chrono[i]
      sumRatio += local > 0n ? (chrono[i] * 10_000n) / local : 10_000n
    }
    const premium = sumRatio / BigInt(chrono.length)
    return premium > 10_000n ? premium : 10_000n
  }

  /**
   * What to charge for an exit right now.
   *
   * With no observations it returns the floor and says so, because guessing
   * confidently from no data is how the original flat fee happened.
   */
  /**
   * Three tiers, best first, and `tier` + `reason` say which one priced this
   * quote and why the better ones did not:
   *
   *   observed  at least MIN_OBSERVED_SAMPLES real payouts on this book
   *   daemon    the live fee estimate, while observations are too few
   *   observed  fewer observations but no estimate: thin, still beats a guess
   *   fallback  neither: the constant, a fault rather than a price
   *
   * The floor and ceiling clamp tiers 1 and 2 as sanity bounds. The constant
   * used to be passed in AS the floor, so on a chain cheaper than it (stagenet
   * payouts cost ~0.00004 XMR against a 0.0005 constant) both derived tiers
   * were clamped back up to it and the meter never priced anything.
   */
  quote() {
    const seen = this.recent()
    const hasEstimate = this.estimateAtomic !== null && this.estimateAtomic > 0n
    if (seen.length >= MIN_OBSERVED_SAMPLES || (seen.length > 0 && !hasEstimate)) {
      return this.#observedQuote(
        seen,
        seen.length >= MIN_OBSERVED_SAMPLES
          ? `${seen.length} payouts observed on this book`
          : `only ${seen.length} payout(s) observed (${MIN_OBSERVED_SAMPLES} wanted) and no live estimate from the daemon`,
      )
    }
    if (hasEstimate) {
      // Prefer the live network estimate over the constant: the constant was
      // measured on one chain and is wrong on every other, whereas the
      // estimate comes from the chain we are on.
      const withMargin = this.estimateAtomic + (this.estimateAtomic * this.marginBps) / 10_000n
      // Same band as the observed branch. This branch once clamped to the
      // ceiling only, so a daemon reporting a fee of 1 priced exits at 2400
      // atomic (red team H3a). The floor applies whatever the source.
      const clamped = this.#clamp(withMargin)
      return {
        atomic: clamped,
        tier: 'daemon',
        basis: 'estimated',
        samples: seen.length,
        estimateAtomic: this.estimateAtomic,
        marginBps: this.marginBps,
        reason: `${seen.length} of ${MIN_OBSERVED_SAMPLES} payouts needed observed so far; priced from the daemon's live fee estimate` +
          (clamped === withMargin ? '' : clamped === this.floor ? ', raised to the sanity floor' : ', capped at the ceiling'),
        note: `Charged from the daemon's live fee estimate, because fewer than ${MIN_OBSERVED_SAMPLES} payouts have been observed on this book. Switches to observed cost after that.`,
      }
    }
    return {
      atomic: this.fallback,
      tier: 'fallback',
      basis: 'fallback',
      samples: 0,
      reason: 'no payout observed and no live estimate from the daemon (see daemon.feeError)',
      note: 'No payout observed and no live estimate available, so the fallback constant is charged. This is a fault worth investigating, not a normal state: the constant is a guess and may not cover a real payout.',
    }
  }

  #clamp(atomic) {
    return atomic < this.floor ? this.floor : atomic > this.ceiling ? this.ceiling : atomic
  }

  #observedQuote(seen, reason) {
    const sorted = seen.map((s) => s.fee).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const median = sorted[Math.floor(sorted.length / 2)]
    const premiumBps = this.#outlierPremiumBps()
    const chosen = (median * premiumBps) / 10_000n
    const withMargin = chosen + (chosen * this.marginBps) / 10_000n

    const clamped = this.#clamp(withMargin)

    return {
      atomic: clamped,
      tier: 'observed',
      reason,
      basis:
        clamped === this.ceiling && withMargin > this.ceiling
          ? 'ceiling'
          : clamped === this.floor && withMargin < this.floor
            ? 'floor'
            : 'observed',
      samples: sorted.length,
      medianAtomic: median,
      outlierPremiumBps: premiumBps,
      maxAtomic: sorted[sorted.length - 1],
      marginBps: this.marginBps,
      note: 'Charged from what payouts actually cost on chain: the recent median, times a premium covering the occasional expensive payout, plus a margin.',
    }
  }

  /**
   * Is the charge covering reality? The number that says whether the book is
   * subsidising exits, which is what nobody was watching before.
   */
  coverage() {
    const seen = this.recent(LONG_WINDOW)
    if (seen.length === 0) return { samples: 0, covered: null }
    const quoted = this.quote().atomic
    const under = seen.filter((s) => s.fee > quoted).length
    const total = seen.reduce((sum, s) => sum + s.fee, 0n)
    const mean = total / BigInt(seen.length)
    return {
      samples: seen.length,
      quotedAtomic: quoted,
      meanAtomic: mean,
      // Individual payouts that cost more than the charge. Expected to be a
      // few percent — the rare many-input payouts — and paid for by the rest.
      underchargedCount: under,
      underchargedPct: Math.round((under / seen.length) * 100),
      // The guarantee that matters: at this charge, exits pay for their
      // payouts in total. Not "no payout ever costs more than the charge",
      // which is what the percentile chased and overcharged sellers to get.
      covered: quoted >= mean,
    }
  }
}
