// Price limits for the rehearsal and load tools (docs/slippage.md). Not a
// tool on its own. The book refuses any buy, sell, swap or liquidity op whose
// limit is 0, so every tool signs one, derived from a fresh quote of the live
// book plus the default slippage, exactly as the web app does
// (shared/slippage.js).
//
// `get(path)` is the tool's own GET helper and must resolve to the parsed JSON
// body (it may throw on an error status). A quote that cannot be had throws,
// unless the caller passes `fallback`: only drill orders that are meant to be
// refused for another reason (allowlist, caps, a closed market) do, so that
// reason, not the price, is what the drill checks.

import { SLIPPAGE, maxPriceFromQuote, minOutFromQuote } from '../shared/slippage.js'

export { SLIPPAGE, maxPriceFromQuote, minOutFromQuote }

/** A per-unit limit no real fill reaches; still > 0, so the book accepts it. */
export const NO_PRICE_CAP = 1n << 62n
/** The smallest floor the book accepts; never binding. */
export const ANY_FLOOR = 1n

export const BUY_BPS = SLIPPAGE.DEFAULT_BPS.order // 5%: a pay-per-order buy waits ~20 minutes
export const SELL_BPS = SLIPPAGE.DEFAULT_BPS.instant // 1%: a sell settles when it is sent
export const LP_BPS = SLIPPAGE.DEFAULT_BPS.lp // 1%

const big = (v) => BigInt(v ?? 0)

async function attempt(fn, fallback, what) {
  try {
    return await fn()
  } catch (err) {
    if (fallback !== undefined) return fallback
    throw new Error(`${what}: no quote to derive the limit from (${err.message ?? err})`)
  }
}

/** maxPricePerUnit for a buy of `atomic` XMR: the quote's average price plus `bps`. */
export function quotedBuyLimit(get, assetId, atomic, { bps = BUY_BPS, fallback } = {}) {
  return attempt(
    async () => {
      const q = await get(`/api/quote?asset=${assetId}&side=buy&atomic=${big(atomic)}`)
      if (q?.error) throw new Error(q.error)
      return maxPriceFromQuote({ spentAtomic: big(q.spentAtomic), unitsOut: big(q.unitsOut) }, bps)
    },
    fallback,
    'buy limit',
  )
}

/**
 * maxPricePerUnit for a buy of `atomic` placed in a batch with `aheadAtomic`
 * of other buys that may fill before it (a swarm, concurrent orders): the
 * quoted average price of the LAST `atomic` of the batch total, plus `bps`.
 * A lone buy is aheadAtomic = 0, the same as quotedBuyLimit.
 */
export function quotedBatchBuyLimit(get, assetId, atomic, aheadAtomic, { bps = BUY_BPS, fallback } = {}) {
  return attempt(
    async () => {
      const quote = async (a) => {
        const q = await get(`/api/quote?asset=${assetId}&side=buy&atomic=${a}`)
        if (q?.error) throw new Error(q.error)
        return { spentAtomic: big(q.spentAtomic), unitsOut: big(q.unitsOut) }
      }
      const all = await quote(big(aheadAtomic) + big(atomic))
      let ahead = { spentAtomic: 0n, unitsOut: 0n }
      if (big(aheadAtomic) > 0n) ahead = await quote(big(aheadAtomic)).catch(() => ahead)
      return maxPriceFromQuote({ spentAtomic: all.spentAtomic - ahead.spentAtomic, unitsOut: all.unitsOut - ahead.unitsOut }, bps)
    },
    fallback,
    'batch buy limit',
  )
}

/** minProceeds for selling `units`: the quoted payout less `bps`. */
export function quotedSellFloor(get, assetId, units, { bps = SELL_BPS, fallback } = {}) {
  return attempt(
    async () => {
      const q = await get(`/api/quote?asset=${assetId}&side=sell&units=${big(units)}`)
      if (q?.error) throw new Error(q.error)
      return minOutFromQuote(big(q.payoutAtomic), bps)
    },
    fallback,
    'sell floor',
  )
}

/**
 * minProceeds for selling `units` in a burst with `aheadUnits` of other sells
 * that may settle first: the quoted net of the LAST `units` of the burst,
 * less its own exit fee, less `bps`.
 */
export function quotedBatchSellFloor(get, assetId, units, aheadUnits, { bps = SELL_BPS, fallback } = {}) {
  return attempt(
    async () => {
      const quote = async (u) => {
        const q = await get(`/api/quote?asset=${assetId}&side=sell&units=${u}`)
        if (q?.error) throw new Error(q.error)
        return q
      }
      const all = await quote(big(aheadUnits) + big(units))
      let net = big(all.payoutAtomic)
      if (big(aheadUnits) > 0n) {
        const ahead = await quote(big(aheadUnits))
        // payout = gross - trading fees - one exit fee, so the difference is
        // this note's net with no exit fee in it; take its own fee off once.
        net = big(all.payoutAtomic) - big(ahead.payoutAtomic) - big(all.exitFeeAtomic)
      }
      return minOutFromQuote(net, bps)
    },
    fallback,
    'batch sell floor',
  )
}

/** minShares for a deposit of `atomic` XMR (plus `units` for two-sided). */
export function quotedLpAddFloor(get, assetId, atomic, { units = 0n, bps = LP_BPS, fallback } = {}) {
  return attempt(
    async () => {
      const q = await get(`/api/lp/quote?asset=${assetId}&side=add&atomic=${big(atomic)}&units=${big(units)}`)
      if (q?.error) throw new Error(q.error)
      return minOutFromQuote(big(q.shares), bps)
    },
    fallback,
    'deposit floor',
  )
}

/** { minAtomic, minUnits } for withdrawing `shares`. */
export function quotedLpRemoveFloors(get, assetId, shares, { zapOut = false, bps = LP_BPS, fallback } = {}) {
  return attempt(
    async () => {
      const q = await get(`/api/lp/quote?asset=${assetId}&side=remove&shares=${big(shares)}${zapOut ? '&zap=1' : ''}`)
      if (q?.error) throw new Error(q.error)
      const units = big(q.unitsToNote)
      return {
        minAtomic: minOutFromQuote(big(q.payoutAtomic), bps),
        minUnits: zapOut ? 0n : units > 0n ? minOutFromQuote(units, bps) : ANY_FLOOR,
      }
    },
    fallback,
    'withdrawal floors',
  )
}
