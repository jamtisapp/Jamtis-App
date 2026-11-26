// Fast-feeling deposits: a payment is shown the moment it reaches the mempool,
// with honest progress toward the fill. Every assertion that matters here is
// a negative one: nothing seen below DEPOSIT_CONFIRMATIONS may credit, fill,
// mint, count toward a cap, or move a liability. Seeing is display only.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { Safety } from '../server/safety.js'
import { publicOrderView } from '../server/index.js'
import { depositProgress } from '../server/deposit-progress.js'
import { encodeLpAddBody, encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, NETWORK_BYTE } from '../server/config.js'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const XMR = 1_000_000_000_000n
const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

async function launch(options = {}) {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  book.refreshFeeEstimate = async () => null
  const created = await book.createMarket({
    name: 'Mempool',
    symbol: `MP${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
    ...options,
  })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  assert.equal(book.market(created.assetId).status, 'active')
  return { db, wallet, book, assetId: created.assetId }
}

async function place(book, assetId, { refundTo = 'SIM-mempool-refund' } = {}) {
  const keys = keypair()
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit: NO_PRICE_CAP, refundTo }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  return { keys, rho, placed, order: book.orderStatus(placed.orderId) }
}

/** Everything a 0-conf payment must not move. */
function ledger(book, db, assetId) {
  const m = book.market(assetId)
  return {
    sold: m.sold,
    reserve: m.reserveAtomic,
    escrow: m.escrowAtomic,
    fees: m.feesAtomic,
    residue: m.residueAtomic,
    poolUnits: m.poolUnits,
    lpShares: m.lpShares,
    held: Safety.marketHeld(m),
    liabilities: book.liabilitiesAtomic(),
    solvency: JSON.stringify(book.solvency(assetId), (_k, v) => (typeof v === 'bigint' ? String(v) : v)),
    notes: db.prepare('SELECT COUNT(*) AS n FROM notes').get().n,
    fills: db.prepare('SELECT COUNT(*) AS n FROM fills').get().n,
    intents: db.prepare('SELECT COUNT(*) AS n FROM payout_intents').get().n,
  }
}

// ------------------------------------------------------------- SimWallet

test('SimWallet: a mempool payment is visible at 0 confirmations, confirms when mined, and can be dropped', async () => {
  const wallet = new SimWallet()
  const { addressIndex } = await wallet.createSubaddress('t')
  const balance = (await wallet.info()).balanceAtomic

  const txid = wallet.pay(addressIndex, 5n * XMR, { mine: false })
  let seen = await wallet.incomingFor(addressIndex)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].txid, txid)
  assert.equal(seen[0].confirmations, 0)
  assert.equal(seen[0].pending, true)
  assert.equal((await wallet.info()).balanceAtomic, balance, 'the pool is not balance')
  const all = await wallet.incomingTransfers()
  assert.equal(all.find((t) => t.txid === txid)?.pending, true, 'rebuild sees it as pending and skips it')

  wallet.mine(1)
  seen = await wallet.incomingFor(addressIndex)
  assert.equal(seen[0].confirmations, 1, 'mined into the next block')
  assert.equal(seen[0].pending, false)

  const gone = wallet.pay(addressIndex, XMR, { mine: false })
  assert.equal(wallet.dropMempool(gone), true)
  assert.equal(wallet.dropMempool(gone), false, 'only once')
  assert.deepEqual((await wallet.incomingFor(addressIndex)).map((t) => t.txid), [txid])
  assert.equal(wallet.dropMempool(txid), false, 'a mined payment cannot be dropped from the pool')
})

// ------------------------------------------------------------- orders

test('0-conf: a buy seen in the mempool shows progress but fills, credits and counts nothing', async () => {
  const { db, wallet, book, assetId } = await launch()
  // A per-market cap, so "caps unaffected" is a real number.
  book.safety = new Safety(db, { maxMarketAtomic: 100n * XMR, secondary: null })
  const headroom = book.safety.marketHeadroom(book.market(assetId))
  const o = await place(book, assetId)
  const before = ledger(book, db, assetId)

  const paid = XMR / 10n
  const t0 = Date.now()
  wallet.pay(o.order.addressIndex, paid, { mine: false })
  const touched = (await book.settleOrders()).find((t) => t.orderId === o.placed.orderId)
  assert.equal(touched.status, 'confirming')
  assert.equal(touched.receivedAtomic, undefined, 'a 0-conf payment is not reported as received')

  const s = book.orderStatus(o.placed.orderId)
  assert.equal(s.status, 'awaiting_payment')
  assert.equal(s.receivedAtomic, 0n, 'received_atomic is settled money only')
  assert.equal(s.seenAtomic, paid)
  assert.ok(s.seenAt >= t0, 'seenAt is when it was first seen')
  assert.equal(s.mempool, true)
  assert.equal(s.confirmations, 0)
  assert.equal(s.confirmationsRequired, DEPOSIT_CONFIRMATIONS)
  assert.equal(s.sellableAt, EXIT_FINALITY_CONFIRMATIONS)
  assert.match(s.progress, new RegExp(`Payment seen in the mempool \\(0/${DEPOSIT_CONFIRMATIONS}\\)`))
  assert.match(s.progress, /not final/i)
  assert.doesNotMatch(s.progress, /below the minimum/)

  assert.deepEqual(ledger(book, db, assetId), before, 'nothing moved')
  assert.equal(book.safety.marketHeadroom(book.market(assetId)), headroom, 'the cap is untouched')
  assert.equal(book.notesOf(hex(o.keys.pub)).length, 0)

  // A second pass changes nothing either, and keeps the first-seen time.
  await book.settleOrders()
  assert.equal(book.orderStatus(o.placed.orderId).seenAt, s.seenAt)
  assert.deepEqual(ledger(book, db, assetId), before)
})

test('confirming n/10 still credits nothing; at 10 it fills as before; progress counts to sellable at 15', async () => {
  const { db, wallet, book, assetId } = await launch()
  const o = await place(book, assetId)
  const before = ledger(book, db, assetId)
  const paid = XMR / 10n
  wallet.pay(o.order.addressIndex, paid, { mine: false })
  await book.settleOrders()

  wallet.mine(3)
  await book.settleOrders()
  let s = book.orderStatus(o.placed.orderId)
  assert.equal(s.status, 'awaiting_payment')
  assert.equal(s.mempool, false)
  assert.equal(s.confirmations, 3)
  assert.match(s.progress, new RegExp(`Confirming 3/${DEPOSIT_CONFIRMATIONS}`))
  assert.match(s.progress, /not final/i)
  assert.equal(s.receivedAtomic, 0n)
  assert.deepEqual(ledger(book, db, assetId), before, 'below 10 confirmations nothing moved')

  wallet.mine(DEPOSIT_CONFIRMATIONS - 4)
  await book.settleOrders()
  assert.equal(book.orderStatus(o.placed.orderId).status, 'awaiting_payment', '9 confirmations is not 10')
  assert.deepEqual(ledger(book, db, assetId), before)

  wallet.mine(1)
  const filled = (await book.settleOrders()).find((t) => t.orderId === o.placed.orderId)
  assert.equal(filled.status, 'filled')
  s = book.orderStatus(o.placed.orderId)
  assert.equal(s.receivedAtomic, paid)
  assert.equal(s.seenAtomic, paid)
  assert.equal(s.confirmations, DEPOSIT_CONFIRMATIONS)
  assert.match(s.progress, new RegExp(`Filled \\(sellable at ${EXIT_FINALITY_CONFIRMATIONS} confirmations, now ${DEPOSIT_CONFIRMATIONS}/${EXIT_FINALITY_CONFIRMATIONS}\\)`))
  assert.equal(book.notesOf(hex(o.keys.pub)).length, 1)
  assert.ok(book.market(assetId).sold > before.sold)

  wallet.mine(EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  s = book.orderStatus(o.placed.orderId)
  assert.equal(s.confirmations, EXIT_FINALITY_CONFIRMATIONS)
  assert.match(s.progress, /Filled and sellable/)
})

test('a later mempool payment to a filled order does not pull its sellable count back to 0', async () => {
  const { wallet, book, assetId } = await launch()
  const o = await place(book, assetId)
  wallet.pay(o.order.addressIndex, XMR / 10n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  assert.equal(book.orderStatus(o.placed.orderId).status, 'filled')
  wallet.mine(2)
  wallet.pay(o.order.addressIndex, XMR / 100n, { mine: false })
  await book.settleOrders()
  const s = book.orderStatus(o.placed.orderId)
  // Paid in the current block (1) + DEPOSIT_CONFIRMATIONS + 2 mined since.
  const depth = DEPOSIT_CONFIRMATIONS + 3
  assert.equal(s.confirmations, depth)
  assert.match(s.progress, new RegExp(`now ${depth}/${EXIT_FINALITY_CONFIRMATIONS}`))
})

test('0-conf below the order minimum says so early, and still moves nothing', async () => {
  const { db, wallet, book, assetId } = await launch()
  const o = await place(book, assetId)
  const before = ledger(book, db, assetId)
  wallet.pay(o.order.addressIndex, o.order.minAtomic - 1n, { mine: false })
  await book.settleOrders()
  const s = book.orderStatus(o.placed.orderId)
  assert.equal(s.mempool, true)
  assert.match(s.progress, /this payment is below the minimum and will be refunded once confirmed/i)
  assert.deepEqual(ledger(book, db, assetId), before)

  const bare = await place(book, assetId, { refundTo: '' })
  wallet.pay(bare.order.addressIndex, bare.order.minAtomic - 1n, { mine: false })
  await book.settleOrders()
  assert.match(book.orderStatus(bare.placed.orderId).progress, /below the minimum/)
  assert.match(book.orderStatus(bare.placed.orderId).progress, /no refund address/)
})

test('a mempool payment that is dropped or double-spent vanishes from "seen"; nothing was ever credited', async () => {
  const { db, wallet, book, assetId } = await launch()
  const o = await place(book, assetId)
  const before = ledger(book, db, assetId)
  const txid = wallet.pay(o.order.addressIndex, XMR / 10n, { mine: false })
  await book.settleOrders()
  assert.equal(book.orderStatus(o.placed.orderId).mempool, true)

  assert.equal(wallet.dropMempool(txid), true)
  await book.settleOrders()
  const s = book.orderStatus(o.placed.orderId)
  assert.equal(s.status, 'awaiting_payment')
  assert.equal(s.seenAtomic, 0n)
  assert.equal(s.seenAt, 0)
  assert.equal(s.mempool, false)
  assert.equal(s.seenDropped, true)
  assert.equal(s.confirmations, 0)
  assert.equal(s.receivedAtomic, 0n)
  assert.match(s.progress, /no longer in the mempool/)
  assert.match(s.progress, /nothing was credited/i)
  assert.deepEqual(ledger(book, db, assetId), before)

  // Mining after the drop confirms nothing for this order.
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  assert.equal(book.orderStatus(o.placed.orderId).receivedAtomic, 0n)
  assert.equal(book.notesOf(hex(o.keys.pub)).length, 0)

  // A fresh payment clears the "dropped" note and is shown again.
  wallet.pay(o.order.addressIndex, XMR / 10n, { mine: false })
  await book.settleOrders()
  const again = book.orderStatus(o.placed.orderId)
  assert.equal(again.seenDropped, false)
  assert.equal(again.mempool, true)
})

test('a mempool payment keeps an order from expiring only while it is there', async () => {
  const { wallet, book, assetId } = await launch()
  const o = await place(book, assetId)
  const txid = wallet.pay(o.order.addressIndex, XMR / 10n, { mine: false })
  wallet.blockHeight = o.order.expiresHeight + 1
  await book.settleOrders()
  assert.equal(book.orderStatus(o.placed.orderId).status, 'awaiting_payment')
  wallet.dropMempool(txid)
  await book.settleOrders()
  assert.equal(book.orderStatus(o.placed.orderId).status, 'expired')
})

// ------------------------------------------------------------- LP deposits

test('0-conf LP deposit: shown as seen, mints no shares and moves no pool depth', async () => {
  const { db, wallet, book, assetId } = await launch({ modes: { venue: 'pool' }, seedAtomic: 2n * XMR })
  const keys = keypair()
  const op = signOp(
    encodeLpAddBody({
      assetId: unhex(assetId),
      ownerPk: keys.pub,
      lpRho: crypto.randomBytes(32),
      noteRho: null,
      noteValue: 0n,
      spendMarker: null,
      minShares: ANY_FLOOR,
      notAfterHeight: BigInt((await wallet.height()) + 100),
      refundTo: 'SIM-lp-refund',
    }),
    keys.priv,
  )
  const placed = await book.submitLpAdd(op)
  const before = ledger(book, db, assetId)
  const positions = db.prepare('SELECT COUNT(*) AS n FROM lp_positions').get().n
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, XMR, { mine: false })
  await book.settleOrders()
  const s = book.orderStatus(placed.orderId)
  assert.equal(s.kind, 'lp_add')
  assert.equal(s.mempool, true)
  assert.equal(s.seenAtomic, XMR)
  assert.equal(s.lpShares, 0n)
  assert.match(s.progress, /mempool/)
  assert.deepEqual(ledger(book, db, assetId), before)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM lp_positions').get().n, positions)
})

// ------------------------------------------------------------- create fee

test('0-conf create fee: the market shows the payment but stays unpaid until 10 confirmations', async () => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  book.refreshFeeEstimate = async () => null
  const created = await book.createMarket({ name: 'Fee Mempool', symbol: 'FEEMP' })
  const txid = wallet.pay(created.feeAddrIndex, created.dueAtomic, { mine: false })
  await book.tick()
  let m = book.market(created.assetId)
  assert.equal(m.status, 'awaiting_fee')
  assert.equal(m.feePaid, 0n)
  let fp = book.decorate(m).feePayment
  assert.equal(fp.seenAtomic, created.dueAtomic)
  assert.equal(fp.mempool, true)
  assert.equal(fp.confirmations, 0)
  assert.equal(fp.confirmationsRequired, DEPOSIT_CONFIRMATIONS)
  assert.match(fp.progress, /mempool \(0\//)

  wallet.dropMempool(txid)
  await book.tick()
  fp = book.decorate(book.market(created.assetId)).feePayment
  assert.equal(fp.seenAtomic, 0n)
  assert.match(fp.progress, /no longer in the mempool/)

  wallet.pay(created.feeAddrIndex, created.dueAtomic - 1n, { mine: false })
  await book.tick()
  fp = book.decorate(book.market(created.assetId)).feePayment
  assert.match(fp.progress, /less than the .* due/)

  wallet.pay(created.feeAddrIndex, 1n, { mine: false })
  wallet.mine(DEPOSIT_CONFIRMATIONS - 1)
  await book.tick()
  m = book.market(created.assetId)
  assert.equal(m.status, 'awaiting_fee', '9 confirmations does not activate')
  assert.match(book.decorate(m).feePayment.progress, new RegExp(`Confirming ${DEPOSIT_CONFIRMATIONS - 1}/${DEPOSIT_CONFIRMATIONS}`))
  wallet.mine(1)
  await book.tick()
  m = book.market(created.assetId)
  assert.equal(m.status, 'active')
  assert.equal(m.feePaid, created.dueAtomic)
  assert.equal(book.decorate(m).feePayment, undefined, 'only an unpaid market carries it')
})

// ------------------------------------------------------------- public view

test('publicOrderView exposes the new progress fields and nothing else new', async () => {
  const { wallet, book, assetId } = await launch()
  const o = await place(book, assetId)
  wallet.pay(o.order.addressIndex, XMR / 10n, { mine: false })
  await book.settleOrders()
  const full = book.orderStatus(o.placed.orderId)
  const view = publicOrderView(full)
  for (const key of ['seenAtomic', 'seenAt', 'mempool', 'seenDropped', 'confirmations', 'confirmationsRequired', 'sellableAt', 'progress']) {
    assert.ok(key in view, `${key} is returned`)
  }
  assert.equal(view.seenAtomic, XMR / 10n)
  assert.equal(view.mempool, true)
  for (const key of ['buyerPk', 'rho', 'subaddress', 'txid', 'refundTo', 'opHex', 'lpNoteRho', 'accountIndex']) {
    assert.equal(view[key], undefined, `${key} stays private`)
  }
  const allowed = new Set([
    'id', 'assetId', 'kind', 'status', 'reason', 'createdHeight', 'expiresHeight', 'confirmations',
    'receivedAtomic', 'minAtomic', 'maxPrice', 'unitsFilled', 'spentAtomic', 'clearingPrice',
    'refundAtomic', 'addressIndex', 'lpShares', 'lpNoteUnits', 'lpMinShares', 'createdAt', 'filledAt',
    'seenAtomic', 'seenAt', 'mempool', 'seenDropped', 'confirmationsRequired', 'sellableAt', 'progress',
    'hasRefundAddress',
  ])
  for (const key of Object.keys(view)) assert.ok(allowed.has(key), `${key} is on the allow-list`)
})

// ------------------------------------------------------------- wording

test('depositProgress wording for the other states', () => {
  const base = { required: 10, sellableAt: 15, minAtomic: 0n }
  assert.match(depositProgress({ ...base, status: 'awaiting_payment' }), /Waiting for your payment/)
  assert.match(depositProgress({ ...base, status: 'awaiting_payment', seenAtomic: 5n, confirmations: 12 }), /Confirmed/)
  assert.match(depositProgress({ ...base, status: 'filled', kind: 'lp_add', confirmations: 11 }), /withdrawable at 15 confirmations, now 11\/15/)
  assert.match(depositProgress({ ...base, status: 'bid_locked', seenAtomic: 5n, confirmations: 10 }), /Bid locked/)
  assert.match(depositProgress({ ...base, status: 'refunded', reason: 'payment is below the minimum buy' }), /refunded: payment is below/)
})
