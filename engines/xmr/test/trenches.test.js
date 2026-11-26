// The terminal's trenches: the /api/trenches and /api/ticker reads over real
// HTTP against a real book, and the pure rules the page runs before a quick buy
// (web/js/trenches-core.js): amount parsing, the confirm step, the column rule,
// search and the keyboard shortcuts.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { Directory, openDirectory } from '../server/directory.js'
import { createServer, tickerEntry } from '../server/index.js'
import { encodeOrderBody, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, FEES, NETWORK_BYTE } from '../server/config.js'
import { PriceFeed } from '../server/price.js'
import { CRASH, crashFrom, crashLabel } from '../server/trenches.js'
import { NO_PRICE_CAP } from './limits.mjs'
import {
  ATOMIC, CLOSE_BPS, DAY_MS, DEFAULT_PRESETS, MAX_QUICK_ATOMIC,
  PENDING_TTL_MS, age, cleanFilter, columnAmount, columns, crashText, decodeFilter, encodeFilter, fireAlerts, fundingStage, launchChip, makePending, needsFunding, passesFilter, readPending, requote, sanitizeIds, fmtChange, fmtDate, fmtNum, fmtXmr, formatXmr, keyAction, matches, moonPath, parseXmr, quickBuyCheck, sanitizePresets,
} from '../web/js/trenches-core.js'

setNetworkByte(NETWORK_BYTE)

function keypair() {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

const fakeFeed = (usd, name = 'test') => new PriceFeed({ sources: [{ name, url: 'x', parse: () => usd }], fetchImpl: async () => ({ ok: true, json: async () => ({}) }), range: { min: 1e-12, max: 1e6 } })

async function fixture() {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const directory = new Directory(openDirectory(':memory:'))
  const ticker = { xmr: fakeFeed(600, 'kraken'), sol: fakeFeed(97.5, 'bitfinex'), moonero: fakeFeed(0.0000123, 'jupiter') }
  const server = createServer({ db, wallet, book, directory, ticker })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const api = async (path) => (await (await fetch(base + path)).json()).data
  async function market(name, symbol) {
    const created = await book.createMarket({ name, symbol })
    wallet.pay(created.feeAddrIndex, FEES.createAtomic)
    wallet.mine(DEPOSIT_CONFIRMATIONS)
    await book.tick()
    return created.assetId
  }
  async function buy(assetId, atomic, keys = keypair()) {
    const op = signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho: crypto.randomBytes(32), maxPricePerUnit: NO_PRICE_CAP, refundTo: '' }), keys.priv)
    const placed = await book.submitOrder(op)
    wallet.pay(book.orderStatus(placed.orderId).addressIndex, atomic)
    wallet.mine(DEPOSIT_CONFIRMATIONS)
    const [result] = await book.settleOrders()
    return result
  }
  return { api, base, market, buy, book, close: () => new Promise((r) => server.close(r)) }
}

// ---------------------------------------------------------------- /api/trenches

test('/api/trenches reports holders, buys/sells, top-10 share, creator share and progress per coin', async (t) => {
  const fx = await fixture()
  t.after(fx.close)
  const busy = await fx.market('Busy Coin', 'BUSY')
  await fx.market('Fresh Coin', 'FRESH')
  const whale = keypair()
  await fx.buy(busy, 30_000_000_000n, whale)
  await fx.buy(busy, 10_000_000_000n)
  await fx.buy(busy, 10_000_000_000n, whale)

  const view = await fx.api('/api/trenches')
  const rows = Object.fromEntries(view.markets.map((m) => [m.symbol, m]))
  assert.equal(rows.BUSY.buys, 3)
  assert.equal(rows.BUSY.sells, 0)
  assert.equal(rows.BUSY.holderKeys, 2, 'holders are counted per key')
  assert.equal(rows.BUSY.top10Bps, 10_000, 'two keys are the whole top 10')
  assert.equal(rows.FRESH.top10Bps, null, 'no holders: no share, not a zero')
  assert.equal(rows.FRESH.holderKeys, 0)
  assert.ok(rows.BUSY.progressBps > 0 && rows.BUSY.progressBps < 10_000)
  assert.equal(rows.BUSY.graduated, false)
  assert.equal(rows.BUSY.graduatedAt, null)
  assert.equal(typeof rows.BUSY.creatorBps, 'number')
  assert.match(String(rows.BUSY.volumeAtomic), /^\d+$/, 'money crosses JSON as a base-10 string')
  assert.equal(BigInt(rows.BUSY.volumeAtomic) > 0n, true)
  assert.match(view.counting.dev, /not shown/, 'the response says why there is no dev share')
})

