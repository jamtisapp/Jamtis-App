// The chart's only data source: this book's own /api/candles.
//
// The engine this widget came from shipped adapters for Hyperliquid, Binance and
// GeckoTerminal. Every one of them is a request to somebody else's server made
// from the visitor's browser, which hands their IP address to a third party for
// the privilege of drawing a candle. On a Monero product that is not a trade-off
// worth making, so those adapters are not used and this is the only source that
// exists here. Nothing in this file talks to another origin.
//
// Shape expected by the engine (see createVoxelChart):
//
//   resolve(symbol)                       -> symbol info, for onReady
//   history({ symbol, resolution, to, countBack }) -> bars ascending
//   stream({ symbol, resolution, onBar }) -> stop function
//
// A bar is `{ time: ms, open, high, low, close, volume }` in Numbers, because
// WebGL geometry is floats and there is no way around that. The integers those
// floats came from stay exact everywhere it matters: the API sends atomic
// strings, the tape and the buy panel format those strings as BigInt, and this
// conversion happens once, at the last possible moment, for pixels only.

/** Atomic units (piconero) per XMR. */
const ATOMIC_PER_XMR = 1_000_000_000_000

/**
 * The engine's resolution ids are TradingView's. Ours are the interval ids the
 * API speaks. Both are accepted so the widget's own default ('60') works
 * unchanged and the terminal can pass '1h' directly.
 */
const RESOLUTIONS = {
  '1m': '1m', 1: '1m',
  '5m': '5m', 5: '5m',
  '15m': '15m', 15: '15m',
  '1h': '1h', 60: '1h',
  '4h': '4h', 240: '4h',
  '1d': '1d', D: '1d', '1D': '1d',
}

export const INTERVALS = ['1m', '5m', '15m', '1h', '4h', '1d']

export const LABELS = {
  '1m': '1 minute',
  '5m': '5 minutes',
  '15m': '15 minutes',
  '1h': '1 hour',
  '4h': '4 hours',
  '1d': '1 day',
}

export function toInterval(resolution) {
  const id = RESOLUTIONS[String(resolution)]
  if (!id) throw new Error(`this book has no ${resolution} candles; pick one of ${INTERVALS.join(', ')}`)
  return id
}

/** An empty market is an expected state, not a failure, so it is labelled. */
export class NoTrades extends Error {
  constructor(message = 'this coin has no trades yet, so there is no chart to draw') {
    super(message)
    this.code = 'empty'
  }
}

/**
 * Atomic-per-unit to XMR, for pixels and labels only. Never for arithmetic.
 * The chart library takes doubles, so a float is unavoidable at the end; the
 * split keeps it from being worse than it must be. Number(BigInt) of the whole
 * amount rounds everything above 2^53 atomic (~9007 XMR) before dividing;
 * whole XMR and the 12-digit fraction each fit a double exactly.
 */
export const atomicToXmr = (atomic) => {
  const a = BigInt(atomic)
  const neg = a < 0n
  const abs = neg ? -a : a
  const per = BigInt(ATOMIC_PER_XMR)
  const v = Number(abs / per) + Number(abs % per) / ATOMIC_PER_XMR
  return neg ? -v : v
}

const toBar = (c) => ({
  time: Number(c.openTime),
  open: atomicToXmr(c.open),
  high: atomicToXmr(c.high),
  low: atomicToXmr(c.low),
  close: atomicToXmr(c.close),
  volume: atomicToXmr(c.volumeAtomic),
  // Carried through so a caller can tell a real candle from a bucket where
  // nothing traded. The chart draws both; the text alternative says which.
  trades: Number(c.trades ?? 0),
})

/**
 * @param {object} [opts]
 * @param {function} [opts.fetchImpl]  injectable for tests
 * @param {number}   [opts.pollMs]     how often the forming candle is re-read
 * @param {function} [opts.onSummary]  called with the payload behind the drawn bars
 * @param {function} [opts.onTick]     called with each polled candle payload
 * @param {function} [opts.onError]    called when a poll fails
 */
export function xmrpadFeed({
  fetchImpl = (...a) => fetch(...a),
  pollMs = 5000,
  onSummary,
  onTick,
  onError,
} = {}) {
  async function get(params) {
    const url = new URL('/api/candles', location.origin)
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v))
    }
    let res
    try {
      res = await fetchImpl(url.pathname + url.search)
    } catch (err) {
      throw new Error(`the book is unreachable (${err.message})`)
    }
    let body = null
    try {
      body = await res.json()
    } catch {
      throw new Error(`/api/candles returned a response that was not JSON (HTTP ${res.status})`)
    }
    if (!res.ok || body.success === false) {
      throw new Error(body?.error ?? `/api/candles failed with HTTP ${res.status}`)
    }
    return body.data
  }

  return {
    id: 'xmrpad',

    /**
     * There is nothing to look up: the symbol is the market's asset id and the
     * candle route already refuses one it does not know. Returning the little
     * the engine reads keeps it from making a second request per chart switch.
     */
    async resolve(symbol) {
      return {
        ticker: symbol,
        name: symbol,
        description: 'jamtis coin',
        type: 'crypto',
        session: '24x7',
        timezone: 'Etc/UTC',
        exchange: 'xmrpad',
        format: 'price',
        minmov: 1,
        pricescale: 1_000_000_000_000,
        has_intraday: true,
        supported_resolutions: INTERVALS,
        data_status: 'streaming',
      }
    },

    async history({ symbol, resolution, to, countBack }) {
      const interval = toInterval(resolution)
      const limit = Math.min(1000, Math.max(1, Math.trunc(countBack || 200)))
      // The engine works in seconds; the API in milliseconds.
      const data = await get({
        asset: symbol,
        interval,
        limit,
        to: to ? Math.trunc(to) * 1000 : undefined,
      })
      if (!data.candles.length) throw new NoTrades()
      // Only the payload the drawn bars came from is reported, so a caller
      // rendering a text alternative describes the same window the chart shows.
      onSummary?.(data)
      return data.candles.map(toBar)
    },

    /**
     * No WebSocket: this book has no push channel, and opening one for a chart
     * that changes when a Monero payment confirms would be more machinery than
     * the problem needs. Polling two candles is enough to both update the
     * forming bucket and close the one before it when the clock rolls over.
     */
    stream({ symbol, resolution, onBar }) {
      const interval = toInterval(resolution)
      let stopped = false
      const timer = setInterval(async () => {
        if (stopped) return
        try {
          const data = await get({ asset: symbol, interval, limit: 2 })
          if (stopped) return
          for (const c of data.candles) onBar(toBar(c))
          onTick?.(data)
        } catch (err) {
          onError?.(err)
        }
      }, pollMs)
      return () => {
        stopped = true
        clearInterval(timer)
      }
    },
  }
}
