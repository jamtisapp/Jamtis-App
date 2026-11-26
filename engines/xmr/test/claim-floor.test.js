// The claim floor and the change-refund threshold must follow the live exit
// fee, not the 0.0005 fallback constant. Found while preparing the funded
// creator-fee run: after the fee fix priced a stagenet payout at about 0.00004,
// holder and creator claims under 0.0005 were still refused and change under
// 0.0005 was still kept as an "uneconomic" obligation.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { encodeClaimBody, encodeCreatorClaimBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { quoteBuy } from '../server/curve.js'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, FEES, NETWORK_BYTE } from '../server/config.js'
import { NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const LIVE_EXIT_FEE = 40_000_000n // 0.00004, what a stagenet payout really cost

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

async function launch() {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const realQuote = book.exitFeeQuote.bind(book)
  book.exitFeeQuote = () => ({ ...realQuote(), atomic: LIVE_EXIT_FEE, basis: 'observed' })
  const creator = keypair()
  const created = await book.createMarket({
    name: 'Floor',
    symbol: 'FLOR',
    fees: { totalBuyBps: 500, splits: { creator: 5000, rewards: 5000 } },
    identity: { creator: { pubkey: hex(creator.pub) } },
  })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  return { db, wallet, book, created, creator }
}

async function buy(book, wallet, assetId, atomic, keys = keypair()) {
  const op = signOp(
    encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho: crypto.randomBytes(32), maxPricePerUnit: NO_PRICE_CAP, refundTo: 'SIM-refund' }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  return { keys, orderId: placed.orderId }
}

const claimOp = (encode, { assetId, keys, height }) =>
  signOp(
    encode({ assetId: unhex(assetId), ownerPk: keys.pub, nonce: crypto.randomBytes(32), minProceeds: 0n, notAfterHeight: BigInt(height + 100), payoutTo: 'SIM-claim-payout' }),
    keys.priv,
  )

test('holder and creator claims worth more than the live exit fee are paid, even under the old 0.0005 constant', async () => {
  const { wallet, book, created, creator } = await launch()
  const a = await buy(book, wallet, created.assetId, 10_000_000_000n)
  await buy(book, wallet, created.assetId, 6_000_000_000n)
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  await book.tick()

  const holderOwed = book.dividends.claimable(created.assetId, hex(a.keys.pub))
  assert.ok(holderOwed > LIVE_EXIT_FEE && holderOwed < FEES.exitAtomic, `holder owed ${holderOwed}: between the live fee and the old constant`)
  const held = await book.submitClaim(claimOp(encodeClaimBody, { assetId: created.assetId, keys: a.keys, height: await wallet.height() }))
  assert.equal(held.status, 'paid', JSON.stringify(held, (k, v) => (typeof v === 'bigint' ? String(v) : v)))

  const earnings = await book.creatorEarnings(created.assetId)
  assert.ok(earnings.claimableNowAtomic > LIVE_EXIT_FEE && earnings.claimableNowAtomic < FEES.exitAtomic, `creator owed ${earnings.claimableNowAtomic}`)
  assert.equal(earnings.claimFloorAtomic, LIVE_EXIT_FEE, 'the floor shown to the creator is the live one')
  const took = await book.submitCreatorClaim(claimOp(encodeCreatorClaimBody, { assetId: created.assetId, keys: creator, height: await wallet.height() }))
  assert.equal(took.status, 'paid')
})

test('change worth more than the live exit fee is refunded, not kept as an obligation', async () => {
  const { wallet, book, created } = await launch()
  // Pay exactly what buys out the curve, plus 0.0002: the 0.0002 is change,
  // worth five live exit fees but under the old 0.0005 constant.
  const all = quoteBuy(book.market(created.assetId), 1_000_000n * 1_000_000_000_000n)
  const change = 200_000_000n
  const { orderId } = await buy(book, wallet, created.assetId, BigInt(all.spentAtomic) + change)
  const o = book.orderStatus(orderId)
  assert.equal(o.status, 'filled')
  assert.equal(o.receivedAtomic - o.spentAtomic, change, 'the setup left exactly the intended change')
  assert.equal(o.refundAtomic, change, `change of ${change} must be refunded at a live exit fee of ${LIVE_EXIT_FEE}`)
})