test('/api/trenches top-10 share is a real share when there are more than ten keys', async (t) => {
  const fx = await fixture()
  t.after(fx.close)
  const asset = await fx.market('Wide Coin', 'WIDE')
  for (let i = 0; i < 12; i++) await fx.buy(asset, 5_000_000_000n)
  const row = (await fx.api('/api/trenches')).markets[0]
  assert.equal(row.holderKeys, 12)
  assert.ok(row.top10Bps > 7_000 && row.top10Bps < 10_000, `top10Bps ${row.top10Bps}`)
})

test('/api/trenches dates a graduation at the buy that crossed the curve', async (t) => {
  const fx = await fixture()
  t.after(fx.close)
  const asset = await fx.market('Moon Coin', 'MOON')
  await fx.buy(asset, 12n * ATOMIC)
  const row = (await fx.api('/api/trenches')).markets[0]
  assert.equal(row.graduated, true)
  assert.equal(row.progressBps, 10_000)
  assert.equal(row.graduatedAtSource, 'last-curve-fill')
  assert.equal(typeof row.graduatedAt, 'number')
  assert.ok(Math.abs(Date.now() - row.graduatedAt) < 60_000)
})

// ---------------------------------------------------------------- /api/ticker

test('/api/ticker names the source of every price', async (t) => {
  const fx = await fixture()
  t.after(fx.close)
  const tk = await fx.api('/api/ticker')
  assert.equal(tk.xmr.usd, 600)
  assert.deepEqual(tk.xmr.sources, ['kraken'])
  assert.equal(tk.sol.usd, 97.5)
  assert.equal(tk.moonero.usd, 0.0000123)
  assert.deepEqual(tk.moonero.sources, ['jupiter'])
})

test('a dead or stale feed is reported as unavailable, never as a price', async () => {
  const dead = new PriceFeed({ sources: [{ name: 'x', url: 'x', parse: () => NaN }], fetchImpl: async () => ({ ok: true, json: async () => ({}) }) })
  const e = await tickerEntry(dead)
  assert.equal(e.usd, null)
  assert.equal(e.available, false)
  const live = fakeFeed(5)
  await live.get()
  const old = await tickerEntry(live, { now: Date.now() + 11 * 60_000 })
  assert.equal(old.usd, null, 'older than ten minutes is not current')
})

// ---------------------------------------------------------------- quick-buy rules

test('quick-buy amounts parse exactly and refuse anything that is not a plain XMR amount', () => {
  assert.equal(parseXmr('0.05'), 50_000_000_000n)
  assert.equal(parseXmr('1'), ATOMIC)
  assert.equal(parseXmr('.5'), ATOMIC / 2n)
  assert.equal(parseXmr('0.000000000001'), 1n)
  for (const bad of ['', '0', '0.0', '-1', '1e3', 'abc', '0.0000000000001', '1,5', ' . ', 'Infinity', '1234567']) {
    assert.throws(() => parseXmr(bad), Error, `"${bad}" must be refused`)
  }
  assert.equal(formatXmr(parseXmr('0.25')), '0.25')
})

