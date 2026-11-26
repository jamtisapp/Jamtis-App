// One-tap SOL/USDC on-ramp (server/swap.js, docs/onramp.md) against the mock
// provider and the simulated wallet. Vectors V-SWAP1..V-SWAP10.

import test from 'node:test'
import assert from 'node:assert/strict'
import { DEPOSIT_CONFIRMATIONS, refOf, rejects, solAddr, step, swapBoot, tickAll } from './swap-helpers.mjs'
import { balanceOf, deposit, keypair, pkOf, XMR } from './balances-helpers.mjs'
import { buy, makeMarket } from './attack/helpers.mjs'
import { isSolanaAddress } from '../server/solana.js'
import { requiredDeliveryAtomic } from '../server/onramp.js'

async function funded(env) {
  const keys = keypair()
  await deposit(env, keys, XMR / 10n)
  return keys
}

const balanceQuote = (env, keys, over = {}) => env.desk.quote({ from: 'SOL', amount: '1', target: { kind: 'balance', balancePk: pkOf(keys) }, refundAddress: solAddr(), ...over })

test('V-SWAP1 balance on-ramp: quote, create, every state, credited only after our wallet and the book see it', async () => {
  const env = swapBoot()
  const keys = await funded(env)
  const before = balanceOf(env, keys)
  const q = await balanceQuote(env, keys)
  assert.deepEqual(Object.keys(q).sort(), ['amountIn', 'etaMinutes', 'expectedXmrAtomic', 'expiresAt', 'from', 'minXmrAtomic', 'provider', 'quoteId'].sort())
  assert.equal(q.from, 'SOL')
  assert.equal(q.amountIn, '1')
  assert.equal(q.provider, 'mock')
  assert.equal(q.expectedXmrAtomic, String(170_000_000_000n - (170_000_000_000n * 50n) / 10_000n))
  assert.equal(q.minXmrAtomic, q.expectedXmrAtomic, 'SOL quotes are fixed-rate in the mock: the floor is the quote')
  assert.equal(env.provider.lastMinKyc, 'B', 'on-ramp asks for KYC rating B or better by default')

  const c = await env.desk.create({ quoteId: q.quoteId })
  assert.deepEqual(Object.keys(c).sort(), ['depositAddress', 'depositAmount', 'depositAmountBase', 'expiresAt', 'memo', 'mint', 'swapId'].sort())
  assert.ok(isSolanaAddress(c.depositAddress))
  assert.equal(c.depositAmount, '1')
  assert.equal(c.depositAmountBase, '1000000000')
  assert.equal(c.mint, null)
  assert.equal(c.memo, null)
  const row = refOf(env, c.swapId)
  const trade = env.provider.trade(row.provider_ref)
  assert.equal(trade.payoutAddress, row.payout_address, 'the provider pays the swap subaddress')
  assert.notEqual(row.payout_address, env.db.prepare("SELECT subaddress FROM bal_deposits WHERE balance_pk = ? AND op_hex != ''").get(pkOf(keys)).subaddress, 'a fresh subaddress per swap, not the balance deposit address')
  assert.equal(trade.refundAddress, row.refund_address)

  assert.equal(env.desk.status(c.swapId).state, 'waiting_payment')
  assert.equal((await step(env, c.swapId)).state, 'confirming')
  assert.equal((await step(env, c.swapId)).state, 'exchanging')
  assert.equal((await step(env, c.swapId)).state, 'sending')
  const arrived = await step(env, c.swapId)
  assert.equal(arrived.state, 'arrived', 'the mock paid the subaddress; it is on chain but not yet confirmed')
  assert.equal(arrived.xmrAtomic, q.expectedXmrAtomic)
  assert.equal(balanceOf(env, keys), before, 'nothing credited before the confirmations')
  env.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await tickAll(env)
  const done = env.desk.status(c.swapId)
  assert.equal(done.state, 'credited')
  assert.equal(done.etaMinutes, 0)
  assert.equal(balanceOf(env, keys), before + BigInt(q.expectedXmrAtomic))
})

test('V-SWAP2 order on-ramp: the order is held open (TTL extended, bounded) and fills from the swap', async () => {
  const env = swapBoot()
  const { assetId } = await makeMarket(env)
  const { orderId } = await buy({ book: env.book, wallet: env.wallet, assetId, atomic: XMR, pay: false })
  const before = env.book.orderStatus(orderId)
  assert.equal(before.status, 'awaiting_payment')
  const q = await env.desk.quote({ from: 'USDC-SOL', amount: '100', target: { kind: 'order', orderId }, refundAddress: solAddr() })
  assert.ok(BigInt(q.minXmrAtomic) < BigInt(q.expectedXmrAtomic), 'USDC quotes float: the floor sits under the estimate')
  const c = await env.desk.create({ quoteId: q.quoteId })
  assert.ok(c.mint && isSolanaAddress(c.mint), 'USDC names its mint')
  assert.equal(c.depositAmountBase, '100000000')
  const held = env.book.orderStatus(orderId)
  assert.ok(held.expiresHeight > before.expiresHeight, 'TTL extended on create')
  assert.equal(refOf(env, c.swapId).payout_address, env.db.prepare('SELECT subaddress FROM orders WHERE id = ?').get(orderId).subaddress)
  await step(env, c.swapId, 4)
  env.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await tickAll(env)
  assert.equal(env.desk.status(c.swapId).state, 'credited')
  assert.notEqual(env.book.orderStatus(orderId).status, 'awaiting_payment')
})

