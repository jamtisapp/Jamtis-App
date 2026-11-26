// orders.confirmations keeps moving after a fill, up to exit finality, so the
// UI can show how far a note is from becoming sellable.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { encodeOrderBody, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, FEES, NETWORK_BYTE } from '../server/config.js'
import { NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const confirmationsOf = (db, id) => db.prepare('SELECT confirmations FROM orders WHERE id = ?').get(id).confirmations

test('a filled order keeps counting confirmations until exit finality, then stops', async () => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const created = await book.createMarket({ name: 'Conf Coin', symbol: 'CONF' })
  wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()

  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  const pub = rawPublicKey(crypto.createPublicKey(priv))
  const op = signOp(
    encodeOrderBody({ assetId: unhex(created.assetId), buyerPk: pub, rho: crypto.randomBytes(32), maxPricePerUnit: NO_PRICE_CAP, refundTo: '' }),
    priv,
  )
  const placed = await book.submitOrder(op)
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, 50_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  assert.equal(book.orderStatus(placed.orderId).status, 'filled')
  const atFill = confirmationsOf(db, placed.orderId)
  assert.ok(atFill >= DEPOSIT_CONFIRMATIONS && atFill < EXIT_FINALITY_CONFIRMATIONS, `recorded at fill: ${atFill}`)

  wallet.mine(2)
  await book.settleOrders()
  assert.equal(confirmationsOf(db, placed.orderId), atFill + 2, 'confirmations advance after the fill')

  wallet.mine(EXIT_FINALITY_CONFIRMATIONS + 10)
  await book.settleOrders()
  assert.equal(confirmationsOf(db, placed.orderId), EXIT_FINALITY_CONFIRMATIONS, 'tracking caps at exit finality')

  wallet.mine(5)
  await book.settleOrders()
  assert.equal(confirmationsOf(db, placed.orderId), EXIT_FINALITY_CONFIRMATIONS, 'and stays there')
})
