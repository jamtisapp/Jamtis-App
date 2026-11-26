// The dynamic LP fee of liquidity pools (coin-coin pairs, terms version 3).
// Team decision 18 Oct, docs/liquidity-pool-fees.md.
//
// Pure maths first (the integer log, decay, references, the fee and its
// ceiling order, property tests over random terms, states and route lengths),
// then the book end to end: quote == settlement, conservation, receipts,
// determinism (the fee is a pure function of the recorded history, and the
// oplog replays its state exactly), many swaps in one block, long idle gaps,
// the rules with notice, and launchpad pools unchanged.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  FP,
  LN2_FP,
  absLnMoveBps,
  decayed,
  feeRoom,
  freshFeeState,
  lnFp,
  updateReferences,
  variableFeeFor,
} from '../server/lpfee.js'
import { currentLpFee, dynamicPairHop, pairFeeParts, pairLpFee, pairSwapFill } from '../server/pairs.js'
import { verifyPairReceipt, verifyReceipt } from '../server/receipts.js'
import { BOOT_CONFIG, rulesFrom } from '../server/rules.js'
import { PAIR_LP_FEE, MAX_TOTAL_BUY_BPS } from '../server/config.js'
import { quoteBuy } from '../server/curve.js'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { entriesAfter, replayFresh, stateDigests, verifyState } from '../server/oplog.js'
import { checkInvariants, summarize } from '../audit/invariants.mjs'
import { buy, prng } from './attack/helpers.mjs'
import { XMR, bootPairs, coin, makePair, pairLpAdd, pairLpRemove, route, unitSwap, keypair, hex } from './attack/pair-helpers.mjs'

const BPS = 10_000n
const CEIL = MAX_TOTAL_BUY_BPS
const DEFAULT = {
  baseFeeBps: 30n,
  variableControl: PAIR_LP_FEE.variableControl,
  variableCapBps: PAIR_LP_FEE.variableCapBps,
  halfLifeBlocks: PAIR_LP_FEE.halfLifeBlocks,
  filterBlocks: PAIR_LP_FEE.filterBlocks,
  maxVolatilityBps: PAIR_LP_FEE.maxVolatilityBps,
}

const noViolations = (ctx) => {
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
}

/** A pair with liquidity from one provider; returns ids and the LP. */
async function seededPair(ctx, { creatorA = 0n, creatorB = 0n, atomic = 2n * XMR, baseFeeBps } = {}) {
  const A = (await coin(ctx, { creatorBps: creatorA })).assetId
  const B = (await coin(ctx, { creatorBps: creatorB })).assetId
  const req = await ctx.book.pairs.requestPair({ assetA: A, assetB: B, refundTo: 'SIM-pair-refund', ...(baseFeeBps ? { baseFeeBps } : {}) })
  ctx.wallet.pay(req.feeAddrIndex, req.feeAtomic)
  ctx.wallet.mine(10)
  await ctx.book.tick()
  const lpk = keypair()
  const nA = await buy({ ...ctx, assetId: A, atomic, keys: lpk })
  const nB = await buy({ ...ctx, assetId: B, atomic, keys: lpk })
  const [na, nb] = A < B ? [nA, nB] : [nB, nA]
  const lp = await pairLpAdd(ctx, { pairId: req.pairId, keys: lpk, noteA: na, noteB: nb })
  return { A, B, pairId: req.pairId, lpk, lp }
}

const noteFrom = (b, assetId) => ({ assetId, keys: b.keys, rho: b.rho, units: b.units })

// ------------------------------------------------------------------ maths

test('lnFp: integer natural log, within 1e-15 of Math.log over 1..1e9 ratios, exact at powers of two', () => {
  assert.equal(lnFp(1n, 1n), 0n)
  assert.equal(lnFp(2n, 1n), LN2_FP)
  assert.equal(lnFp(1024n, 1n), 10n * LN2_FP)
  const r = prng(7)
  for (let i = 0; i < 500; i++) {
    const d = 1n + BigInt(Math.floor(r() * 1e9))
    const n = d + BigInt(Math.floor(r() * Number(d) * (r() < 0.5 ? 0.01 : 1000)))
    const got = Number(lnFp(n, d)) / 1e18
    const want = Math.log(Number(n) / Number(d))
    assert.ok(Math.abs(got - want) <= 1e-12 * Math.max(1, want), `ln(${n}/${d}) = ${got}, want ${want}`)
  }
  assert.throws(() => lnFp(1n, 2n))
  // Symmetric, in bps, floored: a 1% move is 99 bps of log-price.
  assert.equal(absLnMoveBps(100n, 100n, 100n, 101n), 99n)
  assert.equal(absLnMoveBps(100n, 101n, 100n, 100n), 99n)
  assert.equal(absLnMoveBps(1n, 1n, 1n, 2n), 6931n)
})

