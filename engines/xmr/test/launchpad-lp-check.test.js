import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { PLAN } from '../tools/launchpad-lp-check.mjs'
import { balanceBuy, deposit, sellOp, pkOf, XMR } from './balances-helpers.mjs'
import { boot, keypair, hex, DEPOSIT_CONFIRMATIONS } from './attack/helpers.mjs'
import { verifyBalanceReceipt } from '../server/balances.js'
import { checkInvariants } from '../audit/invariants.mjs'

test('funded launchpad check has an exact bounded deposit budget', () => {
  assert.equal(PLAN.seed + PLAN.lp + PLAN.deposit, PLAN.maxSend)
  assert.ok(PLAN.maxSend < XMR / 100n)
  assert.ok(3n * PLAN.trade < PLAN.deposit)
})

test('funded check refuses mainnet before touching wallets or state', () => {
  const p = spawnSync(process.execPath, ['tools/launchpad-lp-check.mjs', 'run'], {
    env: { ...process.env, XMRPAD_NETWORK: 'mainnet' }, encoding: 'utf8', timeout: 10_000,
  })
  assert.notEqual(p.status, 0)
  assert.match(p.stderr, /stagenet only/)
})

for (const dynamic of [true, false]) {
  test(`balance sell receipt signs dynamic LP costs; legacy unchanged (dynamic=${dynamic})`, async () => {
    const ctx = boot({ balances: true, poolLpFee: dynamic })
    const creator = keypair(), trader = keypair()
    const m = await ctx.book.createMarket({ name: 'Receipt LP', symbol: 'RCPTLP', modes: { venue: 'pool' }, seedAtomic: 2n * XMR, identity: { creator: { pubkey: hex(creator.pub) } } })
    ctx.wallet.pay(m.feeAddrIndex, m.dueAtomic)
    ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
    await ctx.book.tick()
    await deposit(ctx, trader, XMR)
    const buy = await balanceBuy(ctx, { bal: trader, assetId: m.assetId, spend: XMR / 2n })
    const result = await ctx.book.balances.submitSell(sellOp(ctx, { owner: buy.note, bal: trader, assetId: m.assetId, rho: buy.rhoBytes, units: buy.unitsOut }))
    assert.equal(verifyBalanceReceipt(result.receipt), true)
    if (dynamic) {
      const fee = ctx.db.prepare("SELECT * FROM pool_lp_fees WHERE kind = 'balance-sell' AND ref = ?").get(result.sellId)
      assert.equal(result.receipt.lpFeeAtomic, fee.lp_fee_atomic)
      assert.equal(BigInt(result.receipt.lpBps), BigInt(fee.base_bps) + BigInt(fee.variable_bps))
      assert.ok(BigInt(result.receipt.lpFeeAtomic) > 0n)
      assert.equal(verifyBalanceReceipt({ ...result.receipt, lpFeeAtomic: '0' }), false)
    } else {
      assert.equal('lpBps' in result.receipt, false)
      assert.equal('lpFeeAtomic' in result.receipt, false)
    }
    assert.ok(pkOf(trader))
    assert.deepEqual(checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox }), [])
    ctx.db.close()
  })
}
