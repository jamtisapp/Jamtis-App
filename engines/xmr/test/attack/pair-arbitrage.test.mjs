// V-PAIR1/2/3 — value extraction through coin-coin pools (server/pairs.js).
//
// V-PAIR1 thin-pair circular arbitrage. The attacker controls the ONLY
// liquidity in a thin A-B pair and sets its price wherever it likes, then runs
// XMR -> A -> B through it and sells B into B's XMR pool, then withdraws its
// pair liquidity and sells that too. Whatever the pair price, every unit the
// attacker gets cheaply in the pair came out of the attacker's own position,
// and both XMR pools are honest constant-product pools, so XMR out can never
// exceed XMR in. Measured on the money that actually left the book.
//
// V-PAIR2 dust loops. Tiny swaps back and forth (each fee rounded UP to a
// whole unit) must lose units every round trip, never mint them.
//
// V-PAIR3 fee bypass via multi-hop. Every hop pays its SOLD coin's own fee at
// that coin's locked terms; a route is exactly its hops, never cheaper.

import test from 'node:test'
import assert from 'node:assert/strict'
import { buy, keypair, sell } from './helpers.mjs'
import { XMR, bootPairs, coin, makePair, pairLpAdd, pairLpRemove, route, unitSwap, unitsAccounted, hex } from './pair-helpers.mjs'
import { pairFeeParts, pairSwapFill } from '../../server/pairs.js'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'

const ATK = 'SIM-attacker'

const noViolations = (ctx) => {
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
}

test('V-PAIR1: a thin pair the attacker controls cannot pull XMR out of either XMR pool', async () => {
  const ctx = bootPairs()
  const A = (await coin(ctx, { creatorBps: 100n })).assetId
  const B = (await coin(ctx)).assetId
  // Honest depth on both XMR pools from other traders.
  for (const id of [A, B]) await buy({ ...ctx, assetId: id, atomic: 5n * XMR })

  const atk = keypair()
  const supplyBefore = { A: unitsAccounted(ctx.db, A).total, B: unitsAccounted(ctx.db, B).total }
  const nA = await buy({ ...ctx, assetId: A, atomic: XMR / 20n, keys: atk, refundTo: ATK })
  const nB = await buy({ ...ctx, assetId: B, atomic: 2n * XMR, keys: atk, refundTo: ATK })
  const pair = await makePair(ctx, A, B, { refundTo: ATK })
  // Skewed: very little A against a lot of B, so B looks nearly free in the pair.
  const [noteA, noteB] = A < B ? [nA, nB] : [nB, nA]
  const lp = await pairLpAdd(ctx, {
    pairId: pair.pairId,
    keys: atk,
    noteA: { rho: noteA.rho, units: noteA.units },
    noteB: { rho: noteB.rho, units: noteB.units },
  })
  // Through the cheap pair: XMR -> A -> B.
  const r = await route(ctx, { assets: [A, B], atomic: XMR / 2n, keys: atk, refundTo: ATK })
  assert.equal(r.result.status, 'filled')
  // Sell the B it got, withdraw the pair, sell everything that came back.
  await sell({ ...ctx, assetId: B, keys: atk, rho: r.rho, units: r.result.unitsOut, value: r.result.unitsOut, payoutTo: ATK })
  const out = await pairLpRemove(ctx, { pairId: pair.pairId, keys: atk, lpRho: lp.lpRho, shares: lp.shares })
  const [assetOfA, assetOfB] = A < B ? [A, B] : [B, A]
  if (out.unitsA > 0n) await sell({ ...ctx, assetId: assetOfA, keys: atk, rho: out.newRhoA, units: out.unitsA, value: out.unitsA, payoutTo: ATK })
  if (out.unitsB > 0n) await sell({ ...ctx, assetId: assetOfB, keys: atk, rho: out.newRhoB, units: out.unitsB, value: out.unitsB, payoutTo: ATK })
  noViolations(ctx)

  const pk = hex(atk.pub)
  const paidIn =
    ctx.db.prepare('SELECT received_atomic FROM orders WHERE buyer_pk = ?').all(pk).reduce((t, o) => t + BigInt(o.received_atomic), 0n) + pair.feeAtomic
  const paidOut = ctx.db.prepare('SELECT amount_atomic FROM payout_intents WHERE address = ?').all(ATK).reduce((t, p) => t + BigInt(p.amount_atomic), 0n)
  assert.ok(paidOut < paidIn, `attacker extracted ${paidOut} after paying in ${paidIn}`)
  // Nothing of the attacker's is left in the book to make up the difference.
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE owner_pk = ? AND spent = 0').get(pk).n, 0)
  assert.deepEqual({ A: unitsAccounted(ctx.db, A).total, B: unitsAccounted(ctx.db, B).total }, supplyBefore)
})

