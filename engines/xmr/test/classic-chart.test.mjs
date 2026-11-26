import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { formatPrice, ownMarkers, toRows } from '../web/js/classic-chart.js'
import { stellarClass } from '../web/js/stellar.js'

test('your own buys and sells become markers snapped to the candle they fell in', () => {
  const A = 'aa'.repeat(32)
  const notes = [
    { assetId: A, createdAt: 125_000, soldAt: 245_000 },
    { assetId: 'bb'.repeat(32), createdAt: 125_000 },
    { assetId: A, createdAt: 10_000 },
  ]
  const m = ownMarkers(notes, A, 60_000, 60)
  assert.deepEqual(m.map((x) => [x.time, x.text]), [[120, 'You bought'], [240, 'You sold']])
})

test('a multi-note sell and its change note draw one sell marker, no extra buy', () => {
  const A = 'aa'.repeat(32)
  const notes = [
    { assetId: A, createdAt: 60_000, soldAt: 300_500 },
    { assetId: A, createdAt: 61_000, soldAt: 301_000 },
    { assetId: A, createdAt: 301_200, changeOf: 'x' },
  ]
  const m = ownMarkers(notes, A, 60_000, 0)
  assert.deepEqual(m.map((x) => [x.time, x.text]), [[60, 'You bought ×2'], [300, 'You sold']])
})

test('stellar class reads only real trades', () => {
  assert.equal(stellarClass({ buys: 0, sells: 0 }).name, 'Protostar')
  assert.equal(stellarClass({ buys: 3, sells: 1, changeBps: '6000', buyVolumeAtomic: '9', sellVolumeAtomic: '1' }).name, 'Supernova')
  assert.equal(stellarClass({ buys: 3, sells: 1, changeBps: '1500', buyVolumeAtomic: '1', sellVolumeAtomic: '9' }).name, 'Ignition')
  assert.equal(stellarClass({ buys: 1, sells: 3, changeBps: '-2500', buyVolumeAtomic: '1', sellVolumeAtomic: '9' }).name, 'Collapsing')
  assert.equal(stellarClass({ buys: 1, sells: 3, changeBps: '-800', buyVolumeAtomic: '1', sellVolumeAtomic: '9' }).name, 'Cooling')
  assert.equal(stellarClass({ buys: 2, sells: 1, changeBps: '200', buyVolumeAtomic: '9', sellVolumeAtomic: '1' }).name, 'Accreting')
  assert.equal(stellarClass({ buys: 2, sells: 2, changeBps: '0', buyVolumeAtomic: '1', sellVolumeAtomic: '1' }).name, 'Main sequence')
})

test('tiny prices read the way pump.fun shows them', () => {
  assert.equal(formatPrice(0.000002058), '0.0₅2058')
  assert.equal(formatPrice(0.0000123), '0.0₄123')
  assert.equal(formatPrice(0.0123), '0.012300')
  assert.equal(formatPrice(1.5), '1.5000')
  assert.equal(formatPrice(0), '0')
})

test('candles start at the first trade and convert atomic to XMR', () => {
  const flat = (t) => ({ openTime: t, open: '2000000', high: '2000000', low: '2000000', close: '2000000', volumeAtomic: '0', trades: 0 })
  const candles = [...Array.from({ length: 50 }, (_, i) => flat(i * 60_000)), { openTime: 50 * 60_000, open: '2000000', high: '2100000', low: '1900000', close: '2050000', volumeAtomic: '1000000000', trades: 1 }]
  const rows = toRows(candles)
  assert.equal(rows.length, 4, 'three lead-in periods plus the traded one')
  assert.deepEqual(rows[0], { time: 2820, empty: true }, 'a period with no trades draws no candle')
  const last = rows.at(-1)
  assert.equal(last.time, 3000)
  assert.equal(last.close, 2050000 / 1e12)
  assert.equal(last.volume, 0.001)
  assert.equal(last.up, true)
})

test('a candle opens at the previous traded close, so a lone trade still has a body', () => {
  const c = (t, price) => ({ openTime: t * 60_000, open: price, high: price, low: price, close: price, volumeAtomic: '1', trades: 1 })
  const rows = toRows([c(0, '1000000'), { openTime: 60_000, trades: 0 }, c(2, '2000000'), c(3, '1500000')])
  assert.deepEqual(rows.filter((r) => !r.empty).map((r) => [r.open * 1e12, r.close * 1e12, r.up]), [
    [1000000, 1000000, true],
    [1000000, 2000000, true],
    [2000000, 1500000, false],
  ])
  assert.equal(rows[2].low * 1e12, 1000000)
})

test('the chart library is vendored locally under its license (no third-party request)', () => {
  const lib = new URL('../web/vendor/lightweight-charts.js', import.meta.url)
  assert.ok(existsSync(lib))
  assert.match(readFileSync(lib, 'utf8').slice(0, 300), /Lightweight Charts.*v4\.2\.3[\s\S]*Apache License 2\.0/)
  assert.ok(existsSync(new URL('../web/vendor/lightweight-charts.LICENSE.txt', import.meta.url)))
  const src = readFileSync(new URL('../web/js/classic-chart.js', import.meta.url), 'utf8')
  assert.match(src, /'\/vendor\/lightweight-charts\.js'/)
  assert.doesNotMatch(src, /https?:\/\//)
})
