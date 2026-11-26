// Auto-compound on liquidity (pair) positions (server/autocompound.js,
// docs/auto-compound.md). A pair's LP fee stays in its reserve, so every
// position compounds 100% by default, exactly as before this change. A
// position set below 100% has (100 - X)% of the LP fee it earns taken out of
// its OWN shares each cycle, at the pool's ratio, into notes of its key.

import test from 'node:test'
import assert from 'node:assert/strict'
import { Book } from '../server/book.js'
import { verifyPairReceipt } from '../server/receipts.js'
import { AC_DEFAULT_PCT, acNoteRho, pairCycleMaths } from '../server/autocompound.js'
import { sell } from './attack/helpers.mjs'
import { XMR, clean, cycle, hex, keypair, pairWorld, positionRow, setAc, unhex } from './autocompound-helpers.mjs'

const rows = (ctx, sql, ...a) => JSON.stringify(ctx.db.prepare(sql).all(...a))
const snapshot = (ctx, pairId) => ({
  positions: rows(ctx, 'SELECT * FROM pair_positions WHERE pair_id = ? ORDER BY owner_pk, lp_rho', pairId),
  marks: rows(ctx, 'SELECT * FROM pair_position_marks WHERE pair_id = ? ORDER BY owner_pk, lp_rho', pairId),
  pair: rows(ctx, 'SELECT * FROM pairs WHERE pair_id = ?', pairId),
  fee: rows(ctx, 'SELECT * FROM pair_fee_state WHERE pair_id = ?', pairId),
  notes: rows(ctx, 'SELECT id, asset_id, owner_pk, rho, units, spent FROM notes ORDER BY id'),
  events: rows(ctx, 'SELECT id, kind, units_in, units_out, shares FROM pair_events WHERE pair_id = ? ORDER BY id', pairId),
})

test('existing positions are unchanged byte for byte across the upgrade and any number of cycles', async () => {
  const w = await pairWorld()
  await w.swap(w.A)
  await w.swap(w.B)
  const before = snapshot(w.ctx, w.pairId)
  // The upgrade: a new Book on the same database (the auto-compound tables
  // are created if missing), then cycles with nobody having set a slider.
  const book = new Book(w.ctx.db, w.ctx.wallet, null, null, { pairPools: true, graduationReserveAtomic: 2n * XMR })
  assert.ok(book.autocompound)
  for (let i = 0; i < 5; i++) {
    w.ctx.wallet.mine(1)
    await book.autocompound.runCycle(w.ctx.wallet.blockHeight)
    await book.tick()
  }
  assert.deepEqual(snapshot(w.ctx, w.pairId), before, 'every pair row, mark and note identical')
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM ac_events').get().n, 0)
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM ac_pair_marks').get().n, 0)
  assert.equal(AC_DEFAULT_PCT.pair, 100)
  const view = book.autocompound.viewPair(hex(w.lpk.pub), w.lpRho)
  assert.deepEqual([view.pct, view.isDefault], [100, true])
  // And a swap after the upgrade still leaves its whole LP fee in the reserve.
  const pair0 = w.ctx.book.pairs.get(w.pairId)
  const kept0 = w.ctx.book.pairs.feeState(w.pairId)
  await w.swap(w.A)
  const kept1 = w.ctx.book.pairs.feeState(w.pairId)
  assert.ok(kept1.lpFeesA > kept0.lpFeesA)
  assert.equal(positionRow(w.ctx, hex(w.lpk.pub), w.lpRho).shares, JSON.parse(before.positions).find((r) => r.lp_rho === w.lpRho).shares)
  assert.equal(w.ctx.book.pairs.get(w.pairId).lpShares, pair0.lpShares)
  clean(w.ctx)
})

