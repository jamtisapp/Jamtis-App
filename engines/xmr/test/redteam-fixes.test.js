// Regression tests for the red-team findings in tasks/redteam-findings.md.
// Each test was written to fail against the code before its fix.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { encodeOrderBody, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, FEES, NETWORK_BYTE } from '../server/config.js'
import { NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

export async function launch(options = {}, { db = openDb(':memory:'), wallet = new SimWallet() } = {}) {
  const book = new Book(db, wallet)
  const created = await book.createMarket({
    name: 'Red Team',
    symbol: `RT${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
    ...options,
  })
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  return { db, wallet, book, assetId: created.assetId, created }
}

async function order(book, assetId, { keys = keypair(), refundTo = 'SIM-refund', maxPricePerUnit = NO_PRICE_CAP } = {}) {
  const rho = crypto.randomBytes(32)
  const placed = await book.submitOrder(
    signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit, refundTo }), keys.priv),
  )
  return { keys, rho, placed, order: book.orderStatus(placed.orderId) }
}

// ------------------------------------------------------------------ H1

test('H1: a refund deducts the live exit fee, not the 0.0005 constant', async () => {
  const { book, wallet, assetId } = await launch()
  // A chain where a payout really costs 5x the constant.
  // Pin the estimate: the tick would otherwise refresh it from whatever
  // daemon is reachable, which makes the expected figure move under the test.
  book.refreshFeeEstimate = async () => null
  book.feeMeter.setEstimate(FEES.exitAtomic * 5n)
  const fee = book.exitFeeQuote().atomic
  assert.ok(fee > FEES.exitAtomic, 'the live quote is above the constant')

  const o = await order(book, assetId, { refundTo: 'SIM-h1', maxPricePerUnit: 1n })
  const sent = 108_000_000_000n
  wallet.pay(o.order.addressIndex, sent)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  const after = book.orderStatus(o.placed.orderId)
  assert.equal(after.status, 'refunded')
  assert.equal(after.refundAtomic, sent - fee, 'refunded net of the live fee, exactly')
})

test('H1: a failed escrow launch refunds net of the live exit fee too', async () => {
  const { book, wallet, assetId } = await launch({
    modes: { settlement: 'escrow' },
    escrow: { goalUnits: 199_999n, deadlineBlocks: 2 },
  })
  // Pin the estimate: the tick would otherwise refresh it from whatever
  // daemon is reachable, which makes the expected figure move under the test.
  book.refreshFeeEstimate = async () => null
  book.feeMeter.setEstimate(FEES.exitAtomic * 5n)
  const fee = book.exitFeeQuote().atomic
  const o = await order(book, assetId, { refundTo: 'SIM-h1-escrow' })
  const sent = 108_000_000_000n
  wallet.pay(o.order.addressIndex, sent)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  wallet.mine(5)
  await book.tick()
  const after = book.orderStatus(o.placed.orderId)
  assert.equal(after.status, 'refunded')
  const change = after.refundAtomic - (sent - fee) // change paid at fill, if any, is separate
  assert.ok(change >= 0n)
  const escrowPaid = wallet.sent.filter((s) => s.address === 'SIM-h1-escrow').reduce((a, s) => a + s.amount, 0n)
  assert.equal(escrowPaid, sent - fee, 'what came back is what was sent, less the live fee')
})

// ------------------------------------------------------------------ H2

test('H2: refunds are capped per market per chain height; the rest wait, none are lost', async () => {
  const { REFUNDS_PER_MARKET_PER_HEIGHT: cap } = await import('../server/config.js')
  assert.ok(Number.isInteger(cap) && cap > 0, 'a cap exists')
  const { book, wallet, assetId } = await launch()
  book.refreshFeeEstimate = async () => null
  // The loop: orders that are guaranteed to be refused and refunded.
  const loop = []
  for (let i = 0; i < cap + 3; i++) {
    const o = await order(book, assetId, { refundTo: `SIM-h2-${i}`, maxPricePerUnit: 1n })
    wallet.pay(o.order.addressIndex, 108_000_000_000n)
    loop.push(o)
  }
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  const statuses = () => loop.map((o) => book.orderStatus(o.placed.orderId).status)
  assert.equal(statuses().filter((s) => s === 'refunded').length, cap, 'only the cap is refunded at one height')
  const waiting = loop.filter((o) => book.orderStatus(o.placed.orderId).status === 'awaiting_payment')
  assert.equal(waiting.length, 3)
  assert.match(book.orderStatus(waiting[0].placed.orderId).reason, /refund/i)

  await book.settleOrders() // same height: still capped
  assert.equal(statuses().filter((s) => s === 'refunded').length, cap)

  wallet.mine(1)
  await book.settleOrders()
  assert.equal(statuses().filter((s) => s === 'refunded').length, cap + 3, 'the next block refunds the rest')
  assert.equal(wallet.sent.filter((s) => s.address.startsWith('SIM-h2-')).length, cap + 3, 'each exactly once')
})

// ------------------------------------------------------------------ H4

test('H4: the proxy is trusted by default and loopback is not exempt by default', async () => {
  const { TRUST_PROXY, LOOPBACK_EXEMPT } = await import('../server/config.js')
  const { RateLimiter } = await import('../server/ratelimit.js')
  assert.equal(TRUST_PROXY, true, 'XMRPAD_TRUST_PROXY defaults on')
  assert.equal(LOOPBACK_EXEMPT, false, 'XMRPAD_LOOPBACK_EXEMPT defaults off')
  const rl = new RateLimiter({ limits: { expensive: { burst: 3, perMinute: 6 } } })
  // A local tunnel: every client arrives on loopback with no forwarded header.
  const tunnel = { socket: { remoteAddress: '127.0.0.1' }, headers: {} }
  const results = Array.from({ length: 10 }, () => rl.take(tunnel, 'expensive').ok)
  assert.equal(results.filter((ok) => !ok).length, 7, 'the documented tunnel deployment is limited')
})

test('H4: a fresh first x-forwarded-for entry per request does not mint fresh buckets', async () => {
  const { RateLimiter } = await import('../server/ratelimit.js')
  const rl = new RateLimiter({ limits: { expensive: { burst: 3, perMinute: 6 } }, trustProxy: true })
  // Our proxy appends the address it saw; the attacker controls everything before it.
  const forged = (i) => ({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-forwarded-for': `10.9.${i}.1, 203.0.113.50` },
  })
  const results = Array.from({ length: 40 }, (_, i) => rl.take(forged(i), 'expensive').ok)
  assert.equal(results.filter((ok) => ok).length, 3, 'only the burst gets through: the LAST entry is the client')
})

test('H4: with the exemption switched on, only a bare loopback request is exempt', async () => {
  const { RateLimiter } = await import('../server/ratelimit.js')
  const rl = new RateLimiter({ limits: { expensive: { burst: 3, perMinute: 6 } }, trustProxy: true, loopbackExempt: true })
  const tool = { socket: { remoteAddress: '127.0.0.1' }, headers: {} }
  assert.ok(Array.from({ length: 20 }, () => rl.take(tool, 'expensive').ok).every(Boolean), 'the operator tool is exempt')
  const proxied = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '203.0.113.9' } }
  assert.equal(Array.from({ length: 10 }, () => rl.take(proxied, 'expensive').ok).filter(Boolean).length, 3)
})

// ------------------------------------------------------------------ H5

test('H5: /api/order/<id> no longer hands out the buyer refund address', async () => {
  const { createServer } = await import('../server/index.js')
  const { book, wallet, db, assetId } = await launch()
  const refundTo = 'SIM-h5-private-refund-address'
  const o = await order(book, assetId, { refundTo })
  const server = createServer({ db, wallet, book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/order/${o.placed.orderId}`)
    const text = await res.text()
    assert.equal(res.status, 200)
    assert.ok(!text.includes(refundTo), 'the address appears nowhere in the response')
    const body = JSON.parse(text).data
    assert.equal(body.refundTo, undefined)
    assert.equal(body.hasRefundAddress, true, 'the buyer can still see that one was given')
    assert.equal(body.status, 'awaiting_payment')
  } finally {
    server.close()
  }
})

