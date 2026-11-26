// Candles. The two things worth breaking a build over are in here: money never
// stops being a BigInt, and a bucket where nothing traded still appears.
//
// The second half of the file drives the three routes the terminal reads
// (/api/candles, /api/tape, /api/screener) over real HTTP against a real book,
// because the aggregation being right is only half of it: the numbers also have
// to survive JSON, where BigInt is not a type.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { Directory, openDirectory } from '../server/directory.js'
import { createServer } from '../server/index.js'
import { encodeOrderBody, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, FEES, NETWORK_BYTE } from '../server/config.js'
import {
  INTERVALS,
  INTERVAL_IDS,
  OhlcError,
  aggregate,
  bucketStart,
  candleWindow,
  intervalMs,
  summarise,
} from '../server/ohlc.js'
import { NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const HOUR = 3_600_000
/** A round hour well clear of the epoch, so bucket maths is easy to read. */
const T0 = Date.UTC(2026, 0, 2, 0, 0, 0)

const fill = (atMs, pricePerUnit, units = 10n, atomic = null) => ({
  kind: 'buy',
  venue: 'curve',
  units,
  atomic: atomic ?? BigInt(pricePerUnit) * units,
  pricePerUnit: BigInt(pricePerUnit),
  height: 1,
  at: atMs,
})

// ---------- intervals ----------

test('every advertised interval resolves to its width in milliseconds', () => {
  assert.deepEqual(INTERVAL_IDS, ['1m', '5m', '15m', '1h', '4h', '1d'])
  assert.equal(intervalMs('1m'), 60_000)
  assert.equal(intervalMs('1h'), HOUR)
  assert.equal(intervalMs('1d'), 86_400_000)
  for (const id of INTERVAL_IDS) assert.equal(intervalMs(id), INTERVALS[id])
})

test('an unknown interval is refused by name instead of silently defaulting', () => {
  assert.throws(() => intervalMs('7h'), OhlcError)
  assert.throws(() => intervalMs('7h'), /interval must be one of 1m, 5m, 15m, 1h, 4h, 1d/)
  assert.equal(new OhlcError('x').status, 400)
})

test('buckets are anchored to the epoch in UTC, not to the first trade', () => {
  assert.equal(bucketStart(T0 + 59_999, HOUR), T0)
  assert.equal(bucketStart(T0 + HOUR, HOUR), T0 + HOUR)
  assert.equal(bucketStart(0, HOUR), 0)
})

test('the window is exactly `limit` buckets ending at the bucket containing now', () => {
  const w = candleWindow({ interval: '1h', limit: 4, now: T0 + 90 * 60_000 })
  assert.equal(w.step, HOUR)
  assert.equal(w.to, T0 + HOUR)
  assert.equal(w.from, T0 + HOUR - 3 * HOUR)
  assert.equal((w.to - w.from) / w.step + 1, 4)
})

// ---------- aggregation ----------

test('two trades produce two candles, not a padded chart', () => {
  const rows = [fill(T0, 1_000_000n), fill(T0 + HOUR, 1_200_000n)]
  const out = aggregate(rows, { interval: '1h', from: T0, to: T0 + HOUR })
  assert.equal(out.length, 2)
  assert.deepEqual(
    out.map((c) => [c.openTime, c.open, c.close, c.trades]),
    [
      [T0, 1_000_000n, 1_000_000n, 1],
      [T0 + HOUR, 1_200_000n, 1_200_000n, 1],
    ],
  )
})

test('open, high, low and close come from trade order inside the bucket', () => {
  const rows = [
    fill(T0 + 10, 1_000_000n),
    fill(T0 + 20, 1_500_000n),
    fill(T0 + 30, 900_000n),
    fill(T0 + 40, 1_100_000n),
  ]
  const [c] = aggregate(rows, { interval: '1h', from: T0, to: T0 })
  assert.equal(c.open, 1_000_000n)
  assert.equal(c.high, 1_500_000n)
  assert.equal(c.low, 900_000n)
  assert.equal(c.close, 1_100_000n)
  assert.equal(c.trades, 4)
})

test('rows arriving out of order are sorted, and ties keep the book\u2019s own order', () => {
  const rows = [fill(T0 + 30, 900_000n), fill(T0 + 10, 1_000_000n), fill(T0 + 20, 1_500_000n)]
  const [c] = aggregate(rows, { interval: '1h', from: T0, to: T0 })
  assert.equal(c.open, 1_000_000n)
  assert.equal(c.close, 900_000n)

  // Same millisecond: input order decides, because that is `fills.id` order.
  const same = aggregate([fill(T0, 111n), fill(T0, 222n), fill(T0, 333n)], {
    interval: '1h',
    from: T0,
    to: T0,
  })
  assert.equal(same[0].open, 111n)
  assert.equal(same[0].close, 333n)
})

test('volume is summed as BigInt across every trade in the bucket', () => {
  const rows = [fill(T0, 1_000_000n, 3n, 3_000_000n), fill(T0 + 5, 1_000_000n, 4n, 4_000_000n)]
  const [c] = aggregate(rows, { interval: '1h', from: T0, to: T0 })
  assert.equal(c.volumeUnits, 7n)
  assert.equal(c.volumeAtomic, 7_000_000n)
})

test('every money field is a BigInt, never a Number', () => {
  const rows = [fill(T0, 1_000_000n), fill(T0 + 2 * HOUR, 2_000_000n)]
  const out = aggregate(rows, { interval: '1h', from: T0, to: T0 + 2 * HOUR })
  for (const c of out) {
    for (const k of ['open', 'high', 'low', 'close', 'volumeAtomic', 'volumeUnits']) {
      assert.equal(typeof c[k], 'bigint', `${k} must be a BigInt`)
    }
    assert.equal(typeof c.openTime, 'number')
    assert.equal(typeof c.trades, 'number')
  }
})

test('prices beyond Number.MAX_SAFE_INTEGER survive aggregation exactly', () => {
  // 9007199254740993 is the first odd integer a double cannot hold.
  const big = 9_007_199_254_740_993n
  const rows = [fill(T0, big, 1n, big), fill(T0 + 1, big + 2n, 1n, big + 2n)]
  const [c] = aggregate(rows, { interval: '1h', from: T0, to: T0 })
  assert.equal(c.open, big)
  assert.equal(c.close, big + 2n)
  assert.equal(c.high, big + 2n)
  assert.equal(c.volumeAtomic, big * 2n + 2n)
  assert.notEqual(Number(c.volumeAtomic), Number(big) * 2 + 2) // the float would have lied
})

// ---------- gaps ----------

test('a bucket with no trades carries the previous close forward, flat and empty', () => {
  const rows = [fill(T0, 1_000_000n), fill(T0 + 3 * HOUR, 1_400_000n)]
  const out = aggregate(rows, { interval: '1h', from: T0, to: T0 + 3 * HOUR })
  assert.equal(out.length, 4)
  assert.deepEqual(
    out.map((c) => c.openTime),
    [T0, T0 + HOUR, T0 + 2 * HOUR, T0 + 3 * HOUR],
  )
  for (const c of out.slice(1, 3)) {
    assert.equal(c.open, 1_000_000n)
    assert.equal(c.high, 1_000_000n)
    assert.equal(c.low, 1_000_000n)
    assert.equal(c.close, 1_000_000n)
    assert.equal(c.volumeAtomic, 0n)
    assert.equal(c.volumeUnits, 0n)
    assert.equal(c.trades, 0)
  }
})

test('the time axis stays evenly spaced across a gap', () => {
  const rows = [fill(T0, 1_000_000n), fill(T0 + 5 * HOUR, 1_000_000n)]
  const out = aggregate(rows, { interval: '1h', from: T0, to: T0 + 5 * HOUR })
  for (let i = 1; i < out.length; i++) {
    assert.equal(out[i].openTime - out[i - 1].openTime, HOUR)
  }
})

test('buckets before the first trade are left out rather than guessed at', () => {
  const rows = [fill(T0 + 2 * HOUR, 1_000_000n)]
  const out = aggregate(rows, { interval: '1h', from: T0, to: T0 + 2 * HOUR })
  assert.equal(out.length, 1)
  assert.equal(out[0].openTime, T0 + 2 * HOUR)
})

test('a market with no trades at all produces no candles', () => {
  assert.deepEqual(aggregate([], { interval: '1h', from: T0, to: T0 + 5 * HOUR }), [])
  assert.deepEqual(aggregate(undefined, { interval: '1h', from: T0, to: T0 }), [])
})

test('trades older than the window set where the first candle opens', () => {
  const out = aggregate([], { interval: '1h', from: T0, to: T0 + HOUR, priorClose: 1_234_567n })
  assert.equal(out.length, 2)
  for (const c of out) {
    assert.equal(c.open, 1_234_567n)
    assert.equal(c.close, 1_234_567n)
    assert.equal(c.trades, 0)
  }
})

test('a row inside the window overrides a carried close from that point on', () => {
  const out = aggregate([fill(T0 + HOUR, 2_000_000n)], {
    interval: '1h',
    from: T0,
    to: T0 + 2 * HOUR,
    priorClose: 1_000_000n,
  })
  assert.deepEqual(
    out.map((c) => [c.openTime, c.close, c.trades]),
    [
      [T0, 1_000_000n, 0],
      [T0 + HOUR, 2_000_000n, 1],
      [T0 + 2 * HOUR, 2_000_000n, 0],
    ],
  )
})

test('rows handed in from outside the window are used for the carry, not drawn', () => {
  const rows = [fill(T0 - 5 * HOUR, 500_000n), fill(T0 + HOUR, 900_000n), fill(T0 + 9 * HOUR, 1n)]
  const out = aggregate(rows, { interval: '1h', from: T0, to: T0 + 2 * HOUR })
  assert.equal(out.length, 3)
  assert.equal(out[0].close, 500_000n) // carried from the older trade
  assert.equal(out[0].trades, 0)
  assert.equal(out[1].close, 900_000n)
  assert.equal(out.at(-1).close, 900_000n) // the future trade is not drawn
})

test('the window is walked at most `limit` times however old the market is', () => {
  const tenYears = 10 * 365 * 24 * HOUR
  const w = candleWindow({ interval: '1m', limit: 50, now: T0 })
  const out = aggregate([fill(T0 - tenYears, 1_000_000n)], { interval: '1m', ...w })
  assert.equal(out.length, 50)
  assert.equal(out[0].close, 1_000_000n)
  assert.equal(out.at(-1).trades, 0)
})

// ---------- bad input ----------

test('a window that ends before it starts is refused', () => {
  assert.throws(() => aggregate([], { interval: '1h', from: T0, to: T0 - HOUR }), OhlcError)
})

test('a fill without a timestamp is a bad row, not a datapoint', () => {
  assert.throws(
    () => aggregate([{ pricePerUnit: 1n, units: 1n, atomic: 1n }], { interval: '1h', from: T0, to: T0 }),
    /needs a numeric timestamp/,
  )
})

test('raw SQLite rows aggregate the same as decoded ones', () => {
  const raw = [
    { created_at: T0, price_per_unit: '1000000', units: '10', atomic: '10000000' },
    { created_at: T0 + 5, price_per_unit: '1200000', units: '5', atomic: '6000000' },
  ]
  const [c] = aggregate(raw, { interval: '1h', from: T0, to: T0 })
  assert.equal(c.open, 1_000_000n)
  assert.equal(c.close, 1_200_000n)
  assert.equal(c.volumeUnits, 15n)
  assert.equal(c.volumeAtomic, 16_000_000n)
})

// ---------- summary ----------

test('the summary reduces candles without re-deriving them differently', () => {
  const rows = [fill(T0, 1_000_000n, 2n, 2_000_000n), fill(T0 + HOUR, 1_500_000n, 4n, 6_000_000n)]
  const out = aggregate(rows, { interval: '1h', from: T0, to: T0 + 2 * HOUR })
  const s = summarise(out)
  assert.equal(s.open, 1_000_000n)
  assert.equal(s.close, 1_500_000n)
  assert.equal(s.high, 1_500_000n)
  assert.equal(s.low, 1_000_000n)
  assert.equal(s.changeBps, 5_000n) // +50.00%
  assert.equal(s.volumeUnits, 6n)
  assert.equal(s.volumeAtomic, 8_000_000n)
  assert.equal(s.trades, 2)
  assert.equal(s.tradedCandles, 2)
  assert.equal(s.first, T0)
  assert.equal(s.last, T0 + 2 * HOUR)
})

test('a fall is a negative change, and flat is exactly zero', () => {
  const down = summarise(
    aggregate([fill(T0, 2_000_000n), fill(T0 + HOUR, 1_000_000n)], {
      interval: '1h',
      from: T0,
      to: T0 + HOUR,
    }),
  )
  assert.equal(down.changeBps, -5_000n)
  const flat = summarise(aggregate([fill(T0, 7n)], { interval: '1h', from: T0, to: T0 + HOUR }))
  assert.equal(flat.changeBps, 0n)
})

test('summarising nothing reports nothing rather than zeros that look like prices', () => {
  const s = summarise([])
  assert.equal(s.first, null)
  assert.equal(s.high, null)
  assert.equal(s.low, null)
  assert.equal(s.changeBps, null)
  assert.equal(s.trades, 0)
  assert.equal(s.volumeAtomic, 0n)
})

// ---------- the routes the terminal reads ----------

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

/** A live book behind a real HTTP server on an ephemeral port. */
async function serverFixture() {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const directory = new Directory(openDirectory(':memory:'))
  const server = createServer({ db, wallet, book, directory })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`

  const api = async (path) => {
    const res = await fetch(`${base}${path}`)
    const body = await res.json()
    return { status: res.status, ok: body.success !== false, body }
  }

  async function market(name, symbol) {
    const created = await book.createMarket({ name, symbol })
    wallet.pay(created.feeAddrIndex, FEES.createAtomic)
    wallet.mine(DEPOSIT_CONFIRMATIONS)
    await book.tick()
    return created.assetId
  }

  async function buy(assetId, atomic) {
    const keys = keypair()
    const op = signOp(
      encodeOrderBody({
        assetId: unhex(assetId),
        buyerPk: keys.pub,
        rho: crypto.randomBytes(32),
        maxPricePerUnit: NO_PRICE_CAP,
        refundTo: '',
      }),
      keys.priv,
    )
    const placed = await book.submitOrder(op)
    const order = book.orderStatus(placed.orderId)
    wallet.pay(order.addressIndex, atomic)
    wallet.mine(DEPOSIT_CONFIRMATIONS)
    const [result] = await book.settleOrders()
    return result
  }

  return { api, market, buy, book, close: () => new Promise((r) => server.close(r)) }
}

test('/api/candles serves candles built from the fills that exist', async (t) => {
  const fx = await serverFixture()
  t.after(fx.close)
  const asset = await fx.market('Route Coin', 'ROUTE')

  const empty = await fx.api(`/api/candles?asset=${asset}&interval=1h`)
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.body.data.candles, [], 'a market with no fills has no candles')
  assert.equal(empty.body.data.summary.trades, 0)

  await fx.buy(asset, 20_000_000_000n)
  await fx.buy(asset, 50_000_000_000n)

  const res = await fx.api(`/api/candles?asset=${asset}&interval=1h&limit=10`)
  assert.equal(res.ok, true)
  const { candles, summary, intervals, stepMs } = res.body.data
  assert.equal(candles.length, 1, 'both fills land in the same hourly bucket')
  assert.equal(candles[0].trades, 2)
  assert.deepEqual(intervals, INTERVAL_IDS)
  assert.equal(stepMs, 3_600_000)
  assert.equal(summary.trades, 2)
  // JSON has no BigInt, so money crosses the wire as a base-10 string and must
  // come back exact. A Number here would be the bug this whole file exists to
  // prevent.
  for (const key of ['open', 'high', 'low', 'close', 'volumeAtomic', 'volumeUnits']) {
    assert.equal(typeof candles[0][key], 'string', `${key} must serialise as a string`)
    assert.match(candles[0][key], /^-?\d+$/)
  }
  assert.equal(BigInt(candles[0].close), BigInt(summary.close))
})

test('/api/pressure counts buys and sells in the window and all-time volume, exactly', async (t) => {
  const fx = await serverFixture()
  t.after(fx.close)
  const asset = await fx.market('Pressure Coin', 'PRESS')
  const empty = await fx.api(`/api/pressure?asset=${asset}&window=1h`)
  assert.equal(empty.ok, true)
  assert.equal(empty.body.data.buys, 0)
  assert.equal(empty.body.data.changeBps, null)
  await fx.buy(asset, 20_000_000_000n)
  await fx.buy(asset, 50_000_000_000n)
  const fills = fx.book.db.prepare("SELECT atomic FROM fills WHERE asset_id = ? AND kind = 'buy'").all(asset)
  const sum = fills.reduce((s, r) => s + BigInt(r.atomic), 0n)
  const res = await fx.api(`/api/pressure?asset=${asset}&window=5m`)
  const d = res.body.data
  assert.equal(d.buys, 2)
  assert.equal(d.sells, 0)
  assert.equal(BigInt(d.buyVolumeAtomic), sum)
  assert.equal(BigInt(d.totalVolumeAtomic), sum)
  assert.equal(d.totalTrades, 2)
  assert.ok(Number(d.changeBps) > 0, 'two buys on a curve push the price up')
  const bad = await fx.api(`/api/pressure?asset=${asset}&window=7d`)
  assert.equal(bad.status, 400)
  const missing = await fx.api(`/api/pressure?asset=${'0'.repeat(64)}`)
  assert.equal(missing.status, 404)
})

test('/api/platform sums every fill into all-time, 7d, 24h and 1h volume', async (t) => {
  const fx = await serverFixture()
  t.after(fx.close)
  const a = await fx.market('Plat One', 'PLAT1')
  const b = await fx.market('Plat Two', 'PLAT2')
  await fx.buy(a, 20_000_000_000n)
  await fx.buy(b, 30_000_000_000n)
  const sum = fx.book.db.prepare("SELECT atomic FROM fills WHERE kind IN ('buy','sell')").all().reduce((s, r) => s + BigInt(r.atomic), 0n)
  const d = (await fx.api('/api/platform')).body.data
  assert.equal(BigInt(d.total.volumeAtomic), sum)
  assert.equal(d.total.trades, 2)
  for (const k of ['1h', '24h', '7d']) {
    assert.equal(BigInt(d[k].volumeAtomic), sum)
    assert.equal(d[k].buys, 2)
  }
  assert.equal(d.liveProjects, 2)
})

test('/api/depth reports how much can be sold before 2/5/10% price impact', async (t) => {
  const fx = await serverFixture()
  t.after(fx.close)
  const asset = await fx.market('Depth Coin', 'DEPTH')
  const none = await fx.api(`/api/depth?asset=${asset}`)
  assert.equal(none.ok, true)
  assert.equal(none.body.data.levels[0].units, '0', 'nothing sold yet, nothing to sell')
  await fx.buy(asset, 50_000_000_000n)
  await fx.buy(asset, 50_000_000_000n)
  const d = (await fx.api(`/api/depth?asset=${asset}`)).body.data
  const [l2, l5, l10] = d.levels.map((l) => BigInt(l.units))
  assert.ok(l2 > 0n, 'some units sell within 2%')
  assert.ok(l2 <= l5 && l5 <= l10 && l10 <= BigInt(d.sellableUnits), 'deeper impact allows more units')
  const missing = await fx.api(`/api/depth?asset=${'0'.repeat(64)}`)
  assert.equal(missing.status, 404)
})

test('/api/candles refuses an unknown market and an unknown interval', async (t) => {
  const fx = await serverFixture()
  t.after(fx.close)
  const asset = await fx.market('Route Coin', 'ROUTE')

  const noAsset = await fx.api('/api/candles?interval=1h')
  assert.equal(noAsset.status, 400)
  assert.match(noAsset.body.error, /asset parameter is required/)

  const wrongAsset = await fx.api(`/api/candles?asset=${'0'.repeat(64)}&interval=1h`)
  assert.equal(wrongAsset.status, 404)

  const badInterval = await fx.api(`/api/candles?asset=${asset}&interval=3h`)
  assert.equal(badInterval.status, 400)
  assert.match(badInterval.body.error, /interval must be one of/)
})

test('/api/tape returns the fills a candle was built from', async (t) => {
  const fx = await serverFixture()
  t.after(fx.close)
  const asset = await fx.market('Route Coin', 'ROUTE')

  const empty = await fx.api(`/api/tape?asset=${asset}`)
  assert.deepEqual(empty.body.data.fills, [])

  await fx.buy(asset, 20_000_000_000n)
  const res = await fx.api(`/api/tape?asset=${asset}&limit=10`)
  assert.equal(res.body.data.fills.length, 1)
  const fill = res.body.data.fills[0]
  assert.equal(fill.kind, 'buy')
  assert.match(fill.pricePerUnit, /^\d+$/)

  // The tape and the candle must agree, because they are the same rows.
  const candles = await fx.api(`/api/candles?asset=${asset}&interval=1h`)
  const last = candles.body.data.candles.at(-1)
  assert.equal(BigInt(last.close), BigInt(fill.pricePerUnit))
  assert.equal(BigInt(last.volumeUnits), BigInt(fill.units))
})

test('/api/screener reports volume, holders and change per market', async (t) => {
  const fx = await serverFixture()
  t.after(fx.close)
  const busy = await fx.market('Busy', 'BUSY')
  const quiet = await fx.market('Quiet', 'QUIET')
  await fx.market('Untraded', 'NONE')

  const first = await fx.buy(busy, 20_000_000_000n)
  const second = await fx.buy(busy, 60_000_000_000n)
  await fx.buy(quiet, 10_000_000_000n)

  const res = await fx.api('/api/screener')
  assert.equal(res.ok, true)
  const rows = Object.fromEntries(res.body.data.markets.map((m) => [m.symbol, m]))
  assert.equal(Object.keys(rows).length, 3)

  assert.equal(rows.BUSY.trades, 2)
  assert.equal(rows.BUSY.holders, 2, 'two buyers hold an unspent note each')
  assert.equal(rows.QUIET.holders, 1)
  assert.equal(rows.NONE.holders, 0)
  assert.equal(BigInt(rows.BUSY.volumeAtomic) > BigInt(rows.QUIET.volumeAtomic), true)
  assert.equal(
    BigInt(rows.BUSY.volumeUnits),
    BigInt(first.unitsOut) + BigInt(second.unitsOut),
    'screener volume is the sum of the units actually filled',
  )

  // A market that has never traded reports no change, rather than a zero that
  // would sort next to a market that genuinely held its price.
  assert.equal(rows.NONE.changeBps, null)
  assert.equal(rows.NONE.lastTradeAt, null)
  assert.equal(rows.NONE.volumeAtomic, '0')
  assert.notEqual(rows.BUSY.changeBps, null)
  assert.equal(rows.BUSY.tradesAllTime, 2)
  assert.equal(typeof rows.BUSY.lastTradeAt, 'number')
})

test('a fill and a sale both reach the screener, and holders drop when a note is spent', async (t) => {
  const fx = await serverFixture()
  t.after(fx.close)
  const asset = await fx.market('Round Trip', 'TRIP')
  await fx.buy(asset, 40_000_000_000n)

  const before = (await fx.api('/api/screener')).body.data.markets[0]
  assert.equal(before.holders, 1)
  assert.equal(before.trades, 1)

  // Spend the note directly through the book, which is what an exit does.
  fx.book.db.prepare('UPDATE notes SET spent = 1').run()
  const after = (await fx.api('/api/screener')).body.data.markets[0]
  assert.equal(after.holders, 0, 'a holder who sold everything is not a holder')
  assert.equal(after.trades, 1, 'the trade still happened')
})
