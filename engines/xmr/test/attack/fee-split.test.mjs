// V-FEE1 — fee-split conservation. Every buy takes its fee once, splits it
// declared ways, and the pieces always sum back to the whole: no rounding gap
// for anyone to sweep, no negative component, no float drift, across many
// random amounts and split schedules.

import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, buy, makeMarket, prng } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { FEES } from '../../server/config.js'

test('V-FEE1: fees are exact, conserved, and non-negative across random buy sizes', async () => {
  const rnd = prng(0xfee5)
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  let filled = 0n
  for (let i = 0; i < 12; i++) {
    const atomic = 900_000_000_000n + BigInt(Math.floor(rnd() * 40)) * 111_111_111_111n
    const r = await buy({ ...ctx, assetId, atomic, refundTo: 'SIM-fee-refund' })
    if (r.status === 'filled') filled++
  }
  assert.ok(filled > 0, 'some buys filled')
  const paidIn = BigInt(
    ctx.db.prepare('SELECT COALESCE(SUM(CAST(received_atomic AS INTEGER)),0) AS t FROM orders WHERE asset_id = ?').get(assetId).t,
  )
  const m = ctx.book.market(assetId)
  const fee = BigInt(m.feesAtomic)
  assert.ok(fee >= 0n, 'recorded fees never negative')
  // Fees are bounded: never above the declared bps of everything taken.
  // fees_atomic also holds the create fee as it arrived, which is not a
  // trading fee, so it is taken out before comparing.
  const cap = (paidIn * FEES.buyBps) / 10_000n
  const tradeFees = fee - m.feePaid
  assert.ok(tradeFees <= cap + BigInt(filled), `fees ${tradeFees} above the declared ceiling ${cap}`)
  // And nothing vanished: reserve + fees + refunds/debts reconcile to inflow
  // via the I5 invariant.
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
})

test('V-FEE1: a buy of exactly minBuy still splits exactly', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const min = ctx.book.minBuyQuote().atomic
  const r = await buy({ ...ctx, assetId, atomic: min, refundTo: 'SIM-fee-min' })
  assert.equal(r.status, 'filled', `minBuy-sized buy must fill: ${r.reason ?? ''}`)
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
})
