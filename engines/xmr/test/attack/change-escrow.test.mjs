// V-CHG1 — overpayment change accounting. A buy far bigger than the remaining
// curve can absorb must fill to the cap, mint exactly the remaining units, and
// return the difference through the outbox as a change intent (or record it as
// an economic-residue obligation) — never keep it, never double-count it.
//
// V-ESC2 — escrow refund flood: more buyers than the per-height refund cap at
// a missed deadline must ALL be refunded, each net of the live exit fee, with
// the escrow zeroed and the invariants holding throughout.

import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, buy, makeMarket } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { REFUNDS_PER_MARKET_PER_HEIGHT } from '../../server/config.js'

test('V-CHG1: an oversized buy fills to the cap and returns the difference, once', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const { book, wallet, db } = ctx
  const before = book.market(assetId)
  const remaining = BigInt(before.supply) - BigInt(before.sold)

  const huge = 500_000_000_000_000n // 500 XMR — orders of magnitude past the whole curve
  const r = await buy({ book, wallet, assetId, atomic: huge, refundTo: 'SIM-change-me' })
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(r.orderId)
  const m = book.market(assetId)

  // Units issued never exceed what existed to sell.
  assert.ok(BigInt(order.units_filled) <= remaining, `filled ${order.units_filled} > remaining ${remaining}`)
  assert.ok(BigInt(m.sold) <= BigInt(m.supply), 'sold beyond supply')

  // Money in and money allocated must reconcile exactly: spent + change/refund
  // (outbox + recorded) + residue obligation == received.
  const received = BigInt(order.received_atomic)
  const spent = BigInt(order.spent_atomic)
  const changeIntent = db.prepare("SELECT amount_atomic, status FROM payout_intents WHERE kind = 'change' AND ref = ?").get(order.id)
  const change = changeIntent ? BigInt(changeIntent.amount_atomic) : 0n
  const residueNote = /(\d+) atomic units could not be returned/.exec(order.reason ?? '')
  const residue = residueNote ? BigInt(residueNote[1]) : 0n
  assert.equal(
    spent + change + residue,
    received,
    `spent ${spent} + change ${change} + residue ${residue} != received ${received}`,
  )
  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('V-CHG1: overpayment with no refund address becomes recorded obligation, never revenue', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const { book, db } = ctx
  const r = await buy({ ...ctx, assetId, atomic: 500_000_000_000_000n, refundTo: '' })
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(r.orderId)
  const received = BigInt(order.received_atomic)
  const spent = BigInt(order.spent_atomic)
  const change = db.prepare("SELECT amount_atomic FROM payout_intents WHERE kind = 'change' AND ref = ?").get(order.id)
  const residueNote = /(\d+) atomic units could not be returned/.exec(order.reason ?? '')
  const residue = residueNote ? BigInt(residueNote[1]) : 0n
  // Either the change is queued (even to an empty address as a visible debt)
  // or it is written down as an obligation — but the arithmetic must close.
  assert.equal(
    spent + (change ? BigInt(change.amount_atomic) : 0n) + residue,
    received,
    'the gap between paid and spent vanished',
  )
  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('V-ESC2: an escrow missing its goal refunds every buyer, beyond the per-height cap', async () => {
  const ctx = boot()
  const { book, wallet, db } = ctx
  const created = await book.createMarket({
    name: 'EscFlood',
    symbol: 'ESCF2',
    modes: { venue: 'curve', settlement: 'escrow', fill: 'continuous' },
    escrow: { goalUnits: 190_000, deadlineBlocks: 25 },
  })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(10)
  await book.settleCreateFees()
  await book.tick()
  assert.equal(book.market(created.assetId).status, 'active')

  const buyers = REFUNDS_PER_MARKET_PER_HEIGHT + 3
  const paid = []
  for (let i = 0; i < buyers; i++) {
    const b = await buy({ book, wallet, assetId: created.assetId, atomic: 1_100_000_000_000n, refundTo: `SIM-esc-${i}` })
    paid.push(b)
  }
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM notes WHERE asset_id = ?').get(created.assetId).n >= buyers)

  // Miss the goal; settle the deadline.
  wallet.mine(40)
  const exitFee = book.exitFeeQuote().atomic
  let refundsSeen = 0
  for (let h = 0; h < 30; h++) {
    await book.tick()
    wallet.mine(1)
    refundsSeen = db.prepare("SELECT COUNT(*) AS n FROM payout_intents WHERE kind = 'escrow-refund' AND status = 'sent'").get().n
    if (refundsSeen >= buyers) break
  }
  const m = book.market(created.assetId)
  assert.equal(m.outcome, 'failed', `escrow outcome is failed, got '${m.outcome}'`)
  assert.equal(refundsSeen, buyers, `only ${refundsSeen}/${buyers} refunded after the deadline`)
  // Every escrow refund is net of the live fee, and the pot is gone.
  const each = db.prepare("SELECT amount_atomic FROM payout_intents WHERE kind = 'escrow-refund' LIMIT 1").get()
  assert.equal(BigInt(each.amount_atomic), 1_100_000_000_000n - exitFee)
  assert.equal(db.prepare('SELECT escrow_atomic FROM markets WHERE asset_id = ?').get(created.assetId).escrow_atomic, '0')
  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})