// ------------------------------------------------------------------ M1

async function dividendSetup() {
  const { encodeClaimBody, hex } = await import('../shared/ops-codec.js')
  const { EXIT_FINALITY_CONFIRMATIONS } = await import('../server/config.js')
  const f = await launch({
    fees: { totalBuyBps: 500, splits: { creator: 5000, rewards: 5000 } },
    identity: { creator: { pubkey: 'c1'.repeat(32) } },
  })
  f.book.refreshFeeEstimate = async () => null
  const holder = await order(f.book, f.assetId)
  f.wallet.pay(holder.order.addressIndex, 300_000_000_000n)
  for (let i = 0; i < 3; i++) {
    const o = await order(f.book, f.assetId)
    f.wallet.pay(o.order.addressIndex, 300_000_000_000n)
  }
  f.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await f.book.settleOrders()
  f.wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  const claimOp = () =>
    signOp(
      encodeClaimBody({
        assetId: unhex(f.assetId),
        ownerPk: holder.keys.pub,
        nonce: crypto.randomBytes(32),
        minProceeds: 1n,
        notAfterHeight: BigInt(f.wallet.blockHeight + 100),
        payoutTo: 'SIM-m1',
      }),
      holder.keys.priv,
    )
  return { ...f, holder, ownerPk: hex(holder.keys.pub), claimOp }
}