test('V-PAIR1b: the same loop with the pair skewed the other way also loses', async () => {
  const ctx = bootPairs()
  const A = (await coin(ctx)).assetId
  const B = (await coin(ctx, { creatorBps: 400n })).assetId
  const atk = keypair()
  const nA = await buy({ ...ctx, assetId: A, atomic: 2n * XMR, keys: atk, refundTo: ATK })
  const nB = await buy({ ...ctx, assetId: B, atomic: XMR / 20n, keys: atk, refundTo: ATK })
  const pair = await makePair(ctx, A, B, { refundTo: ATK })
  const [noteA, noteB] = A < B ? [nA, nB] : [nB, nA]
  const lp = await pairLpAdd(ctx, { pairId: pair.pairId, keys: atk, noteA, noteB })
  // B -> A through the pair, starting from XMR: XMR -> B -> A, sell A.
  const r = await route(ctx, { assets: [B, A], atomic: XMR / 4n, keys: atk, refundTo: ATK })
  await sell({ ...ctx, assetId: A, keys: atk, rho: r.rho, units: r.result.unitsOut, value: r.result.unitsOut, payoutTo: ATK })
  const out = await pairLpRemove(ctx, { pairId: pair.pairId, keys: atk, lpRho: lp.lpRho, shares: lp.shares })
  const [lo, hi] = A < B ? [A, B] : [B, A]
  if (out.unitsA > 0n) await sell({ ...ctx, assetId: lo, keys: atk, rho: out.newRhoA, units: out.unitsA, value: out.unitsA, payoutTo: ATK })
  if (out.unitsB > 0n) await sell({ ...ctx, assetId: hi, keys: atk, rho: out.newRhoB, units: out.unitsB, value: out.unitsB, payoutTo: ATK })
  const pk = hex(atk.pub)
  const paidIn = ctx.db.prepare('SELECT received_atomic FROM orders WHERE buyer_pk = ?').all(pk).reduce((t, o) => t + BigInt(o.received_atomic), 0n) + pair.feeAtomic
  const paidOut = ctx.db.prepare('SELECT amount_atomic FROM payout_intents WHERE address = ?').all(ATK).reduce((t, p) => t + BigInt(p.amount_atomic), 0n)
  assert.ok(paidOut < paidIn, `attacker extracted ${paidOut} after paying in ${paidIn}`)
  noViolations(ctx)
})

test('V-PAIR2: dust round trips lose units every time, never mint them', async () => {
  const ctx = bootPairs()
  const A = (await coin(ctx, { creatorBps: 100n })).assetId
  const B = (await coin(ctx, { creatorBps: 100n })).assetId
  const lpk = keypair()
  const nA = await buy({ ...ctx, assetId: A, atomic: 2n * XMR, keys: lpk })
  const nB = await buy({ ...ctx, assetId: B, atomic: 2n * XMR, keys: lpk })
  const pair = await makePair(ctx, A, B)
  const [noteA, noteB] = A < B ? [nA, nB] : [nB, nA]
  await pairLpAdd(ctx, { pairId: pair.pairId, keys: lpk, noteA, noteB })

  const atk = keypair()
  // A tiny note: the smallest a swap may be, 20 units (1 unit fee within 5%).
  const seed = await buy({ ...ctx, assetId: A, atomic: XMR / 50n, keys: atk })
  // Swap the whole note there and back until the book refuses it as too
  // small; units in hand must strictly fall on every round trip.
  let note = { assetId: A, rho: seed.rho, units: seed.units }
  let held = note.units
  let trips = 0
  let refusal = null
  for (; trips < 200; trips++) {
    try {
      const there = await unitSwap(ctx, { keys: atk, note, assets: [A, B] })
      const back = await unitSwap(ctx, { keys: atk, note: there.note, assets: [B, A] })
      assert.ok(back.note.units < held, `round trip ${trips} kept ${back.note.units} of ${held} units`)
      held = back.note.units
      note = back.note
    } catch (err) {
      refusal = err
      break
    }
  }
  assert.ok(trips >= 1, 'the loop never ran')
  assert.equal(refusal?.status, 409, String(refusal?.message))
  assert.match(String(refusal.message), /too small/)
  // And a swap too small to pay one unit within 5% is refused, not free.
  assert.throws(() => pairFeeParts(19n, { platformBps: 100n, creatorBps: 100n }), /too small/)
  noViolations(ctx)
})

