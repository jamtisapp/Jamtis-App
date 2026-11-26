// The dynamic LP fee of a liquidity pool (coin-coin pairs on terms version 3).
// docs/liquidity-pool-fees.md is the plain-words version, with the maths.
//
// Integer maths only: every value is a BigInt, every rounding is a floor, and
// the only clock is the book's chain height. Quoting, settling and replaying
// the same swaps against the same state therefore give the same fee, bit for
// bit, on any machine.
//
// Shape (Meteora DLMM's variable fee, adapted from bins to a constant-product
// curve and from seconds to blocks):
//
//   fee            = baseFeeBps + variableFeeBps
//   variableFeeBps = min(variableCapBps, A * v^2 / 1e8)
//   v              = vRef + |ln(P / Pref)| in bps, capped at maxVolatilityBps
//
// P is the pair price (reserveB / reserveA). Pref and vRef are the pair's
// references, reset at most once per `filterBlocks` (so every swap inside one
// block shares them): on a reset Pref becomes the price as it then stands and
// vRef becomes the last accumulator decayed by 2^(-blocks / halfLifeBlocks).
// Because v measures how far the price stands from Pref (not the sum of the
// moves that got it there), swapping back and forth inside one window does
// not push it up, and splitting one big swap into many small ones pays the same.

export const FP = 10n ** 18n
/** ln 2, 18 decimals, floored (0.693147180559945309417...). */
export const LN2_FP = 693_147_180_559_945_309n
/** variableFeeBps = A * v^2 / VARIABLE_SCALE: A = 10000 gives (move in %)^2 bps. */
export const VARIABLE_SCALE = 100_000_000n
const BPS = 10_000n

/** floor(ln(n / d) * 1e18) for n >= d > 0. */
export function lnFp(n, d) {
  let num = BigInt(n)
  let den = BigInt(d)
  if (den <= 0n || num < den) throw new Error('lnFp needs n >= d > 0')
  // ln(n/d) = k ln2 + ln(r), r = n / (d 2^k) in [1, 2).
  let k = 0n
  const shift = BigInt(num.toString(2).length - den.toString(2).length)
  if (shift > 1n) {
    den <<= shift - 1n
    k = shift - 1n
  }
  while (num >= den * 2n) {
    den *= 2n
    k += 1n
  }
  // ln(r) = 2 atanh(z), z = (r - 1) / (r + 1) <= 1/3: 2 (z + z^3/3 + z^5/5 ...).
  const z = ((num - den) * FP) / (num + den)
  const z2 = (z * z) / FP
  let term = z
  let sum = 0n
  for (let i = 1n; term > 0n; i += 2n) {
    sum += term / i
    term = (term * z2) / FP
  }
  return 2n * sum + k * LN2_FP
}

/** |ln(price1 / price0)| in whole bps, floored, where price = b / a. */
export function absLnMoveBps(a0, b0, a1, b1) {
  const n = BigInt(b1) * BigInt(a0)
  const d = BigInt(a1) * BigInt(b0)
  if (n === 0n || d === 0n) throw new Error('a price needs both reserves')
  const fp = n >= d ? lnFp(n, d) : lnFp(d, n)
  return (fp * BPS) / FP
}

/** floor(2^(-r / h) * 1e18) for 0 <= r < h: exp(-x) by its series, x < ln 2. */
function exp2NegFracFp(r, h) {
  if (r === 0n) return FP
  const x = (LN2_FP * r) / h
  let term = FP
  let sum = FP
  for (let i = 1n; term > 0n; i++) {
    term = (term * x) / FP / i
    sum += i % 2n === 1n ? -term : term
  }
  return sum < 0n ? 0n : sum > FP ? FP : sum
}

/** `v` decayed over `blocks` with the given half-life, floored. Never grows. */
export function decayed(v, blocks, halfLifeBlocks) {
  const value = BigInt(v)
  const dt = BigInt(blocks)
  const h = BigInt(halfLifeBlocks)
  if (h <= 0n) throw new Error('a half-life must be at least one block')
  if (value === 0n || dt <= 0n) return dt <= 0n ? value : 0n
  const halvings = dt / h
  // v is capped far below 2^64, so 64 halvings is zero whatever the gap.
  if (halvings >= 64n) return 0n
  return ((value * exp2NegFracFp(dt % h, h)) / FP) >> halvings
}

/** A pair that has never been swapped. */
export const freshFeeState = () => ({ vRef: 0n, vAcc: 0n, refA: 0n, refB: 0n, lastHeight: -1n })

/**
 * The references a swap at `height` prices against. First swap ever: the
 * price as it stands, no volatility. Otherwise, once `filterBlocks` have passed
 * since the last swap: the price as it stands, and the last accumulator
 * decayed over the gap. Within the filter period: unchanged. The last-swap
 * height moves on every swap (Trader Joe LB / Meteora DLMM do the same).
 */
export function updateReferences(state, height, reserveA, reserveB, lpFee) {
  const h = BigInt(height)
  if (state.lastHeight < 0n || state.refA === 0n || state.refB === 0n) {
    return { ...state, vRef: 0n, vAcc: 0n, refA: BigInt(reserveA), refB: BigInt(reserveB), lastHeight: h }
  }
  let dt = h - state.lastHeight
  if (dt < 0n) dt = 0n
  if (dt >= BigInt(lpFee.filterBlocks)) {
    return { ...state, refA: BigInt(reserveA), refB: BigInt(reserveB), vRef: decayed(state.vAcc, dt, lpFee.halfLifeBlocks), lastHeight: h }
  }
  return { ...state, lastHeight: h }
}

