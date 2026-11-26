// V-LPF — attacks on the dynamic LP fee of liquidity pools (coin-coin pairs,
// terms version 3; server/lpfee.js, docs/liquidity-pool-fees.md).
//
// V-LPF1 same-block wash. Back-and-forth swaps inside one block cannot pump
//        the volatility: it measures distance from the block's reference
//        price, not the sum of moves. Every leg still pays the platform fee.
// V-LPF2 pump then provide. An attacker pumps v with swaps across blocks,
//        adds liquidity, waits for an outside trade to pay the raised fee,
//        withdraws. The extra LP fee it can collect is bounded by its share
//        of OTHER traders' variable fee; the pump costs it at least the
//        platform fee on every leg. Measured in XMR at pool prices.
// V-LPF3 sole provider, no outside volume. LP fees only move units between
//        the attacker's own pockets; the platform and creator parts leave,
//        so the attacker strictly loses.
// V-LPF4 front-running a quote. A victim quoted at a calm fee; the attacker
//        swings the pair in the same block first. The victim's fill is
//        refused by its own minUnitsOut, never filled below it, and the fee
//        never passes the quote's stated maximum.
// V-LPF5 recovery. After dynamic-fee swaps a recovery manifest still never
//        pays more than any coin's reserve (rule 2), and the invariants hold.
// V-LPF6 wording. What the pair API serves, the rule labels, the doc and the
//        fee maths use none of the forbidden words.

import test from 'node:test'
import assert from 'node:assert/strict'
import { buy, keypair } from './helpers.mjs'
import { XMR, bootPairs, coin, makePair, pairLpAdd, pairLpRemove, unitSwap, hex } from './pair-helpers.mjs'
import { readFileSync } from 'node:fs'
import { buildManifest } from '../../server/guardians.js'
import { createServer } from '../../server/index.js'
import { describeField } from '../../server/rules.js'
import { checkInvariants, summarize } from '../../audit/invariants.mjs'

const noViolations = (ctx) => {
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
}
const noteFrom = (b, assetId) => ({ assetId, keys: b.keys, rho: b.rho, units: b.units })
/** XMR value of units at a coin's own XMR pool spot price. */
const xmrValue = (ctx, assetId, units) => {
  const m = ctx.book.market(assetId)
  return (units * m.reserveAtomic) / m.poolUnits
}

async function pairWithTeamLiquidity(ctx, { creatorA = 0n, atomic = 2n * XMR } = {}) {
  const A = (await coin(ctx, { creatorBps: creatorA })).assetId
  const B = (await coin(ctx)).assetId
  const p = await makePair(ctx, A, B)
  const team = keypair()
  const nA = await buy({ ...ctx, assetId: A, atomic, keys: team })
  const nB = await buy({ ...ctx, assetId: B, atomic, keys: team })
  const [na, nb] = A < B ? [nA, nB] : [nB, nA]
  await pairLpAdd(ctx, { pairId: p.pairId, keys: team, noteA: na, noteB: nb })
  return { A, B, pairId: p.pairId }
}

test('V-LPF1: back-and-forth swaps in one block do not pump the volatility, and every leg pays the platform fee', async () => {
  const ctx = bootPairs()
  const { A, B, pairId } = await pairWithTeamLiquidity(ctx)
  const atk = keypair()
  const seed = await buy({ ...ctx, assetId: A, atomic: XMR / 2n, keys: atk })
  // One leg alone: the volatility a single move leaves.
  let note = noteFrom(seed, A)
  const h = ctx.wallet.blockHeight
  const first = await unitSwap(ctx, { keys: atk, note, assets: [A, B] })
  const vOne = ctx.book.pairs.feeState(pairId).vAcc
  note = first.note
  let platformUnits = first.steps[0].platformFeeUnits
  for (let i = 0; i < 20; i++) {
    const from = note.assetId
    const s = await unitSwap(ctx, { keys: atk, note, assets: [from, from === A ? B : A] })
    platformUnits += s.steps[0].platformFeeUnits
    assert.ok(s.steps[0].platformFeeUnits > 0n, 'every leg pays the platform')
    note = s.note
  }
  assert.equal(ctx.wallet.blockHeight, h, 'all in one block')
  const vAfter = ctx.book.pairs.feeState(pairId).vAcc
  assert.ok(vAfter <= vOne, `21 legs left v at ${vAfter}, one leg at ${vOne}`)
  assert.ok(note.units < seed.units, 'the wash cost units')
  noViolations(ctx)
})

