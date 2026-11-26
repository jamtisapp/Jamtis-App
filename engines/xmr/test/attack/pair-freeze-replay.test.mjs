// V-PAIR4..7 — freezes, replays and position theft on coin-coin pools.
//
// V-PAIR4 freeze propagation: a pair is frozen whenever either coin is. Swaps,
//         routes and deposits stop; a route deposit that lands meanwhile
//         waits, unfilled, exactly like a buy on a frozen market. Withdrawals
//         stay open under an operator freeze and close under a reorg freeze.
// V-PAIR5 the flag switched off with pairs live: nothing new trades, a route
//         deposit is refunded, but withdrawals still work (units never trap).
// V-PAIR6 replay: every pair op, sent twice, is refused the second time.
// V-PAIR7 position theft: nobody but the position's key can withdraw it or
//         spend the notes behind it.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { Book } from '../../server/book.js'
import { buy, keypair, signOp, spendMarkerFor, DEPOSIT_CONFIRMATIONS } from './helpers.mjs'
import { XMR, bootPairs, coin, makePair, pairLpAdd, pairLpRemove, route, unitSwap, hex, unhex } from './pair-helpers.mjs'
import { encodePairLpRemoveBody, encodePairSwapBody, encodeRouteOrderBody } from '../../shared/ops-codec.js'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'
import { ANY_FLOOR } from '../limits.mjs'

const noViolations = (ctx) => {
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
}

async function pairWithLiquidity() {
  const ctx = bootPairs()
  const A = (await coin(ctx, { creatorBps: 100n })).assetId
  const B = (await coin(ctx)).assetId
  const pair = await makePair(ctx, A, B)
  const lp = keypair()
  const nA = await buy({ ...ctx, assetId: A, atomic: 2n * XMR, keys: lp })
  const nB = await buy({ ...ctx, assetId: B, atomic: 2n * XMR, keys: lp })
  const [noteA, noteB] = A < B ? [nA, nB] : [nB, nA]
  const add = await pairLpAdd(ctx, { pairId: pair.pairId, keys: lp, noteA, noteB })
  return { ctx, A, B, pairId: pair.pairId, lp, add }
}

test('V-PAIR4: an operator freeze on either coin freezes the pair; withdrawals stay open', async () => {
  const { ctx, A, B, pairId, lp, add } = await pairWithLiquidity()
  const trader = keypair()
  const n = await buy({ ...ctx, assetId: A, atomic: XMR / 10n, keys: trader })

  // A route placed BEFORE the freeze, paid after it.
  const rho = crypto.randomBytes(32)
  const placed = await ctx.book.pairs.submitRoute(
    signOp(encodeRouteOrderBody({ buyerPk: trader.pub, rho, assets: [A, B].map(unhex), minUnitsOut: ANY_FLOOR, notAfterHeight: BigInt(ctx.wallet.blockHeight + 100), refundTo: 'SIM-r' }), trader.priv),
  )
  ctx.book.applyOpsAction({ action: 'freeze', assetId: B, reason: 'drill' })
  assert.equal(ctx.book.pairs.publicView(pairId).frozen, true)
  ctx.wallet.pay(ctx.book.orderStatus(placed.orderId).addressIndex, XMR / 10n)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  const waiting = (await ctx.book.settleOrders()).find((r) => r?.orderId === placed.orderId)
  assert.equal(waiting.status, 'confirming')
  assert.equal(waiting.frozen, true)
  assert.equal(ctx.db.prepare('SELECT 1 FROM notes WHERE owner_pk = ? AND rho = ?').get(hex(trader.pub), hex(rho)), undefined)

  assert.throws(() => ctx.book.pairs.quoteRoute({ assets: [A, B], atomic: XMR }), /frozen/)
  await assert.rejects(unitSwap(ctx, { keys: trader, note: { assetId: A, rho: n.rho, units: n.units }, assets: [A, B] }), /frozen/)
  await assert.rejects(
    ctx.book.pairs.submitRoute(
      signOp(encodeRouteOrderBody({ buyerPk: trader.pub, rho: crypto.randomBytes(32), assets: [A, B].map(unhex), minUnitsOut: ANY_FLOOR, notAfterHeight: BigInt(ctx.wallet.blockHeight + 100), refundTo: 'SIM-r' }), trader.priv),
    ),
    /frozen/,
  )
  // An operator freeze is not a reorg: providers may still leave.
  const out = await pairLpRemove(ctx, { pairId, keys: lp, lpRho: add.lpRho, shares: add.shares / 4n })
  assert.ok(out.unitsA > 0n)

  // Thawed: the waiting route deposit fills on the next pass.
  ctx.book.applyOpsAction({ action: 'unfreeze', assetId: B, reason: 'drill over' })
  const filled = (await ctx.book.settleOrders()).find((r) => r?.orderId === placed.orderId)
  assert.equal(filled.status, 'filled')
  noViolations(ctx)
})

