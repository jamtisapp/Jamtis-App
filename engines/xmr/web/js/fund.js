// Crowdfund (escrow launch) numbers in the words a backer uses: XMR and time.
//
// The book decides an escrow launch in units sold against goalUnits, and its
// deadline in block heights. Both are public, and so is the curve, so the XMR a
// goal stands for is the curve cost of goalUnits: the same sum every buyer pays
// into escrow. Nothing here is a new number, only a translation of the book's.

/** Monero targets one block every two minutes. */
export const BLOCK_SECONDS = 120

/** XMR (atomic) the curve takes to sell the first n units. */
export function curveCost(market, n) {
  const units = BigInt(n ?? 0)
  const base = BigInt(market.basePrice ?? 0)
  const slope = BigInt(market.slope ?? 0)
  return units * base + slope * ((units * (units - 1n)) / 2n)
}

/** Smallest unit count whose curve cost reaches `atomic`. */
export function unitsForCost(basePrice, slope, atomic) {
  const target = BigInt(atomic)
  const cost = (n) => n * basePrice + slope * ((n * (n - 1n)) / 2n)
  if (target <= 0n) return 0n
  let hi = 1n
  while (cost(hi) < target) hi *= 2n
  let lo = 1n
  while (lo < hi) {
    const mid = (lo + hi) / 2n
    if (cost(mid) >= target) hi = mid
    else lo = mid + 1n
  }
  return lo
}

export const isCrowdfund = (m) => m?.settlementMode === 'escrow'

/** { goal, raised, pct } for an escrow market, XMR in atomic units, pct 0..100 by the book's own unit rule. */
export function fundProgress(market) {
  const goalUnits = BigInt(market.goalUnits ?? 0)
  const sold = BigInt(market.sold ?? 0)
  const pct = goalUnits > 0n ? Math.min(100, Number((sold * 10_000n) / goalUnits) / 100) : 0
  return { goal: curveCost(market, goalUnits), raised: curveCost(market, sold), pct, goalUnits, sold }
}

/** "5 days 4 hours", "3 hours", "under an hour", from a block count. */
export function blocksAsTime(blocks) {
  const seconds = Math.max(0, Number(blocks)) * BLOCK_SECONDS
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3_600)
  if (days > 0) return `${days} day${days === 1 ? '' : 's'}${hours ? ` ${hours} hour${hours === 1 ? '' : 's'}` : ''}`
  if (hours > 0) return `${hours} hour${hours === 1 ? '' : 's'}`
  return 'under an hour'
}

/** Words for where a crowdfund stands, given the current chain height. */
export function fundState(market, height) {
  if (market.outcome === 'succeeded') return { key: 'won', text: 'Goal reached' }
  if (market.outcome === 'failed') return { key: 'lost', text: 'Goal missed, everyone refunded' }
  const deadline = Number(market.deadlineHeight ?? 0)
  if (!deadline || !height) return { key: 'open', text: 'Raising' }
  const left = deadline - Number(height)
  if (left <= 0) return { key: 'closing', text: 'Deadline passed, being decided' }
  return { key: 'open', text: `${blocksAsTime(left)} left`, blocksLeft: left }
}
