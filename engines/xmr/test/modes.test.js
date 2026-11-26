// Launch modes: venue, settlement and fill are three independent switches.
//
// The tests that matter here are the promises each mode makes to a buyer:
// a pool launch has real depth from block one, an escrow launch gives the money
// back if it fails, and a sealed-bid launch gives no advantage to whoever paid
// first. Each of those is asserted directly.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book, validateModes } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, FEES, MIN_BUY_ATOMIC, NETWORK_BYTE } from '../server/config.js'
import { clearBatch } from '../server/curve.js'
import { NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

async function makeBook() {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  return { db, wallet, book: new Book(db, wallet) }
}

async function launch(book, wallet, options) {
  const created = await book.createMarket(options)
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  return created
}

// A sealed bid must carry a price limit (red team A8). The tests below that
// are about batching, not limits, use one no clearing here can reach.
const GENEROUS_LIMIT = 10n ** 15n

async function order({ book, wallet, assetId, atomic, keys = keypair(), refundTo = '', maxPricePerUnit = NO_PRICE_CAP }) {
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit, refundTo }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  const row = book.orderStatus(placed.orderId)
  wallet.pay(row.addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  return { orderId: placed.orderId, keys, rho, addressIndex: row.addressIndex }
}

// ---------------------------------------------------------------- mode validation

test('the three axes are independent and unknown values are refused', () => {
  assert.deepEqual(validateModes({}), {
    venue: 'curve',
    settlement: 'instant',
    fill: 'continuous',
  })
  assert.deepEqual(validateModes({ venue: 'pool', fill: 'sealed' }), {
    venue: 'pool',
    settlement: 'instant',
    fill: 'sealed',
  })
  assert.throws(() => validateModes({ venue: 'moon' }), /not a venue mode/)
  assert.throws(() => validateModes({ fill: 'whenever' }), /not a fill mode/)
})

test('a pool launch cannot also be escrowed, because there is nothing to escrow', () => {
  assert.throws(() => validateModes({ venue: 'pool', settlement: 'escrow' }), /nothing to escrow/)
})

// ---------------------------------------------------------------- venue: pool

test('a pool launch demands a real seed from its creator', async () => {
  const { book } = await makeBook()
  await assert.rejects(
    () => book.createMarket({ name: 'No Seed', symbol: 'NOSEED', modes: { venue: 'pool' } }),
    /needs a real seed/,
  )
  await assert.rejects(
    () => book.createMarket({ name: 'Curve', symbol: 'CRV', seedAtomic: 10n ** 12n }),
    /only a pool launch takes a seed/,
  )
})

test('a pool launch opens with depth on day one and no graduation cliff', async () => {
  const { book, wallet } = await makeBook()
  const seed = 500_000_000_000n // 0.5 XMR
  const created = await launch(book, wallet, {
    name: 'Seeded',
    symbol: 'SEED',
    modes: { venue: 'pool' },
    seedAtomic: seed,
  })

  const market = book.market(created.assetId)
  assert.equal(market.status, 'active')
  assert.equal(market.graduated, true, 'a pool launch is already at its pool venue')
  assert.equal(market.reserveAtomic, seed, "the creator's seed IS the reserve")
  assert.equal(market.poolUnits, market.supply, 'the whole supply sits in the pool')

  const buyer = await order({ book, wallet, assetId: created.assetId, atomic: 20_000_000_000n })
  const [result] = await book.settleOrders()
  assert.equal(result.status, 'filled')
  assert.equal(result.venue, 'pool', 'trading is in the pool from the very first buy')
  assert.ok(result.unitsOut > 0n)
  assert.ok(buyer.orderId)
})

// ---------------------------------------------------------------- settlement: escrow

test('an escrow launch refuses orders that have nowhere to be refunded', async () => {
  const { book, wallet } = await makeBook()
  const created = await launch(book, wallet, {
    name: 'Escrowed',
    symbol: 'ESC',
    modes: { settlement: 'escrow' },
    escrow: { goalUnits: 50_000n, deadlineBlocks: 50 },
  })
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
  await assert.rejects(() => book.submitOrder(op), /must carry a refund address/)
})

test('escrowed money is held apart from the reserve and cannot be sold against', async () => {
  const { book, wallet } = await makeBook()
  const created = await launch(book, wallet, {
    name: 'Escrowed',
    symbol: 'ESC',
    modes: { settlement: 'escrow' },
    escrow: { goalUnits: 200_000n, deadlineBlocks: 500 },
  })
  await order({
    book,
    wallet,
    assetId: created.assetId,
    atomic: 20_000_000_000n,
    refundTo: 'SIM-stagenet-buyer',
  })
  const [filled] = await book.settleOrders()
  assert.equal(filled.status, 'filled')

  const market = book.market(created.assetId)
  assert.equal(market.reserveAtomic, 0n, 'nothing reaches the reserve while the launch is undecided')
  assert.ok(market.escrowAtomic > 0n, 'the money is in the escrow pot')

  const solvency = book.solvency(created.assetId)
  assert.equal(solvency.escrowOutcome, 'undecided')
  assert.equal(solvency.escrowHeldAtomic, market.escrowAtomic)
  assert.ok(
    solvency.walletShouldHoldAtLeastAtomic >= market.escrowAtomic,
    'the escrow pot must be part of what the wallet is expected to hold',
  )
})

test('reaching the goal releases the escrow into the reserve', async () => {
  const { book, wallet } = await makeBook()
  const created = await launch(book, wallet, {
    name: 'Reaches Goal',
    symbol: 'GOAL',
    modes: { settlement: 'escrow' },
    escrow: { goalUnits: 7_000n, deadlineBlocks: 500 }, // above the M8 floor of five minimum buys (6,150 units at the 10 XMR defaults), below what 0.02 XMR buys
  })
  await order({
    book,
    wallet,
    assetId: created.assetId,
    atomic: 20_000_000_000n,
    refundTo: 'SIM-stagenet-buyer',
  })
  await book.settleOrders()
  const held = book.market(created.assetId).escrowAtomic

  const [outcome] = await book.settleEscrow()
  assert.equal(outcome.outcome, 'succeeded')
  const market = book.market(created.assetId)
  assert.equal(market.escrowAtomic, 0n)
  assert.equal(market.reserveAtomic, held, 'every escrowed piconero moved into the reserve')
})

test('missing the deadline refunds every buyer what they actually sent', async () => {
  const { book, wallet } = await makeBook()
  const created = await launch(book, wallet, {
    name: 'Fails',
    symbol: 'FAIL',
    modes: { settlement: 'escrow' },
    escrow: { goalUnits: 200_000n, deadlineBlocks: 20 },
  })

  const paid = 20_000_000_000n
  const buyerA = await order({
    book,
    wallet,
    assetId: created.assetId,
    atomic: paid,
    refundTo: 'SIM-buyer-a',
  })
  const buyerB = await order({
    book,
    wallet,
    assetId: created.assetId,
    atomic: paid,
    refundTo: 'SIM-buyer-b',
  })
  await book.settleOrders()
  assert.equal(book.orderStatus(buyerA.orderId).status, 'filled')

  wallet.mine(100) // past the deadline
  const [outcome] = await book.settleEscrow()
  assert.equal(outcome.outcome, 'failed')
  assert.equal(outcome.refunded, 2)
  assert.equal(outcome.blocked, 0)

  for (const [buyer, address] of [
    [buyerA, 'SIM-buyer-a'],
    [buyerB, 'SIM-buyer-b'],
  ]) {
    const row = book.orderStatus(buyer.orderId)
    assert.equal(row.status, 'refunded')
    assert.equal(
      row.refundAtomic,
      paid - FEES.exitAtomic,
      'a refund returns everything sent, less only the network fee',
    )
    assert.ok(
      wallet.sent.some((s) => s.address === address && s.amount === paid - FEES.exitAtomic),
      `${address} was actually paid on chain`,
    )
  }

  assert.equal(
    book.notesOf(hex(buyerA.keys.pub))[0].spent,
    true,
    'holdings in a failed launch are void once the money is returned',
  )
  await assert.rejects(
    () =>
      book.submitExit(
        signOp(
          encodeOrderBody({
            assetId: unhex(created.assetId),
            buyerPk: buyerA.keys.pub,
            rho: buyerA.rho,
            maxPricePerUnit: NO_PRICE_CAP,
            refundTo: '',
          }),
          buyerA.keys.priv,
        ),
      ),
    /not an exit op|failed and every buyer was refunded/,
  )
})

// ---------------------------------------------------------------- fill: sealed

test('clearing gives every bid in a window the same price', () => {
  const market = {
    supply: 250_000n,
    graduateAt: 200_000n,
    basePrice: 1_000_000n,
    slope: 495n,
    sold: 0n,
    reserveAtomic: 0n,
    poolUnits: 0n,
    graduated: false,
    venueMode: 'curve',
  }
  const result = clearBatch(market, [
    { id: 'early', atomic: 10_000_000_000n, maxPricePerUnit: NO_PRICE_CAP },
    { id: 'late', atomic: 10_000_000_000n, maxPricePerUnit: NO_PRICE_CAP },
    { id: 'whale', atomic: 40_000_000_000n, maxPricePerUnit: NO_PRICE_CAP },
  ])

  assert.ok(result.clearingPriceAtomic > 0n)
  assert.equal(result.fills.length, 3)
  const early = result.fills.find((f) => f.id === 'early')
  const late = result.fills.find((f) => f.id === 'late')
  const whale = result.fills.find((f) => f.id === 'whale')

  assert.equal(early.units, late.units, 'paying the same amount buys the same units, regardless of order')
  assert.ok(whale.units > early.units, 'paying four times as much buys about four times the units')
  for (const fill of result.fills) {
    const perUnit = fill.spentAtomic / fill.units
    assert.equal(perUnit, result.clearingPriceAtomic, 'one price for everyone in the window')
  }
})

test('a bid whose limit is under the clearing price is dropped, not filled badly', () => {
  const market = {
    supply: 250_000n,
    graduateAt: 200_000n,
    basePrice: 1_000_000n,
    slope: 495n,
    sold: 0n,
    reserveAtomic: 0n,
    poolUnits: 0n,
    graduated: false,
    venueMode: 'curve',
  }
  const result = clearBatch(market, [
    { id: 'generous', atomic: 40_000_000_000n, maxPricePerUnit: NO_PRICE_CAP },
    { id: 'picky', atomic: 10_000_000_000n, maxPricePerUnit: 1n },
  ])
  assert.ok(result.fills.every((f) => f.id !== 'picky'))
  assert.equal(result.excluded.length, 1)
  assert.equal(result.excluded[0].id, 'picky')
  assert.match(result.excluded[0].reason, /above this bid's 1 limit/)
})

test('a window that raises too little fills nobody instead of filling someone badly', () => {
  const market = {
    supply: 250_000n,
    graduateAt: 200_000n,
    basePrice: 10n ** 12n,
    slope: 1n,
    sold: 0n,
    reserveAtomic: 0n,
    poolUnits: 0n,
    graduated: false,
    venueMode: 'curve',
  }
  const result = clearBatch(market, [{ id: 'tiny', atomic: 1_000n, maxPricePerUnit: NO_PRICE_CAP }])
  assert.equal(result.fills.length, 0)
  assert.equal(result.totalUnits, 0n)
  assert.match(result.excluded[0].reason, /did not raise enough/)
})

test('a sealed-bid market locks bids and clears them together when the window closes', async () => {
  const { book, wallet } = await makeBook()
  const created = await launch(book, wallet, {
    name: 'Sealed',
    symbol: 'SEAL',
    modes: { fill: 'sealed' },
    sealed: { windowBlocks: 10 },
  })

  const early = await order({
    book,
    wallet,
    assetId: created.assetId,
    atomic: 10_000_000_000n,
    refundTo: 'SIM-early',
    maxPricePerUnit: GENEROUS_LIMIT,
  })
  const [firstPass] = await book.settleOrders()
  assert.equal(firstPass.status, 'bid_locked', 'a paid bid does not fill on its own')
  assert.equal(book.market(created.assetId).sold, 0n, 'nothing moves until the window closes')

  const late = await order({
    book,
    wallet,
    assetId: created.assetId,
    atomic: 10_000_000_000n,
    refundTo: 'SIM-late',
    maxPricePerUnit: GENEROUS_LIMIT,
  })
  await book.settleOrders()

  wallet.mine(20) // past the window
  const [cleared] = await book.settleWindows()
  assert.equal(cleared.filled, 2)
  assert.ok(cleared.clearingPriceAtomic > 0n)

  const a = book.orderStatus(early.orderId)
  const b = book.orderStatus(late.orderId)
  assert.equal(a.status, 'filled')
  assert.equal(b.status, 'filled')
  assert.equal(
    a.unitsFilled,
    b.unitsFilled,
    'the bid that arrived first got no advantage whatsoever',
  )
  assert.equal(a.clearingPrice, b.clearingPrice)
})

test('a sealed bid under the minimum is refunded rather than locked', async () => {
  const { book, wallet } = await makeBook()
  const created = await launch(book, wallet, {
    name: 'Sealed',
    symbol: 'SEAL',
    modes: { fill: 'sealed' },
    sealed: { windowBlocks: 10 },
  })
  await order({
    book,
    wallet,
    assetId: created.assetId,
    atomic: MIN_BUY_ATOMIC - 1n,
    refundTo: 'SIM-tiny',
    maxPricePerUnit: GENEROUS_LIMIT,
  })
  const [result] = await book.settleOrders()
  assert.equal(result.status, 'refunded')
})

test('modes combine: a sealed-bid pool launch behaves like both', async () => {
  const { book, wallet } = await makeBook()
  const created = await launch(book, wallet, {
    name: 'Both',
    symbol: 'BOTH',
    modes: { venue: 'pool', fill: 'sealed' },
    seedAtomic: 500_000_000_000n,
    sealed: { windowBlocks: 5 },
  })
  const market = book.market(created.assetId)
  assert.equal(market.venueMode, 'pool')
  assert.equal(market.fillMode, 'sealed')
  assert.equal(market.graduated, true)

  await order({
    book,
    wallet,
    assetId: created.assetId,
    atomic: 20_000_000_000n,
    refundTo: 'SIM-x',
    maxPricePerUnit: GENEROUS_LIMIT,
  })
  const [locked] = await book.settleOrders()
  assert.equal(locked.status, 'bid_locked')

  wallet.mine(10)
  const [cleared] = await book.settleWindows()
  assert.equal(cleared.filled, 1)
  assert.ok(cleared.totalUnits > 0n)
})

// ---------------------------------------------------------------- dust notes
//
// The simulation found sealed windows minting one-unit notes worth less than
// the exit fee: assets that could never be sold, whose holders retried the
// exit on every tick. A dust bid is now refunded instead, and it leaves the
// batch BEFORE the clearing price is fixed, because its money would otherwise
// raise the price every other bidder pays.

const dustMarket = () => ({
  supply: 250_000n,
  graduateAt: 200_000n,
  basePrice: 1_000_000_000n, // 0.001 XMR per unit
  slope: 1_000n,
  sold: 0n,
  reserveAtomic: 0n,
  poolUnits: 0n,
  graduated: false,
  venueMode: 'curve',
})

test('a bid whose fill would be dust is refunded instead of issued', () => {
  const bids = [
    { id: 'big', atomic: 1_000_000_000_000n, maxPricePerUnit: NO_PRICE_CAP }, // 1 XMR
    { id: 'dust', atomic: 1_500_000_000n, maxPricePerUnit: NO_PRICE_CAP }, // buys ~1 unit
  ]
  const result = clearBatch(dustMarket(), bids, { minFillValueAtomic: 5_000_000_000n })
  assert.deepEqual(result.fills.map((f) => f.id), ['big'])
  const refused = result.excluded.find((e) => e.id === 'dust')
  assert.ok(refused, 'the dust bid is excluded, which the book turns into a refund')
  assert.match(refused.reason, /could never be sold/)
})

test('without a dust floor, the same bid fills: the rule is opt-in and changes nothing else', () => {
  const bids = [
    { id: 'big', atomic: 1_000_000_000_000n, maxPricePerUnit: NO_PRICE_CAP },
    { id: 'dust', atomic: 1_500_000_000n, maxPricePerUnit: NO_PRICE_CAP },
  ]
  const result = clearBatch(dustMarket(), bids)
  assert.deepEqual(result.fills.map((f) => f.id).sort(), ['big', 'dust'])
})

test('the dust bid leaves BEFORE the price is fixed, so it cannot raise what others pay', () => {
  const big = { id: 'big', atomic: 1_000_000_000_000n, maxPricePerUnit: NO_PRICE_CAP }
  const dust = { id: 'dust', atomic: 1_500_000_000n, maxPricePerUnit: NO_PRICE_CAP }
  const alone = clearBatch(dustMarket(), [big])
  const withDust = clearBatch(dustMarket(), [big, dust], { minFillValueAtomic: 5_000_000_000n })
  assert.equal(
    withDust.clearingPriceAtomic,
    alone.clearingPriceAtomic,
    'the survivors clear exactly as if the dust bid had never been placed',
  )
  assert.equal(withDust.fills[0].units, alone.fills[0].units)
})

test('the book refunds dust at the window close and every issued note is sellable', async () => {
  const { book, wallet } = await makeBook()
  const created = await launch(book, wallet, {
    name: 'Dusty',
    symbol: 'DUSTY',
    modes: { fill: 'sealed' },
    sealed: { windowBlocks: 10 },
  })
  // A pricier exit, so a small but above-minimum bid lands below the floor.
  book.feeMeter.setEstimate(2_000_000_000n) // ~0.0024 XMR quoted with margin
  const fee = book.exitFeeQuote().atomic

  const big = await order({ book, wallet, assetId: created.assetId, atomic: 1_000_000_000_000n, refundTo: 'SIM-big', maxPricePerUnit: GENEROUS_LIMIT })
  // Under twice the fee (dust as a note) but above one fee, so a refund net of
  // the live exit fee (red team H1) still returns something.
  const small = await order({ book, wallet, assetId: created.assetId, atomic: 4_000_000_000n, refundTo: 'SIM-small', maxPricePerUnit: GENEROUS_LIMIT })
  await book.settleOrders()
  wallet.mine(20)
  const [cleared] = await book.settleWindows()

  const s = book.orderStatus(small.orderId)
  assert.equal(s.status, 'refunded', 'the dust bid is refunded, not trapped in a note')
  assert.match(s.reason, /could never be sold/)

  const b = book.orderStatus(big.orderId)
  assert.equal(b.status, 'filled')
  assert.ok(
    b.unitsFilled * cleared.clearingPriceAtomic >= 2n * fee,
    'every note the window issued is worth at least twice the exit fee',
  )
})