test('stored presets are checked: wrong length, junk or over the cap fall back to the defaults', () => {
  assert.deepEqual(sanitizePresets(['0.02', '0.04', '0.08', '0.16']), ['0.02', '0.04', '0.08', '0.16'])
  assert.deepEqual(sanitizePresets(['0.02', '0.04']), [...DEFAULT_PRESETS])
  assert.deepEqual(sanitizePresets(['0.02', 'x', '0.08', '0.16']), [...DEFAULT_PRESETS])
  assert.deepEqual(sanitizePresets(['0.02', '0.04', '0.08', '9']), [...DEFAULT_PRESETS])
  assert.deepEqual(sanitizePresets(null), [...DEFAULT_PRESETS])
})

test('a quick buy needs a balance that covers it, and larger buys ask for a review', () => {
  const base = { balanceAtomic: 2n * ATOMIC, confirmAboveAtomic: parseXmr('0.1') }
  assert.deepEqual(quickBuyCheck({ ...base, amountAtomic: parseXmr('0.05') }), { ok: true, confirm: false })
  assert.deepEqual(quickBuyCheck({ ...base, amountAtomic: parseXmr('0.1') }), { ok: true, confirm: false }, 'at the threshold: no review')
  assert.deepEqual(quickBuyCheck({ ...base, amountAtomic: parseXmr('0.25') }), { ok: true, confirm: true })
  assert.equal(quickBuyCheck({ ...base, amountAtomic: 3n * ATOMIC }).ok, false)
  assert.match(quickBuyCheck({ ...base, amountAtomic: 3n * ATOMIC }).reason, /balance has 2 XMR/)
  assert.match(quickBuyCheck({ amountAtomic: ATOMIC, balanceAtomic: null }).reason, /Add XMR/)
  assert.match(quickBuyCheck({ ...base, amountAtomic: MAX_QUICK_ATOMIC + 1n }).reason, /stop at 5 XMR/)
  assert.equal(quickBuyCheck({ ...base, amountAtomic: 0n }).ok, false)
  assert.match(quickBuyCheck({ ...base, amountAtomic: 1n, minBuyAtomic: parseXmr('0.001') }).reason, /smallest buy/)
})

test('a quick buy is refused where the balance cannot be used, with the reason', () => {
  const ok = { amountAtomic: parseXmr('0.05'), balanceAtomic: ATOMIC }
  assert.match(quickBuyCheck({ ...ok, privacy: true }).reason, /Max privacy mode/)
  assert.match(quickBuyCheck({ ...ok, balancesOn: false }).reason, /no in-app balance/)
  assert.match(quickBuyCheck({ ...ok, market: { fillMode: 'sealed' } }).reason, /sealed bids/)
  assert.match(quickBuyCheck({ ...ok, market: { settlementMode: 'escrow', outcome: '' } }).reason, /refunds everyone/)
  assert.match(quickBuyCheck({ ...ok, market: { frozen: true } }).reason, /paused/)
  assert.equal(quickBuyCheck({ ...ok, market: { settlementMode: 'escrow', outcome: 'succeeded' } }).ok, true)
})

// ---------------------------------------------------------------- columns, search, keys

test('coins land in New / Close to the pool / Graduated (24h), each sorted the way it is read', () => {
  const now = 10 * DAY_MS
  const m = (o) => ({ graduated: false, progressBps: 0, createdAt: now, graduatedAt: null, outcome: '', ...o })
  const cols = columns([
    m({ symbol: 'A', createdAt: now - 1000 }),
    m({ symbol: 'B', createdAt: now - 10 }),
    m({ symbol: 'C', progressBps: CLOSE_BPS }),
    m({ symbol: 'D', progressBps: 9000 }),
    m({ symbol: 'E', graduated: true, graduatedAt: now - 3600_000 }),
    m({ symbol: 'F', graduated: true, graduatedAt: now - 2 * DAY_MS }),
    m({ symbol: 'G', graduated: true, graduatedAt: null }),
    m({ symbol: 'H', outcome: 'failed' }),
    m({ symbol: 'I', progressBps: CLOSE_BPS - 1 }),
  ], now)
  assert.deepEqual(cols.fresh.map((x) => x.symbol).sort(), ['A', 'B', 'I'])
  assert.equal(cols.fresh[0].createdAt >= cols.fresh[1].createdAt, true)
  assert.equal(cols.fresh[cols.fresh.length - 1].symbol, 'A', 'newest first')
  assert.deepEqual(cols.close.map((x) => x.symbol), ['D', 'C'])
  assert.deepEqual(cols.graduated.map((x) => x.symbol), ['E'], 'older or undated graduates drop out')
})