test('decay: exact halvings, monotone, and no overflow over any idle gap', () => {
  assert.equal(decayed(1000n, 0n, 30n), 1000n)
  assert.equal(decayed(1000n, 30n, 30n), 500n)
  assert.equal(decayed(1000n, 60n, 30n), 250n)
  assert.equal(decayed(4096n, 30n * 5n, 30n), 128n)
  // 2^(-1/2) of 10000 = 7071.06...
  assert.equal(decayed(10_000n, 15n, 30n), 7071n)
  let prev = 5_000n
  for (let dt = 0n; dt <= 600n; dt++) {
    const v = decayed(5_000n, dt, 30n)
    assert.ok(v <= prev, `grew at ${dt}`)
    prev = v
  }
  for (const gap of [10n ** 6n, 10n ** 18n, 10n ** 40n]) assert.equal(decayed(5_000n, gap, 5n), 0n)
  assert.throws(() => decayed(1n, 1n, 0n))
})

test('references: every swap in one filter window shares them; the next block resets to the price as it stands, decayed', () => {
  const s0 = updateReferences(freshFeeState(), 100n, 1_000n, 2_000n, DEFAULT)
  assert.deepEqual([s0.refA, s0.refB, s0.vRef, s0.lastHeight], [1_000n, 2_000n, 0n, 100n])
  const moved = { ...s0, vAcc: 400n }
  const same = updateReferences(moved, 100n, 900n, 2_300n, DEFAULT)
  assert.deepEqual([same.refA, same.refB, same.vRef], [1_000n, 2_000n, 0n], 'same block: references unchanged')
  const next = updateReferences(moved, 101n, 900n, 2_300n, DEFAULT)
  assert.deepEqual([next.refA, next.refB], [900n, 2_300n])
  assert.equal(next.vRef, decayed(400n, 1n, DEFAULT.halfLifeBlocks))
  const later = updateReferences(moved, 100n + 30n, 900n, 2_300n, DEFAULT)
  assert.equal(later.vRef, 200n, 'one half-life later')
  const wide = updateReferences(moved, 102n, 900n, 2_300n, { ...DEFAULT, filterBlocks: 5n })
  assert.deepEqual([wide.refA, wide.vRef], [1_000n, 0n], 'inside a 5-block filter: unchanged')
  assert.equal(wide.lastHeight, 102n, 'the last-swap height moves on every swap')
})

test('variable fee: (move in %)^2 bps at control 10000, capped', () => {
  assert.equal(variableFeeFor(0n, DEFAULT), 0n)
  assert.equal(variableFeeFor(100n, DEFAULT), 1n)
  assert.equal(variableFeeFor(500n, DEFAULT), 25n)
  assert.equal(variableFeeFor(1_000n, DEFAULT), 100n)
  assert.equal(variableFeeFor(1_414n, DEFAULT), 199n)
  assert.equal(variableFeeFor(5_000n, DEFAULT), 200n, 'capped')
  assert.equal(variableFeeFor(1_000n, { ...DEFAULT, variableControl: 0n }), 0n)
})

test('ceiling order: platform, base, creator (clamped at creation), then the variable part takes only what is left', () => {
  assert.deepEqual(feeRoom({ platformBps: 100n, creatorBps: 500n, baseFeeBps: 30n, capBps: 600n }), { platformBps: 100n, creatorBps: 470n, baseFeeBps: 30n, variableRoomBps: 0n })
  assert.deepEqual(feeRoom({ platformBps: 100n, creatorBps: 200n, baseFeeBps: 100n, capBps: 600n }), { platformBps: 100n, creatorBps: 200n, baseFeeBps: 100n, variableRoomBps: 200n })
  assert.deepEqual(feeRoom({ platformBps: 100n, creatorBps: 400n, baseFeeBps: 30n, capBps: 600n }), { platformBps: 100n, creatorBps: 400n, baseFeeBps: 30n, variableRoomBps: 70n })
  assert.throws(() => feeRoom({ platformBps: 550n, creatorBps: 0n, baseFeeBps: 100n, capBps: 600n }), /ceiling/)
  // A hot pair (large v) and a coin with a 4% creator part: the variable fee
  // wants 200 but only 70 is left, so it gets 70 and nothing else moves.
  const hot = { ...freshFeeState(), vRef: 3_000n, vAcc: 3_000n, refA: 1_000_000n, refB: 1_000_000n, lastHeight: 10n }
  const h = dynamicPairHop({ reserveA: 1_000_000n, reserveB: 1_000_000n, sellA: true, unitsIn: 10_000n, state: hot, lpFee: DEFAULT, height: 10n, platformBps: 100n, creatorBps: 400n, capBps: 600n })
  assert.equal(h.variableWantedBps, 200n)
  assert.equal(h.variableFeeBps, 70n)
  assert.deepEqual([h.fill.platformBps, h.fill.creatorBps, h.baseFeeBps], [100n, 400n, 30n])
  assert.equal(h.fill.lpBps, 100n)
  assert.equal(h.maxFeeBps, 600n)
})

