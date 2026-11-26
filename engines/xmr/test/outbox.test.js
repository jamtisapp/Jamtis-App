// The payout outbox: every Monero payment the book makes, sent at most once.
//
// Each test here is a real failure mode found by the crash-safety audit at
// b71cea6 (tasks/crash-safety-outbox.md). Two of them were live double-pay
// paths: an order refund whose wallet response was lost was refunded again on
// the next tick, and a dividend claim whose response was lost was unclaimed and
// could be paid a second time. The rest are exits lost silently on a crash.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { Outbox } from '../server/outbox.js'
import { SimWallet } from '../server/wallet.js'
import {
  encodeClaimBody,
  encodeExitBody,
  encodeOrderBody,
  hex,
  setNetworkByte,
  unhex,
} from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, FEES, NETWORK_BYTE } from '../server/config.js'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

async function fixture({ db = openDb(':memory:'), wallet = new SimWallet(), fees, settlement } = {}) {
  const book = new Book(db, wallet)
  const created = await book.createMarket({
    name: 'Outbox Coin',
    symbol: `OB${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
    ...(fees ? { fees, identity: { creator: { pubkey: 'c1'.repeat(32) } } } : {}),
    ...(settlement ? { modes: { settlement }, escrow: settlement === 'escrow' ? { goalUnits: 200_000n, deadlineBlocks: 5 } : {} } : {}),
  })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  return { db, wallet, book, assetId: created.assetId }
}

async function placeOrder(book, assetId, { keys = keypair(), refundTo = 'SIM-refund' } = {}) {
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit: NO_PRICE_CAP, refundTo }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  return { keys, rho, orderId: placed.orderId, order: book.orderStatus(placed.orderId) }
}

async function buy(book, wallet, assetId, atomic, opts) {
  const o = await placeOrder(book, assetId, opts)
  wallet.pay(o.order.addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const [filled] = await book.settleOrders()
  // Past the exit-finality hold (and the dividend hold-back that follows it).
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS)
  return { ...o, filled }
}

function exitOp(assetId, bought, payoutTo = 'SIM-payout') {
  return signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: bought.filled.unitsOut,
      ownerPk: bought.keys.pub,
      rho: bought.rho,
      unitsToSell: bought.filled.unitsOut,
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(bought.rho, bought.keys.pub),
      notAfterHeight: 0n,
      payoutTo,
    }),
    bought.keys.priv,
  )
}

/** Count transfers, optionally replacing the wallet's behaviour. */
function instrument(wallet, behaviour = null) {
  const real = wallet.transfer.bind(wallet)
  const calls = []
  wallet.transfer = async (args) => {
    calls.push(args)
    return behaviour ? behaviour(real, args) : real(args)
  }
  return { calls, restore: () => (wallet.transfer = real) }
}

/** The worst wallet: the money leaves, then the connection drops. */
const sendsThenDrops = async (real, args) => {
  await real(args)
  throw new Error('monero-wallet-rpc transfer -> ECONNRESET')
}

const sentTo = (wallet, address) => wallet.sent.filter((s) => s.address === address)

// ------------------------------------------------------- order refund (double pay #1)

test('a refund whose response was lost is NOT resent; the wallet history settles it', async () => {
  const { book, wallet, assetId } = await fixture()
  const o = await placeOrder(book, assetId, { refundTo: 'SIM-refund-lost' })
  wallet.pay(o.order.addressIndex, o.order.minAtomic - 1n) // under the minimum: refunded
  wallet.mine(DEPOSIT_CONFIRMATIONS)

  const w = instrument(wallet, sendsThenDrops)
  await book.settleOrders()
  w.restore()
  assert.equal(w.calls.length, 1)
  assert.equal(book.orderStatus(o.orderId).status, 'refund_uncertain', 'unknown outcome, flagged')
  assert.equal(book.outbox.get('refund', o.orderId).status, 'uncertain')

  // The bug: the next tick used to see the order still awaiting payment and
  // refund it again. Now no pass can send it, and resolve() finds the money.
  const again = instrument(wallet)
  await book.tick()
  await book.tick()
  again.restore()
  assert.equal(again.calls.filter((c) => c.address === 'SIM-refund-lost').length, 0, 'never resent')
  const order = book.orderStatus(o.orderId)
  assert.equal(order.status, 'refunded', 'confirmed from the wallet history')
  assert.equal(order.refundAtomic, o.order.minAtomic - 1n - FEES.exitAtomic)
  assert.equal(sentTo(wallet, 'SIM-refund-lost').length, 1, 'the buyer was paid exactly once')
  assert.equal(book.outbox.get('refund', o.orderId).txid, sentTo(wallet, 'SIM-refund-lost')[0].txid)
})

test('a refused refund stays queued, is retried, and is paid exactly once', async () => {
  const { book, wallet, assetId } = await fixture()
  const o = await placeOrder(book, assetId, { refundTo: 'SIM-refund-retry' })
  wallet.pay(o.order.addressIndex, o.order.minAtomic - 1n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)

  const refused = instrument(wallet, async () => {
    throw new Error('monero-wallet-rpc transfer -> not enough unlocked money (-37)')
  })
  await book.settleOrders()
  refused.restore()
  assert.equal(book.orderStatus(o.orderId).status, 'refunding')
  assert.equal(book.outbox.get('refund', o.orderId).status, 'refused')
  assert.equal(book.unpaidPayouts().retryable, 1)

  const w = instrument(wallet)
  await book.tick()
  await book.tick()
  w.restore()
  assert.equal(w.calls.filter((c) => c.address === 'SIM-refund-retry').length, 1)
  assert.equal(book.orderStatus(o.orderId).status, 'refunded')
  assert.equal(sentTo(wallet, 'SIM-refund-retry').length, 1)
  assert.equal(book.unpaidPayouts().count, 0)
})

// ------------------------------------------------------- dividend claim (double pay #2)

async function dividendHolder() {
  const f = await fixture({ fees: { totalBuyBps: 500, splits: { creator: 5000, rewards: 5000 } } })
  const holder = await buy(f.book, f.wallet, f.assetId, 300_000_000_000n)
  for (let i = 0; i < 4; i++) await buy(f.book, f.wallet, f.assetId, 300_000_000_000n)
  // One signed op, resubmitted as-is where a test retries: a claim carries a
  // nonce and a mandatory expiry (red team M3).
  const nonce = new Uint8Array(32).fill(7)
  const notAfterHeight = BigInt(await f.wallet.height()) + 100n
  const claimOp = () =>
    signOp(
      encodeClaimBody({
        assetId: unhex(f.assetId),
        ownerPk: holder.keys.pub,
        nonce,
        minProceeds: 1n,
        notAfterHeight,
        payoutTo: 'SIM-dividend',
      }),
      holder.keys.priv,
    )
  return { ...f, holder, ownerPk: hex(holder.keys.pub), claimOp }
}

test('a dividend claim whose response was lost cannot be paid a second time', async () => {
  const { book, wallet, assetId, ownerPk, claimOp } = await dividendHolder()
  const owed = book.dividends.claimable(assetId, ownerPk)
  assert.ok(owed > 0n)

  const w = instrument(wallet, sendsThenDrops)
  await assert.rejects(book.submitClaim(claimOp()), (err) => err.status === 502 && /Do not resubmit/.test(err.message))
  w.restore()
  // The bug: the claim used to be restored on ANY error, so resubmitting paid
  // the holder twice. Now the entitlement stays claimed.
  assert.equal(book.dividends.claimable(assetId, ownerPk), 0n, 'the claim was not restored')
  await assert.rejects(book.submitClaim(claimOp()), (err) => err.status === 409)

  const again = instrument(wallet)
  await book.tick()
  again.restore()
  assert.equal(again.calls.filter((c) => c.address === 'SIM-dividend').length, 0, 'never resent')
  const row = book.db.prepare("SELECT status, txid FROM dividend_payouts WHERE owner_pk = ?").get(ownerPk)
  assert.equal(row.status, 'paid', 'confirmed from the wallet history')
  assert.equal(sentTo(wallet, 'SIM-dividend').length, 1, 'paid exactly once')
  assert.equal(sentTo(wallet, 'SIM-dividend')[0].amount, owed)
})

test('a dividend claim the wallet refused is restored and can be claimed again', async () => {
  const { book, wallet, assetId, ownerPk, claimOp } = await dividendHolder()
  const owed = book.dividends.claimable(assetId, ownerPk)
  const w = instrument(wallet, async () => {
    throw new Error('monero-wallet-rpc transfer -> not enough unlocked money (-37)')
  })
  await assert.rejects(book.submitClaim(claimOp()), (err) => err.status === 503 && /restored/.test(err.message))
  w.restore()
  assert.equal(book.dividends.claimable(assetId, ownerPk), owed, 'nothing left, so the claim is back')
  const paid = await book.submitClaim(claimOp())
  assert.equal(paid.status, 'paid')
  assert.equal(sentTo(wallet, 'SIM-dividend').length, 1)
})

// ------------------------------------------------------- crash simulation

test('crash mid-send, restart, tick: a transfer the wallet made becomes paid, with zero sends', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xmrpad-outbox-'))
  try {
    const path = join(dir, 'book.db')
    const wallet = new SimWallet()
    const { book, assetId } = await fixture({ db: openDb(path), wallet })
    const bought = await buy(book, wallet, assetId, 20_000_000_000n)
    const exit = await book.submitExit(exitOp(assetId, bought, 'SIM-crash-sent'))
    assert.equal(exit.status, 'paid')
    // Rewind the records to what a crash right after the transfer leaves: the
    // money left, but neither the intent nor the exit row heard about it.
    book.db
      .prepare("UPDATE payout_intents SET status = 'sending', txid = '' WHERE kind = 'exit' AND ref = ?")
      .run(exit.exitId)
    book.db.prepare("UPDATE exits SET status = 'pending', txid = '' WHERE id = ?").run(exit.exitId)
    book.db.close()

    const restarted = new Book(openDb(path), wallet)
    assert.equal(restarted.unpaidPayouts().needsReview, 1, 'a stale send is visible before the tick')
    const w = instrument(wallet)
    await restarted.tick()
    w.restore()
    assert.equal(w.calls.length, 0, 'zero sends')
    const row = restarted.db.prepare('SELECT status, txid FROM exits WHERE id = ?').get(exit.exitId)
    assert.equal(row.status, 'paid')
    assert.equal(row.txid, exit.txid, 'the txid the wallet actually used')
    assert.equal(sentTo(wallet, 'SIM-crash-sent').length, 1)
    restarted.db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('crash mid-send, restart, tick: no transfer in the wallet means uncertain, never a resend', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xmrpad-outbox-'))
  try {
    const path = join(dir, 'book.db')
    const wallet = new SimWallet()
    const { book, assetId } = await fixture({ db: openDb(path), wallet })
    const bought = await buy(book, wallet, assetId, 20_000_000_000n)
    // The process dies inside the transfer call: the intent is 'sending' and
    // the wallet never got the request.
    const hang = instrument(wallet, () => new Promise(() => {}))
    const pending = book.submitExit(exitOp(assetId, bought, 'SIM-crash-unsent'))
    await new Promise((r) => setTimeout(r, 20))
    hang.restore()
    const ref = book.db.prepare("SELECT ref FROM payout_intents WHERE kind = 'exit'").get().ref
    assert.equal(book.outbox.get('exit', ref).status, 'sending')
    book.db.close()
    void pending

    const restarted = new Book(openDb(path), wallet)
    const w = instrument(wallet)
    await restarted.tick()
    await restarted.tick()
    w.restore()
    assert.equal(w.calls.length, 0, 'zero sends: unknown is never guessed at')
    assert.equal(restarted.outbox.get('exit', ref).status, 'uncertain')
    assert.equal(restarted.db.prepare('SELECT status FROM exits WHERE id = ?').get(ref).status, 'payout_uncertain')
    assert.equal(restarted.unpaidPayouts().needsReview, 1)
    // The note is spent and the debt is still on the books, not lost.
    assert.ok(restarted.liabilitiesAtomic() > 0n)
    restarted.db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ------------------------------------------------------- the outbox itself

test('pay twice for a sent intent: one send, the same txid both times', async () => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const outbox = new Outbox(db, wallet)
  const w = instrument(wallet)
  const intent = { kind: 'exit', ref: 'e1', address: 'SIM-a', amountAtomic: 5n }
  const first = await outbox.pay(intent)
  const second = await outbox.pay(intent)
  assert.equal(w.calls.length, 1)
  assert.equal(first.status, 'sent')
  assert.equal(first.fresh, true)
  assert.equal(second.status, 'sent')
  assert.equal(second.fresh, false)
  assert.equal(second.txid, first.txid)
})

test('concurrent pay for the same (kind, ref): exactly one send', async () => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const outbox = new Outbox(db, wallet)
  const w = instrument(wallet, async (real, args) => {
    await new Promise((r) => setTimeout(r, 10))
    return real(args)
  })
  const intent = { kind: 'refund', ref: 'o1', address: 'SIM-b', amountAtomic: 7n }
  outbox.enqueue(intent)
  const results = await Promise.all(Array.from({ length: 8 }, () => outbox.pay(intent)))
  assert.equal(w.calls.length, 1)
  assert.equal(results.filter((r) => r.status === 'sent').length, 1)
  assert.equal(results.filter((r) => r.status === 'inflight').length, 7)
  assert.equal(wallet.sent.length, 1)
})

test('one business reference cannot carry two different payments', async () => {
  const db = openDb(':memory:')
  const outbox = new Outbox(db, new SimWallet())
  outbox.enqueue({ kind: 'exit', ref: 'x', address: 'SIM-a', amountAtomic: 5n })
  outbox.enqueue({ kind: 'exit', ref: 'x', address: 'SIM-a', amountAtomic: 5n }) // identical: no-op
  assert.throws(() => outbox.enqueue({ kind: 'exit', ref: 'x', address: 'SIM-a', amountAtomic: 6n }))
  await assert.rejects(outbox.pay({ kind: 'exit', ref: 'x', address: 'SIM-z', amountAtomic: 5n }))
})

test('resolve never credits one wallet transfer to two intents', async () => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const outbox = new Outbox(db, wallet)
  // Two payments of the same amount to the same address; only one was made.
  await wallet.transfer({ address: 'SIM-same', amountAtomic: 9n })
  outbox.enqueue({ kind: 'exit', ref: 'a', address: 'SIM-same', amountAtomic: 9n, status: 'sending' })
  outbox.enqueue({ kind: 'exit', ref: 'b', address: 'SIM-same', amountAtomic: 9n, status: 'sending' })
  await outbox.resolve()
  const states = ['a', 'b'].map((r) => outbox.get('exit', r).status).sort()
  assert.deepEqual(states, ['sent', 'uncertain'])
})

test('health counts uncertain and stale sending intents as needing review', async () => {
  const db = openDb(':memory:')
  const outbox = new Outbox(db, new SimWallet())
  outbox.enqueue({ kind: 'exit', ref: '1', address: 'SIM-a', amountAtomic: 5n, status: 'uncertain' })
  outbox.enqueue({ kind: 'refund', ref: '2', address: 'SIM-a', amountAtomic: 6n, status: 'sending' })
  outbox.enqueue({ kind: 'exit', ref: '3', address: 'SIM-a', amountAtomic: 7n, status: 'refused' })
  outbox.enqueue({ kind: 'exit', ref: '4', address: 'SIM-a', amountAtomic: 8n })
  const s = outbox.status()
  assert.equal(s.needsReview, 2)
  assert.equal(s.retryable, 2)
  assert.equal(s.count, 4)
  assert.equal(s.owedAtomic, 26n)
})

test('/api/health reports needsReview from the outbox', async () => {
  const { createServer } = await import('../server/index.js')
  const { book, wallet, db } = await fixture()
  book.outbox.enqueue({ kind: 'exit', ref: 'h1', address: 'SIM-a', amountAtomic: 5n, status: 'uncertain' })
  book.outbox.enqueue({ kind: 'exit', ref: 'h2', address: 'SIM-a', amountAtomic: 5n, status: 'sending' })
  const server = createServer({ db, wallet, book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  // The payout queue is operator-only health (audit/leak-audit.md).
  const before = process.env.XMRPAD_OPERATOR_TOKEN
  process.env.XMRPAD_OPERATOR_TOKEN = 'outbox-test-token'
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/health`
    const pub = (await (await fetch(url)).json()).data
    assert.equal(pub.unpaidPayouts, undefined, 'not in the public view')
    const res = await fetch(url, { headers: { 'x-operator-token': 'outbox-test-token' } })
    const health = (await res.json()).data
    assert.equal(health.unpaidPayouts.needsReview, 2)
    assert.equal(health.unpaidPayouts.count, 2)
  } finally {
    if (before === undefined) delete process.env.XMRPAD_OPERATOR_TOKEN
    else process.env.XMRPAD_OPERATOR_TOKEN = before
    server.close()
  }
})