test('search matches symbol, name or asset id, with or without $', () => {
  const coin = { symbol: 'MOON', name: 'Moon Coin', assetId: 'ab12cd' }
  assert.ok(matches(coin, '$moon'))
  assert.ok(matches(coin, 'coin'))
  assert.ok(matches(coin, 'AB12'))
  assert.ok(matches(coin, ''))
  assert.ok(!matches(coin, 'sun'))
})

test('shortcuts fire only when not typing and never with a modifier', () => {
  assert.deepEqual(keyAction({ key: '/' }), { type: 'search' })
  assert.deepEqual(keyAction({ key: 'b' }), { type: 'buy' })
  assert.deepEqual(keyAction({ key: '3' }), { type: 'preset', index: 2 })
  assert.deepEqual(keyAction({ key: 'j' }), { type: 'move', dy: 1 })
  assert.deepEqual(keyAction({ key: 'l' }), { type: 'column', dx: 1 })
  assert.deepEqual(keyAction({ key: 'p' }), { type: 'privacy' })
  assert.equal(keyAction({ key: 'b', targetTag: 'input' }), null, 'typing b in search must not buy')
  assert.equal(keyAction({ key: '1', editable: true }), null)
  assert.equal(keyAction({ key: 'b', ctrlKey: true }), null)
  assert.equal(keyAction({ key: '/', metaKey: true }), null)
  assert.deepEqual(keyAction({ key: 'Escape', targetTag: 'INPUT' }), { type: 'escape' }, 'escape always closes')
  assert.equal(keyAction({ key: '5' }), null)
})

test('age and the moon gauge', () => {
  assert.equal(age(0, 59_000), '59s')
  assert.equal(age(0, 5 * 60_000), '5m')
  assert.equal(age(0, 3 * 3600_000), '3h')
  assert.equal(age(0, 2 * DAY_MS), '2d')
  assert.equal(moonPath(0), '')
  assert.match(moonPath(1), /A10,10 0 1 1/)
  assert.match(moonPath(0.25), / 0 0 0 0,-10Z$/, 'a crescent sweeps inward')
  assert.match(moonPath(0.75), / 0 0 1 0,-10Z$/, 'a gibbous sweeps outward')
})

// ---------------------------------------------------------------- addendum: market data, metadata, number style

test('/api/trenches carries price, 24h change, liquidity and the coin metadata the drawer shows', async (t) => {
  const fx = await fixture()
  t.after(fx.close)
  const created = await fx.book.createMarket({
    name: 'Meta Coin',
    symbol: 'META',
    identity: { tagline: 'A coin with a story', description: 'Long words about the coin.', links: { x: '@metacoin', telegram: 't.me/metacoin_chat', website: 'https://meta.example' }, creator: { label: 'Meta team' } },
  })
  fx.book.wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  fx.book.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await fx.book.tick()
  const quiet = (await fx.api('/api/trenches')).markets.find((m) => m.symbol === 'META')
  assert.equal(quiet.changeBps, null, 'no fill in 24h: no change, not 0%')
  await fx.buy(created.assetId, 10_000_000_000n)
  await fx.buy(created.assetId, 40_000_000_000n)
  await new Promise((r) => setTimeout(r, 1600)) // past the shared 1.5 s read
  const m = (await fx.api('/api/trenches')).markets.find((x) => x.symbol === 'META')
  assert.ok(m.changeBps > 0, 'two buys on a curve: the price went up')
  assert.equal(m.liquidityVenue, 'curve')
  assert.equal(BigInt(m.liquidityAtomic), BigInt(m.reserveAtomic))
  assert.ok(BigInt(m.spotAtomic) > 0n)
  assert.equal(m.tagline, 'A coin with a story')
  assert.equal(m.description, 'Long words about the coin.')
  assert.deepEqual(m.links, { x: 'https://x.com/metacoin', telegram: 'https://t.me/metacoin_chat', website: 'https://meta.example' })
  assert.equal(m.creatorLabel, 'Meta team')
})

