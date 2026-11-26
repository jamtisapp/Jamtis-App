// V-BT — batched payouts (outbox.payBatch, book #payChunk) under fault
// combinations the unit suite does not cross:
//
//   V-BT1  a batch of IDENTICAL payouts (same address, same amount) whose
//          response is lost, a restart, then a later identical payout that is
//          also lost: every intent settles from exactly its own output
//   V-BT2  one unpayable destination inside a batch (the wallet refuses the
//          whole transaction): the others are paid exactly once while the bad
//          one is refused, tick after tick

import test from 'node:test'
import assert from 'node:assert/strict'
import { Book } from '../../server/book.js'
import { boot } from './helpers.mjs'

const AMOUNT = 123_456_789n

function loseResponses(wallet) {
  const real = { transfer: wallet.transfer.bind(wallet), transferMany: wallet.transferMany.bind(wallet) }
  wallet.transfer = async (a) => {
    await real.transfer(a)
    throw new Error('ECONNRESET')
  }
  wallet.transferMany = async (a) => {
    await real.transferMany(a)
    throw new Error('ECONNRESET')
  }
  return () => Object.assign(wallet, real)
}

test('V-BT1 identical payouts in a lost batch, a restart, and a later identical lost payout each settle once', async () => {
  const ctx = boot({ batchPayouts: true, batchMax: 8 })
  const to = 'SIM-bt1-same'
  for (const ref of ['a', 'b', 'c']) ctx.book.outbox.enqueue({ kind: 'refund', ref: `bt1-${ref}`, address: to, amountAtomic: AMOUNT })
  const heal = loseResponses(ctx.wallet)
  await ctx.book.retryPayouts()
  heal()
  const states = () => ctx.db.prepare("SELECT ref, status, txid FROM payout_intents WHERE ref LIKE 'bt1-%' ORDER BY ref").all()
  assert.ok(states().every((s) => s.status === 'uncertain'))
  assert.equal(ctx.wallet.sent.filter((s) => s.address === to).length, 3)

  // Restart: a new process over the same database.
  const book2 = new Book(ctx.db, ctx.wallet)
  await book2.resolvePayouts()
  assert.ok(states().every((s) => s.status === 'sent'), JSON.stringify(states()))
  assert.equal(new Set(states().map((s) => s.txid)).size, 1, 'all three from the one batch transaction')

  // A fourth identical payout, its response lost too.
  book2.outbox.enqueue({ kind: 'refund', ref: 'bt1-d', address: to, amountAtomic: AMOUNT })
  const heal2 = loseResponses(ctx.wallet)
  await book2.retryPayouts()
  heal2()
  await book2.resolvePayouts()
  for (let i = 0; i < 3; i++) await book2.tick()
  const s = states()
  assert.ok(s.every((x) => x.status === 'sent'))
  assert.equal(ctx.wallet.sent.filter((x) => x.address === to).length, 4, 'four intents, four outputs, nothing resent')
  assert.equal(new Set(s.map((x) => x.txid)).size, 2, 'the fourth settled from its own transaction, not a fourth slot of the batch')
})

test('V-BT2 one unpayable destination in a batch never gets the others paid twice', async () => {
  const ctx = boot({ batchPayouts: true, batchMax: 8 })
  const good = ['g1', 'g2', 'g3', 'g4', 'g5']
  for (const ref of good) ctx.book.outbox.enqueue({ kind: 'refund', ref: `bt2-${ref}`, address: `SIM-bt2-${ref}`, amountAtomic: AMOUNT })
  // Enqueued straight into the outbox: the submission paths vet addresses,
  // so this models an address the wallet starts refusing later.
  ctx.book.outbox.enqueue({ kind: 'refund', ref: 'bt2-bad', address: 'not-a-monero-address', amountAtomic: AMOUNT })
  for (let i = 0; i < 5; i++) await ctx.book.tick()
  for (const ref of good) {
    assert.equal(ctx.wallet.sent.filter((s) => s.address === `SIM-bt2-${ref}`).length, 1, `${ref} paid exactly once`)
  }
  assert.equal(ctx.wallet.sent.filter((s) => s.address === 'not-a-monero-address').length, 0)
  const bad = ctx.db.prepare("SELECT status FROM payout_intents WHERE ref = 'bt2-bad'").get()
  assert.equal(bad.status, 'refused')
})