test('V-PAIR3: every hop pays its sold coin, at its own locked terms; a route is exactly its hops', async () => {
  const ctx = bootPairs()
  const A = (await coin(ctx, { creatorBps: 400n })).assetId // 5% total
  const B = (await coin(ctx, { creatorBps: 200n })).assetId // 3%
  const C = (await coin(ctx)).assetId // 1%
  const lpk = keypair()
  const pAB = await makePair(ctx, A, B)
  const pBC = await makePair(ctx, B, C)
  for (const [pid, x, y] of [[pAB.pairId, A, B], [pBC.pairId, B, C]]) {
    const nx = await buy({ ...ctx, assetId: x, atomic: 2n * XMR, keys: lpk })
    const ny = await buy({ ...ctx, assetId: y, atomic: 2n * XMR, keys: lpk })
    const [na, nb] = x < y ? [nx, ny] : [ny, nx]
    await pairLpAdd(ctx, { pairId: pid, keys: lpk, noteA: na, noteB: nb })
  }
  const quote = ctx.book.pairs.quoteRoute({ assets: [A, B, C], atomic: XMR })
  const [buyStep, hop1, hop2] = quote.steps
  // The XMR hop is an ordinary pool buy of A at A's pool terms: 1% + A's
  // full 4% creator part, no LP cut (2026-10-16), so the hop costs 5%.
  assert.equal(buyStep.platformBps, 100n)
  assert.equal(buyStep.lpBps, 0n)
  assert.equal(buyStep.creatorBps, 400n)
  assert.equal(buyStep.lpFeeAtomic, 0n)
  // A -> B pays A's terms; B -> C pays B's; never the bought coin's. A pair
  // is a liquidity pool (team decision 18 Oct): it also charges its own LP
  // fee, base 30 bps + a variable part, kept in the pair. A's 4% creator part
  // is clamped to 3.70% so platform + base + creator fit 5%, which leaves no
  // room for a variable part on A -> B.
  assert.deepEqual([hop1.platformBps, hop1.creatorBps, hop1.baseFeeBps, hop1.variableFeeBps], [100n, 370n, 30n, 0n])
  assert.deepEqual([hop2.platformBps, hop2.creatorBps, hop2.baseFeeBps], [100n, 200n, 30n])
  assert.equal(hop2.lpBps, 30n + hop2.variableFeeBps)
  assert.ok(hop2.variableFeeBps <= 170n)
  const f1 = pairFeeParts(hop1.unitsIn, { platformBps: 100n, creatorBps: 370n, lpBps: 30n })
  const f2 = pairFeeParts(hop2.unitsIn, { platformBps: 100n, creatorBps: 200n, lpBps: hop2.lpBps })
  assert.equal(hop1.feeUnits, f1.totalUnits)
  assert.equal(hop2.feeUnits, f2.totalUnits)
  assert.equal(hop1.lpUnits, f1.lpUnits)
  assert.equal(hop2.lpUnits, f2.lpUnits)
  for (const h of [hop1, hop2]) assert.ok((h.feeUnits + h.lpUnits) * 10_000n <= h.unitsIn * 500n, 'a hop never pays above 5%')
  // Each hop priced exactly as a lone swap against the pair as it stood.
  const ab = ctx.book.pairs.get(pAB.pairId)
  const aIsA = A === ab.assetA
  const lone = pairSwapFill({
    reserveIn: aIsA ? ab.reserveA : ab.reserveB,
    reserveOut: aIsA ? ab.reserveB : ab.reserveA,
    unitsIn: hop1.unitsIn,
    platformBps: 100n,
    creatorBps: 470n,
    lpBps: 30n,
  })
  assert.equal(hop1.unitsOut, lone.unitsOut)

  // And on the book: the route then the same hops one by one land the same.
  const reservesBefore = { ab: ctx.book.pairs.get(pAB.pairId), bc: ctx.book.pairs.get(pBC.pairId), a: ctx.book.market(A) }
  const r = await route(ctx, { assets: [A, B, C], atomic: XMR })
  assert.equal(r.result.unitsOut, quote.unitsOut)
  // Each pair's sold-coin reserve grew by exactly the swap input less the
  // platform and creator units, which left the pair; the LP fee stayed in.
  const abAfter = ctx.book.pairs.get(pAB.pairId)
  const inA = aIsA ? abAfter.reserveA - reservesBefore.ab.reserveA : abAfter.reserveB - reservesBefore.ab.reserveB
  assert.equal(inA, hop1.unitsIn - hop1.feeUnits)
  const bc = ctx.book.pairs.get(pBC.pairId)
  const bIsA = B === bc.assetA
  const inB = bIsA ? bc.reserveA - reservesBefore.bc.reserveA : bc.reserveB - reservesBefore.bc.reserveB
  assert.equal(inB, hop2.unitsIn - hop2.feeUnits)
  noViolations(ctx)
})