test('V-LPF2: pumping volatility across blocks, then providing liquidity, costs more than the extra LP fee it collects', async (t) => {
  const ctx = bootPairs()
  const { A, B, pairId } = await pairWithTeamLiquidity(ctx)
  const atk = keypair()
  // Pump: alternating legs, each in a new block, each moving the price ~10%.
  let note = noteFrom(await buy({ ...ctx, assetId: A, atomic: XMR / 3n, keys: atk }), A)
  let costXmr = 0n
  for (let i = 0; i < 6; i++) {
    ctx.wallet.mine(1)
    const from = note.assetId
    const s = await unitSwap(ctx, { keys: atk, note, assets: [from, from === A ? B : A] })
    const st = s.steps[0]
    // What left the attacker for good on this leg: platform + creator units
    // (sold for XMR to fee ledgers) and the LP fee (it is not yet a provider).
    costXmr += xmrValue(ctx, from, st.feeUnits + st.lpUnits)
    note = s.note
  }
  const pumped = ctx.book.pairs.feeState(pairId)
  assert.ok(pumped.vAcc > 500n, `pumped to ${pumped.vAcc}`)
  // Provide liquidity alongside the team: about half the pool.
  const pa = await buy({ ...ctx, assetId: A, atomic: 2n * XMR, keys: atk })
  const pb = await buy({ ...ctx, assetId: B, atomic: 2n * XMR, keys: atk })
  const pair = ctx.book.pairs.get(pairId)
  const [na, nb] = A < B ? [pa, pb] : [pb, pa]
  const lp = await pairLpAdd(ctx, { pairId, keys: atk, noteA: na, noteB: nb })
  // An outside trader pays the raised fee.
  const victim = keypair()
  const vb = await buy({ ...ctx, assetId: A, atomic: XMR / 2n, keys: victim })
  const vs = await unitSwap(ctx, { keys: victim, note: noteFrom(vb, A), assets: [A, B] })
  assert.ok(vs.steps[0].variableFeeBps > 0n, 'the victim paid a variable fee')
  const pos = ctx.book.pairs.positionsOf(hex(atk.pub)).find((p) => p.pairId === pairId)
  const aIsA = A === pair.assetA
  const earnedA = aIsA ? pos.lpFeesEarnedA : pos.lpFeesEarnedB
  const earnedB = aIsA ? pos.lpFeesEarnedB : pos.lpFeesEarnedA
  // Upper bound on the gain: the attacker's whole LP fee share of the
  // victim's trade, base part included (only the variable part is extra).
  const gainXmr = xmrValue(ctx, A, earnedA) + xmrValue(ctx, B, earnedB)
  const variableShare = (gainXmr * vs.steps[0].variableFeeBps) / vs.steps[0].lpBps
  assert.ok(gainXmr > 0n)
  t.diagnostic(`pump v=${pumped.vAcc} cost=${costXmr} atomic; attacker LP share of the victim's fee=${gainXmr}, of which variable=${variableShare}; victim fee ${vs.steps[0].lpBps} bps LP (${vs.steps[0].variableFeeBps} variable)`)
  assert.ok(variableShare < costXmr, `extra fee collected ${variableShare} >= pump cost ${costXmr}`)
  assert.ok(gainXmr < costXmr, `even the whole LP share ${gainXmr} >= pump cost ${costXmr}`)
  await pairLpRemove(ctx, { pairId, keys: atk, lpRho: lp.lpRho, shares: lp.shares })
  noViolations(ctx)
})

test('V-LPF3: a sole provider wash-trading its own pair across blocks loses at least the platform and creator units', async () => {
  const ctx = bootPairs()
  const A = (await coin(ctx, { creatorBps: 200n })).assetId
  const B = (await coin(ctx)).assetId
  const p = await makePair(ctx, A, B)
  const atk = keypair()
  const nA = await buy({ ...ctx, assetId: A, atomic: 2n * XMR, keys: atk })
  const nB = await buy({ ...ctx, assetId: B, atomic: 2n * XMR, keys: atk })
  const [na, nb] = A < B ? [nA, nB] : [nB, nA]
  const lp = await pairLpAdd(ctx, { pairId: p.pairId, keys: atk, noteA: na, noteB: nb })
  const t = await buy({ ...ctx, assetId: A, atomic: XMR / 2n, keys: atk })
  const held0 = { [A]: nA.units + t.units, [B]: nB.units }
  const left = { [A]: 0n, [B]: 0n }
  let note = noteFrom(t, A)
  for (let i = 0; i < 8; i++) {
    ctx.wallet.mine(1)
    const from = note.assetId
    const s = await unitSwap(ctx, { keys: atk, note, assets: [from, from === A ? B : A] })
    left[from] += s.steps[0].feeUnits
    assert.ok(s.steps[0].lpUnits > 0n)
    note = s.note
  }
  const out = await pairLpRemove(ctx, { pairId: p.pairId, keys: atk, lpRho: lp.lpRho, shares: lp.shares })
  const pair = ctx.book.pairs.get(p.pairId)
  const back = { [pair.assetA]: out.unitsA, [pair.assetB]: out.unitsB }
  back[note.assetId] += note.units
  for (const id of [A, B]) {
    assert.ok(held0[id] - back[id] >= left[id], `${id === A ? 'A' : 'B'}: lost ${held0[id] - back[id]}, fees that left ${left[id]}`)
  }
  noViolations(ctx)
})

