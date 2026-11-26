// Dividends wired into the live engine.
//
// The unit tests in dividends.test.js prove the accounting. These prove the
// CONNECTIONS: that a fee split actually reaches the pot, that holding a note
// actually earns, that selling stops accrual without forfeiting what was
// earned, and that the money owed shows up in solvency rather than hiding.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { encodeExitBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, FEES, NETWORK_BYTE } from '../server/config.js'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

/** A market whose creator sends half their fee to holders. */
async function launch(fees = { totalBuyBps: 500, splits: { creator: 5000, rewards: 5000 } }) {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  // A creator fee is paid to the creator's key, so the market must name one.
  const created = await book.createMarket({
    name: 'Paying',
    symbol: 'PAY',
    fees,
    identity: { creator: { pubkey: 'c1'.repeat(32) } },
  })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  return { db, wallet, book, created }
}

async function buy(book, wallet, assetId, atomic, keys = keypair()) {
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeOrderBody({
      assetId: unhex(assetId),
      buyerPk: keys.pub,
      rho,
      maxPricePerUnit: NO_PRICE_CAP,
      refundTo: 'SIM-refund',
    }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  const order = book.orderStatus(placed.orderId)
  wallet.pay(order.addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const [filled] = await book.settleOrders()
  return { keys, rho, filled, ownerPk: hex(keys.pub) }
}

test('a fee split actually reaches the dividend pot', async () => {
  const { book, wallet, created } = await launch()
  const before = book.dividends.totalOwed(created.assetId)
  assert.equal(before, 0n)

  await buy(book, wallet, created.assetId, 20_000_000_000n)

  const owed = book.dividends.totalOwed(created.assetId)
  assert.ok(owed > 0n, 'half the creator fee should be owed to holders')
})

test('a market with no rewards split routes nothing', async () => {
  const { book, wallet, created } = await launch({
    totalBuyBps: 500,
    splits: { creator: 10_000 },
  })
  await buy(book, wallet, created.assetId, 20_000_000_000n)
  assert.equal(
    book.dividends.totalOwed(created.assetId),
    0n,
    'a creator who kept it all owes holders nothing',
  )
})

test('a market with only the platform fee routes nothing', async () => {
  const { book, wallet, created } = await launch({ totalBuyBps: Number(FEES.buyBps), splits: {} })
  await buy(book, wallet, created.assetId, 20_000_000_000n)
  assert.equal(book.dividends.totalOwed(created.assetId), 0n)
})

test('holding earns, and the first buyer earns from later buyers', async () => {
  const { book, wallet, created } = await launch()
  const first = await buy(book, wallet, created.assetId, 20_000_000_000n)
  const afterFirst = book.dividends.claimable(created.assetId, first.ownerPk)

  await buy(book, wallet, created.assetId, 50_000_000_000n)
  const afterSecond = book.dividends.claimable(created.assetId, first.ownerPk)

  assert.ok(
    afterSecond > afterFirst,
    'the earlier holder should accrue from the later buyer fee',
  )
})

test('a buyer who arrives after a distribution does not get a share of it', async () => {
  const { book, wallet, created } = await launch()
  const first = await buy(book, wallet, created.assetId, 20_000_000_000n)
  const second = await buy(book, wallet, created.assetId, 20_000_000_000n)

  // Holder rewards from a trade go to the holders as they stood BEFORE it
  // (owner decision 2026-10-14; the old order paid a buyer part of its own
  // fee). So the second buyer's own buy pays it nothing: it has earned no
  // rewards yet, and everything so far (the first buy's rewards, parked while
  // nobody held, plus the second buy's) went to the first holder.
  const firstOwed = book.dividends.claimable(created.assetId, first.ownerPk)
  const secondOwed = book.dividends.claimable(created.assetId, second.ownerPk)
  assert.ok(firstOwed > 0n)
  assert.equal(secondOwed, 0n, 'the latecomer only shares in fees collected after they arrived')
})

test('a buyer gets no share of the holder rewards its own buy pays', async () => {
  // The stagenet run 3 finding: a later buyer received 0.000140363 of the
  // 0.000283017 its own buy routed to holders.
  const { book, wallet, created } = await launch()
  const first = await buy(book, wallet, created.assetId, 20_000_000_000n)
  const owedBefore = book.dividends.totalOwed(created.assetId)
  const second = await buy(book, wallet, created.assetId, 20_000_000_000n)
  const routed = book.dividends.totalOwed(created.assetId) - owedBefore
  assert.ok(routed > 0n, 'the second buy routed holder rewards')
  assert.equal(book.dividends.claimable(created.assetId, second.ownerPk), 0n)
  // Every atomic unit routed went to the holder that was there before it
  // (the parked first-buy rewards included), give or take accumulator dust.
  const firstOwed = book.dividends.claimable(created.assetId, first.ownerPk)
  assert.ok(owedBefore + routed - firstOwed <= 1n, `first holder got ${firstOwed} of ${owedBefore + routed}`)
})

test('selling stops accrual but keeps what was already earned', async () => {
  const { book, wallet, created } = await launch()
  const holder = await buy(book, wallet, created.assetId, 30_000_000_000n)
  await buy(book, wallet, created.assetId, 20_000_000_000n)

  const earned = book.dividends.claimable(created.assetId, holder.ownerPk)
  assert.ok(earned > 0n)

  const exit = signOp(
    encodeExitBody({
      assetId: unhex(created.assetId),
      value: BigInt(holder.filled.unitsOut),
      ownerPk: holder.keys.pub,
      rho: holder.rho,
      unitsToSell: BigInt(holder.filled.unitsOut),
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(holder.rho, holder.keys.pub),
      notAfterHeight: 0n,
      payoutTo: 'SIM-payout',
    }),
    holder.keys.priv,
  )
  await book.submitExit(exit)

  assert.equal(
    book.dividends.claimable(created.assetId, holder.ownerPk),
    earned,
    'exiting must not forfeit dividends already earned',
  )
  assert.equal(book.dividends.share(created.assetId, holder.ownerPk).units, 0n)

  // A later fee must not reach them at all.
  await buy(book, wallet, created.assetId, 20_000_000_000n)
  assert.equal(
    book.dividends.claimable(created.assetId, holder.ownerPk),
    earned,
    'a former holder must not accrue from fees collected after they left',
  )
})

test('dividends owed appear in solvency, and are not counted as revenue', async () => {
  const { book, wallet, created } = await launch()
  await buy(book, wallet, created.assetId, 40_000_000_000n)

  const s = book.solvency(created.assetId)
  const owed = book.dividends.totalOwed(created.assetId)

  assert.ok(owed > 0n)
  assert.equal(s.dividendsOwedAtomic, owed, 'solvency must report the dividend liability')
  assert.ok(
    s.walletShouldHoldAtLeastAtomic >= owed,
    'what the wallet must hold has to include money owed to holders',
  )

  const market = book.market(created.assetId)
  assert.ok(
    market.feesAtomic >= 0n,
    'fees must never go negative when a portion is routed away as a liability',
  )
})

test('two holders split the pot in proportion to what they hold', async () => {
  const { book, wallet, created } = await launch()
  const small = await buy(book, wallet, created.assetId, 10_000_000_000n)
  const large = await buy(book, wallet, created.assetId, 40_000_000_000n)
  // Measured as the change from the third buy only: the large buy's own
  // rewards went to the small holder alone (holders before the trade).
  const smallBefore = book.dividends.claimable(created.assetId, small.ownerPk)
  const largeBefore = book.dividends.claimable(created.assetId, large.ownerPk)
  assert.equal(largeBefore, 0n, 'a buyer earns nothing from its own buy')

  // A third buy generates a fee both of them share.
  await buy(book, wallet, created.assetId, 20_000_000_000n)

  const smallOwed = book.dividends.claimable(created.assetId, small.ownerPk) - smallBefore
  const largeOwed = book.dividends.claimable(created.assetId, large.ownerPk) - largeBefore
  assert.ok(largeOwed > smallOwed, 'the bigger holder earns more from the same fee')
})
