// Price limits for tests (docs/slippage.md). The book refuses a buy, sell,
// swap or liquidity op whose limit is 0, so every test that trades signs one.
//
// Shared helpers derive a real limit from a fresh quote plus slippage, the
// way the web app and the tools do (shared/slippage.js). NO_PRICE_CAP and
// ANY_FLOOR are for tests that are about something else (a refund, a
// replay, a protection) and must not be refused or refunded on price: they
// are valid limits the book accepts, just never binding.

import { maxPriceFromQuote, minOutFromQuote, SLIPPAGE } from '../shared/slippage.js'
import { quoteBuy, quoteSell } from '../server/curve.js'

/** A per-unit price limit no real fill reaches (still > 0, so accepted). */
export const NO_PRICE_CAP = 1n << 62n
/** The smallest floor the book accepts: never binding. */
export const ANY_FLOOR = 1n

export const DEFAULT_BUY_BPS = SLIPPAGE.DEFAULT_BPS.order
export const DEFAULT_INSTANT_BPS = SLIPPAGE.DEFAULT_BPS.instant
export const DEFAULT_LP_BPS = SLIPPAGE.DEFAULT_BPS.lp

/**
 * maxPricePerUnit for a buy of `atomic` XMR: the quote's average price plus
 * `bps`. When no quote exists for that amount (below the minimum, a closed
 * market), the order is going to be refused or refunded for that reason, so
 * the cap must not be the reason: NO_PRICE_CAP.
 */
export function buyLimit(book, assetId, atomic, bps = DEFAULT_BUY_BPS) {
  try {
    const market = book.market(assetId)
    const q = quoteBuy(market, BigInt(atomic))
    if (q.unitsOut <= 0n) return NO_PRICE_CAP
    return maxPriceFromQuote(q, bps)
  } catch {
    return NO_PRICE_CAP
  }
}

/** minProceeds for selling `units`: the quoted payout less `bps`, at least 1. */
export function sellFloor(book, assetId, units, bps = DEFAULT_INSTANT_BPS) {
  try {
    const q = quoteSell(book.market(assetId), BigInt(units), book.exitFeeQuote().atomic)
    return q.payoutAtomic > 0n ? minOutFromQuote(q.payoutAtomic, bps) : ANY_FLOOR
  } catch {
    return ANY_FLOOR
  }
}

/** minShares for a deposit of `atomic` XMR (and `units` for two-sided). */
export function lpAddFloor(book, assetId, atomic, units = 0n, bps = DEFAULT_LP_BPS) {
  try {
    const q = book.quoteLpAdd(assetId, BigInt(atomic), BigInt(units))
    return q.shares > 0n ? minOutFromQuote(q.shares, bps) : ANY_FLOOR
  } catch {
    return ANY_FLOOR
  }
}

/** { minAtomic, minUnits } for withdrawing `shares`. */
export function lpRemoveFloors(book, assetId, shares, zapOut = false, bps = DEFAULT_LP_BPS) {
  try {
    const q = book.quoteLpRemove(assetId, BigInt(shares), zapOut)
    const units = BigInt(q.unitsToNote ?? 0n)
    return {
      minAtomic: q.payoutAtomic > 0n ? minOutFromQuote(q.payoutAtomic, bps) : ANY_FLOOR,
      minUnits: zapOut ? 0n : units > 0n ? minOutFromQuote(units, bps) : ANY_FLOOR,
    }
  } catch {
    return { minAtomic: ANY_FLOOR, minUnits: zapOut ? 0n : ANY_FLOOR }
  }
}

/** minUnitsOut for a route (XMR in) or a unit swap (units in). */
export function routeFloor(book, { assets, atomic = null, units = null }, bps = DEFAULT_BUY_BPS) {
  try {
    const q = book.pairs.quoteRoute({ assets, atomic: atomic === null ? null : BigInt(atomic), units: units === null ? null : BigInt(units) })
    return q.unitsOut > 0n ? minOutFromQuote(q.unitsOut, bps) : ANY_FLOOR
  } catch {
    return ANY_FLOOR
  }
}

/** minShares for a pair deposit. */
export function pairAddFloor(book, pairId, unitsA, unitsB, bps = DEFAULT_LP_BPS) {
  try {
    const q = book.pairs.quoteLpAdd(pairId, unitsA, unitsB)
    return q.shares > 0n ? minOutFromQuote(q.shares, bps) : ANY_FLOOR
  } catch {
    return ANY_FLOOR
  }
}

/** { minUnitsA, minUnitsB } for a pair withdrawal. */
export function pairRemoveFloors(book, pairId, shares, bps = DEFAULT_LP_BPS) {
  try {
    const q = book.pairs.quoteLpRemove(pairId, shares)
    const a = BigInt(q.outA ?? 0n)
    const b = BigInt(q.outB ?? 0n)
    return { minUnitsA: a > 0n ? minOutFromQuote(a, bps) : ANY_FLOOR, minUnitsB: b > 0n ? minOutFromQuote(b, bps) : ANY_FLOOR }
  } catch {
    return { minUnitsA: ANY_FLOOR, minUnitsB: ANY_FLOOR }
  }
}
