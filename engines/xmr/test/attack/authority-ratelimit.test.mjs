// V-OPS1 + V-API1 + V1-M12CMB + V1-H4CMB — authority and privacy edges over
// real HTTP. Boots the real server (in-memory DB, sim wallet) and swings at
// the doors that must stay shut.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { bootHttp, buy, makeMarket } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'

test('V-OPS1: operator-only doors refuse absent and wrong tokens', async (t) => {
  const ctx = await bootHttp()
  t.after(() => ctx.close())
  const doors = [
    ['POST', '/api/directory/review'],
    ['POST', '/api/directory/probe'],
    ['POST', '/api/sim/pay'],
    ['POST', '/api/sim/mine'],
    ['GET', '/api/sim/address'],
    ['POST', '/api/tick'],
  ]
  for (const [method, path] of doors) {
    const noTok = await ctx.api(method, path, method === 'GET' ? undefined : {})
    const badTok = await ctx.api(method, path, method === 'GET' ? undefined : {}, { 'x-operator-token': 'wrong' })
    assert.ok([401, 403, 404, 503].includes(noTok.status), `${path} without a token: ${noTok.status}`)
    assert.ok([401, 403, 404, 503].includes(badTok.status), `${path} with a wrong token: ${badTok.status}`)
    assert.ok(noTok.status !== 200 && badTok.status !== 200, `${path} opened without authority`)
  }
})

test('V-OPS1: a timing padding token of the wrong length is refused before compare', async (t) => {
  const ctx = await bootHttp()
  t.after(() => ctx.close())
  for (const token of ['', 'a', 'x'.repeat(512)]) {
    const r = await ctx.api('POST', '/api/directory/review', {}, { 'x-operator-token': token })
    assert.ok([401, 403, 503].includes(r.status), `bad-length token got ${r.status}`)
  }
})

test('V-API1: the public order view never leaks identity fields', async (t) => {
  const ctx = await bootHttp()
  t.after(() => ctx.close())
  const { assetId } = await makeMarket(ctx)
  const b = await buy({ ...ctx, assetId, atomic: 2_000_000_000_000n, refundTo: 'SIM-secret-refund-addr' })
  const r = await ctx.api('GET', `/api/order/${b.orderId}`)
  assert.equal(r.status, 200)
  const body = JSON.stringify(r.body)
  for (const banned of ['SIM-secret-refund-addr', 'refundTo', 'refund_to', 'buyer_pk', 'buyerPk', 'txid', 'paidTxid']) {
    assert.ok(!body.includes(banned), `public order view leaks ${banned}`)
  }
  // Bogus ids must not be enumerable.
  const ghost = await ctx.api('GET', '/api/order/' + crypto.randomBytes(16).toString('hex'))
  assert.equal(ghost.status, 404)
})

test('V1-M12CMB: sim mint doors need BOTH sim mode and the operator token', async (t) => {
  const ctx = await bootHttp()
  t.after(() => ctx.close())
  // Sim mode is on here (SimWallet), token is NOT set in this process env.
  // Both fail-closed answers are acceptable: 503 (token unset, closed) or
  // 401/403 (token set, wrong one). 200 is the only failure.
  const pay = await ctx.api('POST', '/api/sim/pay', { addressIndex: 1, atomic: '1000' })
  const mine = await ctx.api('POST', '/api/sim/mine', { blocks: 1 })
  assert.notEqual(pay.status, 200, 'sim/pay answered without authority')
  assert.notEqual(mine.status, 200, 'sim/mine answered without authority')
})

test('V1-H4CMB: loopback shares one bucket, and XFF padding collapses to the last entry', async (t) => {
  const ctx = await bootHttp()
  t.after(() => ctx.close())
  // 1) Bare loopback requests (no forwarded header): one shared bucket.
  //    Loopback is NOT exempt by default since H4.
  let throttled = 0
  for (let i = 0; i < 45; i++) {
    const r = await ctx.api('POST', '/api/market', { name: `Flood ${i}`, symbol: `FL${i % 100}D${i}` })
    if (r.status === 429) throttled++
  }
  assert.ok(throttled > 0, '45 bare loopback creates were never throttled')
  // 2) XFF chaining with a FIXED last entry (what a real proxy appends):
  //    attacker-supplied earlier entries must not mint fresh buckets.
  let padded = 0
  for (let i = 0; i < 45; i++) {
    const r = await ctx.api(
      'POST', '/api/market',
      { name: `Pad ${i}`, symbol: `PD${i % 100}X${i}` },
      { 'x-forwarded-for': `10.9.8.${i % 250}, 172.16.0.9` },
    )
    if (r.status === 429) padded++
  }
  assert.ok(padded > 0, 'XFF padding minted fresh buckets')
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
})