test('M1: a dividend claim is refused when the book does not hold what it owes', async () => {
  const { book, wallet, assetId, ownerPk, claimOp } = await dividendSetup()
  const owed = book.dividends.claimable(assetId, ownerPk)
  assert.ok(owed > 0n)
  // The money is gone from the wallet (a theft, a bad sweep, a bug): the pot
  // still says it owes, but nothing backs it.
  wallet.sent.push({ address: 'SIM-elsewhere', amount: (await wallet.info()).balanceAtomic, txid: 'x', height: 0, at: 0 })
  await assert.rejects(book.submitClaim(claimOp()), (err) => err.status === 500 && /insolvent/i.test(err.message))
  assert.equal(wallet.sent.filter((s) => s.address === 'SIM-m1').length, 0, 'nothing paid out of an insolvent pot')
  assert.equal(book.dividends.claimable(assetId, ownerPk), owed, 'and the entitlement is untouched')
})

test('M1: a solvent book pays the claim', async () => {
  const { book, wallet, claimOp } = await dividendSetup()
  const paid = await book.submitClaim(claimOp())
  assert.equal(paid.status, 'paid')
  assert.equal(wallet.sent.filter((s) => s.address === 'SIM-m1').length, 1)
})

// ------------------------------------------------------------------ M3 (wiring) and M2

test('M3: the book admits a signed claim once; a replay of the same op is refused', async () => {
  const { EXIT_FINALITY_CONFIRMATIONS } = await import('../server/config.js')
  const { book, wallet, assetId, ownerPk, claimOp } = await dividendSetup()
  const op = claimOp()
  assert.equal((await book.submitClaim(op)).status, 'paid')
  // More dividends accrue; the old signature must not collect them.
  const more = await order(book, assetId)
  wallet.pay(more.order.addressIndex, 300_000_000_000n)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
  assert.ok(book.dividends.claimable(assetId, ownerPk) > 0n, 'there is something new to claim')
  await assert.rejects(book.submitClaim(op), (err) => err.status === 409 && /already been submitted/.test(err.message))
  assert.equal(wallet.sent.filter((s) => s.address === 'SIM-m1').length, 1)
})

test('M3: a claim expiring too far ahead is refused by the book', async () => {
  const { encodeClaimBody } = await import('../shared/ops-codec.js')
  const { book, wallet, assetId, holder } = await dividendSetup()
  const far = signOp(
    encodeClaimBody({
      assetId: unhex(assetId),
      ownerPk: holder.keys.pub,
      nonce: crypto.randomBytes(32),
      minProceeds: 1n,
      notAfterHeight: BigInt(wallet.blockHeight + 100_000),
      payoutTo: 'SIM-m1',
    }),
    holder.keys.priv,
  )
  await assert.rejects(book.submitClaim(far), (err) => err.status === 409 && /at most/.test(err.message))
  assert.equal(wallet.sent.length > 0 && wallet.sent.some((s) => s.address === 'SIM-m1'), false)
})

test('M3: a claim the wallet refused can be resubmitted with the same signed op', async () => {
  const { book, wallet, claimOp } = await dividendSetup()
  const op = claimOp()
  const real = wallet.transfer.bind(wallet)
  wallet.transfer = async () => {
    throw new Error('monero-wallet-rpc transfer -> not enough unlocked money (-37)')
  }
  await assert.rejects(book.submitClaim(op), (err) => err.status === 503)
  wallet.transfer = real
  assert.equal((await book.submitClaim(op)).status, 'paid', 'nothing left, so the nonce was released')
})