test('V-LPF4: a front-run in the same block cannot fill a victim below its limit or above the quoted maximum fee', async () => {
  const ctx = bootPairs()
  const { A, B } = await pairWithTeamLiquidity(ctx)
  const victim = keypair()
  const vb = await buy({ ...ctx, assetId: A, atomic: XMR / 4n, keys: victim })
  const q = ctx.book.pairs.quoteRoute({ assets: [A, B], units: vb.units })
  const atk = keypair()
  const ab = await buy({ ...ctx, assetId: A, atomic: XMR, keys: atk })
  // The victim's note is final; the attacker's lands in the same block.
  await unitSwap(ctx, { keys: atk, note: noteFrom(ab, A), assets: [A, B] })
  const limit = (q.unitsOut * 995n) / 1000n
  await assert.rejects(unitSwap(ctx, { keys: victim, note: noteFrom(vb, A), assets: [A, B], minUnitsOut: limit }), /below the .* limit/)
  // With a loose limit it fills, and the fee is still within the stated maximum.
  const filled = await unitSwap(ctx, { keys: victim, note: noteFrom(vb, A), assets: [A, B], minUnitsOut: 1n })
  const s = filled.steps[0]
  assert.ok(s.platformBps + s.creatorBps + s.lpBps <= q.fees[0].maxBps)
  assert.ok(s.variableFeeBps >= q.steps[0].variableFeeBps, 'the swing raised the fee')
  noViolations(ctx)
})

test('V-LPF6: wording: nothing the pair API serves, the LP fee rule labels, the doc or the fee maths says yield, APR, APY, returns, invest, dividends or raise', async () => {
  const FORBIDDEN = /\b(rais(e|es|ed|ing)|dividends?|yields?|returns|invest\w*|APR|APY)\b/i
  const ctx = bootPairs()
  const { A, B, pairId } = await pairWithTeamLiquidity(ctx, { creatorA: 200n })
  const trader = keypair()
  const n = await buy({ ...ctx, assetId: A, atomic: XMR / 2n, keys: trader })
  const s = await unitSwap(ctx, { keys: trader, note: noteFrom(n, A), assets: [A, B] })
  const server = createServer({ db: ctx.db, wallet: ctx.wallet, book: ctx.book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const seen = []
  try {
    for (const path of [
      '/api/pairs',
      `/api/pair?pair=${pairId}`,
      `/api/pair/quote?assets=${A},${B}&units=1000`,
      `/api/pair/quote?assets=${A},${B}&atomic=${XMR / 10n}`,
      `/api/pair/positions?owner=${hex(trader.pub)}`,
      `/api/pair/lp/quote?pair=${pairId}&a=1000&b=1000`,
      `/api/pair/receipt?ref=${s.swapId}`,
    ]) {
      const res = await fetch(base + path)
      const text = await res.text()
      assert.equal(res.status, 200, `${path}: ${text}`)
      seen.push(text)
    }
  } finally {
    await new Promise((r) => server.close(r))
  }
  for (const k of Object.keys(ctx.book.activeRules.pairs.lpFee)) seen.push(describeField(`pairs.lpFee.${k}`))
  seen.push(readFileSync(new URL('../../docs/liquidity-pool-fees.md', import.meta.url), 'utf8'))
  seen.push(readFileSync(new URL('../../server/lpfee.js', import.meta.url), 'utf8'))
  for (const f of ['web/js/fee-panel.js', 'web/js/pairs.js', 'web/pairs.html']) seen.push(readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8'))
  for (const text of seen) {
    const m = FORBIDDEN.exec(text)
    assert.equal(m, null, `uses "${m?.[0]}": ${text.slice(Math.max(0, (m?.index ?? 0) - 80), (m?.index ?? 0) + 80)}`)
  }
})

test('V-LPF5: after dynamic-fee swaps a recovery manifest never pays more than a coin reserve (rule 2)', async () => {
  const ctx = bootPairs()
  const { A, B } = await pairWithTeamLiquidity(ctx, { creatorA: 300n })
  const trader = keypair()
  for (let i = 0; i < 5; i++) {
    ctx.wallet.mine(1)
    const from = i % 2 ? B : A
    const n = await buy({ ...ctx, assetId: from, atomic: XMR / 2n, keys: trader })
    await unitSwap(ctx, { keys: trader, note: noteFrom(n, from), assets: [from, from === A ? B : A] })
  }
  const manifest = buildManifest({ network: 'stagenet', operatorPk: ctx.book.receipts.operatorPk, markets: ctx.book.markets(), notes: ctx.book.receipts.outstandingNotes() })
  for (const a of manifest.assets) assert.ok(BigInt(a.distributedAtomic) <= BigInt(a.reserveAtomic), `${a.symbol}: recovery pays more than the reserve`)
  noViolations(ctx)
})