test('V-PAIR4b: a reorg freeze on either coin stops withdrawals too', async () => {
  const { ctx, B, pairId, lp, add } = await pairWithLiquidity()
  ctx.db
    .prepare('UPDATE markets SET frozen = 1, frozen_reason = ? WHERE asset_id = ?')
    .run('a chain reorganisation of depth 4 voided 1 deposit(s) behind this market\'s fills; frozen pending operator review', B)
  const view = ctx.book.pairs.publicView(pairId)
  assert.equal(view.frozenByReorg, true)
  await assert.rejects(pairLpRemove(ctx, { pairId, keys: lp, lpRho: add.lpRho, shares: 1n }), /reorganisation/)
})

test('V-PAIR4c: a reorg that voids a route deposit freezes the pair and strands nothing sellable', async () => {
  const { ctx, A, B, pairId, lp, add } = await pairWithLiquidity()
  const r = await route(ctx, { assets: [A, B], atomic: XMR / 4n })
  assert.equal(r.result.status, 'filled')
  const heightNow = await ctx.wallet.height()
  // The route's deposit vanishes the way a reorg makes it vanish.
  const empty = await ctx.wallet.createSubaddress('never-funded')
  ctx.db.prepare('UPDATE orders SET address_index = ? WHERE id = ?').run(empty.addressIndex, r.placed.orderId)
  const touched = []
  let fired = false
  ctx.book.reorgWatch = {
    check: async () => (fired ? null : ((fired = true), { divergedAt: heightNow - 20, oldTip: heightNow + 2, newTip: heightNow, depth: 22 })),
    record: (_i, verdict, detail) => touched.push(verdict, detail),
    status: () => ({}),
  }
  await ctx.book.tick()
  assert.equal(ctx.book.market(A).frozen, true, 'the coin the voided deposit bought is frozen')
  const view = ctx.book.pairs.publicView(pairId)
  assert.equal(view.frozen, true)
  assert.equal(view.frozenByReorg, true)
  await assert.rejects(pairLpRemove(ctx, { pairId, keys: lp, lpRho: add.lpRho, shares: 1n }), /reorganisation/)
  // The B note the voided XMR bought can be neither sold nor swapped on.
  const { sell } = await import('./helpers.mjs')
  await assert.rejects(sell({ ...ctx, assetId: B, keys: r.keys, rho: r.rho, units: r.result.unitsOut, value: r.result.unitsOut }), /no longer on chain/)
})

test('V-PAIR5: flag switched off with pairs live: no new trades, route deposits refunded, withdrawals still open', async () => {
  const { ctx, A, B, pairId, lp, add } = await pairWithLiquidity()
  const trader = keypair()
  const rho = crypto.randomBytes(32)
  const placed = await ctx.book.pairs.submitRoute(
    signOp(encodeRouteOrderBody({ buyerPk: trader.pub, rho, assets: [A, B].map(unhex), minUnitsOut: ANY_FLOOR, notAfterHeight: BigInt(ctx.wallet.blockHeight + 100), refundTo: 'SIM-r' }), trader.priv),
  )
  // Restart with the flag off.
  const off = new Book(ctx.db, ctx.wallet, null, null, { pairPools: false, graduationReserveAtomic: 2n * XMR })
  const octx = { ...ctx, book: off }
  ctx.wallet.pay(off.orderStatus(placed.orderId).addressIndex, XMR / 10n)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  const res = (await off.settleOrders()).find((r) => r?.orderId === placed.orderId)
  assert.match(res.status, /refund/)
  assert.throws(() => off.pairs.quoteRoute({ assets: [A, B], atomic: XMR }), (e) => e.status === 404)
  const out = await pairLpRemove(octx, { pairId, keys: lp, lpRho: add.lpRho, shares: add.shares })
  assert.ok(out.unitsA > 0n && out.unitsB > 0n)
  noViolations(octx)
})

