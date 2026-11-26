// The on-ramp must not let a stranger act on someone else's order, and must
// hold a provider to its own quote (red team M10).

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import {
  DELIVERY_TOLERANCE_BPS,
  MAX_ONRAMP_HOLD_BLOCKS,
  OnRamp,
  SimSwapProvider,
  swapAuthBytes,
} from '../server/onramp.js'
import { encodeOrderBody, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, FEES, NETWORK_BYTE, ONRAMP } from '../server/config.js'
import { NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

function keypair() {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

async function fixture(opts) {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const provider = new SimSwapProvider()
  const onramp = new OnRamp(book, provider, opts)
  const created = await book.createMarket({ name: 'Ramp Own', symbol: 'RAMPO' })
  wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  const keys = keypair()
  const op = signOp(
    encodeOrderBody({
      assetId: unhex(created.assetId),
      buyerPk: keys.pub,
      rho: crypto.randomBytes(32),
      maxPricePerUnit: NO_PRICE_CAP,
      refundTo: '',
    }),
    keys.priv,
  )
  const order = await book.submitOrder(op)
  return { db, wallet, book, provider, onramp, order, keys }
}

const sign = (priv, req) => crypto.sign(null, swapAuthBytes(req), priv).toString('hex')

test('with ownership required, a stranger cannot attach a swap to an order', async () => {
  const { onramp, order } = await fixture({ requireOwnerSig: true })
  const req = { orderId: order.orderId, fromAsset: 'BTC', fromAmount: '0.01', refundAddress: '' }
  await assert.rejects(() => onramp.create(req), (e) => e.status === 403)
  const stranger = keypair()
  await assert.rejects(() => onramp.create({ ...req, ownerSig: sign(stranger.priv, req) }), (e) => e.status === 403)
  assert.equal(onramp.forOrder(order.orderId).length, 0, 'no swap was created, no slot taken')
})

test('the buyer key signs the exact request; changing any field breaks it', async () => {
  const { onramp, order, keys } = await fixture({ requireOwnerSig: true })
  const req = { orderId: order.orderId, fromAsset: 'BTC', fromAmount: '0.01', refundAddress: '' }
  const ownerSig = sign(keys.priv, req)
  await assert.rejects(
    () => onramp.create({ ...req, fromAmount: '0.02', ownerSig }),
    (e) => e.status === 403,
  )
  const { swap } = await onramp.create({ ...req, ownerSig })
  assert.equal(swap.orderId, order.orderId)
})

test('re-arming never holds an order open past the ceiling', async () => {
  const { onramp, provider, wallet, book, order, db } = await fixture()
  const { swap } = await onramp.create({ orderId: order.orderId, fromAsset: 'BTC', fromAmount: '0.01' })
  const created = book.orderStatus(order.orderId)
  const ceiling = created.createdHeight + MAX_ONRAMP_HOLD_BLOCKS()

  // A swap kept "alive" for far longer than any provider would: re-armed on
  // every poll while the chain runs on.
  provider.deposit(swap.providerRef)
  for (let i = 0; i < 6; i++) {
    wallet.mine(ONRAMP.extraTtlBlocks)
    db.prepare("UPDATE onramp_swaps SET status = 'awaiting_deposit' WHERE id = ?").run(swap.id)
    await onramp.tick()
  }
  const held = db.prepare('SELECT expires_height FROM orders WHERE id = ?').get(order.orderId).expires_height
  assert.ok(held <= ceiling, `expires ${held} must not pass ${ceiling}`)
})

test('the simulated provider cannot mint more than it quoted', async () => {
  const { onramp, provider, wallet, book, order } = await fixture()
  const { swap } = await onramp.create({ orderId: order.orderId, fromAsset: 'BTC', fromAmount: '0.01' })

  // The red team's path: an unauthenticated sim deposit of any size.
  provider.deposit(swap.providerRef, 100n * 100_000_000n) // 100 BTC against a 0.01 quote
  await onramp.tick()
  provider.advance(swap.providerRef, 2)
  const [out] = await onramp.tick()
  assert.equal(out.status, 'failed')
  assert.match(onramp.swap(swap.id).reason, /more than the .* quoted/)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  assert.equal(book.orderStatus(order.orderId).status, 'awaiting_payment', 'nothing landed on the order')
})

test('a delivery inside the tolerance still lands', async () => {
  const { onramp, provider, wallet, book, order } = await fixture()
  const { swap } = await onramp.create({ orderId: order.orderId, fromAsset: 'BTC', fromAmount: '0.01' })
  // 5% more than asked: within the 10% tolerance.
  provider.deposit(swap.providerRef, 1_050_000n)
  await onramp.tick()
  provider.advance(swap.providerRef, 2)
  const [out] = await onramp.tick()
  assert.equal(out.status, 'delivered')
  assert.ok(DELIVERY_TOLERANCE_BPS >= 500n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  assert.equal(book.orderStatus(order.orderId).status, 'filled')
})
