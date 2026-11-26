// Abuse-case tests for the dynamic LP fee of launchpad pools (owner decision
// 2026-10-20; server/poollp.js, curve.js poolBuyFor / poolSellFor). Each test
// tries the misuse against a real in-memory book and asserts the defence
// holds. Vectors V-LPT13..V-LPT19 (audit/vectors.md).

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { poolBuyFor, poolLpFeeNow, poolSellFor, quoteBuy } from '../../server/curve.js'
import { freshFeeState } from '../../server/lpfee.js'
import { lockPoolLpTerms, poolLpState, poolLpTermsFromRules } from '../../server/poollp.js'
import { BOOT_CONFIG, rulesFrom } from '../../server/rules.js'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { DEPOSIT_CONFIRMATIONS, boot, buy, hex, keypair, lpAdd, lpRemove, sell } from './helpers.mjs'
import { NO_PRICE_CAP } from '../limits.mjs'
import { pairWorld } from '../autocompound-helpers.mjs'
import { route } from './pair-helpers.mjs'
import { balanceBuy, deposit, sellOp } from '../balances-helpers.mjs'

const XMR = 1_000_000_000_000n
const RULES_ON = rulesFrom({ ...BOOT_CONFIG, poolLpFee: true })

const clean = (ctx, label = '') => {
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], `${label} ${summarize(v)}`)
}

