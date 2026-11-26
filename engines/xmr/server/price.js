// XMR/USD, for showing market cap and liquidity in money people think in.
//
// Two rules govern this file, and both come from the rest of the product.
//
// 1. THE SERVER FETCHES, NEVER THE BROWSER.
//    A client-side call to a price API hands every visitor's IP to a third
//    party, whether or not they care about the USD figure. We stripped every
//    external request out of this site on purpose; a price ticker is not a
//    good enough reason to put one back.
//
// 2. A STALE PRICE IS NEVER SHOWN AS CURRENT.
//    Every quote carries the time it was taken and the sources that agreed on
//    it. If the feed dies, the UI shows XMR only and says the USD figure is
//    unavailable. Showing yesterday's price with today's confidence is how
//    people end up making decisions on numbers that were never true.
//
// Multiple sources, median taken. One exchange having a bad minute should not
// move what we print next to somebody's holdings.

const SOURCES = [
  {
    name: 'kraken',
    url: 'https://api.kraken.com/0/public/Ticker?pair=XMRUSD',
    parse: (json) => {
      const pair = Object.values(json?.result ?? {})[0]
      return Number(pair?.c?.[0])
    },
  },
  {
    name: 'bitfinex',
    url: 'https://api-pub.bitfinex.com/v2/ticker/tXMRUSD',
    parse: (json) => Number(json?.[6]),
  },
  {
    name: 'kucoin',
    url: 'https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=XMR-USDT',
    parse: (json) => Number(json?.data?.price),
  },
]

/**
 * The terminal ticker's other two prices, same rules: the server fetches, a
 * dead feed says so. SOL from two exchanges, median. $MOONERO only trades on
 * Solana, so its one source is Jupiter's public price API, named as such.
 */
export const SOL_SOURCES = [
  { name: 'kraken', url: 'https://api.kraken.com/0/public/Ticker?pair=SOLUSD', parse: (json) => Number(Object.values(json?.result ?? {})[0]?.c?.[0]) },
  { name: 'bitfinex', url: 'https://api-pub.bitfinex.com/v2/ticker/tSOLUSD', parse: (json) => Number(json?.[6]) },
]
export const MOONERO_MINT = '5urtZSdyA4NreUvNatq4ZV14djo5ohuWNG415YxBpump'
export const MOONERO_SOURCES = [
  { name: 'jupiter', url: `https://lite-api.jup.ag/price/v3?ids=${MOONERO_MINT}`, parse: (json) => Number(json?.[MOONERO_MINT]?.usdPrice) },
]

/** Anything outside this is treated as a broken feed, not a market move. */
const SANE_RANGE = { min: 1, max: 100_000 }