test('one number style: unit always shown, digits shrink as numbers grow, no "…"', () => {
  assert.equal(fmtNum(1234567), '1.23M')
  assert.equal(fmtNum(12345), '12.3K')
  assert.equal(fmtNum(1234), '1,234')
  assert.equal(fmtNum(123.4), '123')
  assert.equal(fmtNum(12.34), '12.3')
  assert.equal(fmtNum(1.234), '1.23')
  assert.equal(fmtNum(0.1234), '0.123')
  assert.equal(fmtNum(0.000000126), '0.0₆126', 'tiny prices keep three digits, zeros as a subscript')
  assert.equal(fmtNum(0.0000001), '0.0₆1')
  assert.equal(fmtNum(0.00045), '0.0₃45')
  assert.equal(fmtNum(0), '0')
  assert.equal(fmtNum(null), '—')
  assert.equal(fmtNum(NaN), '—')
  assert.equal(fmtXmr(19_800_000_000_000n), '19.8 XMR')
  assert.equal(fmtXmr('149000000000'), '0.149 XMR')
  assert.equal(fmtXmr(126n), '0.0₉126 XMR')
  assert.equal(fmtXmr(null), '—')
  assert.equal(fmtChange(1234), '+12.3%')
  assert.equal(fmtChange(-400), '−4%')
  assert.equal(fmtChange(0), '0%')
  assert.equal(fmtChange(null), '—')
  assert.equal(fmtChange(150_000), '+1500%')
  assert.equal(fmtDate(Date.UTC(2026, 9, 30, 14, 5)), '30 Oct 2026, 14:05 UTC')
  for (const v of [1e-12, 3.3e-9, 0.5, 7, 70, 7e3, 7e6]) assert.ok(!fmtNum(v).includes('…') && !/e[-+]/.test(fmtNum(v)), String(v))
})

// ---------------------------------------------------------------- r6: funnels pass

test('crash thresholds: 50% below the 15-minute high flags it, 90% is severe, a rise never does', () => {
  const now = 1_000_000_000
  const pts = [{ price: 1000n, at: now - 3 * 60_000 }, { price: 800n, at: now - 60_000 }]
  assert.equal(crashFrom(pts, 501n, now), null, '49.9% down is volatility, not a crash')
  const c = crashFrom(pts, 500n, now)
  assert.deepEqual([c.dropBps, c.level, c.minutes], [5000, 'crashed', 3])
  const s = crashFrom(pts, 20n, now)
  assert.equal(s.level, 'severe')
  assert.equal(crashLabel(s), 'Fell 98% in 3 min')
  assert.equal(crashFrom(pts, 1200n, now), null)
  assert.equal(crashFrom([], 1n, now), null)
  assert.equal(CRASH.WINDOW_MS, 15 * 60_000)
  assert.equal(crashText({ dropBps: 9876, minutes: 3 }), 'Fell 98% in 3 min')
})