test('V-PAIR6: every pair op is refused when sent a second time', async () => {
  const { ctx, A, B, pairId, lp, add } = await pairWithLiquidity()
  // LP add replay: the notes are spent and the position id is taken.
  await assert.rejects(ctx.book.pairs.submitLpAdd(add.op), (e) => e.status === 409 || e.status === 404)
  // Route replay, while waiting and after the fill.
  const r = await route(ctx, { assets: [A, B], atomic: XMR / 10n })
  await assert.rejects(ctx.book.pairs.submitRoute(r.op), (e) => e.status === 409)
  // Swap replay.
  const s = await unitSwap(ctx, { keys: r.keys, note: { assetId: B, rho: r.rho, units: r.result.unitsOut }, assets: [B, A] })
  await assert.rejects(ctx.book.pairs.submitSwap(s.op), (e) => e.status === 409)
  // Withdrawal replay: the new note ids are single-use, even with shares left.
  const w = await pairLpRemove(ctx, { pairId, keys: lp, lpRho: add.lpRho, shares: add.shares / 3n })
  await assert.rejects(ctx.book.pairs.submitLpRemove(w.op), (e) => e.status === 409)
  // An op of one kind posted as another is refused by opcode.
  await assert.rejects(ctx.book.pairs.submitLpAdd(s.op), (e) => e.status === 400)
  await assert.rejects(ctx.book.pairs.submitSwap(w.op), (e) => e.status === 400)
  // Expired ops are refused.
  const late = keypair()
  const n = await buy({ ...ctx, assetId: A, atomic: XMR / 10n, keys: late })
  await assert.rejects(
    unitSwap(ctx, { keys: late, note: { assetId: A, rho: n.rho, units: n.units }, assets: [A, B], expiry: BigInt(ctx.wallet.blockHeight - 1) }),
    /expired/,
  )
  noViolations(ctx)
})

test('V-PAIR7: nobody but the position key can withdraw it or spend the notes behind it', async () => {
  const { ctx, A, B, pairId, lp, add } = await pairWithLiquidity()
  const thief = keypair()
  // The thief's own key naming the victim's position: there is none of theirs.
  await assert.rejects(pairLpRemove(ctx, { pairId, keys: thief, lpRho: add.lpRho, shares: 1n }), (e) => e.status === 404)
  // The victim's key in the op, the thief's signature: refused at the signature.
  const forged = encodePairLpRemoveBody({
    minUnitsB: ANY_FLOOR,
    minUnitsA: ANY_FLOOR,
    ownerPk: lp.pub,
    pairId: unhex(pairId),
    lpRho: add.lpRho,
    shares: add.shares,
    newRhoA: crypto.randomBytes(32),
    newRhoB: crypto.randomBytes(32),
    notAfterHeight: BigInt(ctx.wallet.blockHeight + 50),
  })
  await assert.rejects(ctx.book.pairs.submitLpRemove(signOp(forged, thief.priv)), (e) => e.status === 400)
  // The victim's note, swapped by the thief's key: not the thief's note.
  const victim = keypair()
  const v = await buy({ ...ctx, assetId: A, atomic: XMR / 10n, keys: victim })
  const steal = encodePairSwapBody({
    ownerPk: thief.pub,
    noteRho: v.rho,
    noteValue: v.units,
    spendMarker: spendMarkerFor(v.rho, thief.pub),
    newRho: crypto.randomBytes(32),
    minUnitsOut: ANY_FLOOR,
    notAfterHeight: BigInt(ctx.wallet.blockHeight + 50),
    assets: [unhex(A), unhex(B)],
  })
  await assert.rejects(ctx.book.pairs.submitSwap(signOp(steal, thief.priv)), (e) => e.status === 404)
  // A forged spend marker for the right owner is refused too.
  const badMarker = encodePairSwapBody({
    ownerPk: victim.pub,
    noteRho: v.rho,
    noteValue: v.units,
    spendMarker: crypto.randomBytes(32),
    newRho: crypto.randomBytes(32),
    minUnitsOut: ANY_FLOOR,
    notAfterHeight: BigInt(ctx.wallet.blockHeight + 50),
    assets: [unhex(A), unhex(B)],
  })
  await assert.rejects(ctx.book.pairs.submitSwap(signOp(badMarker, victim.priv)), /spend marker/)
  // The position is intact.
  const pos = ctx.book.pairs.positionsOf(hex(lp.pub))
  assert.equal(pos[0].shares, add.shares)
  noViolations(ctx)
})