async function poolMarket(ctx, over = {}) {
  const created = await ctx.book.createMarket({
    name: `Atk ${crypto.randomInt(1e6)}`,
    symbol: `ATL${crypto.randomInt(1e5)}`,
    identity: { creator: { pubkey: hex(keypair().pub) } },
    modes: { venue: 'pool' },
    seedAtomic: 2n * XMR,
    ...over,
  })
  ctx.wallet.pay(created.feeAddrIndex, created.dueAtomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  return created.assetId
}

const synthetic = (over = {}) => ({
  assetId: 'bb'.repeat(32),
  graduated: true,
  reserveAtomic: 2n * XMR,
  poolUnits: 100_000n,
  platformBps: 100n,
  lpBps: 0n,
  lpShares: 10n ** 12n,
  feeSchedule: { totalBuyBps: '200', platformBps: '100', splits: { creator: 10_000 } },
  identity: { creator: { pubkey: 'c1'.repeat(32) } },
  lpFee: lockPoolLpTerms({ platformBps: 100n, creatorBps: 100n, terms: poolLpTermsFromRules(RULES_ON) }),
  lpFeeState: freshFeeState(),
  lpFeeHeight: 5_000n,
  ...over,
})

const apply = (m, f) => ({ ...m, reserveAtomic: f.nextReserveAtomic, poolUnits: f.nextReserveUnits, lpFeeState: f.lpFeeNextState })

test('V-LPT13 wash trading in one block does not raise the fee: a there-and-back leaves v where one leg put it, and pays the platform fee twice', () => {
  let m = synthetic()
  const leg = poolBuyFor(m, XMR / 2n)
  m = apply(m, leg)
  const v1 = m.lpFeeState.vAcc
  const back = poolSellFor(m, leg.unitsOut)
  m = apply(m, back)
  assert.ok(m.lpFeeState.vAcc <= v1, `back near the reference: ${m.lpFeeState.vAcc} <= ${v1}`)
  for (let i = 0; i < 6; i++) {
    const b = poolBuyFor(m, XMR / 2n)
    m = apply(m, b)
    m = apply(m, poolSellFor(m, b.unitsOut))
  }
  assert.ok(m.lpFeeState.vAcc <= v1 + 5n, 'six more round trips in the same block: no ratchet')
  assert.ok(leg.platformFeeAtomic > 0n && back.platformFeeAtomic > 0n, 'every leg pays the platform fee in full')
})

test('V-LPT14 front-running a quote can raise the fee, never above the quote\'s stated maximum; the victim\'s price limit refunds rather than fills worse', async () => {
  const ctx = boot({ poolLpFee: true })
  const assetId = await poolMarket(ctx)
  const settleAt = BigInt(ctx.wallet.blockHeight + DEPOSIT_CONFIRMATIONS)
  const quoted = quoteBuy(ctx.book.market(assetId, settleAt), XMR / 4n)
  const now = poolLpFeeNow(ctx.book.market(assetId))
  assert.equal(quoted.maxFeeBps, now.maxTotalBps)
  // The attacker lands a big buy first, at the same settlement height.
  await buy({ ...ctx, assetId, atomic: XMR, maxPricePerUnit: NO_PRICE_CAP })
  const after = quoteBuy(ctx.book.market(assetId, BigInt(ctx.wallet.blockHeight)), XMR / 4n)
  assert.ok(after.platformBps + after.creatorBps + after.lpBps <= quoted.maxFeeBps, 'never above the stated maximum')
  // The victim signed a limit from its quote (+0.5%): the fill is refunded, not made worse.
  const limit = (quoted.spentAtomic * 1005n) / 1000n / quoted.unitsOut
  const r = await buy({ ...ctx, assetId, atomic: XMR / 4n, maxPricePerUnit: limit })
  assert.notEqual(r.status, 'filled')
  clean(ctx)
})

test('V-LPT15 pump the fee, then provide: the pump costs more than its share of the outside fee it can capture (bounded, measured)', async () => {
  const ctx = boot({ poolLpFee: true })
  const assetId = await poolMarket(ctx)
  const attacker = keypair()
  // The attacker provides, then pumps with alternating legs in successive blocks.
  const lp = await lpAdd({ ...ctx, assetId, atomic: 2n * XMR, keys: attacker, minShares: 1n })
  const xmrIn0 = 2n * XMR
  let spent = xmrIn0
  let got = 0n
  for (let i = 0; i < 6; i++) {
    const b = await buy({ ...ctx, assetId, atomic: XMR / 2n, keys: attacker, maxPricePerUnit: NO_PRICE_CAP })
    spent += BigInt(b.spentAtomic)
    const e = await sell({ ...ctx, assetId, keys: attacker, rho: b.rho, units: b.unitsOut, value: b.unitsOut })
    got += BigInt(e.payoutAtomic) + BigInt(e.exitFeeAtomic)
  }
  const pumped = poolLpFeeNow(ctx.book.market(assetId))
  // One outside trade while the fee is high.
  await buy({ ...ctx, assetId, atomic: XMR / 2n, maxPricePerUnit: NO_PRICE_CAP })
  const outsideRow = ctx.db.prepare("SELECT * FROM pool_lp_fees WHERE asset_id = ? AND kind = 'buy' ORDER BY id DESC LIMIT 1").get(assetId)
  // The attacker leaves with everything.
  const pos = ctx.book.lpPositionsOf(hex(attacker.pub))[0]
  const q = ctx.book.quoteLpRemove(assetId, pos.shares, true)
  const r = await lpRemove({ ...ctx, assetId, keys: attacker, lpRho: lp.lpRho, shares: pos.shares, zapOut: true })
  got += BigInt(r.payoutAtomic) + BigInt(r.exitFeeAtomic)
  const net = got - spent
  assert.ok(net < 0n, `the pump lost money: net ${net} (outside LP fee ${outsideRow.lp_fee_atomic}, fee then ${pumped.lpFeeBps} bps)`)
  // The bound: what it can capture is at most its share of the outside LP
  // fee, and the pump alone cost more than that whole fee.
  assert.ok(pumped.lpFeeBps > pumped.baseFeeBps, 'the pump did raise the fee')
  assert.ok(-net > BigInt(outsideRow.lp_fee_atomic), `the pump cost ${-net}, more than the whole outside LP fee ${outsideRow.lp_fee_atomic}`)
  assert.equal(BigInt(r.payoutAtomic), q.payoutAtomic)
  clean(ctx)
})

test('V-LPT16 a sole provider with no outside volume cannot extract: the XMR the book holds for the market only falls by what left as fees', async () => {
  const ctx = boot({ poolLpFee: true })
  const assetId = await poolMarket(ctx)
  const k = keypair()
  const lp = await lpAdd({ ...ctx, assetId, atomic: XMR, keys: k, minShares: 1n })
  let paid = XMR
  let back = 0n
  for (let i = 0; i < 4; i++) {
    const b = await buy({ ...ctx, assetId, atomic: XMR / 3n, keys: k, maxPricePerUnit: NO_PRICE_CAP })
    paid += BigInt(b.spentAtomic)
    const e = await sell({ ...ctx, assetId, keys: k, rho: b.rho, units: b.unitsOut, value: b.unitsOut })
    back += BigInt(e.payoutAtomic) + BigInt(e.exitFeeAtomic)
  }
  const pos = ctx.book.lpPositionsOf(hex(k.pub))[0]
  const r = await lpRemove({ ...ctx, assetId, keys: k, lpRho: lp.lpRho, shares: pos.shares, zapOut: true })
  back += BigInt(r.payoutAtomic) + BigInt(r.exitFeeAtomic)
  assert.ok(back < paid, `out ${back} < in ${paid}: LP fees only moved between the key's own trades and position, and the locked depth`)
  clean(ctx)
})

test('V-LPT17 a route\'s XMR hop pays the first coin\'s dynamic LP fee, priced at the settlement height, and moves its state', async () => {
  const w = await pairWorld({ options: { poolLpFee: true } })
  const { ctx, A, B } = w
  // pairWorld's coins graduated on the curve under the fee: their pools locked it.
  assert.ok(ctx.book.market(A).lpFee, 'the first coin locked the dynamic LP fee')
  const settleAt = BigInt(ctx.wallet.blockHeight + DEPOSIT_CONFIRMATIONS)
  const sim = ctx.book.pairs.simulate({ atomicIn: XMR / 2n, assets: [A, B], height: settleAt })
  const hop = sim.steps[0]
  assert.equal(hop.kind, 'xmr-buy')
  assert.equal(hop.lpDynamic, true)
  const n0 = ctx.db.prepare("SELECT COUNT(*) AS n FROM pool_lp_fees WHERE asset_id = ? AND kind = 'route'").get(A).n
  const r = await route(ctx, { assets: [A, B], atomic: XMR / 2n, minUnitsOut: 1n })
  assert.equal(r.order.status, 'filled', `${r.order.status}: ${r.order.reason}`)
  const row = ctx.db.prepare("SELECT * FROM pool_lp_fees WHERE asset_id = ? AND kind = 'route' ORDER BY id DESC LIMIT 1").get(A)
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM pool_lp_fees WHERE asset_id = ? AND kind = 'route'").get(A).n, n0 + 1)
  assert.equal(BigInt(row.lp_fee_atomic), hop.lpFeeAtomic, 'the hop LP fee as simulated at that height')
  assert.equal(BigInt(row.variable_bps), hop.variableFeeBps)
  assert.equal(Number(poolLpState(ctx.db, A).lastHeight), Number(settleAt))
  clean(ctx)
})

test('V-LPT18 balance instant trades on a pooled market pay the LP fee and record it like any pool trade', async () => {
  const env = boot({ poolLpFee: true, balances: true })
  const assetId = await poolMarket(env)
  const bal = keypair()
  await deposit(env, bal, 3n * XMR)
  const h = BigInt(await env.book.wallet.height())
  const q = quoteBuy(env.book.market(assetId, h), XMR / 2n)
  const b = await balanceBuy(env, { bal, assetId, spend: XMR / 2n })
  assert.equal(BigInt(b.unitsOut), q.unitsOut, 'instant buy as quoted')
  const rowB = env.db.prepare("SELECT * FROM pool_lp_fees WHERE asset_id = ? ORDER BY id DESC LIMIT 1").get(assetId)
  assert.equal(BigInt(rowB.lp_fee_atomic), q.lpFeeAtomic)
  assert.equal(b.receipt.receiptVersion, 7)
  env.wallet.mine(20)
  const n = env.db.prepare('SELECT COUNT(*) AS n FROM pool_lp_fees WHERE asset_id = ?').get(assetId).n
  await env.book.balances.submitSell(sellOp(env, { owner: b.note, bal, assetId, rho: Buffer.from(b.rho, 'hex'), units: BigInt(b.unitsOut) }))
  const rowS = env.db.prepare("SELECT * FROM pool_lp_fees WHERE asset_id = ? ORDER BY id DESC LIMIT 1").get(assetId)
  assert.equal(env.db.prepare('SELECT COUNT(*) AS n FROM pool_lp_fees WHERE asset_id = ?').get(assetId).n, n + 1)
  assert.equal(rowS.kind, 'balance-sell')
  assert.ok(BigInt(rowS.lp_fee_atomic) > 0n)
  clean(env)
})

test('V-LPT19 the invariant catches a tampered LP fee row, a fee state that drifted, or terms past the ceiling', async () => {
  const ctx = boot({ poolLpFee: true })
  const assetId = await poolMarket(ctx)
  await buy({ ...ctx, assetId, atomic: XMR / 2n, maxPricePerUnit: NO_PRICE_CAP })
  clean(ctx)
  const id = ctx.db.prepare('SELECT id FROM pool_lp_fees ORDER BY id DESC LIMIT 1').get().id
  ctx.db.prepare("UPDATE pool_lp_fees SET variable_bps = '400' WHERE id = ?").run(id)
  assert.ok(checkInvariants(ctx.db, { book: ctx.book }).some((v) => v.invariant === 'I20'))
  ctx.db.prepare("UPDATE pool_lp_fees SET variable_bps = '0', lp_fee_atomic = '1' WHERE id = ?").run(id)
  assert.ok(checkInvariants(ctx.db, { book: ctx.book }).some((v) => v.invariant === 'I20' && /floor/.test(v.detail)))
  const terms = JSON.parse(ctx.db.prepare('SELECT lp_fee_json FROM markets WHERE asset_id = ?').get(assetId).lp_fee_json)
  ctx.db.prepare('UPDATE markets SET lp_fee_json = ? WHERE asset_id = ?').run(JSON.stringify({ ...terms, poolCreatorBps: '500', baseFeeBps: '100' }), assetId)
  assert.ok(checkInvariants(ctx.db, { book: ctx.book }).some((v) => v.invariant === 'I20' && /ceiling/.test(v.detail)))
})