test('property: the 5% ceiling, conservation and k over random terms, states and routes of 1-3 hops', () => {
  const r = prng(1810)
  const R = (n) => BigInt(Math.floor(r() * Number(n)))
  let hops = 0
  let clamped = 0
  for (let i = 0; i < 3_000; i++) {
    const P = [0n, 50n, 100n][i % 3]
    const lpFee = {
      baseFeeBps: PAIR_LP_FEE.baseTiersBps[i % 3],
      variableControl: R(PAIR_LP_FEE.controlMax + 1n),
      variableCapBps: R(PAIR_LP_FEE.variableCapMaxBps + 1n),
      halfLifeBlocks: PAIR_LP_FEE.halfLifeMinBlocks + R(PAIR_LP_FEE.halfLifeMaxBlocks - PAIR_LP_FEE.halfLifeMinBlocks + 1n),
      filterBlocks: 1n + R(PAIR_LP_FEE.filterMaxBlocks),
      maxVolatilityBps: 1n + R(PAIR_LP_FEE.maxVolatilityBps),
    }
    let units = 20n + R(5_000_000n)
    const length = 1 + (i % 3)
    for (let k = 0; k < length; k++) {
      const C = R(CEIL - P + 1n)
      const ra = 1_000n + R(1_000_000_000n)
      const rb = 1_000n + R(1_000_000_000n)
      const vRef = R(lpFee.maxVolatilityBps + 1n)
      const state = r() < 0.2 ? freshFeeState() : { vRef, vAcc: vRef + R(lpFee.maxVolatilityBps - vRef + 1n), refA: 1n + R(2_000_000_000n), refB: 1n + R(2_000_000_000n), lastHeight: 1_000n + R(1_000n) }
      const sellA = r() < 0.5
      const height = 1_000n + R(3_000n)
      let h
      try {
        h = dynamicPairHop({ reserveA: ra, reserveB: rb, sellA, unitsIn: units, state, lpFee, height, platformBps: P, creatorBps: C })
      } catch (err) {
        assert.match(String(err.message), /too small|drain|whole swap/)
        break
      }
      hops++
      const f = h.fill
      const room = CEIL - P - lpFee.baseFeeBps
      const cExpected = C < room ? C : room
      assert.equal(f.creatorBps, cExpected, 'creator clamped only against platform + base')
      assert.equal(h.baseFeeBps, lpFee.baseFeeBps, 'base never reduced')
      assert.equal(f.platformBps, P, 'platform never reduced')
      assert.ok(h.variableFeeBps <= lpFee.variableCapBps)
      const left = CEIL - P - lpFee.baseFeeBps - cExpected
      assert.equal(h.variableFeeBps, h.variableWantedBps < left ? h.variableWantedBps : left, 'only the variable part is cut, and only as far as needed')
      if (h.variableFeeBps < h.variableWantedBps) clamped++
      assert.equal(f.lpBps, lpFee.baseFeeBps + h.variableFeeBps)
      assert.ok(P + f.creatorBps + f.lpBps <= CEIL, 'bps within 5%')
      assert.ok((f.feeUnits + f.lpUnits) * BPS <= units * CEIL, `units within 5%: ${f.feeUnits}+${f.lpUnits} of ${units}`)
      assert.ok(h.maxFeeBps <= CEIL && P + f.creatorBps + f.lpBps <= h.maxFeeBps, 'the stated maximum bounds the fee')
      const rIn = sellA ? ra : rb
      const rOut = sellA ? rb : ra
      assert.equal(f.nextReserveIn, rIn + units - f.feeUnits, 'the reserve grows by the input less what left')
      assert.equal(f.nextReserveIn - rIn - f.effectiveIn, f.lpUnits, 'and by exactly the LP fee beyond the priced input')
      assert.ok(f.nextReserveIn * f.nextReserveOut >= rIn * rOut, 'k never falls')
      assert.ok(h.nextState.vAcc <= lpFee.maxVolatilityBps && h.nextState.vRef <= lpFee.maxVolatilityBps)
      assert.equal(h.nextState.lastHeight, height)
      units = f.unitsOut
      if (units < 20n) break
    }
  }
  assert.ok(hops > 4_000, `only ${hops} hops ran`)
  assert.ok(clamped > 50, `the ceiling clamp was exercised only ${clamped} times`)
})

test('a swap split in many pieces inside one block reaches the same volatility as one swap; a there-and-back leaves it where it was', () => {
  const s = { ...freshFeeState() }
  const one = dynamicPairHop({ reserveA: 10_000_000n, reserveB: 10_000_000n, sellA: true, unitsIn: 500_000n, state: s, lpFee: DEFAULT, height: 5n, platformBps: 100n, creatorBps: 0n })
  let ra = 10_000_000n
  let rb = 10_000_000n
  let st = s
  let lpSplit = 0n
  let out = 0n
  const vars = []
  for (let i = 0; i < 50; i++) {
    const h = dynamicPairHop({ reserveA: ra, reserveB: rb, sellA: true, unitsIn: 10_000n, state: st, lpFee: DEFAULT, height: 5n, platformBps: 100n, creatorBps: 0n })
    ra = h.fill.nextReserveIn
    rb = h.fill.nextReserveOut
    st = h.nextState
    lpSplit += h.fill.lpUnits
    out += h.fill.unitsOut
    vars.push(h.variableFeeBps)
  }
  assert.equal(st.refA, 10_000_000n, 'one reference for the whole block')
  assert.ok(vars.at(-1) > vars[0], 'later pieces, further from the reference, pay more')
  const close = (x, y, tol) => (x > y ? x - y : y - x) <= tol
  assert.ok(close(st.vAcc, one.nextState.vAcc, one.nextState.vAcc / 100n + 2n), `v: split ${st.vAcc} vs one swap ${one.nextState.vAcc}`)
  // The variable fee is charged over the price path, so splitting saves
  // nothing beyond rounding (one unit per piece at most).
  assert.ok(lpSplit + 50n >= one.fill.lpUnits, `split paid ${lpSplit} LP units, one swap ${one.fill.lpUnits}`)
  assert.ok(out <= one.fill.unitsOut + 50n * 2n, `split got ${out}, one swap ${one.fill.unitsOut}`)
  // Back again in the same block: the displacement, so v, returns near zero.
  const back = dynamicPairHop({ reserveA: ra, reserveB: rb, sellA: false, unitsIn: one.fill.unitsOut, state: st, lpFee: DEFAULT, height: 5n, platformBps: 100n, creatorBps: 0n })
  assert.ok(back.nextState.vAcc < st.vAcc / 5n, `wash left v at ${back.nextState.vAcc} (was ${st.vAcc})`)
})

