// Pure V2 fee planning. No credits, transfers or feature activation here.
// Callers must use the ACTIVE signed rules, and commit allocations beside
// the fee debit inside the same transaction. Deposits/creator fees are not
// inputs to this planner. See tasks/fees-final-mvp.md.
import { BPS, REFERRAL_V2_TERMS } from './config.js'

const nonnegative = (v, name) => {
  const n = BigInt(v)
  if (n < 0n) throw new RangeError(`${name} must be non-negative`)
  return n
}

/** Validate signed terms before any debit. The 35% budget is a hard ceiling. */
export function validateReferralTerms(terms) {
  if (!terms || !Array.isArray(terms.tiersBps) || terms.tiersBps.length !== 3) throw new Error('exactly three referral tiers are required')
  const tiers = terms.tiersBps.map(v => nonnegative(v, 'tier bps'))
  if (tiers.some((v,i) => v > REFERRAL_V2_TERMS.tiersBps[i])) throw new Error('a referral tier exceeds its approved allocation')
  const cap = nonnegative(terms.maxTotalBps, 'referral cap')
  const sum = tiers.reduce((a,b) => a+b, 0n)
  if (cap > REFERRAL_V2_TERMS.maxTotalBps || sum > cap) throw new Error('referrals exceed the 35% platform fee budget')
  return { tiers, cap }
}

/** Flat signed-receipt fields; no L2/L3 identities or downline graph. */
export function referralReceiptFields(referral, terminal = null) {
  if (!referral?.v2) return {}
  return { referralVersion: '2', ...Object.fromEntries([0,1,2].flatMap(i => [
    [`referralTier${i + 1}Atomic`, String(referral.tierAtomic?.[i] ?? 0n)],
    [`terminalReferralTier${i + 1}Atomic`, String(terminal?.tierAtomic?.[i] ?? 0n)],
  ])) }
}

/** The first three distinct ancestors; never pays a cyclic legacy chain twice. */
export function referralChain(referrerOf, traderPk) {
  if (!traderPk) return []
  const seen = new Set([traderPk]), chain = []
  let key = traderPk
  for (let tier = 0; tier < 3; tier++) {
    key = referrerOf(key)
    if (!key) break
    if (seen.has(key)) throw new Error('cyclic referral chain: no allocations may be committed')
    seen.add(key); chain.push(key)
  }
  return chain
}

/** Fractions floor independently; absent ancestors and all rounding stay platform-owned. */
export function planReferralFee({ feeAtomic, traderPk, referrerOf, terms }) {
  const fee = nonnegative(feeAtomic, 'platform fee')
  const { tiers, cap } = validateReferralTerms(terms)
  const allocations = referralChain(referrerOf, traderPk).map((referrerPk, i) => ({
    tier: i + 1, referrerPk, shareBps: tiers[i], amountAtomic: fee * tiers[i] / BPS,
  }))
  const referralAtomic = allocations.reduce((sum,a) => sum + a.amountAtomic, 0n)
  if (referralAtomic * BPS > fee * cap) throw new Error('referral allocation exceeds its hard ceiling')
  return { feeAtomic: fee, referralAtomic, keptAtomic: fee - referralAtomic, allocations }
}

/** Check a proposed permanent edge against the full ancestry, not just paid tiers. */
export function assertAcyclicBinding(referrerOf, referredPk, referrerPk) {
  const seen = new Set([referredPk])
  for (let key = referrerPk; key; key = referrerOf(key)) {
    if (seen.has(key)) throw new Error('a referral binding cannot create or join a cycle')
    seen.add(key)
    // A resource bound, not a fourth paid tier. Refuse rather than guess.
    if (seen.size > 10_000) throw new Error('referral ancestry exceeds the binding validation limit')
  }
}

/**
 * Intentional on-chain withdrawal: max(1% of gross, network fee) to platform,
 * PLUS the separately disclosed network charge. Never used for refunds or
 * internal balance credits. The caller must check the signed min-payout too.
 */
export function withdrawalBreakdown({ amountAtomic, networkFeeAtomic, withdrawalBps }) {
  const amount = nonnegative(amountAtomic, 'withdrawal amount')
  const network = nonnegative(networkFeeAtomic, 'network fee')
  const rate = nonnegative(withdrawalBps, 'withdrawal bps')
  if (rate > REFERRAL_V2_TERMS.withdrawalBps) throw new Error('withdrawal fee exceeds the approved 1%')
  const percentage = amount * rate / BPS
  const withdrawalFeeAtomic = rate === 0n ? 0n : percentage > network ? percentage : network
  const payoutAtomic = amount - network - withdrawalFeeAtomic
  return { amountAtomic: amount, withdrawalBps: rate, withdrawalFeeAtomic, networkFeeAtomic: network, payoutAtomic, payable: payoutAtomic > 0n }
}

export function quoteWithdrawal(args) {
  const { payable, ...q } = withdrawalBreakdown(args)
  if (!payable) throw new Error('withdrawal does not cover the platform and network fees')
  return q
}
