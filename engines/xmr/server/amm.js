// Liquidity positions on a market's constant-product pool. Pure functions,
// BigInt only.
//
// The pool itself (reserve XMR `x`, pool units `y`, swaps and their fees) lives
// in curve.js and is unchanged. This file adds the other half of a Uniswap v2
// style pool: shares.
//
//   S  total shares outstanding
//
// A share is a pro-rata claim on BOTH sides of the pool. The platform and
// creator parts always leave it. A market created once the signed rules carry
// `poolLpFee` (owner decision 2026-10-20, server/poollp.js) keeps its dynamic
// LP fee in the pool's XMR, so x grows while S does not and every share
// redeems for more; so does a stagenet market that locked the 25 bps LP cut
// on the 2026-10-15 build (markets.lp_bps). A market created between those
// keeps no fee in the pool: its providers earn no fee share.
//
// The first S is minted to nobody. When a market's pool opens (graduation, or a
// pool launch) its whole depth came from buyers or the creator's seed, and it
// is what every holder's exit is priced against. So that depth is locked for
// ever, the way a launchpad burns its LP tokens: LOCKED_OWNER holds those shares
// and no op can ever be signed for it. Providers add on top and can only ever
// take out their share of the pool as it then stands (impermanent loss included).

import { poolBuyFill } from './curve.js'

/** Owner of the depth the pool opened with. Not a key; nothing can sign for it. */
export const LOCKED_OWNER = 'locked'

const big = (v, what) => {
  const b = BigInt(v)
  if (b < 0n) throw new Error(`${what} cannot be negative`)
  return b
}

const ceilDiv = (a, b) => (a + b - 1n) / b

/** Integer square root, floor. */
export function isqrt(n) {
  const v = big(n, 'isqrt input')
  if (v < 2n) return v
  let x = BigInt(Math.floor(Math.sqrt(Number(v))))
  // Number() loses precision above 2^53; Newton from there converges in a few steps.
  for (;;) {
    const y = (x + v / x) >> 1n
    if (y >= x) {
      // Correct any off-by-one from the float seed.
      while (x * x > v) x--
      while ((x + 1n) * (x + 1n) <= v) x++
      return x
    }
    x = y
  }
}

/**
 * Shares minted to LOCKED_OWNER when the pool first gets a share ledger.
 * Scaled by 1000 so a provider adding a small fraction of the pool still gets
 * a share count with enough digits to be fair to the atomic unit.
 */
export function initialShares({ reserveAtomic, poolUnits }) {
  const x = big(reserveAtomic, 'reserveAtomic')
  const y = big(poolUnits, 'poolUnits')
  if (x === 0n || y === 0n) throw new Error('the pool is empty, so it has no depth to lock')
  return isqrt(x * y) * 1000n
}

/**
 * Add XMR and units together at the pool's current ratio.
 *
 * Shares are the smaller of the two sides' fractions, rounded down, so a
 * deposit can never dilute existing providers. Whatever of either side the
 * shares did not need is returned: `refundAtomic` and `changeUnits`.
 */
export function addTwoSided({ reserveAtomic, poolUnits, totalShares, atomicIn, unitsIn }) {
  const x = big(reserveAtomic, 'reserveAtomic')
  const y = big(poolUnits, 'poolUnits')
  const S = big(totalShares, 'totalShares')
  const a = big(atomicIn, 'atomicIn')
  const u = big(unitsIn, 'unitsIn')
  if (x === 0n || y === 0n || S === 0n) throw new Error('the pool is empty')
  if (a === 0n || u === 0n) throw new Error('a two-sided deposit needs both XMR and units')

  const byX = (a * S) / x
  const byY = (u * S) / y
  const shares = byX < byY ? byX : byY
  if (shares === 0n) throw new Error('this deposit is too small to mint a single share')

  // What those shares are worth on each side, rounded up so the pool is never
  // short-changed. Never more than was deposited, because shares <= a*S/x.
  const usedAtomic = ceilDiv(shares * x, S)
  const usedUnits = ceilDiv(shares * y, S)
  return {
    shares,
    usedAtomic,
    usedUnits,
    refundAtomic: a - usedAtomic,
    changeUnits: u - usedUnits,
    nextReserveAtomic: x + usedAtomic,
    nextPoolUnits: y + usedUnits,
    nextTotalShares: S + shares,
    platformFeeAtomic: 0n,
    creatorFeeAtomic: 0n,
    swap: null,
  }
}

/**
 * Add XMR only. Part of it buys units through the pool (an ordinary swap that
 * pays ordinary fees and moves the price), and the rest is added alongside
 * those units. The split is found by bisection: the largest swap that leaves at
 * least the XMR the bought units need, so the leftover is as small as integer
 * rounding allows.
 */