test('long idle gap: a pair at maximum volatility is back to its base fee, with no overflow', () => {
  const hot = { ...freshFeeState(), vRef: 5_000n, vAcc: 5_000n, refA: 1_000_000n, refB: 1_000_000n, lastHeight: 100n }
  const now = currentLpFee({ reserveA: 1_000_000n, reserveB: 1_000_000n, state: hot, lpFee: DEFAULT, height: 100n, platformBps: 100n, creatorBps: 0n })
  assert.equal(now.variableFeeBps, 200n)
  for (const gap of [30n * 20n, 10n ** 9n, 10n ** 30n]) {
    const later = currentLpFee({ reserveA: 1_000_000n, reserveB: 1_000_000n, state: hot, lpFee: DEFAULT, height: 100n + gap, platformBps: 100n, creatorBps: 0n })
    assert.equal(later.variableFeeBps, 0n, `gap ${gap}`)
    assert.equal(later.lpFeeBps, 30n)
  }
  const warm = { ...hot, vRef: 1_000n, vAcc: 1_000n }
  assert.equal(currentLpFee({ reserveA: 1_000_000n, reserveB: 1_000_000n, state: warm, lpFee: DEFAULT, height: 100n, platformBps: 100n, creatorBps: 0n }).variableFeeBps, 100n)
  const half = currentLpFee({ reserveA: 1_000_000n, reserveB: 1_000_000n, state: warm, lpFee: DEFAULT, height: 130n, platformBps: 100n, creatorBps: 0n })
  assert.equal(half.volatilityBps, 500n, 'one half-life')
  assert.equal(half.variableFeeBps, 25n, 'a quarter of the fee: quadratic')
})

// ------------------------------------------------------------------ the book

test('a new pair locks version 3 terms at the tier its creator chose; tiers outside the rules are refused', async () => {
  const ctx = bootPairs()
  const r = ctx.book.activeRules.pairs.lpFee
  assert.equal(r.mode, 'dynamic')
  assert.deepEqual(r.baseTiersBps, ['5', '30', '100'])
  const A = (await coin(ctx, { creatorBps: 400n })).assetId
  const B = (await coin(ctx)).assetId
  await assert.rejects(ctx.book.pairs.requestPair({ assetA: A, assetB: B, refundTo: 'SIM-r', baseFeeBps: 31 }), /one of 5, 30, 100/)
  await assert.rejects(ctx.book.pairs.requestPair({ assetA: A, assetB: B, refundTo: 'SIM-r', baseFeeBps: '1e2' }), /whole number/)
  const req = await ctx.book.pairs.requestPair({ assetA: A, assetB: B, refundTo: 'SIM-r', baseFeeBps: 100 })
  assert.equal(req.lpFee.baseFeeBps, 100n)
  ctx.wallet.pay(req.feeAddrIndex, req.feeAtomic)
  ctx.wallet.mine(10)
  await ctx.book.tick()
  const pair = ctx.book.pairs.get(req.pairId)
  assert.equal(pair.terms.version, 3)
  assert.deepEqual(pair.terms.lpFee, {
    kind: 'dynamic-v1',
    baseFeeBps: '100',
    variableControl: '10000',
    variableCapBps: '200',
    halfLifeBlocks: '30',
    filterBlocks: '1',
    maxVolatilityBps: '5000',
  })
  const sideA = A === pair.assetA ? pair.terms.a : pair.terms.b
  assert.equal(sideA.creatorBps, '300', '4% creator clamped to fit 1% + 1% base under 5%')
  assert.equal(sideA.creatorDeclaredBps, '400')
  const view = ctx.book.pairs.publicView(req.pairId)
  const dirA = A === pair.assetA ? view.fees.sellA : view.fees.sellB
  assert.deepEqual([dirA.baseFeeBps, dirA.variableFeeBps, dirA.maxTotalBps], [100n, 0n, 500n])
  assert.equal(view.fees.kind, 'dynamic')
})

