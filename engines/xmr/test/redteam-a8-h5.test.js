// Regression tests for red team A8 (sealed-window games) and H5 (order reads
// that link a buyer to their Monero activity). See tasks/redteam-findings.md.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import {
  DEPOSIT_CONFIRMATIONS,
  NETWORK_BYTE,
  REFUNDS_PER_MARKET_PER_HEIGHT,
  SEALED_DEFAULTS,
  SEALED_MIN_WINDOW_BLOCKS,
} from '../server/config.js'
import { NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const GENEROUS_LIMIT = 10n ** 15n

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

async function launch(options = {}) {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  // Pin the exit fee: the tick would otherwise refresh it from whatever
  // daemon is reachable, which makes refund amounts move under the test.
  book.refreshFeeEstimate = async () => null
  const created = await book.createMarket({
    name: 'Red Team Eight',
    symbol: `A8${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
    ...options,
  })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  return { db, wallet, book, assetId: created.assetId, created }
}

function orderOp(assetId, { keys = keypair(), rho = crypto.randomBytes(32), refundTo = 'SIM-refund', maxPricePerUnit = NO_PRICE_CAP } = {}) {
  return {
    keys,
    rho,
    op: signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit, refundTo }), keys.priv),
  }
}

async function order(book, assetId, options = {}) {
  const o = orderOp(assetId, options)
  const placed = await book.submitOrder(o.op)
  return { ...o, placed, order: book.orderStatus(placed.orderId) }
}

// ------------------------------------------------------------------ A8: window floor

test('A8: a sealed window below the minimum is refused at creation with the floor stated', async () => {
  assert.ok(Number.isInteger(SEALED_MIN_WINDOW_BLOCKS) && SEALED_MIN_WINDOW_BLOCKS >= 5)
  const book = new Book(openDb(':memory:'), new SimWallet())
  for (const windowBlocks of [1, 2, SEALED_MIN_WINDOW_BLOCKS - 1]) {
    await assert.rejects(
      book.createMarket({ name: 'Too Short', symbol: `SHRT${windowBlocks}`, modes: { fill: 'sealed' }, sealed: { windowBlocks } }),
      (err) => err.status === 400 && new RegExp(`minimum is ${SEALED_MIN_WINDOW_BLOCKS} blocks`).test(err.message),
      `windowBlocks ${windowBlocks} refused`,
    )
  }
  const ok = await book.createMarket({
    name: 'Long Enough',
    symbol: 'LONGE',
    modes: { fill: 'sealed' },
    sealed: { windowBlocks: SEALED_MIN_WINDOW_BLOCKS },
  })
  assert.equal(ok.windowBlocks, SEALED_MIN_WINDOW_BLOCKS)
  assert.equal(ok.sealed.minWindowBlocks, SEALED_MIN_WINDOW_BLOCKS, 'the floor is disclosed to the creator')
  assert.equal(ok.sealed.priceLimitRequired, true)
  assert.equal(ok.sealed.refundsPerMarketPerHeight, REFUNDS_PER_MARKET_PER_HEIGHT)
  assert.ok(SEALED_DEFAULTS.windowBlocks >= SEALED_MIN_WINDOW_BLOCKS, 'the default clears its own floor')

  const continuous = await book.createMarket({ name: 'Continuous', symbol: 'CONTN', sealed: { windowBlocks: 1 } })
  assert.equal(continuous.windowBlocks, 0, 'a continuous market ignores the window entirely')
  assert.equal(continuous.sealed, null)
})

// ------------------------------------------------------------------ A8: price limit

test('A8: a sealed order without a price limit is refused before any subaddress or row exists', async () => {
  const { book, db, wallet, assetId } = await launch({ modes: { fill: 'sealed' }, sealed: { windowBlocks: 10 } })
  const subaddressesBefore = wallet.nextIndex ?? null
  const rowsBefore = db.prepare('SELECT COUNT(*) AS n FROM orders').get().n
  await assert.rejects(
    book.submitOrder(orderOp(assetId, { maxPricePerUnit: 0n }).op),
    (err) => err.status === 400 && /must carry a price limit/.test(err.message),
  )
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, rowsBefore, 'no order row')
  if (subaddressesBefore !== null) assert.equal(wallet.nextIndex, subaddressesBefore, 'no subaddress spent')

  const placed = await order(book, assetId, { maxPricePerUnit: GENEROUS_LIMIT })
  assert.equal(placed.order.status, 'awaiting_payment', 'with a limit the same bid is accepted')
  assert.equal(placed.order.maxPrice, GENEROUS_LIMIT)
})

// Superseded by V-SLIP1 (docs/slippage.md): continuous markets no longer
// accept 0 = no limit either; a limit that never binds still fills.
test('A8: continuous markets refuse 0 too (V-SLIP1); a limit that never binds fills', async () => {
  const { book, wallet, assetId } = await launch()
  await assert.rejects(book.submitOrder(orderOp(assetId, { maxPricePerUnit: 0n }).op), (err) => err.status === 400 && /must carry a price limit/.test(err.message))
  const o = await order(book, assetId, { maxPricePerUnit: NO_PRICE_CAP })
  wallet.pay(o.order.addressIndex, 20_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  assert.equal(book.orderStatus(o.placed.orderId).status, 'filled')
})

test('A8: a sealed bid whose limit is below the clearing price is excluded and refunded', async () => {
  const { book, wallet, assetId } = await launch({ modes: { fill: 'sealed' }, sealed: { windowBlocks: 5 } })
  const whale = await order(book, assetId, { refundTo: 'SIM-whale', maxPricePerUnit: GENEROUS_LIMIT })
  const small = await order(book, assetId, { refundTo: 'SIM-small', maxPricePerUnit: 1n })
  wallet.pay(whale.order.addressIndex, 1_000_000_000_000n)
  wallet.pay(small.order.addressIndex, 20_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  const [cleared] = await book.settleWindows()
  assert.equal(cleared.filled, 1)
  assert.equal(book.orderStatus(whale.placed.orderId).status, 'filled')
  const s = book.orderStatus(small.placed.orderId)
  assert.equal(s.status, 'refunded')
  assert.match(s.reason, /above this bid's 1 limit/)
})

// ------------------------------------------------------------------ A8: exclusions respect the refund cap

test('A8: whale exclusions share the per-market refund cap; the rest are deferred, never dropped', async () => {
  const cap = REFUNDS_PER_MARKET_PER_HEIGHT
  assert.ok(Number.isInteger(cap) && cap > 0)
  const { book, wallet, assetId } = await launch({ modes: { fill: 'sealed' }, sealed: { windowBlocks: 5 } })

  // One whale, and cap + 3 small bidders whose limits the whale's money
  // pushes the clearing price above.
  const whale = await order(book, assetId, { refundTo: 'SIM-a8-whale', maxPricePerUnit: GENEROUS_LIMIT })
  wallet.pay(whale.order.addressIndex, 1_000_000_000_000n)
  const smalls = []
  for (let i = 0; i < cap + 3; i++) {
    const o = await order(book, assetId, { refundTo: `SIM-a8-${i}`, maxPricePerUnit: 1n })
    wallet.pay(o.order.addressIndex, 20_000_000_000n)
    smalls.push(o)
  }
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  const statuses = () => smalls.map((o) => book.orderStatus(o.placed.orderId).status)
  assert.ok(statuses().every((s) => s === 'bid_locked'), 'every bid locked')

  const [cleared] = await book.settleWindows()
  assert.equal(cleared.filled, 1, 'the whale fills')
  assert.equal(cleared.excluded, cap + 3, 'every small bid is excluded')
  assert.equal(statuses().filter((s) => s === 'refunded').length, cap, 'only the cap is refunded at this height')
  const queued = smalls.filter((o) => book.orderStatus(o.placed.orderId).status === 'refund_queued')
  assert.equal(queued.length, 3, 'the rest wait')
  for (const o of queued) {
    const row = book.orderStatus(o.placed.orderId)
    assert.match(row.reason, /refund queued/)
    assert.match(row.reason, /above this bid's 1 limit/, 'the exclusion reason is kept')
    assert.equal(row.receivedAtomic, 20_000_000_000n, 'the deposit is still recorded')
  }

  await book.settleWindows() // same height: still capped
  assert.equal(statuses().filter((s) => s === 'refunded').length, cap)
  assert.equal(statuses().filter((s) => s === 'refund_queued').length, 3)

  wallet.mine(1)
  await book.settleWindows()
  assert.equal(statuses().filter((s) => s === 'refunded').length, cap + 3, 'the next block refunds the rest')
  for (let i = 0; i < cap + 3; i++) {
    assert.equal(wallet.sent.filter((s) => s.address === `SIM-a8-${i}`).length, 1, `bidder ${i} refunded exactly once`)
  }
  for (const o of smalls) {
    const row = book.orderStatus(o.placed.orderId)
    assert.doesNotMatch(row.reason, /refund queued/, 'the queue note is gone once paid')
  }
  wallet.mine(1)
  await book.settleWindows()
  assert.equal(wallet.sent.filter((s) => s.address.startsWith('SIM-a8-') && s.address !== 'SIM-a8-whale').length, cap + 3, 'and never again')
})

test('A8: a queue longer than the cap drains over several blocks, the cap holding each time', async () => {
  const cap = REFUNDS_PER_MARKET_PER_HEIGHT
  const { book, wallet, assetId } = await launch({ modes: { fill: 'sealed' }, sealed: { windowBlocks: 5 } })
  const whale = await order(book, assetId, { refundTo: 'SIM-q-whale', maxPricePerUnit: GENEROUS_LIMIT })
  wallet.pay(whale.order.addressIndex, 1_000_000_000_000n)
  const n = cap * 3 + 1
  const smalls = []
  for (let i = 0; i < n; i++) {
    const o = await order(book, assetId, { refundTo: `SIM-q-${i}`, maxPricePerUnit: 1n })
    wallet.pay(o.order.addressIndex, 20_000_000_000n)
    smalls.push(o)
  }
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  await book.settleWindows()
  const refunded = () => smalls.filter((o) => book.orderStatus(o.placed.orderId).status === 'refunded').length
  assert.equal(refunded(), cap)
  for (let block = 2; block <= 4; block++) {
    wallet.mine(1)
    await book.settleWindows()
    assert.equal(refunded(), Math.min(n, cap * block), `block ${block}: at most the cap more`)
  }
  assert.equal(refunded(), n, 'all of them, eventually')
})

// ------------------------------------------------------------------ H5

async function serve(f) {
  const { createServer } = await import('../server/index.js')
  const server = createServer({ db: f.db, wallet: f.wallet, book: f.book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() }
}

test('H5: /api/order/<id> returns progress and amounts, nothing that links the order to a person', async () => {
  const f = await launch()
  const refundTo = 'SIM-h5-private-refund-address'
  const o = await order(f.book, f.assetId, { refundTo })
  f.wallet.pay(o.order.addressIndex, 20_000_000_000n)
  f.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await f.book.settleOrders()
  const full = f.book.orderStatus(o.placed.orderId)
  assert.equal(full.status, 'filled')
  assert.ok(full.txid.length > 0, 'there is a funding txid to leak')

  const s = await serve(f)
  try {
    const res = await fetch(`${s.base}/api/order/${o.placed.orderId}`)
    assert.equal(res.status, 200)
    const text = await res.text()
    for (const [what, secret] of [
      ['buyer key', hex(o.keys.pub)],
      ['note identifier', hex(o.rho)],
      ['deposit subaddress', full.subaddress],
      ['funding txid', full.txid],
      ['refund address', refundTo],
    ]) {
      assert.ok(!text.includes(secret), `the ${what} appears nowhere in the response`)
    }
    const body = JSON.parse(text).data
    for (const key of ['buyerPk', 'rho', 'subaddress', 'txid', 'refundTo', 'opHex', 'lpNoteRho', 'accountIndex']) {
      assert.equal(body[key], undefined, `${key} is not returned`)
    }
    // What the web clients read (trade.js, terminal.js, pool.js) is still there.
    for (const key of ['status', 'receivedAtomic', 'unitsFilled', 'spentAtomic', 'reason', 'addressIndex', 'clearingPrice', 'lpShares']) {
      assert.ok(key in body, `${key} is still returned`)
    }
    assert.equal(body.status, 'filled')
    assert.equal(BigInt(body.unitsFilled), full.unitsFilled)
    assert.equal(BigInt(body.spentAtomic), full.spentAtomic)
    assert.equal(body.addressIndex, full.addressIndex)
    assert.equal(body.hasRefundAddress, true)

    assert.equal((await fetch(`${s.base}/api/order/${crypto.randomBytes(16).toString('hex')}`)).status, 404, 'a guessed id finds nothing')
  } finally {
    s.close()
  }
})

test('H5: the public order view is an allow-list, so a future column stays private', async () => {
  const { publicOrderView } = await import('../server/index.js')
  const view = publicOrderView({
    id: 'x',
    status: 'filled',
    unitsFilled: 1n,
    buyerPk: 'aa',
    rho: 'bb',
    subaddress: 'cc',
    txid: 'dd',
    refundTo: 'ee',
    someFutureLinkingColumn: 'ff',
  })
  assert.deepEqual(Object.keys(view).sort(), ['hasRefundAddress', 'id', 'status', 'unitsFilled'])
  assert.equal(view.hasRefundAddress, true)
})

test('A8: /api/health discloses the sealed-window rules', async () => {
  const f = await launch()
  const s = await serve(f)
  try {
    const res = await fetch(`${s.base}/api/health`)
    assert.equal(res.status, 200)
    const sealed = (await res.json()).data.sealed
    assert.equal(sealed.minWindowBlocks, SEALED_MIN_WINDOW_BLOCKS)
    assert.equal(sealed.priceLimitRequired, true)
    assert.equal(sealed.refundsPerMarketPerHeight, REFUNDS_PER_MARKET_PER_HEIGHT)
  } finally {
    s.close()
  }
})