test('/api/trenches flags a crash from the fills of the last 15 minutes, and quick buy then always asks first', async (t) => {
  const fx = await fixture()
  t.after(fx.close)
  const asset = await fx.market('Falling Coin', 'FALL')
  await fx.buy(asset, 10_000_000_000n)
  const spot = BigInt((await fx.api('/api/trenches')).markets[0].spotAtomic)
  // A fill at ten times today's price two minutes ago: the price now is 90% below it.
  fx.book.db.prepare("INSERT INTO fills (asset_id, kind, venue, units, atomic, price_per_unit, height, created_at) VALUES (?, 'buy', 'curve', '1', ?, ?, 1, ?)").run(asset, String(spot * 10n), String(spot * 10n), Date.now() - 120_000)
  await new Promise((r) => setTimeout(r, 1600))
  const m = (await fx.api('/api/trenches')).markets[0]
  assert.equal(m.crash.level, 'severe')
  assert.ok(m.crash.dropBps >= 8_999)
  const small = quickBuyCheck({ amountAtomic: parseXmr('0.01'), balanceAtomic: ATOMIC, market: m })
  assert.deepEqual(small, { ok: true, confirm: true, crash: true }, 'even a tiny buy of a crashed coin gets the review')
  assert.equal(quickBuyCheck({ amountAtomic: parseXmr('0.01'), balanceAtomic: ATOMIC, market: { ...m, crash: null } }).confirm, false)
})

test('/api/trenches: creator history by published key, launch → now shares and reused links', async (t) => {
  const fx = await fixture()
  t.after(fx.close)
  const pk = 'ab'.repeat(32)
  const mk = async (name, symbol, identity) => {
    const created = await fx.book.createMarket({ name, symbol, identity })
    fx.book.wallet.pay(created.feeAddrIndex, FEES.createAtomic)
    fx.book.wallet.mine(DEPOSIT_CONFIRMATIONS)
    await fx.book.tick()
    return created.assetId
  }
  const a = await mk('One', 'ONE', { creator: { label: 'Same hand', pubkey: pk }, links: { website: 'https://shared.example' } })
  await mk('Two', 'TWO', { creator: { label: 'Same hand', pubkey: pk }, links: { website: 'https://shared.example' } })
  await mk('Three', 'THREE', {})
  await fx.buy(a, 20_000_000_000n)
  await fx.buy(a, 20_000_000_000n)
  let rows = Object.fromEntries((await fx.api('/api/trenches')).markets.map((m) => [m.symbol, m]))
  assert.deepEqual([rows.ONE.creatorHistory.coins, rows.ONE.creatorHistory.graduated], [2, 0])
  assert.equal(rows.THREE.creatorHistory, null, 'no published key: unknown, not zero')
  assert.deepEqual(rows.ONE.reuse.links, [{ kind: 'website', others: 1 }])
  assert.equal(rows.THREE.reuse, null)
  const l = rows.ONE.launch
  assert.ok(l.hourBoughtBps > 0 && l.hourBoughtBps === l.hourLeftBps, 'nothing sold yet: all still held')
  assert.equal(l.blockBoughtBps, l.hourBoughtBps, 'both buys were in the first two minutes')
  fx.book.db.prepare("UPDATE notes SET spent = 1 WHERE rowid = (SELECT MIN(rowid) FROM notes WHERE asset_id = ?)").run(a)
  await new Promise((r) => setTimeout(r, 1600))
  rows = Object.fromEntries((await fx.api('/api/trenches')).markets.map((m) => [m.symbol, m]))
  assert.ok(rows.ONE.launch.hourLeftBps < rows.ONE.launch.hourBoughtBps, 'a sold early note lowers what is left')
  assert.equal(rows.TWO.launch, null, 'never traded: no launch figures')
})

test('/api/trenches/stream pushes the view as server-sent events', async (t) => {
  const fx = await fixture()
  t.after(fx.close)
  await fx.market('Live Coin', 'LIVE')
  const res = await fetch(`${fx.base}/api/trenches/stream`)
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  const reader = res.body.getReader()
  let text = ''
  while (!text.includes('\n\ndata: ') && !/data: \{.*\}\n\n/.test(text)) text += new TextDecoder().decode((await reader.read()).value)
  const event = JSON.parse(text.split('data: ')[1].split('\n\n')[0])
  assert.equal(event.success, true)
  assert.equal(event.data.markets[0].symbol, 'LIVE')
  await reader.cancel()
})