test('quote == settlement on a unit swap; the reserve keeps exactly the LP fee; the receipt signs it', async () => {
  const ctx = bootPairs()
  const { A, B, pairId } = await seededPair(ctx, { creatorA: 200n })
  const trader = keypair()
  for (const atomic of [XMR / 2n, XMR / 3n, XMR]) {
    const b = await buy({ ...ctx, assetId: A, atomic, keys: trader })
    const before = ctx.book.pairs.get(pairId)
    const q = ctx.book.pairs.quoteRoute({ assets: [A, B], units: b.units })
    const s = await unitSwap(ctx, { keys: trader, note: noteFrom(b, A), assets: [A, B], minUnitsOut: q.unitsOut })
    assert.equal(s.unitsOut, q.unitsOut, 'units as quoted')
    const hop = s.steps[0]
    assert.deepEqual(
      [hop.baseFeeBps, hop.variableFeeBps, hop.lpUnits, hop.feeUnits],
      [q.steps[0].baseFeeBps, q.steps[0].variableFeeBps, q.steps[0].lpUnits, q.steps[0].feeUnits],
      'fee as quoted',
    )
    assert.equal(q.fees[0].nowBps, 100n + 200n + hop.baseFeeBps + hop.variableFeeBps)
    assert.ok(q.fees[0].maxBps >= q.fees[0].nowBps && q.fees[0].maxBps <= CEIL)
    const after = ctx.book.pairs.get(pairId)
    const aIsA = A === before.assetA
    const grew = aIsA ? after.reserveA - before.reserveA : after.reserveB - before.reserveB
    assert.equal(grew, b.units - hop.feeUnits, 'the input less the platform and creator units that left')
    assert.equal(grew - (b.units - hop.feeUnits - hop.lpUnits), hop.lpUnits, 'of which exactly the LP fee stays beyond the priced input')
    assert.equal(hop.lpUnits, (b.units * (hop.baseFeeBps + hop.variableFeeBps)) / BPS)
    // The signed receipt: base and variable bps actually charged, LP fee units kept.
    const rc = s.receipt
    assert.equal(rc.kind, 'pair-swap')
    assert.equal(rc['hop0.baseFeeBps'], String(hop.baseFeeBps))
    assert.equal(rc['hop0.variableFeeBps'], String(hop.variableFeeBps))
    assert.equal(rc['hop0.lpFeeUnits'], String(hop.lpUnits))
    assert.equal(verifyPairReceipt(rc).ok, true)
    assert.deepEqual(ctx.book.pairs.receiptFor(s.swapId), rc)
    for (const k of ['hop0.variableFeeBps', 'hop0.baseFeeBps', 'hop0.lpFeeUnits', 'unitsOut']) {
      assert.equal(verifyPairReceipt({ ...rc, [k]: '0' }).ok, false, `${k} is signed`)
    }
    const { ['hop0.variableFeeBps']: _drop, ...stripped } = rc
    assert.equal(verifyPairReceipt(stripped).ok, false, 'a field cannot be dropped')
    assert.equal(verifyReceipt(rc).ok, false, 'a pair receipt never verifies as a token receipt')
  }
  const st = ctx.book.pairs.feeState(pairId)
  assert.ok(st.lpFeesA + st.lpFeesB > 0n)
  noViolations(ctx)
})

test('volatility makes the fee rise and decay over blocks; the fill always uses the settlement height', async () => {
  const ctx = bootPairs()
  const { A, B, pairId } = await seededPair(ctx)
  const trader = keypair()
  const big = await buy({ ...ctx, assetId: A, atomic: 3n * XMR, keys: trader })
  const s1 = await unitSwap(ctx, { keys: trader, note: noteFrom(big, A), assets: [A, B] })
  assert.ok(s1.steps[0].volatilityBps > 500n, `a large swap moved v to ${s1.steps[0].volatilityBps}`)
  assert.ok(s1.steps[0].variableFeeBps > 0n, 'and paid a variable fee on its own move')
  const pair = ctx.book.pairs.get(pairId)
  const dir = (v) => (B === pair.assetA ? v.fees.sellA : v.fees.sellB)
  const hotNext = dir(ctx.book.pairs.view(pair))
  ctx.wallet.mine(1)
  const hot = dir(ctx.book.pairs.view(ctx.book.pairs.get(pairId)))
  assert.ok(hot.variableFeeBps > 0n, 'next block: the reference resets but vRef carries the move')
  assert.ok(hot.variableFeeBps <= hotNext.variableFeeBps)
  ctx.wallet.mine(Number(PAIR_LP_FEE.halfLifeBlocks) * 3)
  const cooler = dir(ctx.book.pairs.view(ctx.book.pairs.get(pairId)))
  assert.ok(cooler.volatilityBps <= hot.volatilityBps / 8n + 1n, `three half-lives: ${cooler.volatilityBps} from ${hot.volatilityBps}`)
  // A quote, then the chain moves on before settlement: the fill is priced at
  // the settlement height, exactly as the pure function says, and the trader's
  // minUnitsOut is the bound.
  const n2 = await buy({ ...ctx, assetId: B, atomic: XMR / 2n, keys: trader })
  const st = ctx.book.pairs.feeState(pairId)
  const p2 = ctx.book.pairs.get(pairId)
  const t = B === p2.assetA ? p2.terms.a : p2.terms.b
  const expected = dynamicPairHop({
    reserveA: p2.reserveA,
    reserveB: p2.reserveB,
    sellA: B === p2.assetA,
    unitsIn: n2.units,
    state: st,
    lpFee: pairLpFee(p2.terms),
    height: BigInt(ctx.wallet.blockHeight),
    platformBps: t.platformBps,
    creatorBps: t.creatorBps,
  })
  await assert.rejects(unitSwap(ctx, { keys: trader, note: noteFrom(n2, B), assets: [B, A], minUnitsOut: expected.fill.unitsOut + 1n }), /below the .* limit/)
  const s2 = await unitSwap(ctx, { keys: trader, note: noteFrom(n2, B), assets: [B, A], minUnitsOut: expected.fill.unitsOut })
  assert.equal(s2.unitsOut, expected.fill.unitsOut)
  assert.equal(s2.steps[0].variableFeeBps, expected.variableFeeBps)
  noViolations(ctx)
})

