// The exit fee's three tiers, end to end through the book.
//
// Observed on a funded stagenet run: the exit fee sat on the 0.0005 XMR
// constant for the whole run. Health said `basis: 'floor'` even with five
// real payouts recorded and a live daemon estimate of 20,000 atomic/byte.
// The constant was wired in as the meter's FLOOR, so every derived price
// (stagenet payouts cost ~0.00004 XMR) was clamped straight back up to it:
// tiers 1 and 2 computed a number and tier 3 overwrote it.
//
// These pin the intended order: observed payouts once there are enough of
// them, the daemon's live estimate before that, the constant only when both
// are missing, and health saying which one is in force and why.

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { openDb } from '../server/db.js'
import { DaemonClient } from '../server/daemon.js'
import { FeeMeter, MIN_OBSERVED_SAMPLES } from '../server/feemeter.js'
import { FEES, PAYOUT_TX_BYTES } from '../server/config.js'
import { fakeDaemon } from './attack/helpers.mjs'

/** Stagenet's live figure on 2026-10-14, from /api/health of the funded run. */
const STAGENET_FEE_PER_BYTE = 20_000n

function makeBook(db = openDb(':memory:')) {
  return new Book(db, new SimWallet())
}

/** Point a book's daemon at `url`, keeping every other default. */
function useDaemon(book, url, opts = {}) {
  book.daemon = new DaemonClient({ url, ...opts })
  return book.daemon
}

/** Pay `fees` through the outbox exactly as the tick does. */
async function payWithFees(book, kind, fees) {
  let n = 0
  book.wallet.transfer = async () => ({ txid: `tx-${kind}-${n}`, feeAtomic: fees[n++] })
  const start = Date.now()
  for (let i = 0; i < fees.length; i++) {
    book.outbox.enqueue({ kind, ref: `${kind}-${start}-${i}`, address: 'addr', amountAtomic: 1_000_000_000n })
  }
  await book.retryPayouts()
}

test('the daemon estimate prices exits when no payout has been observed', async (t) => {
  const d = await fakeDaemon({ get_fee_estimate: { fee: Number(STAGENET_FEE_PER_BYTE), fees: [20000, 80000, 320000, 4000000] } })
  t.after(d.close)
  const book = makeBook()
  useDaemon(book, d.url)

  await book.refreshFeeEstimate()
  const q = book.exitFeeQuote()
  const estimate = STAGENET_FEE_PER_BYTE * BigInt(PAYOUT_TX_BYTES)
  assert.equal(q.tier, 'daemon')
  assert.equal(q.basis, 'estimated')
  assert.equal(q.atomic, estimate + (estimate * 2_000n) / 10_000n, 'estimate plus the 20% margin')
  assert.ok(q.atomic < FEES.exitAtomic, `a cheap chain must not be clamped up to the constant, got ${q.atomic}`)
})

test('observed payout fees take over once there are enough of them', async (t) => {
  const d = await fakeDaemon({ get_fee_estimate: { fee: Number(STAGENET_FEE_PER_BYTE) } })
  t.after(d.close)
  const book = makeBook()
  useDaemon(book, d.url)
  await book.refreshFeeEstimate()

  // Fewer than the minimum: still the daemon.
  await payWithFees(book, 'exit', Array(MIN_OBSERVED_SAMPLES - 1).fill(35_000_000n))
  assert.equal(book.exitFeeQuote().tier, 'daemon')

  // One more, of a kind the earlier meter ignored: 'change' is the same
  // one-destination payout an exit is.
  await payWithFees(book, 'change', [35_000_000n])
  const q = book.exitFeeQuote()
  assert.equal(q.tier, 'observed')
  assert.equal(q.basis, 'observed')
  assert.equal(q.samples, MIN_OBSERVED_SAMPLES)
  assert.equal(q.atomic, 42_000_000n, 'median 0.000035 XMR plus the 20% margin')
})

test('every payout kind that pays one destination is learned from', async () => {
  const book = makeBook()
  for (const kind of ['exit', 'refund', 'escrow-refund', 'change', 'dividend', 'creator']) {
    await payWithFees(book, kind, [30_000_000n])
  }
  assert.equal(book.exitFeeQuote().samples, 6)
})

test('a send settled from wallet history after a lost response is learned from once', async () => {
  const book = makeBook()
  book.outbox.enqueue({ kind: 'exit', ref: 'lost-1', address: 'addr', amountAtomic: 5n, status: 'uncertain', reason: 'lost response' })
  book.wallet.findTransfer = async () => ({ txid: 'tx-found', feeAtomic: 31_000_000n })
  await book.resolvePayouts()
  assert.equal(book.feeMeter.recent().length, 1, 'the real fee of a real send is recorded')
  await book.resolvePayouts()
  await book.retryPayouts()
  assert.equal(book.feeMeter.recent().length, 1, 'and never twice')
})