test('0%: every LP fee the position earns comes out as notes of its key, from its own shares only', async () => {
  const w = await pairWorld()
  const other = keypair()
  await w.provide(other)
  const pk = hex(w.lpk.pub)
  const set = await setAc(w.ctx, { keys: w.lpk, kind: 'pair', target: w.lpRho, pct: 0 })
  assert.equal(verifyPairReceipt(set.receipt).ok, true)
  const otherRow = w.ctx.db.prepare('SELECT * FROM pair_positions WHERE owner_pk = ?').get(hex(other.pub))
  const sharesBefore = BigInt(positionRow(w.ctx, pk, w.lpRho).shares)
  // Freeze the cycle out while the swaps settle, then run it alone.
  w.ctx.book.autocompound.lastCycleHeight = Number.MAX_SAFE_INTEGER
  await w.swap(w.A, XMR)
  await w.swap(w.B, XMR)
  w.ctx.book.autocompound.lastCycleHeight = -1
  const p0 = w.ctx.book.pairs.get(w.pairId)
  const fs = w.ctx.book.pairs.feeState(w.pairId)
  const mark = w.ctx.db.prepare('SELECT * FROM ac_pair_marks WHERE owner_pk = ?').get(pk)
  const want = pairCycleMaths({ shares: sharesBefore, growthA: fs.growthA, growthB: fs.growthB, markA: mark.growth_a, markB: mark.growth_b, pct: 0, reserveA: p0.reserveA, reserveB: p0.reserveB, totalShares: p0.lpShares })
  assert.ok(want.earnedA > 0n && want.earnedB > 0n, 'fees in both coins')
  const out = await cycle(w.ctx)
  assert.equal(out.events.length, 1)
  const e = out.events[0]
  assert.equal(e.sharesRedeemed, want.burn)
  assert.equal(BigInt(positionRow(w.ctx, pk, w.lpRho).shares), sharesBefore - want.burn)
  const p1 = w.ctx.book.pairs.get(w.pairId)
  // Every remaining share redeems for at least what it did (rounding goes to the pool).
  assert.ok(p1.reserveA * p0.lpShares >= p0.reserveA * p1.lpShares)
  assert.ok(p1.reserveB * p0.lpShares >= p0.reserveB * p1.lpShares)
  assert.equal(w.ctx.db.prepare('SELECT shares FROM pair_positions WHERE owner_pk = ?').get(hex(other.pub)).shares, otherRow.shares, 'the other provider is untouched')
  // Worth no more than the fee earned, valued at the pool's ratio.
  const valueOut = e.unitsA + (e.unitsB * p0.reserveA) / p0.reserveB
  assert.ok(valueOut <= want.earnedA + (want.earnedB * p0.reserveA) / p0.reserveB)
  // The notes exist under the derived identifiers and spend through the ordinary pair flow.
  const fromMark = `${mark.growth_a}:${mark.growth_b}`
  const rhoA = acNoteRho(w.lpRho, 'a', fromMark)
  const note = w.ctx.db.prepare('SELECT * FROM notes WHERE owner_pk = ? AND rho = ?').get(pk, rhoA)
  assert.equal(BigInt(note.units), e.unitsA)
  assert.equal(verifyPairReceipt(e.receipt).ok, true)
  assert.equal(w.ctx.book.pairs.receiptFor(`ac:${e.id}`).kind, 'pair-autocompound')
  const view = w.ctx.book.autocompound.viewPair(pk, w.lpRho)
  assert.deepEqual([view.pct, view.takenOutA, view.takenOutB], [0, e.unitsA, e.unitsB])
  clean(w.ctx)
  w.ctx.wallet.mine(20)
  const sold = await sell({ ...w.ctx, assetId: w.A, keys: w.lpk, rho: unhex(rhoA), units: e.unitsA, value: e.unitsA })
  assert.ok(sold, 'the realised fee is an ordinary note: it sells')
  assert.equal(w.ctx.db.prepare('SELECT spent FROM notes WHERE owner_pk = ? AND rho = ?').get(pk, rhoA).spent, 1)
  clean(w.ctx)
})

test('50% takes out about half; 100% (set back) stops taking out and drops the mark', async () => {
  const w = await pairWorld()
  const pk = hex(w.lpk.pub)
  await setAc(w.ctx, { keys: w.lpk, kind: 'pair', target: w.lpRho, pct: 50 })
  w.ctx.book.autocompound.lastCycleHeight = Number.MAX_SAFE_INTEGER
  await w.swap(w.A, XMR)
  w.ctx.book.autocompound.lastCycleHeight = -1
  const out = await cycle(w.ctx)
  assert.equal(out.events.length, 1)
  const ev = w.ctx.db.prepare('SELECT * FROM ac_events WHERE id = ?').get(out.events[0].id)
  assert.equal(Number(ev.pct), 50)
  assert.equal(BigInt(ev.claimable_a) <= BigInt(ev.accrued_a) / 2n + 1n, true)
  await setAc(w.ctx, { keys: w.lpk, kind: 'pair', target: w.lpRho, pct: 100 })
  assert.equal(w.ctx.db.prepare('SELECT COUNT(*) AS n FROM ac_pair_marks').get().n, 0)
  const shares = positionRow(w.ctx, pk, w.lpRho).shares
  await w.swap(w.B, XMR)
  for (let i = 0; i < 3; i++) await cycle(w.ctx)
  assert.equal(positionRow(w.ctx, pk, w.lpRho).shares, shares)
  clean(w.ctx)
})