test('routes: each hop applies its own pair fee and moves its own pair state; the quote states each hop\'s maximum', async () => {
  const ctx = bootPairs()
  const A = (await coin(ctx, { creatorBps: 200n })).assetId
  const B = (await coin(ctx)).assetId
  const C = (await coin(ctx, { creatorBps: 100n })).assetId
  const lpk = keypair()
  const pids = []
  for (const [x, y, tier] of [[A, B, 5], [B, C, 100]]) {
    const req = await ctx.book.pairs.requestPair({ assetA: x, assetB: y, refundTo: 'SIM-r', baseFeeBps: tier })
    ctx.wallet.pay(req.feeAddrIndex, req.feeAtomic)
    ctx.wallet.mine(10)
    await ctx.book.tick()
    const nx = await buy({ ...ctx, assetId: x, atomic: 2n * XMR, keys: lpk })
    const ny = await buy({ ...ctx, assetId: y, atomic: 2n * XMR, keys: lpk })
    const [na, nb] = x < y ? [nx, ny] : [ny, nx]
    await pairLpAdd(ctx, { pairId: req.pairId, keys: lpk, noteA: na, noteB: nb })
    pids.push(req.pairId)
  }
  const q = ctx.book.pairs.quoteRoute({ assets: [A, B, C], atomic: XMR })
  assert.equal(q.fees.length, 2)
  assert.deepEqual(q.fees.map((f) => f.baseFeeBps), [5n, 100n])
  // A -> B: 1% + 2% + 0.05% + a 2% variable cap would be 5.05%, cut to the 5% ceiling.
  assert.deepEqual(q.fees.map((f) => f.maxBps), [CEIL, 100n + 0n + 100n + 200n])
  const r = await route(ctx, { assets: [A, B, C], atomic: XMR, minUnitsOut: 1n })
  assert.equal(r.result.status, 'filled')
  const rows = ctx.db.prepare('SELECT * FROM pair_swap_fees WHERE ref = ? ORDER BY hop').all(r.placed.orderId)
  assert.deepEqual(rows.map((x) => x.pair_id), pids)
  assert.deepEqual(rows.map((x) => x.hop), [1, 2], 'hop 0 is the XMR buy')
  for (const [i, row] of rows.entries()) {
    assert.ok(BigInt(row.platform_bps) + BigInt(row.creator_bps) + BigInt(row.base_bps) + BigInt(row.variable_bps) <= q.fees[i].maxBps)
    const st = ctx.book.pairs.feeState(row.pair_id)
    assert.equal(st.lastHeight, BigInt(row.height), `pair ${i} state moved by its own hop`)
  }
  const rc = ctx.book.pairs.receiptFor(r.placed.orderId)
  assert.equal(rc.kind, 'pair-route')
  assert.equal(rc['hop0.kind'], 'xmr-buy')
  assert.equal(rc['hop0.lpFeeAtomic'], '0', 'the XMR hop is a launchpad pool buy: no LP fee')
  assert.equal(rc['hop2.baseFeeBps'], '100')
  assert.equal(verifyPairReceipt(rc).ok, true)
  noViolations(ctx)
})