export function addZap({ reserveAtomic, poolUnits, totalShares, atomicIn, platformBps, creatorBps = 0n, lpBps = 0n, splits = null, swapFill = null }) {
  const x = big(reserveAtomic, 'reserveAtomic')
  const y = big(poolUnits, 'poolUnits')
  const S = big(totalShares, 'totalShares')
  const a = big(atomicIn, 'atomicIn')
  if (x === 0n || y === 0n || S === 0n) throw new Error('the pool is empty')
  if (a === 0n) throw new Error('nothing to deposit')

  const trySwap = (s) => {
    if (s === 0n) return null
    try {
      // The swap is an ordinary pool buy, so it pays the market's creator fee
      // too; otherwise zapping in would be a way to buy around it. On a
      // market with the dynamic LP fee the book passes `swapFill`
      // (curve.js poolBuyFor), so every candidate size pays the LP rate its
      // own path takes, exactly as a pool buy of that size would.
      // The market's own locked platform fee; undefined only outside a book.
      if (swapFill) return swapFill(s)
      return poolBuyFill({ reserveAtomic: x, reserveUnits: y, atomicIn: s, ...(platformBps === undefined ? {} : { platformBps }), creatorBps, lpBps, splits })
    } catch {
      return null
    }
  }
  // f >= 0 means the XMR left over is at least what the bought units need at
  // the post-swap ratio: swap more. f < 0: swapped too much.
  const surplus = (s) => {
    const fill = trySwap(s)
    if (!fill) return { ok: true, fill: null }
    const left = a - fill.spentAtomic
    const x1 = fill.nextReserveAtomic
    const y1 = fill.nextReserveUnits
    return { ok: left * y1 >= fill.unitsOut * x1, fill }
  }

  let lo = 0n
  let hi = a
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n
    if (surplus(mid).ok) lo = mid
    else hi = mid - 1n
  }
  const fill = trySwap(lo)
  if (!fill) throw new Error('this deposit is too small to buy a single unit for its pool side')

  const added = addTwoSided({
    reserveAtomic: fill.nextReserveAtomic,
    poolUnits: fill.nextReserveUnits,
    totalShares: S,
    atomicIn: a - fill.spentAtomic,
    unitsIn: fill.unitsOut,
  })
  return {
    ...added,
    platformFeeAtomic: fill.platformFeeAtomic,
    creatorFeeAtomic: fill.creatorFeeAtomic ?? 0n,
    creatorPartsAtomic: fill.creatorPartsAtomic,
    lpFeeAtomic: fill.lpFeeAtomic ?? 0n,
    swap: { atomicIn: lo, spentAtomic: fill.spentAtomic, unitsOut: fill.unitsOut, lpFeeAtomic: fill.lpFeeAtomic ?? 0n },
    // The dynamic LP fee's figures and next state, when the swap paid one.
    ...(fill.lpDynamic
      ? {
          lpDynamic: true,
          platformBps: fill.platformBps,
          creatorBps: fill.creatorBps,
          spentAtomic: fill.spentAtomic,
          lpBps: fill.lpBps,
          baseFeeBps: fill.baseFeeBps,
          variableFeeBps: fill.variableFeeBps,
          maxLpFeeBps: fill.maxLpFeeBps,
          maxFeeBps: fill.maxFeeBps,
          lpFeeNextState: fill.lpFeeNextState,
          lpFeeHeight: fill.lpFeeHeight,
        }
      : {}),
  }
}

/** Redeem shares for their pro-rata slice of both sides, rounded down. */
export function removeShares({ reserveAtomic, poolUnits, totalShares, shares }) {
  const x = big(reserveAtomic, 'reserveAtomic')
  const y = big(poolUnits, 'poolUnits')
  const S = big(totalShares, 'totalShares')
  const s = big(shares, 'shares')
  if (s === 0n) throw new Error('nothing to withdraw')
  if (s >= S) throw new Error('a withdrawal cannot take the locked depth of the pool')
  const atomicOut = (s * x) / S
  const unitsOut = (s * y) / S
  return {
    atomicOut,
    unitsOut,
    nextReserveAtomic: x - atomicOut,
    nextPoolUnits: y - unitsOut,
    nextTotalShares: S - s,
  }
}

/** What `shares` would redeem for right now. Quote form of removeShares. */
export function positionValue({ reserveAtomic, poolUnits, totalShares, shares }) {
  const S = big(totalShares, 'totalShares')
  if (S === 0n) return { atomic: 0n, units: 0n }
  const s = big(shares, 'shares')
  return {
    atomic: (s * big(reserveAtomic, 'reserveAtomic')) / S,
    units: (s * big(poolUnits, 'poolUnits')) / S,
  }
}