test('M2: a lost wallet response neither restores the claim nor lets the same or a new op pay again', async () => {
  const { book, wallet, assetId, ownerPk, claimOp } = await dividendSetup()
  const op = claimOp()
  const real = wallet.transfer.bind(wallet)
  wallet.transfer = async (args) => {
    await real(args) // the money leaves...
    throw new Error('monero-wallet-rpc transfer -> ECONNRESET') // ...and the answer is lost
  }
  await assert.rejects(book.submitClaim(op), (err) => err.status === 502 && /Do not resubmit/.test(err.message))
  wallet.transfer = real
  assert.equal(book.dividends.claimable(assetId, ownerPk), 0n, 'the claim was NOT restored')
  await assert.rejects(book.submitClaim(op), (err) => err.status === 409)
  await assert.rejects(book.submitClaim(claimOp()), (err) => err.status === 409)
  await book.tick()
  const row = book.db.prepare('SELECT status FROM dividend_payouts WHERE owner_pk = ?').get(ownerPk)
  assert.equal(row.status, 'paid', 'settled from the wallet history')
  assert.equal(wallet.sent.filter((s) => s.address === 'SIM-m1').length, 1, 'paid exactly once')
})

// ------------------------------------------------------------------ M5

async function serve(f, limiterOptions = null) {
  const { createServer } = await import('../server/index.js')
  const { RateLimiter } = await import('../server/ratelimit.js')
  const limiter = limiterOptions ? new RateLimiter(limiterOptions) : undefined
  const server = createServer({ db: f.db, wallet: f.wallet, book: f.book, ...(limiter ? { limiter } : {}) })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  return { base, close: () => server.close() }
}

test('M5: an unpaid market is not listed on the public board or the screener', async () => {
  const f = await launch()
  const unpaid = await f.book.createMarket({ name: 'Unpaid Squat', symbol: 'SQUAT' })
  const s = await serve(f)
  try {
    const tokens = (await (await fetch(`${s.base}/api/tokens`)).json()).data
    assert.ok(tokens.some((m) => m.assetId === f.assetId), 'the paid market is listed')
    assert.ok(!tokens.some((m) => m.assetId === unpaid.assetId), 'the unpaid one is not')
    const screener = JSON.stringify((await (await fetch(`${s.base}/api/screener`)).json()).data)
    assert.ok(!screener.includes(unpaid.assetId), 'nor on the screener')
    // Its creator can still read it directly, to pay it.
    const own = await (await fetch(`${s.base}/api/token?asset=${unpaid.assetId}`)).json()
    assert.equal(own.data.status, 'awaiting_fee')
  } finally {
    s.close()
  }
})

test('M5: one client cannot hold more than a few unpaid market claims', async () => {
  const { UNPAID_MARKETS_PER_CLIENT: cap } = await import('../server/config.js')
  assert.ok(Number.isInteger(cap) && cap > 0)
  const f = await launch()
  // Generous request limits, so this test isolates the unpaid-claim cap.
  const s = await serve(f, {
    limits: { expensive: { burst: 100, perMinute: 100 }, write: { burst: 100, perMinute: 100 }, read: { burst: 100, perMinute: 100 } },
    trustProxy: true,
  })
  const create = (client, i) =>
    fetch(`${s.base}/api/market`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': client },
      body: JSON.stringify({ name: `Squat ${i}`, symbol: `SQ${client.split('.').pop()}X${i}` }),
    })
  try {
    const statuses = []
    for (let i = 0; i < cap + 2; i++) statuses.push((await create('203.0.113.5', i)).status)
    assert.equal(statuses.filter((x) => x === 200).length, cap)
    assert.equal(statuses.filter((x) => x === 429).length, 2)
    assert.equal((await create('203.0.113.6', 0)).status, 200, 'another client is unaffected')
  } finally {
    s.close()
  }
})

// ------------------------------------------------------------------ M8

test('M8: an escrow goal a single minimum buy would clear is refused at creation', async () => {
  const { ESCROW_MIN_GOAL_BUYS } = await import('../server/config.js')
  assert.ok(Number.isInteger(ESCROW_MIN_GOAL_BUYS) && ESCROW_MIN_GOAL_BUYS >= 2)
  const db = openDb(':memory:')
  const book = new Book(db, new SimWallet())
  await assert.rejects(
    book.createMarket({ name: 'Vacuous', symbol: 'VACU', modes: { settlement: 'escrow' }, escrow: { goalUnits: 1_000n } }),
    (err) => err.status === 400 && /minimum buy/.test(err.message),
  )
})

