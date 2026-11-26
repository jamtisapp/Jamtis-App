// Slippage: how far a price may move before a trade is refused or refunded.
//
// One pure module, loaded by the browser (/shared/slippage.js), the tools and
// the tests, so the limit a page signs and the limit a rehearsal signs come
// from the same arithmetic. The book itself only checks that a limit EXISTS
// (server/slippage.js); what the limit is stays the signer's choice.
// docs/slippage.md has the whole design.

/** Settings in basis points (100 bps = 1%). */
export const SLIPPAGE = Object.freeze({
  MIN_BPS: 50, // 0.5%
  MAX_BPS: 2_000, // 20%
  WARN_ABOVE_BPS: 1_000, // a warning shows above 10%
  DEFAULT_BPS: Object.freeze({
    // A pay-per-order buy waits for its deposit to confirm (~20 minutes), so
    // the price has time to move: 5%.
    order: 500,
    // In-app balance trades fill at once: 1%.
    instant: 100,
    // Liquidity adds and withdrawals: 1%.
    lp: 100,
  }),
})

export const SLIPPAGE_KINDS = Object.freeze(Object.keys(SLIPPAGE.DEFAULT_BPS))

const BPS = 10_000n

/** A setting forced into [MIN_BPS, MAX_BPS]; anything unreadable is the default for `kind`. */
export function clampSlippageBps(bps, kind = 'order') {
  const fallback = SLIPPAGE.DEFAULT_BPS[kind] ?? SLIPPAGE.DEFAULT_BPS.order
  const n = Number(bps)
  if (!Number.isFinite(n)) return fallback
  return Math.min(SLIPPAGE.MAX_BPS, Math.max(SLIPPAGE.MIN_BPS, Math.round(n)))
}

export const slippageWarning = (bps) => Number(bps) > SLIPPAGE.WARN_ABOVE_BPS

/** "5%" or "0.5%". */
export const slippageLabel = (bps) => `${(Number(bps) / 100).toFixed(Number(bps) % 100 === 0 ? 0 : 1)}%`

/**
 * The most to pay per unit (maxPricePerUnit): the quoted average price,
 * spentAtomic / unitsOut, raised by `bps` and rounded up. Never 0, because 0
 * is "no limit" and the book refuses it.
 */
export function maxPriceFromQuote({ spentAtomic, unitsOut }, bps) {
  const spent = BigInt(spentAtomic)
  const units = BigInt(unitsOut)
  if (units <= 0n) throw new Error('the quote buys no units, so there is no price to limit')
  const b = BigInt(clampSlippageBps(bps))
  const num = spent * (BPS + b)
  const den = units * BPS
  const limit = (num + den - 1n) / den
  return limit > 0n ? limit : 1n
}

/**
 * The least to accept (minProceeds, minUnitsOut, minShares, minAtomic ...):
 * the quoted amount lowered by `bps` and rounded down, never below 1.
 */
export function minOutFromQuote(quoted, bps) {
  const q = BigInt(quoted)
  if (q <= 0n) throw new Error('the quote returns nothing, so there is no floor to set')
  const b = BigInt(clampSlippageBps(bps))
  const floor = (q * (BPS - b)) / BPS
  return floor > 0n ? floor : 1n
}

// ---------------------------------------------------------------- storage

const KEY_PREFIX = 'xmrpad.slippage.v1.'

/**
 * A short, non-reversible id for a wallet: FNV-1a over the recovery seed, so
 * the setting follows the wallet without the storage key repeating any of the
 * seed. Used until a multi-wallet id exists (docs/slippage.md).
 */
export function walletIdFromSeed(seedHex) {
  let h = 0x811c9dc5
  for (const ch of `XPAD-SLIPPAGE-V1:${String(seedHex ?? '')}`) {
    h ^= ch.charCodeAt(0)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

export const slippageKey = (walletId) => `${KEY_PREFIX}${String(walletId || 'default')}`

/** { order, instant, lp } in bps for one wallet; defaults where unset. */
export function loadSlippage(storage, walletId) {
  let saved = {}
  try {
    saved = JSON.parse(storage?.getItem?.(slippageKey(walletId)) ?? storage?.get?.(slippageKey(walletId)) ?? '{}') ?? {}
  } catch {
    saved = {}
  }
  const out = {}
  for (const kind of SLIPPAGE_KINDS) {
    out[kind] = saved[kind] === undefined ? SLIPPAGE.DEFAULT_BPS[kind] : clampSlippageBps(saved[kind], kind)
  }
  return out
}

/** Store one wallet's setting for one kind; returns the clamped value stored. */
export function saveSlippage(storage, walletId, kind, bps) {
  if (!SLIPPAGE_KINDS.includes(kind)) throw new Error(`unknown slippage kind ${kind}`)
  const next = { ...loadSlippage(storage, walletId), [kind]: clampSlippageBps(bps, kind) }
  const text = JSON.stringify(next)
  if (typeof storage?.setItem === 'function') storage.setItem(slippageKey(walletId), text)
  else storage?.set?.(slippageKey(walletId), text)
  return next[kind]
}

// ---------------------------------------------------------------- words

export const buyLimitSentence = (bps) =>
  `If the price moves more than ${slippageLabel(bps)} before your order fills, you get a full refund.`

/** `amount` is already formatted, e.g. "0.0123". */
export const sellFloorSentence = (amount) => `You get at least ${amount} XMR or the sale does not happen.`