// ------------------------------------------------------- exit atomicity

test('an exit that fails part way commits nothing: note unspent, reserve unchanged, no exit row', async () => {
  const { book, wallet, assetId, db } = await fixture()
  const bought = await buy(book, wallet, assetId, 20_000_000_000n)
  const before = book.market(assetId)
  const fillsBefore = db.prepare('SELECT COUNT(*) AS n FROM fills').get().n

  const real = book.outbox.enqueue.bind(book.outbox)
  book.outbox.enqueue = () => {
    throw new Error('simulated failure after every other exit write')
  }
  const w = instrument(wallet)
  await assert.rejects(book.submitExit(exitOp(assetId, bought)), /simulated failure/)
  w.restore()
  book.outbox.enqueue = real

  assert.equal(w.calls.length, 0, 'nothing was sent')
  const after = book.market(assetId)
  assert.equal(after.reserveAtomic, before.reserveAtomic, 'reserve unchanged')
  assert.equal(after.sold, before.sold)
  assert.equal(after.feesAtomic, before.feesAtomic)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM exits').get().n, 0, 'no exit row')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM spend_markers').get().n, 0, 'no spend marker')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fills').get().n, fillsBefore, 'no sell fill')
  const note = db.prepare('SELECT spent FROM notes WHERE order_id = ?').get(bought.orderId)
  assert.equal(note.spent, 0, 'note unspent')
  assert.ok(book.dividends.share(assetId, hex(bought.keys.pub)).units > 0n, 'dividend share untouched')

  // And the holder can still exit normally afterwards.
  const exit = await book.submitExit(exitOp(assetId, bought))
  assert.equal(exit.status, 'paid')
})