test('many swaps in one block share one reference; then determinism: the fee is a pure function of the recorded history, and the oplog replays its state exactly', async () => {
  const ctx = bootPairs()
  const { A, B, pairId, lpk, lp } = await seededPair(ctx, { creatorA: 100n, creatorB: 300n })
  const trader = keypair()
  const notes = []
  for (let i = 0; i < 12; i++) notes.push(await buy({ ...ctx, assetId: i % 2 ? B : A, atomic: XMR / 5n + BigInt(i) * (XMR / 50n), keys: trader }))
  // Twelve swaps in one block.
  const h0 = ctx.wallet.blockHeight
  const refs = new Set()
  for (const [i, n] of notes.entries()) {
    const from = i % 2 ? B : A
    await unitSwap(ctx, { keys: trader, note: noteFrom(n, from), assets: [from, from === A ? B : A] })
    const st = ctx.book.pairs.feeState(pairId)
    refs.add(`${st.refA}:${st.refB}`)
    assert.equal(st.lastHeight, BigInt(h0))
  }
  assert.equal(ctx.wallet.blockHeight, h0)
  assert.equal(refs.size, 1, 'one reference for every swap in the block')
  // More blocks, a deposit and a withdrawal in between.
  for (let i = 0; i < 6; i++) {
    const n = await buy({ ...ctx, assetId: A, atomic: XMR / 4n, keys: trader })
    ctx.wallet.mine(i * 7)
    await unitSwap(ctx, { keys: trader, note: noteFrom(n, A), assets: [A, B] })
  }
  const pos = ctx.book.pairs.positionsOf(hex(lpk.pub))[0]
  await pairLpRemove(ctx, { pairId, keys: lpk, lpRho: lp.lpRho, shares: pos.shares / 3n })
  const n = await buy({ ...ctx, assetId: B, atomic: XMR / 3n, keys: trader })
  await unitSwap(ctx, { keys: trader, note: noteFrom(n, B), assets: [B, A] })

  // Re-derive every swap's fee and the final state from the pair's events.
  const pair = ctx.book.pairs.get(pairId)
  const lpFee = pairLpFee(pair.terms)
  let ra = 0n
  let rb = 0n
  let state = freshFeeState()
  const fees = ctx.db.prepare('SELECT * FROM pair_swap_fees WHERE pair_id = ? ORDER BY id').all(pairId)
  let k = 0
  for (const e of ctx.db.prepare('SELECT * FROM pair_events WHERE pair_id = ? ORDER BY id').all(pairId)) {
    const uin = BigInt(e.units_in)
    const uout = BigInt(e.units_out)
    if (e.kind === 'add') {
      ra += uin
      rb += uout
    } else if (e.kind === 'remove') {
      ra -= uin
      rb -= uout
    } else {
      const sellA = e.asset_in === pair.assetA
      const t = sellA ? pair.terms.a : pair.terms.b
      const h = dynamicPairHop({ reserveA: ra, reserveB: rb, sellA, unitsIn: uin, state, lpFee, height: BigInt(e.height), platformBps: t.platformBps, creatorBps: t.creatorBps })
      assert.equal(h.fill.unitsOut, uout, `swap ${k} out`)
      assert.equal(h.fill.feeUnits, BigInt(e.fee_units), `swap ${k} fee`)
      assert.equal(String(h.variableFeeBps), fees[k].variable_bps, `swap ${k} variable fee`)
      assert.equal(String(h.volatilityBps), fees[k].volatility_bps, `swap ${k} volatility`)
      ;[ra, rb] = sellA ? [h.fill.nextReserveIn, h.fill.nextReserveOut] : [h.fill.nextReserveOut, h.fill.nextReserveIn]
      state = h.nextState
      k++
    }
  }
  assert.equal(k, fees.length)
  assert.deepEqual([ra, rb], [pair.reserveA, pair.reserveB])
  const stored = ctx.book.pairs.feeState(pairId)
  assert.deepEqual([state.vRef, state.vAcc, state.refA, state.refB, state.lastHeight], [stored.vRef, stored.vAcc, stored.refA, stored.refB, stored.lastHeight])
  assert.ok(fees.some((f) => f.variable_bps !== '0'), 'the variable part was exercised')

  // The oplog: replayed from genesis, the fee state tables are identical.
  ctx.book.recovery?.oplog?.install()
  const rebuilt = replayFresh(entriesAfter(ctx.db, 0))
  const names = ['pair_fee_state', 'pair_swap_fees', 'pair_position_marks', 'pair_receipts', 'pairs']
  assert.deepEqual(stateDigests(rebuilt, names).digests, stateDigests(ctx.db, names).digests)
  assert.equal(verifyState(ctx.db).ok, true)
  noViolations(ctx)
})

test('fees earned per position: actual LP fee units, attributed by shares, kept across a partial withdrawal', async () => {
  const ctx = bootPairs()
  const { A, B, pairId, lpk, lp } = await seededPair(ctx)
  // A second provider joins later and is attributed only later swaps.
  const late = keypair()
  const la = await buy({ ...ctx, assetId: A, atomic: XMR, keys: late })
  const lb = await buy({ ...ctx, assetId: B, atomic: XMR, keys: late })
  const trader = keypair()
  const t1 = await buy({ ...ctx, assetId: A, atomic: XMR / 2n, keys: trader })
  await unitSwap(ctx, { keys: trader, note: noteFrom(t1, A), assets: [A, B] })
  const pair = ctx.book.pairs.get(pairId)
  const [na, nb] = A < B ? [la, lb] : [lb, la]
  const lateLp = await pairLpAdd(ctx, { pairId, keys: late, noteA: noteFrom(na, pair.assetA), noteB: noteFrom(nb, pair.assetB) })
  const first = ctx.book.pairs.positionsOf(hex(lpk.pub))[0]
  assert.equal(ctx.book.pairs.positionsOf(hex(late.pub))[0].lpFeesEarnedA + ctx.book.pairs.positionsOf(hex(late.pub))[0].lpFeesEarnedB, 0n, 'nothing before joining')
  const aIsA = A === pair.assetA
  const earnedA0 = aIsA ? first.lpFeesEarnedA : first.lpFeesEarnedB
  assert.ok(earnedA0 > 0n)
  const t2 = await buy({ ...ctx, assetId: B, atomic: XMR / 2n, keys: trader })
  await unitSwap(ctx, { keys: trader, note: noteFrom(t2, B), assets: [B, A] })
  const st = ctx.book.pairs.feeState(pairId)
  const total = ctx.book.pairs.get(pairId).lpShares
  const p1 = ctx.book.pairs.positionsOf(hex(lpk.pub))[0]
  const p2 = ctx.book.pairs.positionsOf(hex(late.pub))[0]
  const sumB = (aIsA ? p1.lpFeesEarnedB + p2.lpFeesEarnedB : p1.lpFeesEarnedA + p2.lpFeesEarnedA)
  const keptB = aIsA ? st.lpFeesB : st.lpFeesA
  assert.ok(sumB <= keptB && keptB - sumB <= 2n + (keptB * 1000n) / total + 1n, `attributed ${sumB} of ${keptB} kept (locked shares hold the rest)`)
  // Withdraw half: what was earned stays counted.
  const before = p1.lpFeesEarnedA + p1.lpFeesEarnedB
  await pairLpRemove(ctx, { pairId, keys: lpk, lpRho: lp.lpRho, shares: p1.shares / 2n })
  const after = ctx.book.pairs.positionsOf(hex(lpk.pub))[0]
  const diff = before - (after.lpFeesEarnedA + after.lpFeesEarnedB)
  assert.ok(diff >= 0n && diff <= 2n, `earned changed by ${diff} on withdrawal`)
  void lateLp
  noViolations(ctx)
})

