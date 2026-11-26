// Auto-compound for LAUNCHPAD pool positions (a coin against XMR) on markets
// that locked the dynamic LP fee (server/autocompound.js kind 'pool',
// docs/auto-compound.md). Same model as pair positions: default 100% (the fee
// stays in the reserve), a slider 0-100, and (100 - X)% realised each block by
// redeeming that position's own shares at the pool's ratio: the XMR part to
// the key's in-app balance, the coin part as a note.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { AC_DEFAULT_PCT, acNoteRho, poolCycleMaths } from '../server/autocompound.js'
import { FP } from '../server/lpfee.js'
import { poolLpState } from '../server/poollp.js'
import { verifyPairReceipt } from '../server/receipts.js'
import { AUTOCOMPOUND_TARGET, encodeAutocompoundSetBody, unhex } from '../shared/ops-codec.js'
import { DEPOSIT_CONFIRMATIONS, boot, buy, hex, keypair, lpAdd, lpRemove, sell, signOp } from './attack/helpers.mjs'
import { checkInvariants, summarize } from '../audit/invariants.mjs'
import { positionsFor } from '../server/positions.js'
import { NO_PRICE_CAP } from './limits.mjs'

const XMR = 1_000_000_000_000n

const poolSetOp = (ctx, { keys, target, pct, nonce = crypto.randomBytes(32), expiry }) =>
  signOp(
    encodeAutocompoundSetBody({ ownerPk: keys.pub, targetKind: AUTOCOMPOUND_TARGET.POOL, target: unhex(target), pct, nonce, notAfterHeight: expiry ?? BigInt(ctx.wallet.blockHeight + 100) }),
    keys.priv,
  )
const setPool = (ctx, args) => ctx.book.autocompound.submitSet(poolSetOp(ctx, args))

const clean = (ctx, label = '') => {
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], `${label} ${summarize(v)}`)
}