test('V-SWAP3 quote-margin refusal: a swap that would deliver under the minimum-buy floor is refused up front', async () => {
  const env = swapBoot()
  const keys = await funded(env)
  const err = await rejects(balanceQuote(env, keys, { amount: '0.001' }), /floor/, 409)
  assert.match(err.message, new RegExp(String(requiredDeliveryAtomic())))
  await rejects(balanceQuote(env, keys, { amount: '1.0000000001' }), /decimal places/, 400)
  await rejects(balanceQuote(env, keys, { amount: '-1' }), /decimal/, 400)
  await rejects(balanceQuote(env, keys, { refundAddress: '0xabc' }), /Solana address/, 400)
  await rejects(balanceQuote(env, keys, { from: 'BTC' }), /SOL or USDC-SOL/, 400)
  await rejects(balanceQuote(env, keys, { target: { kind: 'balance', balancePk: 'zz' } }), /64 hex/, 400)
  await rejects(balanceQuote(env, keys, { target: { kind: 'order', orderId: 'nope' } }), /no such order/, 404)
})

test('V-SWAP4 the provider saying "delivered" never credits: no transfer, no arrival, no balance', async () => {
  const env = swapBoot()
  const keys = await funded(env)
  env.provider.deliver = () => null // a provider that claims to pay and does not
  const before = balanceOf(env, keys)
  const c = await env.desk.create({ quoteId: (await balanceQuote(env, keys)).quoteId })
  await step(env, c.swapId, 4)
  assert.equal(env.provider.trade(refOf(env, c.swapId).provider_ref).state, 'finished')
  env.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await tickAll(env)
  const s = env.desk.status(c.swapId)
  assert.equal(s.state, 'sending', 'still waiting to see the XMR')
  assert.equal(s.xmrAtomic, undefined)
  assert.match(s.note, /counts once our wallet sees it/)
  assert.equal(balanceOf(env, keys), before)
})

