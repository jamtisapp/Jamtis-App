// Candles. Pure functions: rows in, candles out, no database and no clock of
// its own so every number in a chart can be traced back to a fill.
//
// Two rules govern this file.
//
//   Money stays BigInt. A price here is atomic-per-unit, the same integer the
//   book writes into `fills.price_per_unit`. Nothing is divided into a Number on
//   the way through, because a chart is allowed to be approximate but the
//   number it was drawn from is not.
//
//   A bucket with no trades is still a bucket. Dropping it would leave the
//   chart's time axis unevenly spaced while still looking evenly spaced, which
//   is a lie about when a move happened. Empty buckets carry the previous close
//   forward as a flat candle with zero volume and a trade count of zero, so
//   "nothing traded here" is visible rather than hidden.

/** Supported bucket widths, in milliseconds. */
export const INTERVALS = Object.freeze({
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
})

export const INTERVAL_IDS = Object.freeze(Object.keys(INTERVALS))

export class OhlcError extends Error {
  constructor(message) {
    super(message)
    this.status = 400
  }
}

export function intervalMs(interval) {
  const step = INTERVALS[String(interval)]
  if (!step) {
    throw new OhlcError(
      `interval must be one of ${INTERVAL_IDS.join(', ')}, got ${JSON.stringify(String(interval))}`,
    )
  }
  return step
}

/**
 * Start of the bucket a timestamp falls in. Buckets are anchored to the Unix
 * epoch in UTC, so the same trade lands in the same bucket on every machine
 * regardless of the viewer's timezone.
 */
export function bucketStart(ms, step) {
  return Math.floor(Number(ms) / step) * step
}

/**
 * The [from, to] bucket range a request covers, so the route, the tests and the
 * browser all agree on the window without each deriving it.
 *
 * `to` is the bucket containing `now`; `from` is `limit - 1` buckets earlier.
 * That bound is what keeps `aggregate` cheap: it only ever walks `limit`
 * buckets, no matter how old the market is.
 */
export function candleWindow({ interval, limit = 200, now = Date.now() }) {
  const step = intervalMs(interval)
  const count = Math.max(1, Math.trunc(Number(limit)))
  const to = bucketStart(now, step)
  return { step, from: to - (count - 1) * step, to, count }
}

/**
 * Normalises one trade row. Accepts the shape `Book.fills()` returns
 * (camelCase, BigInt) and the raw SQLite row (snake_case, TEXT), because the
 * route reads rows directly and the tests are easier to read in the former.
 */
function toTrade(row, index) {
  const at = Number(row.at ?? row.created_at)
  if (!Number.isFinite(at)) throw new OhlcError('a fill needs a numeric timestamp')
  const priceRaw = row.pricePerUnit ?? row.price_per_unit
  const price = BigInt(priceRaw ?? 0)
  return {
    index,
    at,
    price,
    // A fill with no price would flatten a candle to zero and make the whole
    // chart unreadable, so it is a bad row rather than a datapoint.
    units: BigInt(row.units ?? 0),
    atomic: BigInt(row.atomic ?? 0),
  }
}

/**
 * Aggregates fills into candles.
 *
 * @param {Array} rows            fills, in any order
 * @param {object} opts
 * @param {string} opts.interval  one of INTERVAL_IDS
 * @param {number} opts.from      first bucket start, ms
 * @param {number} opts.to        last bucket start, ms
 * @param {bigint|null} [opts.priorClose]
 *   Close carried in from before `from`, as atomic-per-unit. Without it, a
 *   window whose trades all happened earlier has nothing to draw and comes back
 *   empty, which is the honest answer rather than a flat line at zero.
 * @returns {Array<{openTime:number,open:bigint,high:bigint,low:bigint,close:bigint,volumeAtomic:bigint,volumeUnits:bigint,trades:number}>}
 */
export function aggregate(rows, { interval, from, to, priorClose = null }) {
  const step = intervalMs(interval)
  const start = bucketStart(from, step)
  const end = bucketStart(to, step)
  if (end < start) throw new OhlcError('the candle window ends before it starts')

  const trades = (rows ?? []).map(toTrade)
  // Ascending by time, and by input order within the same millisecond so two
  // fills in one block keep the order the book recorded them in. `fills.id`
  // ascending is that order; the route reads rows in it.
  trades.sort((a, b) => a.at - b.at || a.index - b.index)

  const buckets = new Map()
  let carried = priorClose === null ? null : BigInt(priorClose)
  for (const t of trades) {
    const key = bucketStart(t.at, step)
    if (key < start) {
      // Older than the window. It still decides where the first candle opens.
      carried = t.price
      continue
    }
    if (key > end) continue
    const b = buckets.get(key)
    if (!b) {
      buckets.set(key, {
        openTime: key,
        open: t.price,
        high: t.price,
        low: t.price,
        close: t.price,
        volumeAtomic: t.atomic,
        volumeUnits: t.units,
        trades: 1,
      })
      continue
    }
    if (t.price > b.high) b.high = t.price
    if (t.price < b.low) b.low = t.price
    b.close = t.price
    b.volumeAtomic += t.atomic
    b.volumeUnits += t.units
    b.trades += 1
  }

  // Nothing traded in or before this window: there is no price to draw, and
  // inventing one is worse than an empty chart with a message on it.
  if (buckets.size === 0 && carried === null) return []

  const out = []
  let close = carried
  for (let t = start; t <= end; t += step) {
    const b = buckets.get(t)
    if (b) {
      out.push(b)
      close = b.close
      continue
    }
    // Before the first trade in a market's life there is no price yet, so those
    // leading buckets are left out entirely rather than filled with a guess.
    if (close === null) continue
    out.push({
      openTime: t,
      open: close,
      high: close,
      low: close,
      close,
      volumeAtomic: 0n,
      volumeUnits: 0n,
      trades: 0,
    })
  }
  return out
}

/**
 * The numbers a header, a tooltip or a screen reader needs, derived from the
 * candles themselves so no caller has to re-reduce them and get it slightly
 * different. `changeBps` is signed and in basis points, which keeps it exact:
 * a percentage would have to be a float.
 */
export function summarise(candles) {
  if (!candles?.length) {
    return {
      first: null,
      last: null,
      high: null,
      low: null,
      changeBps: null,
      volumeAtomic: 0n,
      volumeUnits: 0n,
      trades: 0,
      tradedCandles: 0,
    }
  }
  let high = candles[0].high
  let low = candles[0].low
  let volumeAtomic = 0n
  let volumeUnits = 0n
  let trades = 0
  let tradedCandles = 0
  for (const c of candles) {
    if (c.high > high) high = c.high
    if (c.low < low) low = c.low
    volumeAtomic += c.volumeAtomic
    volumeUnits += c.volumeUnits
    trades += c.trades
    if (c.trades > 0) tradedCandles += 1
  }
  const open = candles[0].open
  const close = candles[candles.length - 1].close
  return {
    first: candles[0].openTime,
    last: candles[candles.length - 1].openTime,
    open,
    close,
    high,
    low,
    changeBps: open === 0n ? null : ((close - open) * 10_000n) / open,
    volumeAtomic,
    volumeUnits,
    trades,
    tradedCandles,
  }
}