test('dust waits: below the minimum nothing moves and the mark stays, then it all comes out once', async () => {
  const w = await pairWorld({ options: { autocompound: { minPairUnits: 10n ** 15n } } })
  const pk = hex(w.lpk.pub)
  await setAc(w.ctx, { keys: w.lpk, kind: 'pair', target: w.lpRho, pct: 0 })
  const mark0 = w.ctx.db.prepare('SELECT * FROM ac_pair_marks').get()
  await w.swap(w.A)
  await w.swap(w.B)
  for (let i = 0; i < 3; i++) {
    const out = await cycle(w.ctx)
    assert.equal(out.events.length, 0)
  }
  assert.deepEqual(w.ctx.db.prepare('SELECT * FROM ac_pair_marks').get(), mark0, 'the mark has not moved')
  w.ctx.book.autocompound.minPairUnits = 1n
  const out = await cycle(w.ctx)
  assert.equal(out.events.length, 1, 'everything since the mark, in one go')
  assert.equal((await cycle(w.ctx)).events.length, 0)
  assert.equal(w.ctx.db.prepare("SELECT COUNT(*) AS n FROM notes WHERE owner_pk = ? AND spent = 0 AND rho != ''").get(pk).n >= 1, true)
  clean(w.ctx)
})

test('a slider change mid-cycle: fees before it are settled under the old share, after it under the new', async () => {
  const w = await pairWorld({ options: { autocompound: { minPairUnits: 1n } } })
  const pk = hex(w.lpk.pub)
  await setAc(w.ctx, { keys: w.lpk, kind: 'pair', target: w.lpRho, pct: 0 })
  w.ctx.book.autocompound.lastCycleHeight = Number.MAX_SAFE_INTEGER
  await w.swap(w.A, XMR)
  const res = await setAc(w.ctx, { keys: w.lpk, kind: 'pair', target: w.lpRho, pct: 100 })
  w.ctx.book.autocompound.lastCycleHeight = -1
  assert.equal(res.previousPct, 0)
  assert.equal(res.settledUnderPrevious?.kind, 'pair-claim', 'the fees earned at 0% were taken out at the change')
  const shares = positionRow(w.ctx, pk, w.lpRho).shares
  await w.swap(w.B, XMR)
  for (let i = 0; i < 3; i++) await cycle(w.ctx)
  assert.equal(positionRow(w.ctx, pk, w.lpRho).shares, shares, 'at 100% nothing more comes out')
  clean(w.ctx)
})

test('frozen market: an operator freeze takes out everything earned instead of compounding; a reorg freeze waits', async () => {
  const w = await pairWorld({ options: { autocompound: { minPairUnits: 1n } } })
  await setAc(w.ctx, { keys: w.lpk, kind: 'pair', target: w.lpRho, pct: 60 })
  w.ctx.book.autocompound.lastCycleHeight = Number.MAX_SAFE_INTEGER
  await w.swap(w.A, XMR)
  w.ctx.book.autocompound.lastCycleHeight = -1
  w.ctx.db.prepare("UPDATE markets SET frozen = 1, frozen_reason = 'a chain reorganisation of depth 3 (test)' WHERE asset_id = ?").run(w.A)
  const r1 = await cycle(w.ctx)
  assert.equal(r1.events.length, 0)
  assert.match(r1.skipped[0].reason, /reorganisation/)
  w.ctx.db.prepare("UPDATE markets SET frozen = 1, frozen_reason = 'by the operator: test' WHERE asset_id = ?").run(w.A)
  const r2 = await cycle(w.ctx)
  assert.equal(r2.events.length, 1)
  const ev = w.ctx.db.prepare('SELECT * FROM ac_events WHERE id = ?').get(r2.events[0].id)
  assert.equal(Number(ev.pct), 0, 'applied as 0%: nothing compounds into a frozen market')
  assert.match(ev.reason, /frozen/)
  clean(w.ctx)
})