export const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 0) return null
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export class PriceFeed {
  constructor({ ttlMs = 60_000, timeoutMs = 6_000, fetchImpl = fetch, sources = SOURCES, range = SANE_RANGE } = {}) {
    this.range = range
    this.ttlMs = ttlMs
    this.timeoutMs = timeoutMs
    this.fetch = fetchImpl
    this.sources = sources
    this.cached = null
    this.inflight = null
  }

  /** Cached quote, refreshed at most once per TTL. Never throws. */
  async get() {
    if (this.cached && Date.now() - this.cached.at < this.ttlMs) return this.cached
    if (this.inflight) return this.inflight
    this.inflight = this.#refresh().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  async #refresh() {
    const results = await Promise.all(
      this.sources.map(async (source) => {
        try {
          const res = await this.fetch(source.url, {
            signal: AbortSignal.timeout(this.timeoutMs),
            headers: { accept: 'application/json' },
          })
          if (!res.ok) return { name: source.name, ok: false, reason: `HTTP ${res.status}` }
          const value = source.parse(await res.json())
          if (!Number.isFinite(value) || value < this.range.min || value > this.range.max) {
            return { name: source.name, ok: false, reason: 'price outside a sane range' }
          }
          return { name: source.name, ok: true, usd: value }
        } catch (err) {
          return { name: source.name, ok: false, reason: String(err.message ?? err).slice(0, 80) }
        }
      }),
    )

    const good = results.filter((r) => r.ok)
    if (good.length === 0) {
      // Keep the last good quote around, clearly marked stale, so a caller can
      // decide whether to show it. Never silently present it as current.
      const quote = {
        usd: this.cached?.usd ?? null,
        at: this.cached?.at ?? 0,
        sources: [],
        failures: results.map((r) => `${r.name}: ${r.reason}`),
        available: false,
        stale: Boolean(this.cached),
      }
      this.cached = this.cached ? { ...this.cached, failures: quote.failures } : null
      return quote
    }

    const usd = median(good.map((r) => r.usd))
    const spread = good.length > 1 ? (Math.max(...good.map((r) => r.usd)) - Math.min(...good.map((r) => r.usd))) / usd : 0

    this.cached = {
      usd,
      at: Date.now(),
      sources: good.map((r) => ({ name: r.name, usd: r.usd })),
      failures: results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.reason}`),
      available: true,
      stale: false,
      // A wide spread means the sources disagree. Worth surfacing rather than
      // hiding behind a median that looks authoritative.
      spread,
      disagreement: spread > 0.02,
    }
    return this.cached
  }
}

const ATOMIC = 1_000_000_000_000n

/**
 * Convert atomic XMR to USD cents, in integers.
 *
 * Cents rather than floats because this ends up next to somebody's holdings,
 * and a float creeping into a money display is how 12.399999999 gets printed.
 */
export function atomicToCents(atomic, usdPerXmr) {
  if (!Number.isFinite(usdPerXmr) || usdPerXmr <= 0) return null
  // usdPerXmr is a decimal from an exchange; scale it to an integer of
  // hundredths of a cent so the multiplication stays exact.
  const scaled = BigInt(Math.round(usdPerXmr * 10_000))
  return (BigInt(atomic) * scaled) / (ATOMIC * 100n)
}

export const formatUsd = (cents) => {
  if (cents === null || cents === undefined) return null
  const n = Number(cents) / 100
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}k`
  if (n >= 1) return `$${n.toFixed(2)}`
  if (n > 0) return `$${n.toFixed(4)}`
  return '$0'
}

/**
 * The numbers a token page should show, in both currencies.
 *
 * Three figures matter here and only one of them is the one everybody quotes:
 *
 *   marketCap      spot x circulating. The fantasy number. You cannot
 *                  actually sell everything at spot.
 *   collectiveExit what every holder together would receive if they all sold
 *                  right now. The real number, and one a normal DEX cannot
 *                  compute because it does not know its own holders.
 *   reserve        the Monero actually held against those positions.
 */
export function marketValuation({ market, collectiveExitAtomic, usdPerXmr }) {
  const spot = BigInt(market.spotAtomic ?? 0n)
  const circulating = BigInt(market.circulatingUnits ?? 0n)
  const reserve = BigInt(market.reserveAtomic ?? 0n)
  const marketCap = spot * circulating
  const exit = BigInt(collectiveExitAtomic ?? 0n)

  const ratio = (a, b) => (b === 0n ? null : Number((a * 10_000n) / b) / 10_000)

  return {
    spotAtomic: spot,
    marketCapAtomic: marketCap,
    reserveAtomic: reserve,
    collectiveExitAtomic: exit,
    fullyDilutedAtomic: spot * BigInt(market.supply ?? 0n),

    // What fraction of the paper value could actually be realised.
    realisableRatio: ratio(exit, marketCap),
    // Reserve against what is owed. By construction this must be at least 1;
    // if it ever drops below, the book is insolvent and should say so loudly.
    solvencyRatio: ratio(reserve, exit),
    // The familiar screener metric, kept because people expect it.
    capToLiquidity: ratio(marketCap, reserve),

    usd: usdPerXmr
      ? {
          rate: usdPerXmr,
          marketCapCents: atomicToCents(marketCap, usdPerXmr),
          reserveCents: atomicToCents(reserve, usdPerXmr),
          collectiveExitCents: atomicToCents(exit, usdPerXmr),
          fullyDilutedCents: atomicToCents(spot * BigInt(market.supply ?? 0n), usdPerXmr),
        }
      : null,
  }
}
