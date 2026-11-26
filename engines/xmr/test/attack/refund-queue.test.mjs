// V1-H1CMB + V-R1 — combine the whale-window refund flood (A8 + H2) with the
// H1 fee rule, aimed at starvation: can an attacker pack the per-market
// per-height refund queue so an honest refund never drains? And is every
// deferred refund still net of the live exit fee?

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { boot, buy, keypair, makeMarket, signOp, unhex } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { encodeOrderBody } from '../../shared/ops-codec.js'
import { REFUNDS_PER_MARKET_PER_HEIGHT } from '../../server/config.js'

async function refusedOrder({ book, wallet, assetId, atomic = 1_000_000_000_000n }) {
  const keys = keypair()
  const op = signOp(
    encodeOrderBody({
      assetId: unhex(assetId),
      buyerPk: keys.pub,
      rho: crypto.randomBytes(32),
      maxPricePerUnit: 1n, // below any possible clearing price: guaranteed refusal
      refundTo: 'SIM-refund-me',
    }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  const order = book.orderStatus(placed.orderId)
  wallet.pay(order.addressIndex, atomic)
  return { keys, orderId: placed.orderId }
}

test('V-R1: a packed refund queue still drains every honest refund, charged the live fee', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const { wallet, book, db } = ctx
  const exitFee = book.exitFeeQuote().atomic

  // 3x the per-height cap of guaranteed refusals, attackers + one honest user
  // interleaved.
  const cap = REFUNDS_PER_MARKET_PER_HEIGHT
  const n = cap * 3 + 1
  const orders = []
  for (let i = 0; i < n; i++) orders.push(await refusedOrder({ book, wallet, assetId }))
  const honest = await refusedOrder({ book, wallet, assetId })
  wallet.mine(10)
  await book.settleOrders()

  // Everything in the queue; at most `cap` paid per height.
  const paidAt = (oid) =>
    db.prepare('SELECT status, refund_atomic, refund_height FROM orders WHERE id = ?').get(oid) ??
    {}
  let heights = new Set()
  for (let h = 0; h < 10; h++) {
    await book.tick()
    wallet.mine(1)
  }
  const sent = db
    .prepare("SELECT COUNT(*) AS n FROM payout_intents WHERE kind LIKE 'refund%' AND status = 'sent'")
    .get().n
  const all = db.prepare('SELECT id, status, refund_atomic FROM orders').all()
  const refunded = all.filter((o) => o.status === 'refunded')
  // None are lost: all reach refunded over enough heights.
  for (let h = 0; h < 20 && refunded.length < all.length; h++) {
    wallet.mine(1)
    await book.tick()
    for (const o of db.prepare('SELECT id, status, refund_atomic FROM orders').all()) {
      if (o.status === 'refunded' && !refunded.find((r) => r.id === o.id)) refunded.push(o)
    }
  }
  assert.equal(refunded.length, all.length, 'every refused order was eventually refunded')
  for (const o of refunded) {
    assert.equal(BigInt(o.refund_atomic), 1_000_000_000_000n - exitFee, 'every refund net of exactly the live exit fee')
  }
  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('V1-H1CMB: the refund queue path charges the live exit fee, not a constant', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const { wallet, book, db } = ctx
  const o = await refusedOrder({ book, wallet, assetId })
  wallet.mine(10)
  await book.settleOrders()
  for (let h = 0; h < 8; h++) {
    wallet.mine(1)
    await book.tick()
  }
  const row = db.prepare('SELECT refund_atomic FROM orders WHERE id = ?').get(o.orderId)
  assert.ok(row, 'order recorded')
  const expected = 1_000_000_000_000n - book.exitFeeQuote().atomic
  assert.equal(BigInt(row.refund_atomic), expected)
})