async function world({ balances = true, poolLpFee = true } = {}) {
  const ctx = boot({ poolLpFee, balances })
  const created = await ctx.book.createMarket({
    name: `Acl ${crypto.randomInt(1e6)}`,
    symbol: `ACL${crypto.randomInt(1e5)}`,
    identity: { creator: { pubkey: hex(keypair().pub) } },
    modes: { venue: 'pool' },
    seedAtomic: 2n * XMR,
  })
  ctx.wallet.pay(created.feeAddrIndex, created.dueAtomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  const assetId = created.assetId
  const lp = await lpAdd({ ...ctx, assetId, atomic: 2n * XMR, minShares: 1n })
  const trade = async (atomic = XMR / 2n) => {
    const b = await buy({ ...ctx, assetId, atomic, maxPricePerUnit: NO_PRICE_CAP })
    await sell({ ...ctx, assetId, keys: b.keys, rho: b.rho, units: b.unitsOut, value: b.unitsOut })
  }
  const pos = () => ctx.db.prepare('SELECT * FROM lp_positions WHERE owner_pk = ? AND lp_rho = ?').get(hex(lp.keys.pub), hex(lp.lpRho))
  const cycle = async () => {
    ctx.wallet.mine(1)
    return ctx.book.autocompound.runCycle(ctx.wallet.blockHeight)
  }
  return { ctx, assetId, lp, lpRho: hex(lp.lpRho), ownerPk: hex(lp.keys.pub), trade, pos, cycle }
}

const balanceOf = (ctx, pk) => BigInt(ctx.db.prepare('SELECT atomic FROM bal_accounts WHERE balance_pk = ?').get(pk)?.atomic ?? '0')

test('the default is 100%: fees stay in the position, nothing is written and nothing moves', async () => {
  const w = await world()
  assert.equal(AC_DEFAULT_PCT.pool, 100)
  const before = w.pos()
  await w.trade()
  const out = await w.cycle()
  assert.equal(out.events.length, 0)
  assert.deepEqual(w.pos(), before, 'the position row is byte-for-byte what it was')
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM ac_pool_marks').get().n, 0)
  const view = w.ctx.book.autocompound.viewPool(w.ownerPk, w.lpRho)
  assert.equal(view.pct, 100)
  assert.equal(view.isDefault, true)
  clean(w.ctx)
})

for (const pct of [0, 50, 100]) {
  test(`auto-compound ${pct}%: (100 - ${pct})% of the LP fee is taken out at the pool's ratio, the rest stays; exact maths and invariants`, async () => {
    const w = await world()
    const set = await setPool(w.ctx, { keys: w.lp.keys, target: w.lpRho, pct })
    assert.equal(set.kind, 'pool')
    assert.equal(set.pct, pct)
    assert.equal(verifyPairReceipt(set.receipt).ok, true)
    assert.equal(set.receipt.kind, 'pool-autocompound-setting')
    const mark0 = pct < 100 ? BigInt(w.ctx.db.prepare('SELECT growth FROM ac_pool_marks WHERE owner_pk = ? AND lp_rho = ?').get(w.ownerPk, w.lpRho).growth) : null
    for (let i = 0; i < 3; i++) await w.trade()
    const p0 = w.pos()
    const m0 = w.ctx.book.market(w.assetId)
    const st = poolLpState(w.ctx.db, w.assetId)
    const bal0 = balanceOf(w.ctx, w.ownerPk)
    const out = await w.cycle()
    if (pct === 100) {
      assert.equal(out.events.length, 0)
      assert.deepEqual(w.pos(), p0)
      assert.equal(balanceOf(w.ctx, w.ownerPk), bal0)
      clean(w.ctx)
      return
    }
    assert.equal(out.events.length, 1, JSON.stringify(out.skipped))
    const e = out.events[0]
    const want = poolCycleMaths({ shares: p0.shares, growth: st.growth, mark: mark0, pct, reserveAtomic: m0.reserveAtomic, totalShares: m0.lpShares })
    assert.equal(want.earned, (BigInt(p0.shares) * (st.growth - mark0)) / FP)
    assert.ok(want.earned > 0n)
    assert.equal(e.sharesRedeemed, want.burn)
    assert.equal(BigInt(w.pos().shares), BigInt(p0.shares) - want.burn, 'only the position\'s own shares moved')
    assert.equal(e.atomicToBalance, (want.burn * m0.reserveAtomic) / m0.lpShares, 'the XMR part: the pro-rata slice')
    assert.equal(e.units, (want.burn * m0.poolUnits) / m0.lpShares, 'the units part: the pro-rata slice')
    assert.equal(balanceOf(w.ctx, w.ownerPk) - bal0, e.atomicToBalance, 'credited to the key\'s in-app balance')
    const note = w.ctx.db.prepare('SELECT units FROM notes WHERE owner_pk = ? AND rho = ?').get(w.ownerPk, acNoteRho(w.lpRho, 'u', `${w.assetId}:${mark0}`))
    assert.equal(BigInt(note.units), e.units)
    // Worth at most the claim, never more: every floor rounds toward the pool.
    const worth = e.atomicToBalance + (e.units * m0.reserveAtomic) / m0.poolUnits
    assert.ok(worth <= want.claim, `took ${worth} for a claim of ${want.claim}`)
    assert.ok(worth * 100n >= want.claim * 99n, 'and within rounding of it')
    // Per-share value of everyone else never falls.
    const m1 = w.ctx.book.market(w.assetId)
    assert.ok(m1.reserveAtomic * m0.lpShares >= m0.reserveAtomic * m1.lpShares)
    assert.ok(m1.poolUnits * m0.lpShares >= m0.poolUnits * m1.lpShares)
    assert.equal(verifyPairReceipt(e.receipt).ok, true)
    assert.equal(e.receipt.kind, 'pool-autocompound')
    // Replaying the same cycle height, or the next block with nothing new, moves nothing.
    assert.equal(await w.ctx.book.autocompound.runCycle(w.ctx.wallet.blockHeight), null)
    const again = await w.cycle()
    assert.equal(again.events.length, 0)
    // The positions API shows the slider, what was taken out, and fees earned.
    const view = w.ctx.book.autocompound.viewPool(w.ownerPk, w.lpRho)
    assert.equal(view.pct, pct)
    assert.equal(view.takenOutAtomic, e.atomicToBalance)
    assert.equal(view.takenOutUnits, e.units)
    const row = w.ctx.book.lpPositionsOf(w.ownerPk)[0]
    assert.ok(row.lpFeesEarnedAtomic > 0n)
    clean(w.ctx, `${pct}%`)
  })
}

test('a frozen market never compounds: everything earned is taken out; a reorg freeze waits; balances off refuses below 100%', async () => {
  const w = await world()
  await setPool(w.ctx, { keys: w.lp.keys, target: w.lpRho, pct: 80 })
  await w.trade()
  w.ctx.db.prepare("UPDATE markets SET frozen = 1, frozen_reason = 'operator review' WHERE asset_id = ?").run(w.assetId)
  const out = await w.cycle()
  assert.equal(out.events.length, 1)
  const ev = w.ctx.db.prepare("SELECT * FROM ac_events WHERE kind = 'pool-claim'").get()
  assert.equal(ev.pct, 0, 'applied as 0%')
  assert.match(ev.reason, /frozen/)
  // A reorganisation freeze: the cycle waits, nothing moves.
  w.ctx.db.prepare("UPDATE markets SET frozen = 0, frozen_reason = '' WHERE asset_id = ?").run(w.assetId)
  await w.trade()
  w.ctx.db.prepare("UPDATE markets SET frozen = 1, frozen_reason = 'a chain reorganisation was seen' WHERE asset_id = ?").run(w.assetId)
  const p = w.pos()
  const waited = await w.cycle()
  assert.equal(waited.events.length, 0)
  assert.match(waited.skipped[0].reason, /reorganisation/)
  assert.deepEqual(w.pos(), p)
  w.ctx.db.prepare("UPDATE markets SET frozen = 0, frozen_reason = '' WHERE asset_id = ?").run(w.assetId)
  clean(w.ctx)

  const off = await world({ balances: false })
  await assert.rejects(setPool(off.ctx, { keys: off.lp.keys, target: off.lpRho, pct: 50 }), (e) => e.status === 409 && /balances/.test(e.message))
  const ok = await setPool(off.ctx, { keys: off.lp.keys, target: off.lpRho, pct: 100 })
  assert.equal(ok.pct, 100)
})

test('refusals: a market without an LP fee, another key\'s position, a replayed setting', async () => {
  const legacy = await world({ poolLpFee: false })
  // A book without the fee has no pool LP tables; build one that has both kinds.
  assert.equal(legacy.ctx.book.autocompound, null, 'nothing to compound on a book without pairs, characters or the fee')
  const w = await world()
  const other = keypair()
  await assert.rejects(setPool(w.ctx, { keys: other, target: w.lpRho, pct: 10 }), (e) => e.status === 404)
  const op = poolSetOp(w.ctx, { keys: w.lp.keys, target: w.lpRho, pct: 10 })
  await w.ctx.book.autocompound.submitSet(op)
  await assert.rejects(w.ctx.book.autocompound.submitSet(op), (e) => e.status === 409 && /already used/.test(e.message))
  // A market on the same book created without the LP fee (its row locked none).
  const plain = await w.ctx.book.createMarket({ name: 'Plain', symbol: 'PLNLP', identity: { creator: { pubkey: hex(keypair().pub) } }, modes: { venue: 'pool' }, seedAtomic: 2n * XMR })
  w.ctx.wallet.pay(plain.feeAddrIndex, plain.dueAtomic)
  w.ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await w.ctx.book.tick()
  w.ctx.db.prepare("UPDATE markets SET lp_fee_json = '' WHERE asset_id = ?").run(plain.assetId)
  const lp2 = await lpAdd({ ...w.ctx, assetId: plain.assetId, atomic: XMR, minShares: 1n })
  await assert.rejects(setPool(w.ctx, { keys: lp2.keys, target: hex(lp2.lpRho), pct: 10 }), (e) => e.status === 409 && /without an LP fee/.test(e.message))
  clean(w.ctx)
})

test('withdrawing after a compound: the position\'s remaining shares and its fee figure stay exact', async () => {
  const w = await world()
  await setPool(w.ctx, { keys: w.lp.keys, target: w.lpRho, pct: 50 })
  await w.trade()
  await w.cycle()
  const p = w.pos()
  const q = w.ctx.book.quoteLpRemove(w.assetId, BigInt(p.shares), false)
  const r = await lpRemove({ ...w.ctx, assetId: w.assetId, keys: w.lp.keys, lpRho: w.lp.lpRho, shares: BigInt(p.shares) })
  assert.equal(BigInt(r.payoutAtomic), q.payoutAtomic)
  clean(w.ctx)
})

test('the positions API: per position slider, fees earned (past XMR only, never a rate), taken out so far', async () => {
  const w = await world()
  await setPool(w.ctx, { keys: w.lp.keys, target: w.lpRho, pct: 40 })
  await w.trade()
  const e = (await w.cycle()).events[0]
  const view = await positionsFor(w.ctx.book, [w.ownerPk])
  const row = view.launchpadPools.find((r) => r.assetId === w.assetId)
  assert.equal(row.feeShare, 'lp-fee')
  assert.ok(row.feesEarnedAtomic > 0n)
  assert.equal(row.lpFee.kind, 'dynamic')
  assert.equal(row.each.length, 1)
  const one = row.each[0]
  assert.equal(one.lpRho, w.lpRho)
  assert.equal(one.autoCompound.pct, 40)
  assert.equal(one.autoCompound.takenOutAtomic, e.atomicToBalance)
  assert.equal(one.feesTracked, true)
  assert.doesNotMatch(JSON.stringify(row, (k, v) => (typeof v === 'bigint' ? String(v) : v)), /apr|apy|per year/i)
})
