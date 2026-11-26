// Combination vectors: crash, concurrency and response loss layered onto the
// money paths added or fixed by earlier batches (late-arrival reconcile,
// escrow failure, sealed close). Each fix is attacked by its neighbours.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { boot, buy, keypair, makeMarket, signOp, unhex } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { Book } from '../../server/book.js'
import { DEPOSIT_CONFIRMATIONS, FEES, REFUNDS_PER_MARKET_PER_HEIGHT } from '../../server/config.js'
import { encodeOrderBody } from '../../shared/ops-codec.js'

const sentTo = (wallet, address) => wallet.sent.filter((t) => t.address === address)
const sumSent = (wallet, address) => sentTo(wallet, address).reduce((s, t) => s + BigInt(t.amount), 0n)

/** Make every transfer leave the wallet but lose its response. */
function dropResponses(wallet) {
  const real = wallet.transfer.bind(wallet)
  wallet.transfer = async (args) => {
    await real(args)
    throw new Error('monero-wallet-rpc transfer -> ECONNRESET')
  }
  return () => { wallet.transfer = real }
}

test('V-COMBO1: late money refunded on an escrow order is not refunded AGAIN when the escrow fails', async () => {
  const ctx = boot()
  const { book, wallet, db } = ctx
  const created = await book.createMarket({
    name: 'LateEscrow', symbol: 'LATEESC',
    modes: { venue: 'curve', settlement: 'escrow', fill: 'continuous' },
    escrow: { goalUnits: 190_000, deadlineBlocks: 40 },
  })
  wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleCreateFees()
  await book.tick()

  const original = 1_100_000_000_000n
  const late = 2_000_000_000_000n
  const b = await buy({ book, wallet, assetId: created.assetId, atomic: original, refundTo: 'SIM-combo1' })
  const idx = book.orderStatus(b.orderId).addressIndex

  // The same subaddress receives more money after the fill.
  wallet.pay(idx, late)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  await book.tick()
  const afterLate = sumSent(wallet, 'SIM-combo1')
  assert.ok(afterLate > 0n && afterLate <= late, `late refund ${afterLate} out of range`)

  // Miss the goal: the escrow refunds what the buyer sent for the FILL.
  wallet.mine(60)
  for (let h = 0; h < 20; h++) { await book.tick(); wallet.mine(1) }
  assert.equal(book.market(created.assetId).outcome, 'failed')

  const total = sumSent(wallet, 'SIM-combo1')
  assert.ok(
    total <= original + late,
    `buyer received ${total}, more than the ${original + late} they ever sent: the late money was refunded twice`,
  )
  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('V-COMBO2: a settle storm over one late arrival queues one refund and records the money once', async () => {
  const ctx = boot()
  const { book, wallet, db } = ctx
  const { assetId } = await makeMarket(ctx)
  const original = 2_000_000_000_000n
  const late = 1_500_000_000_000n
  const b = await buy({ book, wallet, assetId, atomic: original, refundTo: 'SIM-combo2' })
  const idx = book.orderStatus(b.orderId).addressIndex
  const receivedBefore = BigInt(db.prepare('SELECT received_atomic FROM orders WHERE id = ?').get(b.orderId).received_atomic)

  wallet.pay(idx, late)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await Promise.allSettled([book.settleOrders(), book.settleOrders(), book.settleOrders(), book.tick()])
  await book.tick()

  const intents = db.prepare("SELECT COUNT(*) AS n FROM payout_intents WHERE kind = 'refund' AND ref LIKE ?").get(`${b.orderId}:late:%`).n
  assert.equal(intents, 1, `${intents} refund intents for one late arrival`)
  const receivedAfter = BigInt(db.prepare('SELECT received_atomic FROM orders WHERE id = ?').get(b.orderId).received_atomic)
  assert.equal(receivedAfter - receivedBefore, late, 'late money recorded more than once (or not at all)')
  assert.equal(sentTo(wallet, 'SIM-combo2').length, 1, 'the late refund was paid more than once')

  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('V-COMBO3: a late refund whose response is lost is settled from history after restart, never resent', async () => {
  const ctx = boot()
  const { wallet, db } = ctx
  let book = ctx.book
  const { assetId } = await makeMarket(ctx)
  const b = await buy({ book, wallet, assetId, atomic: 2_000_000_000_000n, refundTo: 'SIM-combo3' })
  const idx = book.orderStatus(b.orderId).addressIndex

  wallet.pay(idx, 1_000_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const restore = dropResponses(wallet)
  await book.settleOrders()
  await book.tick()
  restore()
  assert.equal(sentTo(wallet, 'SIM-combo3').length, 1, 'the money left once')

  // The process dies and restarts on the same database and chain.
  book = new Book(db, wallet)
  book.daemon = ctx.book.daemon
  book.reorgWatch = ctx.book.reorgWatch
  await book.resolvePayouts()
  for (let i = 0; i < 3; i++) { wallet.mine(1); await book.tick() }

  const intent = db.prepare("SELECT status FROM payout_intents WHERE kind = 'refund' AND ref LIKE ?").get(`${b.orderId}:late:%`)
  assert.equal(intent.status, 'sent', `late refund left as ${intent.status} after restart`)
  assert.equal(sentTo(wallet, 'SIM-combo3').length, 1, 'restart resent the late refund')

  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('V-COMBO4: a sealed close whose exclusion refunds all lose their responses pays each bidder once across a restart', async () => {
  const ctx = boot()
  const { wallet, db } = ctx
  let book = ctx.book
  const { assetId } = await makeMarket(ctx, {
    modes: { venue: 'curve', settlement: 'instant', fill: 'sealed' },
    sealed: { windowBlocks: 40 },
  })
  const closesAt = BigInt(db.prepare('SELECT window_closes FROM markets WHERE asset_id = ?').get(assetId).window_closes)

  const place = async (atomic, maxPricePerUnit, refundTo) => {
    const keys = keypair()
    const op = signOp(
      encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho: crypto.randomBytes(32), maxPricePerUnit, refundTo }),
      keys.priv,
    )
    const placed = await book.submitOrder(op)
    wallet.pay(book.orderStatus(placed.orderId).addressIndex, atomic)
    return placed.orderId
  }
  await place(20_000_000_000_000n, 10_000_000_000n, 'SIM-combo4-whale')
  const losers = []
  for (let i = 0; i < REFUNDS_PER_MARKET_PER_HEIGHT + 2; i++) {
    const addr = `SIM-combo4-x${i}`
    await place(1_100_000_000_000n, 1n, addr)
    losers.push(addr)
  }
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  while (BigInt(wallet.blockHeight) < closesAt) wallet.mine(1)

  const restore = dropResponses(wallet)
  await book.tick()
  wallet.mine(1)
  await book.tick()
  restore()

  book = new Book(db, wallet)
  book.daemon = ctx.book.daemon
  book.reorgWatch = ctx.book.reorgWatch
  await book.resolvePayouts()
  for (let h = 0; h < 20; h++) { wallet.mine(1); await book.tick() }

  for (const addr of losers) {
    assert.equal(sentTo(wallet, addr).length, 1, `${addr} was paid ${sentTo(wallet, addr).length} times`)
  }
  const stuck = db.prepare("SELECT COUNT(*) AS n FROM payout_intents WHERE kind = 'refund' AND status != 'sent'").get().n
  assert.equal(stuck, 0, `${stuck} exclusion refunds never settled`)

  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))
})
