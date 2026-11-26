// Continuous reconciliation: wallet against reserves against liabilities,
// the log against the tables, every outgoing transfer against the book. Any
// mismatch freezes new money in; exits stay open; the reason is in health.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { dropRowTriggers } from '../server/oplog.js'
import { boot, bootHttp, buy, keypair, sell, signOp, unhex, DEPOSIT_CONFIRMATIONS } from './attack/helpers.mjs'
import { encodeOrderBody } from '../shared/ops-codec.js'
import { XMR, busyHistory, launch } from './recovery-fixture.mjs'
import { NO_PRICE_CAP } from './limits.mjs'

// Freezes and the recovery checks are operator-only health (audit/leak-audit.md).
process.env.XMRPAD_OPERATOR_TOKEN = 'reconcile-test-token'
const OPERATOR = { 'x-operator-token': 'reconcile-test-token' }

test('a healthy book reconciles clean and health says so', async () => {
  const h = await bootHttp()
  try {
    await busyHistory(h)
    const r = await h.book.recovery.reconcile({ full: true })
    assert.equal(r.ok, true, JSON.stringify(r.failing))
    for (const k of ['oplog.chain', 'oplog.state', 'reconcile.ledger', 'reconcile.solvency', 'reconcile.outflow']) {
      assert.equal(r.checks[k].ok, true, k)
    }
    const res = await h.api('GET', '/api/health', undefined, OPERATOR)
    assert.equal(res.status, 200)
    const health = res.body.data
    assert.deepEqual(health.safety.freezes, {})
    assert.equal(health.safety.newMoneyIn, 'open')
    assert.equal(health.recovery.ok, true)
    assert.ok(health.recovery.oplog.head.seq > 0)
  } finally {
    await h.close()
  }
})

test('money leaving the wallet behind the book\'s back freezes new money, keeps exits open, and says why in health', async () => {
  const h = await bootHttp()
  try {
    const assetId = await launch(h)
    const a = await buy({ ...h, assetId, atomic: 3n * XMR })
    await h.book.tick()
    // Somebody with the wallet's keys takes everything above half the reserve.
    const info = await h.wallet.info()
    const stolen = info.balanceAtomic - h.book.liabilitiesAtomic() / 2n
    const thief = await h.wallet.transfer({ address: 'SIM-thief', amountAtomic: stolen })
    await h.book.tick()

    assert.ok(h.book.safety.freezes.has('reconcile.outflow'))
    assert.ok(h.book.safety.freezes.has('reconcile.solvency'))
    assert.deepEqual(h.book.recovery.checks['reconcile.outflow'].txids, [thief.txid])
    const health = (await h.api('GET', '/api/health', undefined, OPERATOR)).body.data
    assert.match(health.safety.newMoneyIn, /did not send/)
    assert.match(health.safety.freezes['reconcile.outflow'].reason, /did not send/)
    assert.equal(health.safety.moneyOut, 'open')
    assert.equal(health.recovery.ok, false)

    // New money is refused...
    await assert.rejects(buy({ ...h, assetId, atomic: 2n * XMR }), (e) => e.status === 503)
    // ...a holder still gets out.
    const out = await sell({ ...h, assetId, keys: a.keys, rho: a.rho, units: a.units, value: a.units })
    assert.equal(out.status, 'paid')

    // The operator says the transfer was theirs: on the record, and that
    // freeze lifts. The shortfall freeze stays until the money is back.
    h.book.recovery.acknowledgeOutflow(thief.txid, 'test: moved to cold storage by the operator')
    await h.book.tick()
    assert.equal(h.book.safety.freezes.has('reconcile.outflow'), false)
    assert.ok(h.book.safety.freezes.has('reconcile.solvency'))
    const refill = await h.wallet.createSubaddress('refill')
    h.wallet.pay(refill.addressIndex, stolen)
    h.wallet.mine(DEPOSIT_CONFIRMATIONS)
    await h.book.tick()
    assert.equal(h.book.safety.freezes.size, 0, JSON.stringify(Object.fromEntries(h.book.safety.freezes)))
  } finally {
    await h.close()
  }
})

test('a payout in flight (sent, txid not yet written back) is not mistaken for theft', async () => {
  const ctx = boot()
  await launch(ctx)
  ctx.book.outbox.enqueue({ kind: 'refund', ref: 'in-flight', address: 'SIM-buyer', amountAtomic: 12345n })
  ctx.db.prepare("UPDATE payout_intents SET status = 'sending' WHERE ref = 'in-flight'").run()
  await ctx.wallet.transfer({ address: 'SIM-buyer', amountAtomic: 12345n })
  const r = await ctx.book.recovery.reconcile()
  assert.equal(r.checks['reconcile.outflow'].ok, true)
})

test('a corrupted amount freezes new money and holds arriving deposits; a repair releases them', async () => {
  const ctx = boot()
  const assetId = await launch(ctx)
  await buy({ ...ctx, assetId, atomic: 2n * XMR })
  // An order placed before anything went wrong.
  const keys = keypair()
  const op = signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho: crypto.randomBytes(32), maxPricePerUnit: NO_PRICE_CAP, refundTo: '' }), keys.priv)
  const placed = await ctx.book.submitOrder(op)

  dropRowTriggers(ctx.db)
  ctx.db.prepare("UPDATE markets SET reserve_atomic = '-5' WHERE asset_id = ?").run(assetId)
  ctx.book.recovery.oplog.install()
  const r = await ctx.book.recovery.reconcile({ full: true })
  assert.ok(r.failing.includes('reconcile.ledger'))
  assert.ok(r.failing.includes('oplog.state'))
  assert.match(r.checks['reconcile.ledger'].reason, /markets\.reserve_atomic/)

  // The deposit for the earlier order arrives during the freeze: held, not filled.
  ctx.wallet.pay(ctx.book.orderStatus(placed.orderId).addressIndex, 2n * XMR)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  const [held] = await ctx.book.settleOrders()
  assert.equal(held.halted, true)
  assert.match(held.reason, /reconciled/)
  assert.notEqual(ctx.book.orderStatus(placed.orderId).status, 'filled')

  ctx.book.recovery.oplog.repairFromLog({ reason: 'test: restore the reserve the log recorded' })
  const again = await ctx.book.recovery.reconcile({ full: true })
  assert.equal(again.ok, true, JSON.stringify(again.failing))
  await ctx.book.settleOrders()
  assert.equal(ctx.book.orderStatus(placed.orderId).status, 'filled')
})

test('an unreadable wallet neither raises nor clears a freeze', async () => {
  const ctx = boot()
  await launch(ctx)
  ctx.book.safety.freeze('reconcile.outflow', 'from before')
  ctx.wallet.outgoingTransfers = async () => {
    throw new Error('wallet rpc down')
  }
  const r = await ctx.book.recovery.reconcile()
  assert.equal(r.checks['reconcile.outflow'].ok, null)
  assert.ok(ctx.book.safety.freezes.has('reconcile.outflow'))
})
