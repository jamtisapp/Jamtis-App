// The published liability root must follow every change to what the book owes,
// not only fills. Found on the funded stagenet run: exits and LP withdrawals
// happen through the API, outside the tick, and the tick republished only when
// it filled an order, so the reserve proof named a root five blocks stale.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { encodeExitBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, FEES, NETWORK_BYTE } from '../server/config.js'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

test('an exit made between ticks is reflected in the next published root', async () => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const created = await book.createMarket({ name: 'Root Coin', symbol: 'ROOT' })
  wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()

  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  const pub = rawPublicKey(crypto.createPublicKey(priv))
  const rho = crypto.randomBytes(32)
  const placed = await book.submitOrder(
    signOp(encodeOrderBody({ assetId: unhex(created.assetId), buyerPk: pub, rho, maxPricePerUnit: NO_PRICE_CAP, refundTo: '' }), priv),
  )
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, 50_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  const afterFill = book.receipts.latestRoot()
  assert.equal(afterFill.leafCount, 1, 'the fill is published')

  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  const note = book.notesOf(hex(pub)).find((n) => n.rho === hex(rho))
  const exit = await book.submitExit(
    signOp(
      encodeExitBody({
        assetId: unhex(created.assetId),
        value: BigInt(note.units),
        ownerPk: pub,
        rho,
        unitsToSell: BigInt(note.units),
        minProceeds: ANY_FLOOR,
        spendMarker: spendMarkerFor(rho, pub),
        notAfterHeight: 0n,
        payoutTo: 'SIM-payout',
      }),
      priv,
    ),
  )
  assert.equal(exit.status, 'paid')

  wallet.mine(1)
  await book.tick()
  const afterExit = book.receipts.latestRoot()
  assert.equal(afterExit.leafCount, 0, 'the exit is published: nothing is owed on that note any more')
  assert.equal(afterExit.prevRoot, afterFill.root, 'and it chains to the root it replaces')

  const count = () => db.prepare('SELECT COUNT(*) AS n FROM liability_roots').get().n
  const before = count()
  wallet.mine(1)
  await book.tick()
  assert.equal(count(), before, 'an unchanged liability set is not republished every tick')
})
