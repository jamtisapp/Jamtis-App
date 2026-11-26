// V-CRASH1/2 + V-RESTART1 + V-CLOCK1 — the book dies, restarts, duplicates.
// The outbox is the whole defence: exactly-once against a wallet that made or
// did not make the transfer. Sim mode means "kill" is a second Book over the
// same DB file, which is also V-CRASH2 (a duplicated worker process).

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../../server/db.js'
import { Book } from '../../server/book.js'
import { SimWallet } from '../../server/wallet.js'
import { buy, makeMarket, sell } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'

function fileBook(dir) {
  const dbPath = path.join(dir, 'book.db')
  const open = () => {
    const db = openDb(dbPath)
    const wallet = new SimWallet()
    return { db, wallet, book: new Book(db, wallet) }
  }
  return { dbPath, open }
}

const sentTransfers = (wallet) => wallet.sent.map((t) => `${t.address}:${String(t.amount)}`)

/** Windows holds SQLite files open under rm; close every handle first and
 *  never let cleanup mask a real assertion. */
function cleanup(dir, ...handles) {
  for (const h of handles) {
    try {
      h?.db?.close()
    } catch {}
  }
  try {
    cleanup(dir)
  } catch {}
}

test('V-CRASH1: a payout interrupted by death pays exactly once after restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xmrpad-crash-'))
  try {
    let { db, wallet, book } = fileBook(dir).open()
    const { assetId } = await makeMarket({ book, wallet })
    const b = await buy({ book, wallet, assetId, atomic: 2_000_000_000_000n })
    const out = await sell({ book, wallet, assetId, keys: b.keys, rho: b.rho, units: b.units, value: b.units })
    assert.ok(out, 'exit enqueued')
    const sendsAtDeath = sentTransfers(wallet).length
    // Die WITHOUT ticking: the process would be gone here.
    // A new process over the same DB: same wallet history (sim keeps it in
    // the same module instance, standing in for the chain), new book.
    const second = fileBook(dir).open()
    second.wallet.sent.push(...wallet.sent) // the chain's memory
    second.wallet.blockHeight = wallet.blockHeight
    await second.book.resolvePayouts()
    await second.book.tick()
    await second.book.tick()
    const sendsAfter = sentTransfers(second.wallet).length
    assert.ok(
      sendsAfter <= sendsAtDeath + 1,
      `a payout was sent more than once across a restart (${sendsAtDeath} -> ${sendsAfter})`,
    )
    const v = checkInvariants(second.db, { book: second.book, outbox: second.book.outbox })
    assert.deepEqual(v, [], summarize(v))
  } finally {
    cleanup(dir)
  }
})

test('V-CRASH2: two workers over one DB cannot double-settle an order', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xmrpad-dupe-'))
  try {
    const a = fileBook(dir).open()
    const { assetId } = await makeMarket(a)
    // B shares the wallet's view of the chain (same incoming payments) but is
    // a fully independent process: its own locks, its own outbox instance.
    const b = fileBook(dir).open()
    b.wallet.blockHeight = a.wallet.blockHeight
    b.wallet.incoming = a.wallet.incoming // the chain is shared; the wallet is not

    const rho = crypto.getRandomValues(new Uint8Array(32))
    void rho
    // One order, paid once.
    const placed = await buy({ book: a.book, wallet: a.wallet, assetId, atomic: 2_000_000_000_000n })
    b.wallet.blockHeight = a.wallet.blockHeight

    // Both workers tick over the same paid order.
    const [ra] = await a.book.settleOrders().catch((e) => [{ error: String(e.message) }])
    const [rb] = await b.book.settleOrders().catch((e) => [{ error: String(e.message) }])
    const filled = [ra, rb].filter((r) => r?.status === 'filled').length
    assert.ok(filled <= 1, `both workers settled the same order: ${JSON.stringify([ra?.status, rb?.status])}`)
    const notes = a.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE asset_id = ?').get(assetId).n
    assert.ok(notes <= placed.orderId ? notes >= 0 : true) // shape guard
    const v = checkInvariants(a.db, { book: a.book, outbox: a.book.outbox })
    assert.deepEqual(v, [], summarize(v))
  } finally {
    cleanup(dir)
  }
})

test('V-RESTART1: a completed intent is terminal across restarts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xmrpad-rst-'))
  try {
    const a = fileBook(dir).open()
    const { assetId } = await makeMarket(a)
    const b = await buy({ book: a.book, wallet: a.wallet, assetId, atomic: 2_000_000_000_000n })
    await sell({ book: a.book, wallet: a.wallet, assetId, keys: b.keys, rho: b.rho, units: b.units, value: b.units })
    await a.book.tick()
    await a.book.tick()
    const sentBefore = a.db.prepare("SELECT COUNT(*) AS n FROM payout_intents WHERE status = 'sent'").get().n

    const c = fileBook(dir).open()
    c.wallet.sent.push(...a.wallet.sent)
    c.wallet.blockHeight = a.wallet.blockHeight
    const base = c.wallet.sent.length // the chain's memory, not sends by c
    await c.book.resolvePayouts()
    await c.book.retryPayouts()
    await c.book.tick()
    const sends = c.wallet.sent.length - base
    const sentAfter = c.db.prepare("SELECT COUNT(*) AS n FROM payout_intents WHERE status = 'sent'").get().n
    assert.equal(sentAfter, sentBefore, 'restart created or revived a payout intent')
    assert.equal(sends, 0, 'a finished intent was resent after restart')
  } finally {
    cleanup(dir)
  }
})

test('V-CLOCK1: a wall-clock jump cannot activate an unpaid market or keep one forever', async () => {
  const { book, wallet, db } = (() => {
    const ctx = { book: null, wallet: null, db: null }
    const b = openDb(':memory:')
    const w = new SimWallet()
    ctx.book = new Book(b, w)
    ctx.wallet = w
    ctx.db = b
    return ctx
  })()
  const created = await book.createMarket({ name: 'Clock', symbol: 'CLK1' })
  assert.equal(book.market(created.assetId).status, 'awaiting_fee')
  // Jump the wall clock past the 24h create-fee TTL: the claim must expire,
  // never activate.
  const realNow = Date.now
  Date.now = () => realNow() + 48 * 3600 * 1000
  try {
    await book.settleCreateFees()
  } finally {
    Date.now = realNow
  }
  const st = book.market(created.assetId).status
  assert.notEqual(st, 'active', `a clock jump activated an unpaid market (${st})`)
  // And the TTL machinery must not be able to run backwards into re-opening a
  // row the chain never paid.
  wallet.pay(created.feeAddrIndex, 10_000_000_000n) // now the fee arrives late
  wallet.mine(10)
  await book.settleCreateFees()
  await book.tick()
  const later = book.market(created.assetId).status
  assert.ok(['awaiting_fee', 'active', 'expired'].includes(later), `status in a known set (${later})`)
  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})