test('M8: no single buy, the creator\'s or anyone\'s, at the minimum clears an accepted goal', async () => {
  const { ESCROW_MIN_GOAL_BUYS } = await import('../server/config.js')
  const { curveUnitsForBudget } = await import('../server/curve.js')
  const { CURVE_DEFAULTS } = await import('../server/config.js')
  const db = openDb(':memory:')
  const probe = new Book(db, new SimWallet())
  const perBuy = curveUnitsForBudget({
    basePrice: CURVE_DEFAULTS.basePrice,
    slope: CURVE_DEFAULTS.slope,
    sold: 0n,
    budget: probe.minBuyQuote().atomic,
    available: CURVE_DEFAULTS.graduateAt,
  })
  const goal = perBuy * BigInt(ESCROW_MIN_GOAL_BUYS)
  const { book, wallet, assetId } = await launch({ modes: { settlement: 'escrow' }, escrow: { goalUnits: goal, deadlineBlocks: 500 } })
  const o = await order(book, assetId)
  wallet.pay(o.order.addressIndex, book.minBuyQuote().atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  await book.tick()
  assert.equal(book.market(assetId).outcome, '', 'one minimum buy does not decide the launch')
  const disclosed = (await import('../server/config.js')).MODES.settlement.escrow
  assert.match(disclosed, /cannot tell/i, 'and the limit of the goal is disclosed')
})

// ------------------------------------------------------------------ M9

test('M9: a market name must be plain text: no objects, control characters, bidi tricks or markup', async () => {
  const book = new Book(openDb(':memory:'), new SimWallet())
  const bad = [
    { a: 1 },
    ['x'],
    42,
    '\u0000\u0001\u0002\u0003',
    'Nice\u0007Coin',
    'Evil\u202eniloC',
    'Zero\u200bWidth',
    '<img src=x onerror=alert(1)>',
  ]
  let i = 0
  for (const name of bad) {
    await assert.rejects(
      book.createMarket({ name, symbol: `BADN${i++}` }),
      (err) => err.status === 400,
      `refused: ${JSON.stringify(name)}`,
    )
  }
  const ok = await book.createMarket({ name: '  Monero Chan  ', symbol: 'GOODN' })
  assert.equal(ok.name, 'Monero Chan')
})

// ------------------------------------------------------------------ M12

test('M12: the simulation controls need the operator token, even in sim mode', async () => {
  const f = await launch()
  const o = await order(f.book, f.assetId)
  const s = await serve(f)
  const before = process.env.XMRPAD_OPERATOR_TOKEN
  const post = (path, body, token) =>
    fetch(`${s.base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-operator-token': token } : {}) },
      body: JSON.stringify(body),
    })
  try {
    delete process.env.XMRPAD_OPERATOR_TOKEN
    assert.notEqual((await post('/api/sim/pay', { addressIndex: o.order.addressIndex, atomic: '5000000000' })).status, 200, 'no token configured: closed')
    process.env.XMRPAD_OPERATOR_TOKEN = 'm12-secret-token'
    assert.equal((await post('/api/sim/pay', { addressIndex: o.order.addressIndex, atomic: '5000000000' })).status, 401, 'no token sent')
    assert.equal((await post('/api/sim/mine', { blocks: 5 })).status, 401)
    assert.equal((await post('/api/sim/pay', { addressIndex: o.order.addressIndex, atomic: '5000000000' }, 'wrong')).status, 401)
    assert.equal((await f.wallet.incomingFor(o.order.addressIndex)).length, 0, 'nothing was minted')
    const okPay = await post('/api/sim/pay', { addressIndex: o.order.addressIndex, atomic: '5000000000' }, 'm12-secret-token')
    assert.equal(okPay.status, 200, 'the operator can still drive the simulator')
  } finally {
    if (before === undefined) delete process.env.XMRPAD_OPERATOR_TOKEN
    else process.env.XMRPAD_OPERATOR_TOKEN = before
    s.close()
  }
})

test('M12: /api/sim/pay refuses an addressIndex that is not a known subaddress', async () => {
  const f = await launch()
  const s = await serve(f)
  const before = process.env.XMRPAD_OPERATOR_TOKEN
  process.env.XMRPAD_OPERATOR_TOKEN = 'm12-secret-token'
  const pay = (addressIndex) =>
    fetch(`${s.base}/api/sim/pay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-operator-token': 'm12-secret-token' },
      body: JSON.stringify({ addressIndex, atomic: '5000000000' }),
    })
  try {
    for (const bad of ['abc', null, -1, 1.5, 999_999]) {
      assert.equal((await pay(bad)).status, 400, `refused: ${JSON.stringify(bad)}`)
    }
    assert.ok(![...f.wallet.incoming.keys()].some((k) => Number.isNaN(k)), 'no NaN bucket was credited')
  } finally {
    if (before === undefined) delete process.env.XMRPAD_OPERATOR_TOKEN
    else process.env.XMRPAD_OPERATOR_TOKEN = before
    s.close()
  }
})