// ------------------------------------------------------- escrow refunds

test('a failed escrow launch refunds every buyer once, even when a response is lost', async () => {
  const { book, wallet, assetId } = await fixture({ settlement: 'escrow' })
  const a = await buy(book, wallet, assetId, 20_000_000_000n, { refundTo: 'SIM-escrow-a' })
  const b = await buy(book, wallet, assetId, 20_000_000_000n, { refundTo: 'SIM-escrow-b' })
  assert.equal(a.filled.status, 'filled')
  wallet.mine(10)

  const w = instrument(wallet, async (real, args) => {
    if (args.address === 'SIM-escrow-a') return sendsThenDrops(real, args)
    return real(args)
  })
  await book.tick()
  await book.tick()
  await book.tick()
  w.restore()
  assert.equal(w.calls.filter((c) => c.address === 'SIM-escrow-a').length, 1, 'the lost one is never resent')
  assert.equal(w.calls.filter((c) => c.address === 'SIM-escrow-b').length, 1)
  assert.equal(book.orderStatus(a.orderId).status, 'refunded', 'confirmed from the wallet history')
  assert.equal(book.orderStatus(b.orderId).status, 'refunded')
  assert.equal(sentTo(wallet, 'SIM-escrow-a').length, 1)
  assert.equal(book.market(assetId).outcome, 'failed')
})

// ------------------------------------------------------- legacy rows

test('exits left unpaid by the pre-outbox code are adopted, never forgotten', async () => {
  const { book, wallet, assetId, db } = await fixture()
  const bought = await buy(book, wallet, assetId, 20_000_000_000n)
  const exit = await book.submitExit(exitOp(assetId, bought, 'SIM-legacy'))
  // Rewrite history to the old shape: a 'pending' exit with no intent, which
  // is what a crash between the old five writes and the send left behind.
  db.prepare("DELETE FROM payout_intents WHERE kind = 'exit'").run()
  db.prepare("UPDATE exits SET status = 'pending', txid = '' WHERE id = ?").run(exit.exitId)
  wallet.sent.length = 0 // and the wallet never sent it

  const restarted = new Book(db, wallet)
  assert.equal(restarted.outbox.get('exit', exit.exitId).status, 'sending')
  const w = instrument(wallet)
  await restarted.tick()
  w.restore()
  assert.equal(w.calls.length, 0)
  assert.equal(db.prepare('SELECT status FROM exits WHERE id = ?').get(exit.exitId).status, 'payout_uncertain')
  assert.equal(restarted.unpaidPayouts().needsReview, 1)
})