const min = (a, b) => (a < b ? a : b)

/** The volatility of a price (a, b) against a state's references, capped. */
export function volatilityAt(state, reserveA, reserveB, lpFee) {
  const d = absLnMoveBps(state.refA, state.refB, reserveA, reserveB)
  return min(state.vRef + d, BigInt(lpFee.maxVolatilityBps))
}

/** A * v^2 / 1e8, capped at the pair's variable cap. */
export function variableFeeFor(v, lpFee) {
  return variableFeeForMeanSquare(BigInt(v) * BigInt(v), lpFee)
}

/** A * mean(v^2) / 1e8, capped at the pair's variable cap. */
export function variableFeeForMeanSquare(meanSq, lpFee) {
  const raw = (BigInt(lpFee.variableControl) * BigInt(meanSq)) / VARIABLE_SCALE
  return min(raw, BigInt(lpFee.variableCapBps))
}

function isqrt(n) {
  if (n < 2n) return n
  let x = n
  let y = (x + 1n) / 2n
  while (y < x) {
    x = y
    y = (x + n / x) / 2n
  }
  return x
}

/**
 * The volatility a swap pays for, averaged over its own price path. The
 * accumulator v = vRef + |ln(P / Pref)| is linear in log-price along each
 * stretch of the path, so the mean of v^2 over a stretch from v = u to v = w
 * is (u^2 + u w + w^2) / 3. A path that crosses the reference price is two
 * stretches (down to vRef, then up again), weighted by their lengths in
 * log-price. This is Meteora DLMM's bin-by-bin fee in the limit of tiny bins:
 * the price of every step is charged at the volatility where that step is,
 * so splitting one swap into many small ones in the same block pays the same
 * variable fee (to rounding), and one big swap pays more than a small one
 * because its own later steps are further from the reference.
 *
 * Gives mean(v^2), its integer square root (the "effective" volatility a
 * receipt shows), and v where the path ends.
 */
export function pathVolatility(state, a0, b0, a1, b1, lpFee) {
  const maxV = BigInt(lpFee.maxVolatilityBps)
  const cap = (v) => min(v, maxV)
  const refA = BigInt(state.refA)
  const refB = BigInt(state.refB)
  const d0 = absLnMoveBps(refA, refB, a0, b0)
  const d1 = absLnMoveBps(refA, refB, a1, b1)
  const r = BigInt(state.vRef)
  const side = (a, b) => {
    const x = BigInt(b) * refA
    const y = BigInt(a) * refB
    return x > y ? 1 : x < y ? -1 : 0
  }
  const s0 = side(a0, b0)
  const s1 = side(a1, b1)
  const seg = (u, w) => u * u + u * w + w * w
  let meanSq
  if (s0 !== 0 && s1 !== 0 && s0 !== s1 && d0 + d1 > 0n) {
    const lo = cap(r)
    meanSq = (d0 * seg(cap(r + d0), lo) + d1 * seg(lo, cap(r + d1))) / (3n * (d0 + d1))
  } else {
    meanSq = seg(cap(r + d0), cap(r + d1)) / 3n
  }
  return { meanSq, effectiveBps: isqrt(meanSq), endBps: cap(r + d1) }
}

/**
 * The most a hop can pay under the ceiling, in order: platform (never
 * reduced), base LP fee (never reduced), creator part (clamped when the pair
 * was created so platform + base + creator fit), then the variable part,
 * which takes only what is left. Gives the bps of each part.
 */
export function feeRoom({ platformBps, creatorBps, baseFeeBps, capBps }) {
  const P = BigInt(platformBps)
  const B = BigInt(baseFeeBps)
  const cap = BigInt(capBps)
  if (P + B > cap) throw new Error('the platform fee and base LP fee are above the fee ceiling')
  const C = min(BigInt(creatorBps), cap - P - B)
  return { platformBps: P, creatorBps: C, baseFeeBps: B, variableRoomBps: cap - P - B - C }
}

/** Validate the dynamic LP fee terms a pair is about to lock against the rules' bounds. */
export function checkLpFeeTerms(lpFee, bounds) {
  const n = (k) => BigInt(lpFee[k])
  const b = (k) => BigInt(bounds[k])
  const tiers = (bounds.baseTiersBps ?? []).map(BigInt)
  if (!tiers.includes(n('baseFeeBps'))) throw new Error(`the base LP fee must be one of ${tiers.join(', ')} bps`)
  if (n('variableControl') < 0n || n('variableControl') > b('controlMax')) throw new Error(`the variable fee control must be 0 to ${bounds.controlMax}`)
  if (n('variableCapBps') < 0n || n('variableCapBps') > b('variableCapMaxBps')) throw new Error(`the variable fee cap must be 0 to ${bounds.variableCapMaxBps} bps`)
  if (n('halfLifeBlocks') < b('halfLifeMinBlocks') || n('halfLifeBlocks') > b('halfLifeMaxBlocks')) {
    throw new Error(`the half-life must be ${bounds.halfLifeMinBlocks} to ${bounds.halfLifeMaxBlocks} blocks`)
  }
  if (n('filterBlocks') < 1n || n('filterBlocks') > b('filterMaxBlocks')) throw new Error(`the filter period must be 1 to ${bounds.filterMaxBlocks} blocks`)
  if (n('maxVolatilityBps') < 1n || n('maxVolatilityBps') > b('maxVolatilityBps')) throw new Error(`the volatility cap must be 1 to ${bounds.maxVolatilityBps} bps`)
  return true
}
