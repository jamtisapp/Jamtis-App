// The on-ramp: a buyer arrives holding something other than Monero and leaves
// holding a position.
//
// The assertions here are about what must never happen on a path where a third
// party holds the buyer's money for a while: we must never take a cut of the
// swap, never point a swap anywhere but at the order that asked for it, never
// accept a swap too small to fill, never let an order expire out from under a
// swap that is still running, and never lose a payment that arrives late.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import {
  ASSETS,
  FROM_SCALE,
  OnRamp,
  SimSwapProvider,
  formatFromAmount,
  minimumFromScaled,
  parseFromAmount,
  quoteSwapMath,
  requiredDeliveryAtomic,
} from '../server/onramp.js'
import { encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, FEES, MIN_BUY_ATOMIC, NETWORK_BYTE, ONRAMP } from '../server/config.js'
import { NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

function keypair() {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

async function fixture() {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const provider = new SimSwapProvider()
  const onramp = new OnRamp(book, provider)
  const created = await book.createMarket({ name: 'Ramp Coin', symbol: 'RAMP' })
  wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  return { db, wallet, book, provider, onramp, assetId: created.assetId }
}

/** Place an order the ordinary way. The on-ramp never changes this step. */
async function placeOrder({ book, assetId, refundTo = '' }) {
  const keys = keypair()
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeOrderBody({
      assetId: unhex(assetId),
      buyerPk: keys.pub,
      rho,
      maxPricePerUnit: NO_PRICE_CAP,
      refundTo,
    }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  return { ...placed, keys, rho: hex(rho) }
}

/** Drive a simulated swap all the way through, then settle the book. */
async function runSwap({ onramp, provider, book, wallet, swap, depositScaled = null }) {
  provider.deposit(swap.providerRef, depositScaled)
  await onramp.tick()
  provider.advance(swap.providerRef, 2) // confirming -> exchanging -> delivered
  const delivered = await onramp.tick()
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const { orders } = await book.tick()
  return { delivered, orders }
}

// ---------- the arithmetic ----------

test('amounts are parsed as integers, never as floats', () => {
  assert.equal(parseFromAmount('0.01'), 1_000_000n)
  assert.equal(parseFromAmount('1'), FROM_SCALE)
  assert.equal(parseFromAmount('0.00000001'), 1n)
  assert.equal(formatFromAmount(parseFromAmount('1.5')), '1.5')
  assert.throws(() => parseFromAmount('0.000000001'), /not an amount/)
  assert.throws(() => parseFromAmount('-1'), /not an amount/)
  assert.throws(() => parseFromAmount('0'), /greater than zero/)
  assert.throws(() => parseFromAmount(''), /how much/)
})

test('the on-ramp takes no cut of the swap', () => {
  for (const asset of Object.keys(ASSETS)) {
    const q = quoteSwapMath(asset, FROM_SCALE)
    assert.equal(q.xmrpadCutAtomic, 0n, `${asset} must not be charged an on-ramp fee`)
    // Everything missing from the gross is itemised, so a buyer comparing
    // against spot can see exactly where it went.
    assert.equal(q.grossAtomic - q.spreadAtomic - q.networkFeeAtomic, q.xmrAtomic)
  }
})

test('the published minimum for an asset really does clear the minimum buy', () => {
  for (const asset of Object.keys(ASSETS)) {
    const min = minimumFromScaled(asset)
    assert.ok(
      quoteSwapMath(asset, min).xmrAtomic >= requiredDeliveryAtomic(),
      `the stated minimum for ${asset} must clear the minimum buy plus margin`,
    )
    // And it must be the *smallest* such amount, or we are demanding more than
    // we need from every buyer.
    assert.ok(
      quoteSwapMath(asset, min - 1n).xmrAtomic < requiredDeliveryAtomic(),
      `the stated minimum for ${asset} is larger than necessary`,
    )
  }
})

// ---------- quoting ----------

test('a swap too small to fill is refused before anything is sent', async () => {
  const { onramp } = await fixture()
  const tiny = onramp.quote({ fromAsset: 'BTC', fromAmount: '0.0000001' })
  assert.equal(tiny.acceptable, false)
  assert.match(tiny.refusal, /minimum/)
  // The refusal has to tell the buyer what would work.
  assert.ok(parseFromAmount(tiny.minFromAmount) > 0n)
  const ok = onramp.quote({ fromAsset: 'BTC', fromAmount: tiny.minFromAmount })
  assert.equal(ok.acceptable, true)
})

test('the margin over the minimum buy is real, not decorative', async () => {
  const { onramp } = await fixture()
  const q = onramp.quote({ fromAsset: 'BTC', fromAmount: onramp.quote({ fromAsset: 'BTC', fromAmount: '1' }).minFromAmount })
  assert.ok(q.xmrAtomic > MIN_BUY_ATOMIC)
  assert.equal(q.requiredAtomic, MIN_BUY_ATOMIC + (MIN_BUY_ATOMIC * ONRAMP.minimumMarginBps) / 10_000n)
})

test('an unknown asset is refused by name', async () => {
  const { onramp } = await fixture()
  assert.throws(() => onramp.quote({ fromAsset: 'XRP', fromAmount: '100' }), /not an asset/)
})

// ---------- creating a swap ----------

test('a swap is pointed at the order that asked for it and nowhere else', async () => {
  const { book, onramp, assetId } = await fixture()
  const order = await placeOrder({ book, assetId })
  const { swap } = await onramp.create({ orderId: order.orderId, fromAsset: 'BTC', fromAmount: '0.01' })
  assert.equal(swap.payoutAddress, order.payTo, 'the swap must pay the order subaddress')
  assert.equal(swap.orderId, order.orderId)
  assert.equal(swap.status, 'awaiting_deposit')
  // The buyer's coin goes to the provider, which is not an address of ours.
  assert.notEqual(swap.depositAddress, order.payTo)
})

test('an on-ramped order is held open far longer than a plain one', async () => {
  const { book, onramp, assetId } = await fixture()
  const order = await placeOrder({ book, assetId })
  const before = book.orderStatus(order.orderId).expiresHeight
  await onramp.create({ orderId: order.orderId, fromAsset: 'BTC', fromAmount: '0.01' })
  const after = book.orderStatus(order.orderId).expiresHeight
  assert.ok(after > before, 'attaching a swap must push the order expiry out')
  assert.match(book.orderStatus(order.orderId).reason, /swap/)
})

test('two live swaps cannot be aimed at one order', async () => {
  const { book, onramp, assetId } = await fixture()
  const order = await placeOrder({ book, assetId })
  await onramp.create({ orderId: order.orderId, fromAsset: 'BTC', fromAmount: '0.01' })
  await assert.rejects(
    () => onramp.create({ orderId: order.orderId, fromAsset: 'LTC', fromAmount: '10' }),
    /already has a swap/,
  )
})

test('a refund address for the wrong chain is refused', async () => {
  const { book, onramp, assetId } = await fixture()
  const order = await placeOrder({ book, assetId })
  await assert.rejects(
    () =>
      onramp.create({
        orderId: order.orderId,
        fromAsset: 'BTC',
        fromAmount: '0.01',
        refundAddress: '0x0000000000000000000000000000000000000000',
      }),
    /does not look like a BTC address/,
  )
})

test('a swap cannot be attached to an order that is no longer waiting', async () => {
  const { book, wallet, onramp, assetId } = await fixture()
  const order = await placeOrder({ book, assetId })
  wallet.pay(book.orderStatus(order.orderId).addressIndex, 10_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  assert.equal(book.orderStatus(order.orderId).status, 'filled')
  await assert.rejects(
    () => onramp.create({ orderId: order.orderId, fromAsset: 'BTC', fromAmount: '0.01' }),
    /not waiting for a payment/,
  )
})

// ---------- the whole journey ----------

test('a buyer holding only BTC ends up holding a position, without ever holding XMR', async () => {
  const { book, wallet, provider, onramp, assetId } = await fixture()
  const order = await placeOrder({ book, assetId })
  const { swap, quote } = await onramp.create({
    orderId: order.orderId,
    fromAsset: 'BTC',
    fromAmount: '0.01',
  })

  // Nothing has happened yet: no fill, no note, no reserve movement.
  assert.equal(book.market(assetId).sold, 0n)

  provider.deposit(swap.providerRef)
  let touched = await onramp.tick()
  assert.equal(touched[0].status, 'confirming')
  assert.equal(book.orderStatus(order.orderId).status, 'awaiting_payment')

  provider.advance(swap.providerRef) // exchanging
  touched = await onramp.tick()
  assert.equal(touched[0].status, 'exchanging')

  provider.advance(swap.providerRef) // delivered
  touched = await onramp.tick()
  assert.equal(touched[0].status, 'delivered')
  assert.equal(touched[0].deliveredXmrAtomic, quote.xmrAtomic)
  // Delivered is not filled. The order fills when the payment confirms.
  assert.equal(book.orderStatus(order.orderId).status, 'awaiting_payment')

  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const { orders } = await book.tick()
  const filled = orders.find((o) => o.orderId === order.orderId)
  assert.equal(filled.status, 'filled')

  const finalOrder = book.orderStatus(order.orderId)
  assert.equal(finalOrder.receivedAtomic, quote.xmrAtomic)
  assert.ok(finalOrder.unitsFilled > 0n)

  // The position exists, is owned by the key the buyer signed with, and is
  // backed by a reserve that grew by what arrived less our ordinary buy fee.
  const notes = book.notesOf(hex(order.keys.pub))
  assert.equal(notes.length, 1)
  assert.equal(notes[0].units, finalOrder.unitsFilled)
  const market = book.market(assetId)
  assert.equal(
    market.reserveAtomic + market.feesAtomic - FEES.createAtomic,
    finalOrder.spentAtomic,
    'what arrived is split between the reserve and the ordinary buy fee, and nothing else',
  )

  // A receipt was issued for it, exactly as for a Monero-paid buy.
  assert.ok(book.receipts.forNote(hex(order.keys.pub), order.rho))
})

test('the same journey works from a stablecoin', async () => {
  const { book, wallet, provider, onramp, assetId } = await fixture()
  const order = await placeOrder({ book, assetId })
  const { swap } = await onramp.create({ orderId: order.orderId, fromAsset: 'USDT', fromAmount: '25' })
  const { orders } = await runSwap({ onramp, provider, book, wallet, swap })
  assert.equal(orders.find((o) => o.orderId === order.orderId).status, 'filled')
})

test('a float against the buyer still fills, at the price when it lands', async () => {
  const { book, wallet, provider, onramp, assetId } = await fixture()
  const order = await placeOrder({ book, assetId })
  const { swap, quote } = await onramp.create({
    orderId: order.orderId,
    fromAsset: 'BTC',
    fromAmount: '0.01',
  })
  // The buyer underpays the swap by 20%, so the desk delivers proportionally
  // less. We promised no price, so the order fills with whatever arrived.
  await runSwap({
    onramp,
    provider,
    book,
    wallet,
    swap,
    depositScaled: (swap.fromScaled * 80n) / 100n,
  })
  const filled = book.orderStatus(order.orderId)
  assert.equal(filled.status, 'filled')
  assert.ok(filled.receivedAtomic < quote.xmrAtomic, 'less arrived than was quoted')
  assert.ok(filled.unitsFilled > 0n, 'and it still bought something')
})

// ---------- when the swap goes wrong ----------

test('a failed swap costs the book nothing and mints nothing', async () => {
  const { book, onramp, provider, assetId } = await fixture()
  const order = await placeOrder({ book, assetId })
  const { swap } = await onramp.create({ orderId: order.orderId, fromAsset: 'ETH', fromAmount: '1' })
  provider.deposit(swap.providerRef)
  await onramp.tick()
  provider.fail(swap.providerRef, 'the desk ran out of Monero')
  await onramp.tick()

  const after = onramp.swap(swap.id)
  assert.equal(after.status, 'failed')
  assert.match(after.reason, /ran out of Monero/)
  assert.equal(after.live, false)
  // The order is untouched and still payable in XMR directly.
  assert.equal(book.orderStatus(order.orderId).status, 'awaiting_payment')
  assert.equal(book.market(assetId).sold, 0n)
  assert.equal(book.notesOf(hex(order.keys.pub)).length, 0)
})

test('a quote nobody funded expires, and says nothing is owed', async () => {
  const { book, onramp, assetId } = await fixture()
  const order = await placeOrder({ book, assetId })
  const { swap } = await onramp.create({ orderId: order.orderId, fromAsset: 'BTC', fromAmount: '0.01' })
  // Reach past the provider's quote window without funding it.
  onramp.db
    .prepare('UPDATE onramp_swaps SET expires_at = ? WHERE id = ?')
    .run(Date.now() - 1000, swap.id)
  await onramp.tick()
  const after = onramp.swap(swap.id)
  assert.equal(after.status, 'expired')
  assert.match(after.reason, /nothing is owed/)
})

test('XMR that arrives after the order expired is filled, not kept', async () => {
  const { book, wallet, provider, onramp, assetId } = await fixture()
  const order = await placeOrder({ book, assetId })
  const { swap, quote } = await onramp.create({
    orderId: order.orderId,
    fromAsset: 'BTC',
    fromAmount: '0.01',
  })
  provider.deposit(swap.providerRef)
  await onramp.tick()

  // A slow leg: the chain moves past even the extended on-ramp TTL while the
  // swap is still exchanging, and the order expires.
  wallet.mine(ONRAMP.extraTtlBlocks + 10)
  await book.tick()
  assert.equal(book.orderStatus(order.orderId).status, 'expired')

  // Then the swap delivers anyway. The money is real and on our subaddress, so
  // keeping it would be theft; it fills at the price at the time it arrives.
  provider.advance(swap.providerRef, 2)
  await onramp.tick()
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()

  const finalOrder = book.orderStatus(order.orderId)
  assert.equal(finalOrder.status, 'filled')
  assert.equal(finalOrder.receivedAtomic, quote.xmrAtomic)
  assert.equal(book.notesOf(hex(order.keys.pub)).length, 1)
})

test('an expired on-ramped order with nothing on it stays quiet', async () => {
  const { book, wallet, onramp, assetId } = await fixture()
  const order = await placeOrder({ book, assetId })
  await onramp.create({ orderId: order.orderId, fromAsset: 'BTC', fromAmount: '0.01' })
  wallet.mine(ONRAMP.extraTtlBlocks + 10)
  await book.tick()
  assert.equal(book.orderStatus(order.orderId).status, 'expired')
  // Repeated sweeps must not keep re-reporting the same expiry.
  const again = await book.tick()
  assert.equal(again.orders.filter((o) => o.orderId === order.orderId).length, 0)
})

// ---------- polling behaviour ----------

test('polling is idempotent and never double-credits a delivery', async () => {
  const { book, wallet, provider, onramp, assetId } = await fixture()
  const order = await placeOrder({ book, assetId })
  const { swap, quote } = await onramp.create({
    orderId: order.orderId,
    fromAsset: 'LTC',
    fromAmount: '20',
  })
  provider.deposit(swap.providerRef)
  provider.advance(swap.providerRef, 2)
  for (let i = 0; i < 5; i += 1) await onramp.tick()
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  assert.equal(
    book.orderStatus(order.orderId).receivedAtomic,
    quote.xmrAtomic,
    'five polls must credit one delivery',
  )
  assert.equal(book.notesOf(hex(order.keys.pub)).length, 1)
})

test('a swap reports the order it feeds, so one panel can show one outcome', async () => {
  const { book, wallet, provider, onramp, assetId } = await fixture()
  const order = await placeOrder({ book, assetId })
  const { swap } = await onramp.create({ orderId: order.orderId, fromAsset: 'BTC', fromAmount: '0.01' })
  assert.equal(onramp.swap(swap.id).order.status, 'awaiting_payment')
  assert.match(onramp.swap(swap.id).stage, /waiting for your coin/)
  await runSwap({ onramp, provider, book, wallet, swap })
  const done = onramp.swap(swap.id)
  assert.equal(done.status, 'delivered')
  assert.equal(done.order.status, 'filled')
  assert.ok(done.order.unitsFilled > 0n)
  assert.equal(onramp.forOrder(order.orderId).length, 1)
})

// ---------- disclosure ----------

test('the risk the on-ramp moves is stated, not hidden', async () => {
  const { onramp } = await fixture()
  const d = onramp.disclosure()
  assert.equal(d.xmrpadCut.startsWith('none'), true)
  assert.ok(d.risks.length >= 4)
  assert.ok(
    d.risks.some((r) => /cannot make you whole/.test(r)),
    'it must say plainly that a provider stealing the coin is not something we can fix',
  )
  assert.ok(
    d.risks.some((r) => /link/.test(r)),
    'it must say the swap is a visible link',
  )
  assert.match(d.privateAlternative, /your own|you control/)
})
