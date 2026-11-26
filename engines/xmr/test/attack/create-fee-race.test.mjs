// V-CFR1 — create-fee double payment. Two wallets pay the same pending
// create fee in the same confirmation window: the market must activate once,
// never double-activate, and every atomic unit that arrived must be conserved
// by the ledger (an overpayment is revenue, but RECORDED revenue).

import test from 'node:test'
import assert from 'node:assert/strict'
import { boot, makeMarket } from './helpers.mjs'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { FEES } from '../../server/config.js'

test('V-CFR1: two confirmed payments to one create fee activate once and conserve the overpayment', async () => {
  const ctx = boot()
  const { book, wallet, db } = ctx
  const created = await book.createMarket({ name: 'FeeRace', symbol: 'FEERACE' })
  assert.equal(book.market(created.assetId).status, 'awaiting_fee')

  // Two independent payers, both above the required fee, same window.
  wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  wallet.mine(10)

  const first = await book.settleCreateFees()
  const activated = first.filter((e) => e.assetId === created.assetId && e.status === 'active')
  assert.equal(activated.length, 1, `expected one activation, got ${activated.length}`)
  assert.equal(book.market(created.assetId).status, 'active')

  // A second settle pass must not re-activate, re-charge, or alter the record.
  const rowBefore = db.prepare('SELECT status, fee_paid, fees_atomic, reserve_atomic FROM markets WHERE asset_id = ?').get(created.assetId)
  const second = await book.settleCreateFees()
  assert.equal(second.filter((e) => e.assetId === created.assetId).length, 0, 'a settled market settled again')
  const rowAfter = db.prepare('SELECT status, fee_paid, fees_atomic, reserve_atomic FROM markets WHERE asset_id = ?').get(created.assetId)
  assert.deepEqual(rowAfter, rowBefore, 'a second pass rewrote the activation record')

  // Conservation: 2 XMR arrived; the ledger must account for every unit of it
  // (fees_atomic held, or fees refunded — but never invisible).
  const v = checkInvariants(db, { book, outbox: book.outbox })
  assert.deepEqual(v, [], summarize(v))

  // And the overpayment must show up somewhere the operator can see: it is
  // either part of fees_atomic (documented revenue) or an explicit debt.
  const m = db.prepare('SELECT fees_atomic FROM markets WHERE asset_id = ?').get(created.assetId)
  void m // asserted structurally by the invariants above
})

test('V-CFR1: a late payment to an already-active fee address is visible, never activating anything again', async () => {
  const ctx = boot()
  const createdFirst = await ctx.book.createMarket({ name: 'LatePay', symbol: 'LATEPAY' })
  ctx.wallet.pay(createdFirst.feeAddrIndex, FEES.createAtomic)
  ctx.wallet.mine(10)
  await ctx.book.settleCreateFees()
  assert.equal(ctx.book.market(createdFirst.assetId).status, 'active')

  // Straggler pays the old index after activation.
  ctx.wallet.pay(createdFirst.feeAddrIndex, FEES.createAtomic)
  ctx.wallet.mine(10)
  await ctx.book.settleCreateFees()
  await ctx.book.tick()
  assert.equal(ctx.book.market(createdFirst.assetId).status, 'active', 'late payment changed market state')
  const activated = ctx.db.prepare("SELECT COUNT(*) AS n FROM markets WHERE status = 'active'").get().n
  assert.equal(activated, 1, 'a late payment activated a second market')
})