test('pending buy: made from the press, read back only if valid and fresh', () => {
  const id = 'ab'.repeat(32)
  const p = makePending({ assetId: id, symbol: 'ONE', amountAtomic: parseXmr('0.05'), quote: { unitsOut: 1000n, spentAtomic: 50n }, now: 1000 })
  assert.equal(p.amountAtomic, '50000000000')
  assert.equal(p.quotedUnits, '1000')
  assert.deepEqual(readPending(JSON.stringify(p), 2000), p)
  assert.equal(readPending(JSON.stringify(p), 1000 + PENDING_TTL_MS + 1), null, 'expired after 24 h')
  assert.equal(readPending('{bad', 2000), null)
  assert.equal(readPending(JSON.stringify({ ...p, amountAtomic: String(6n * ATOMIC) }), 2000), null, 'over the quick cap is dropped')
  assert.throws(() => makePending({ assetId: 'x', amountAtomic: 1n }))
})

test('funding stages: key → deposit → confirming n of m → ready (ready still needs the tap)', () => {
  const amount = parseXmr('0.05')
  assert.equal(fundingStage({ hasKey: false, view: null, amountAtomic: amount }).stage, 'key')
  const base = { balanceAtomic: '0', confirmations: { credit: 10 }, pending: [] }
  assert.deepEqual(fundingStage({ hasKey: true, view: base, amountAtomic: amount }), { stage: 'deposit', shortAtomic: amount })
  const conf = fundingStage({ hasKey: true, view: { ...base, pending: [{ amountAtomic: String(amount), confirmations: 3 }] }, amountAtomic: amount })
  assert.deepEqual([conf.stage, conf.confs, conf.need, conf.shortAtomic], ['confirming', 3, 10, 0n])
  const short = fundingStage({ hasKey: true, view: { ...base, pending: [{ amountAtomic: '1000', confirmations: 1 }] }, amountAtomic: amount })
  assert.equal(short.shortAtomic, amount - 1000n, 'a payment smaller than the buy still shows what is missing')
  assert.equal(fundingStage({ hasKey: true, view: { ...base, balanceAtomic: String(amount) }, amountAtomic: amount }).stage, 'ready')
})

test('re-quote before the confirm: a dearer price is shown, never silently accepted', () => {
  const p = { quotedUnits: '10000' }
  assert.deepEqual(requote(p, { unitsOut: 10000n }), { ok: true, movedBps: 0, review: false })
  assert.deepEqual(requote(p, { unitsOut: 9950n }), { ok: true, movedBps: 50, review: false }, 'within 1%')
  assert.deepEqual(requote(p, { unitsOut: 9800n }), { ok: true, movedBps: 200, review: true }, '2% dearer: show it')
  assert.equal(requote(p, { unitsOut: 10500n }).review, false, 'cheaper never blocks')
  assert.equal(requote(p, { unitsOut: 0n }).ok, false)
  assert.equal(requote({ quotedUnits: null }, { unitsOut: 5n }).review, true, 'no first quote: always review')
})