test('V-SWAP5 amount window: an order transfer outside the window is not the swap; a balance swap names a stray amount', async () => {
  const env = swapBoot()
  const { assetId } = await makeMarket(env)
  const { orderId } = await buy({ book: env.book, wallet: env.wallet, assetId, atomic: XMR, pay: false })
  const q = await env.desk.quote({ from: 'SOL', amount: '1', target: { kind: 'order', orderId }, refundAddress: solAddr() })
  const c = await env.desk.create({ quoteId: q.quoteId })
  env.provider.deliver = () => null
  const row = refOf(env, c.swapId)
  env.wallet.pay(row.payout_index, BigInt(q.expectedXmrAtomic) * 3n) // someone else's payment to the order, 3x
  await env.desk.tick()
  assert.notEqual(env.desk.status(c.swapId).state, 'arrived')
  assert.equal(refOf(env, c.swapId).match_txid, '')

  const keys = await funded(env)
  const c2 = await env.desk.create({ quoteId: (await balanceQuote(env, keys)).quoteId })
  env.wallet.pay(refOf(env, c2.swapId).payout_index, 5n)
  await env.desk.tick()
  assert.match(env.desk.status(c2.swapId).note, /outside this swap's window/)
})

test('V-SWAP6 held, failed, refunded, expired: their own states, support link on holds, nothing credited', async () => {
  const env = swapBoot()
  const keys = await funded(env)
  const mk = async () => (await env.desk.create({ quoteId: (await balanceQuote(env, keys)).quoteId })).swapId
  const h = await mk()
  env.provider.set(refOf(env, h).provider_ref, 'held')
  await env.desk.tick()
  const held = env.desk.status(h)
  assert.equal(held.state, 'held')
  assert.equal(held.supportUrl, 'https://example.invalid/mock-support')
  assert.ok(held.etaMinutes > 0, 'a hold is not terminal')

  const f = await mk()
  env.provider.set(refOf(env, f).provider_ref, 'failed')
  await env.desk.tick()
  assert.equal(env.desk.status(f).state, 'failed')
  assert.ok(env.desk.status(f).supportUrl)

  const r = await mk()
  env.provider.set(refOf(env, r).provider_ref, 'refunded')
  await env.desk.tick()
  assert.equal(env.desk.status(r).state, 'refunded')
  assert.equal(env.desk.status(r).supportUrl, undefined)

  const e = await mk()
  env.provider.set(refOf(env, e).provider_ref, 'expired')
  await env.desk.tick()
  assert.equal(env.desk.status(e).state, 'expired')

  // A provider that never moves: expired locally after the deadline and a grace.
  const stuck = await mk()
  env.clock.advance(3 * 60 * 60 * 1000)
  await env.desk.tick()
  assert.equal(env.desk.status(stuck).state, 'expired')
})

test('V-SWAP7 caps: per swap, per day, per order and operational book room refuse a quote', async () => {
  const env = swapBoot({ config: { maxSwapAtomic: 100_000_000_000n } })
  const keys = await funded(env)
  await rejects(balanceQuote(env, keys), /at most 100000000000 atomic/, 409)

  const day = swapBoot({ config: { dayAtomic: 400_000_000_000n } })
  const k2 = await funded(day)
  await day.desk.create({ quoteId: (await balanceQuote(day, k2)).quoteId })
  await day.desk.create({ quoteId: (await balanceQuote(day, k2)).quoteId })
  await rejects(balanceQuote(day, k2), /per 24 h/, 409)
  day.clock.advance(25 * 60 * 60 * 1000)
  await balanceQuote(day, k2)

  const order = swapBoot()
  order.book.safety.maxOrderAtomic = 100_000_000_000n
  const { assetId } = await makeMarket(order)
  const { orderId } = await buy({ book: order.book, wallet: order.wallet, assetId, atomic: XMR / 100n, pay: false })
  await rejects(order.desk.quote({ from: 'SOL', amount: '1', target: { kind: 'order', orderId }, refundAddress: solAddr() }), /one order may take at most/, 409)

  const room = swapBoot()
  const k3 = await funded(room)
  room.book.safety.maxLiabilitiesAtomic = room.book.liabilitiesAtomic() + 200_000_000_000n
  await room.desk.create({ quoteId: (await balanceQuote(room, k3)).quoteId })
  await rejects(balanceQuote(room, k3), /can take about/, 409, 'the in-flight swap reserves its room')
})

test('V-SWAP8 a quote is single-use and short-lived; provider failures and changed terms move nothing', async () => {
  const env = swapBoot()
  const keys = await funded(env)
  const q = await balanceQuote(env, keys)
  env.provider.failNext = { what: 'create', message: 'desk down' }
  await rejects(env.desk.create({ quoteId: q.quoteId }), /did not answer: desk down/, 502)
  const c = await env.desk.create({ quoteId: q.quoteId })
  assert.ok(c.swapId, 'a provider failure hands the quote back')
  await rejects(env.desk.create({ quoteId: q.quoteId }), /already used/, 409)

  const late = await balanceQuote(env, keys)
  env.clock.advance(11 * 60 * 1000)
  await rejects(env.desk.create({ quoteId: late.quoteId }), /expired/, 409)

  // The provider asks for a different amount than the user agreed to.
  const q2 = await balanceQuote(env, keys)
  const real = env.provider.create.bind(env.provider)
  env.provider.create = async (args) => ({ ...(await real(args)), amountFrom: '1.5' })
  await rejects(env.desk.create({ quoteId: q2.quoteId }), /asked for 1.5/, 502)
  env.provider.create = real
  await rejects(env.desk.create({ quoteId: q2.quoteId }), /already used/, 409)
  await rejects(env.desk.create({ quoteId: 'f'.repeat(32) }), /no such quote/, 404)
})

test('V-SWAP9 one transfer is matched to one swap only', async () => {
  const env = swapBoot()
  const { assetId } = await makeMarket(env)
  const { orderId } = await buy({ book: env.book, wallet: env.wallet, assetId, atomic: XMR, pay: false })
  env.provider.deliver = () => null
  const mk = async () => (await env.desk.create({ quoteId: (await env.desk.quote({ from: 'SOL', amount: '1', target: { kind: 'order', orderId }, refundAddress: solAddr() })).quoteId })).swapId
  const a = await mk()
  const b = await mk()
  env.wallet.pay(refOf(env, a).payout_index, BigInt(refOf(env, a).expected_atomic))
  await env.desk.tick()
  const states = [env.desk.status(a).state, env.desk.status(b).state].sort()
  assert.deepEqual(states, ['arrived', 'waiting_payment'])
})

test('V-SWAP10 a matched transfer that leaves the wallet (dropped from the pool) unmatches the swap', async () => {
  const env = swapBoot()
  const keys = await funded(env)
  env.provider.deliver = () => null
  const c = await env.desk.create({ quoteId: (await balanceQuote(env, keys)).quoteId })
  const row = refOf(env, c.swapId)
  const txid = env.wallet.pay(row.payout_index, BigInt(row.expected_atomic), { mine: false })
  await env.desk.tick()
  assert.equal(env.desk.status(c.swapId).state, 'arrived')
  assert.equal(env.wallet.dropMempool(txid), true)
  await env.desk.tick()
  assert.notEqual(env.desk.status(c.swapId).state, 'arrived')
  assert.equal(refOf(env, c.swapId).match_txid, '')
})