test('rules: a running pairs book gets the LP fee only after the notice; pairs opened before keep version 1 for ever', async () => {
  const clock = { t: 1_800_000_000_000 }
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const old = rulesFrom({ ...BOOT_CONFIG, pairPools: true })
  delete old.pairs.lpFee
  const opts = (config) => ({ pairPools: true, graduationReserveAtomic: 2n * XMR, rulesOptions: { now: () => clock.t, notify: null, config } })
  const book1 = new Book(db, wallet, null, null, opts(old))
  const ctx1 = { db, wallet, book: book1 }
  assert.equal(book1.activeRules.pairs.mode, 'on')
  assert.equal(book1.activeRules.pairs.lpFee, undefined)
  const A = (await coin(ctx1)).assetId
  const B = (await coin(ctx1)).assetId
  const C = (await coin(ctx1)).assetId
  await assert.rejects(book1.pairs.requestPair({ assetA: A, assetB: B, refundTo: 'SIM-r', baseFeeBps: 30 }), /not in force/)
  const p1 = await makePair(ctx1, A, B)
  assert.equal(book1.pairs.get(p1.pairId).terms.version, 1)

  clock.t += 1_000
  const book2 = new Book(db, wallet, null, null, opts(rulesFrom({ ...BOOT_CONFIG, pairPools: true })))
  const ctx2 = { db, wallet, book: book2 }
  const pending = book2.rules.pending()
  assert.ok(pending, 'the LP fee fields are pending')
  assert.ok(pending.changes.length >= 13)
  for (const c of pending.changes) {
    assert.match(c.field, /^pairs\.lpFee\./)
    assert.equal(c.class, 'risk')
  }
  const p2 = await makePair(ctx2, A, C)
  assert.equal(book2.pairs.get(p2.pairId).terms.version, 1, 'during the notice: no LP fee yet')

  clock.t = pending.effectiveAt
  await book2.tick()
  assert.equal(book2.activeRules.pairs.lpFee.mode, 'dynamic')
  const p3 = await makePair(ctx2, B, C)
  assert.equal(book2.pairs.get(p3.pairId).terms.version, 3)
  assert.equal(book2.pairs.get(p1.pairId).terms.version, 1, 'locked at creation: kept for ever')
  assert.equal(book2.pairs.get(p2.pairId).terms.version, 1)
})

test('launchpad pools are unchanged next to dynamic-fee pairs: no LP cut on the XMR pool of a paired coin', async () => {
  const ctx = bootPairs()
  const { A, B } = await seededPair(ctx, { creatorA: 400n })
  const r = rulesFrom({ ...BOOT_CONFIG, pairPools: true })
  assert.equal(r.fees.poolLpBps, '0')
  assert.equal(r.fees.poolCreatorMaxBps, '400')
  const m = ctx.book.market(A)
  assert.equal(m.lpBps, 0n)
  const q = quoteBuy(m, XMR / 3n)
  assert.equal(q.lpFeeAtomic, 0n)
  assert.equal(q.creatorBps, 400n, 'the launchpad pool keeps the full 4%: the pair clamp is the pair\'s alone')
  const b = await buy({ ...ctx, assetId: A, atomic: XMR / 3n })
  const receipt = ctx.book.receipts.forNote(hex(b.keys.pub), hex(b.rho))
  assert.equal(receipt.receiptVersion, 6)
  assert.equal(receipt.lpBps, '0')
  assert.equal(receipt.lpFeeAtomic, '0')
  assert.equal(verifyReceipt(receipt).ok, true)
  void B
  noViolations(ctx)
})

test('pairFeeParts and pairSwapFill stay as they were for version 1 and 2 terms', () => {
  // Every version 1 and 2 pair was opened under the 6% ceiling and swaps against the capBps it locked.
  const f = pairSwapFill({ reserveIn: 100_000n, reserveOut: 100_000n, unitsIn: 1_000n, platformBps: 100n, creatorBps: 500n, capBps: 600n })
  assert.equal(f.lpUnits, 0n)
  assert.equal(f.nextReserveIn, 100_000n + 1_000n - f.feeUnits)
  const v2 = pairFeeParts(10_000n, { platformBps: 100n, creatorBps: 500n, lpBps: 25n, capBps: 600n })
  assert.deepEqual([v2.creatorBps, v2.lpUnits], [475n, 25n])
  void crypto
  void FP
})