test('the pending buy only runs from the Confirm tap: no timer, poll or repaint calls instantBuy', async () => {
  const { readFile } = await import('node:fs/promises')
  const src = await readFile(new URL('../web/js/trenches.js', import.meta.url), 'utf8')
  const fn = (name) => { const a = src.indexOf(`function ${name}(`); return src.slice(a, src.indexOf('\n}\n', a)) }
  assert.equal((src.match(/bal\.instantBuy\(/g) ?? []).length, 2, 'two call sites: quickBuy and confirmPending')
  assert.ok(fn('quickBuy').includes('bal.instantBuy(') && fn('confirmPending').includes('bal.instantBuy('))
  for (const name of ['paintPending', 'paintFundSheet', 'showFundSheet', 'openFundSheet', 'applyData', 'poll', 'startLive']) assert.ok(!fn(name).includes('instantBuy') && !fn(name).replace(/onclick: \(e\) => confirmPending\(/g, '').includes('confirmPending('), `${name} must never buy`)
  const calls = [...src.matchAll(/confirmPending\(/g)].map((m) => src.slice(Math.max(0, m.index - 80), m.index))
  assert.equal(calls.length, 2, 'the definition and one click handler')
  assert.ok(calls.some((c) => /onclick: \(e\) => $/.test(c)), 'called from a click')
  assert.ok(fn('confirmPending').indexOf('api.quoteBuy(') < fn('confirmPending').indexOf('bal.instantBuy('), 'fresh quote before the buy')
  for (const m of src.matchAll(/setInterval\(([^\n]+)/g)) assert.ok(!/instantBuy|confirmPending|quickBuy/.test(m[1]), 'no interval buys')
})

test('per-column amounts, filters (clamped, shareable) and alerts that fire on a crossing only', () => {
  const prefs = { presets: ['0.01', '0.05', '0.1', '0.25'], sel: 1, colSel: { graduated: 3 } }
  assert.equal(columnAmount(prefs, 'fresh'), '0.05')
  assert.equal(columnAmount(prefs, 'graduated'), '0.25')
  assert.equal(columnAmount({ ...prefs, colSel: { close: 9 } }, 'close'), '0.05', 'junk falls back to the global amount')
  const f = cleanFilter({ minLiqXmr: '2', maxTop10: 500, hideCrashed: true, evil: '<script>', name: 'Safe <b>set</b>' })
  assert.deepEqual(f, { minLiqXmr: 2, maxTop10: 100, hideCrashed: true, name: 'Safe bsetb' })
  assert.deepEqual(decodeFilter(encodeFilter(f)), f)
  assert.equal(decodeFilter('%%%'), null)
  const m = { liquidityAtomic: String(3n * ATOMIC), top10Bps: 9000, creatorBps: 100, createdAt: 0, holderKeys: 5, links: {}, symbolClashCount: 0, crash: null, reuse: null }
  assert.equal(passesFilter(m, { minLiqXmr: 2 }, 1000), true)
  assert.equal(passesFilter(m, { minLiqXmr: 4 }, 1000), false)
  assert.equal(passesFilter(m, { maxTop10: 80 }, 1000), false)
  assert.equal(passesFilter({ ...m, crash: { dropBps: 6000 } }, { hideCrashed: true }), false)
  assert.equal(passesFilter(m, { hasSocials: true }), false)
  const id = 'cd'.repeat(32)
  const at = (o) => new Map([[id, { symbol: 'X', progressBps: 0, graduated: false, spotAtomic: '1000000000', ...o }]])
  const rules = [{ id, kind: 'close' }, { id, kind: 'graduated' }, { id, kind: 'above', level: 0.002 }, { id, kind: 'crash' }]
  assert.deepEqual(fireAlerts(rules, at({ progressBps: 7000 }), at({ progressBps: 8100 })).map((a) => a.kind), ['close'])
  assert.deepEqual(fireAlerts(rules, at({ progressBps: 8100 }), at({ progressBps: 8200 })), [], 'already past: no repeat')
  assert.deepEqual(fireAlerts(rules, at({}), at({ graduated: true, progressBps: 10000 })).map((a) => a.kind), ['graduated'])
  assert.deepEqual(fireAlerts(rules, at({}), at({ spotAtomic: '3000000000' })).map((a) => a.kind), ['above'])
  assert.deepEqual(fireAlerts(rules, at({}), at({ crash: { dropBps: 9000, minutes: 2 } })).map((a) => a.text), ['$X: fell 90% in 2 min.'])
  assert.deepEqual(sanitizeIds(['ab'.repeat(32), 'ab'.repeat(32), '<x>', 5]), ['ab'.repeat(32)])
  assert.equal(launchChip('First hour', 4100, 900), 'First hour 41% → 9% left')
  assert.equal(needsFunding({ ok: false, reason: 'Add XMR to your balance first.' }), true)
  assert.equal(needsFunding({ ok: false, reason: 'This coin is paused' }), false)
})