test('the constant is used only when there is neither an estimate nor an observation', async (t) => {
  const book = makeBook()
  // Nothing listens on port 9 (test/setup.mjs pins the daemon there).
  await book.refreshFeeEstimate()
  const q = book.exitFeeQuote()
  assert.equal(q.tier, 'fallback')
  assert.equal(q.basis, 'fallback')
  assert.equal(q.atomic, FEES.exitAtomic)
  assert.match(q.reason, /no live estimate/i)
  assert.match(q.reason, /no payout observed/i)

  // A single observation is better than the constant even with no daemon.
  await payWithFees(book, 'exit', [35_000_000n])
  const thin = book.exitFeeQuote()
  assert.equal(thin.tier, 'observed')
  assert.notEqual(thin.atomic, FEES.exitAtomic)
})

test('a daemon error is surfaced in health, not swallowed', async (t) => {
  const book = makeBook()
  useDaemon(book, 'http://127.0.0.1:9/json_rpc')
  await book.refreshFeeEstimate()
  const s = book.daemon.status()
  assert.equal(s.feePerByteAtomic, null)
  assert.ok(s.feeError, 'the fee fetch error is reported')
  assert.match(s.feeError, /ECONNREFUSED|connect|fetch failed/i)
  assert.ok(s.lastFeeAttemptAt > 0, 'and when it was last tried')
  assert.match(book.exitFeeQuote().reason, /daemon/i)

  const health = book.exitFeeHealth()
  assert.equal(health.tier, 'fallback')
  assert.equal(health.daemon.error, s.feeError)
})

test('a hanging daemon times out quickly and says so', async (t) => {
  const server = http.createServer(() => {}) // never answers
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => {
    server.closeAllConnections?.()
    return new Promise((r) => server.close(r))
  })
  const book = makeBook()
  useDaemon(book, `http://127.0.0.1:${server.address().port}/json_rpc`, { timeoutMs: 150 })
  const started = Date.now()
  await book.refreshFeeEstimate()
  assert.ok(Date.now() - started < 2_000, 'the refresh does not stall')
  assert.match(book.daemon.status().feeError, /timed out after 150 ms/)
})

test('a daemon that recovers replaces the fallback, and the error clears', async (t) => {
  let up = false
  const d = await fakeDaemon({ get_fee_estimate: () => (up ? { fee: 20000 } : undefined) })
  t.after(d.close)
  const book = makeBook()
  useDaemon(book, d.url)
  await book.refreshFeeEstimate()
  assert.equal(book.exitFeeQuote().tier, 'fallback')
  assert.match(book.daemon.status().feeError, /HTTP 500/)

  up = true
  book.daemon.cachedAt = 0
  await book.refreshFeeEstimate()
  assert.equal(book.exitFeeQuote().tier, 'daemon')
  assert.equal(book.daemon.status().feeError, null)
})

test('a lying cheap daemon is still held to the sanity floor (red team H3a)', async (t) => {
  const d = await fakeDaemon({ get_fee_estimate: { fee: 1 } })
  t.after(d.close)
  const book = makeBook()
  useDaemon(book, d.url)
  await book.refreshFeeEstimate()
  const q = book.exitFeeQuote()
  assert.equal(q.atomic, FEES.exitFloorAtomic)
  assert.ok(FEES.exitFloorAtomic < STAGENET_FEE_PER_BYTE * BigInt(PAYOUT_TX_BYTES), 'below any real payout at the live rate')
  assert.ok(FEES.exitFloorAtomic < FEES.exitAtomic)
})

test('observed samples survive a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xmrpad-fee-'))
  try {
    const path = join(dir, 'book.db')
    const db1 = openDb(path)
    const m1 = new FeeMeter(db1, { floorAtomic: 1n, fallbackAtomic: FEES.exitAtomic })
    for (let i = 0; i < MIN_OBSERVED_SAMPLES; i++) m1.record({ kind: 'exit', feeAtomic: 35_000_000n })
    const before = m1.quote()
    db1.close()

    const db2 = openDb(path)
    const m2 = new FeeMeter(db2, { floorAtomic: 1n, fallbackAtomic: FEES.exitAtomic })
    const after = m2.quote()
    db2.close()
    assert.equal(after.samples, MIN_OBSERVED_SAMPLES)
    assert.equal(after.tier, 'observed')
    assert.equal(after.atomic, before.atomic)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the fee refresher runs without the tick and can be stopped', async (t) => {
  const d = await fakeDaemon({ get_fee_estimate: { fee: 20000 } })
  t.after(d.close)
  const book = makeBook()
  useDaemon(book, d.url)
  const timer = book.startFeeRefresh(60_000)
  t.after(() => clearInterval(timer))
  for (let i = 0; i < 50 && book.exitFeeQuote().tier !== 'daemon'; i++) await new Promise((r) => setTimeout(r, 20))
  assert.equal(book.exitFeeQuote().tier, 'daemon', 'refreshed immediately on start')
})
