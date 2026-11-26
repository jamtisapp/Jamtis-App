// The fee breakdown panel's pure part (web/js/fee-panel.js): locked fee terms
// in, lines and totals out, for every variant a page can show. Inputs are
// built with the book's own fee functions and passed through JSON like the
// API, so a change in a served shape shows up here.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { marketCeilingBps, marketFees } from '../server/curve.js'
import { currentLpFee, pairLpBps, pairLpFee, pairTerms, termsHash } from '../server/pairs.js'
import { PAIR_LP_FEE } from '../server/config.js'
import { CEILING_BPS, collectionFeeBreakdown, marketFeeBreakdown, pairFeeBreakdown, pctText, summaryText, xmrText } from '../web/js/fee-panel.js'

const json = (v) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? String(x) : x)))
const KEY = 'ab'.repeat(32)

function market({ total = 300, platform = 100, splits = { creator: 5_000, rewards: 5_000 }, lpBps, graduated = false, venueMode = 'curve', key = KEY, assetId = '11'.repeat(32), symbol = 'AAA' } = {}) {
  const m = {
    assetId,
    symbol,
    platformBps: BigInt(platform),
    ...(lpBps !== undefined ? { lpBps: BigInt(lpBps) } : {}),
    feeSchedule: { totalBuyBps: total, platformBps: platform, splits },
    identity: key ? { creator: { pubkey: key } } : {},
    graduated,
    venueMode,
    metadataHash: 'cd'.repeat(32),
  }
  // The book discloses each market's own ceiling: 5%, or 6% for one launched under the old ceiling.
  return json({ ...m, fees: { ...marketFees(m), maxTotalBps: marketCeilingBps(m), poolOnly: venueMode === 'pool' } })
}

const line = (s, id) => s.lines.find((l) => l.id === id)
const counted = (s) => s.lines.filter((l) => l.inTotal).reduce((t, l) => t + l.bps, 0n)

function invariants(model) {
  for (const s of model.sections) {
    assert.equal(s.totalBps, counted(s), `${s.title}: total is the sum of its counted lines`)
    if (s.ceilingBps === null) continue
    assert.ok(s.totalBps <= s.ceilingBps, `${s.title}: ${s.totalBps} within ${s.ceilingBps}`)
    assert.ok(s.maxTotalBps <= s.ceilingBps, `${s.title}: most ${s.maxTotalBps} within ${s.ceilingBps}`)
    assert.equal(s.overCeiling, false)
    assert.equal(s.bar.reduce((t, p) => t + p.bps, 0n), s.totalBps, 'the bar shows exactly the total')
    // Sub-lines (the creator split, LP base/variable) add up to their parent.
    const subs = s.lines.filter((l) => l.sub)
    if (subs.some((l) => l.id === 'to-creator')) assert.equal(line(s, 'to-creator').bps + line(s, 'to-holders').bps, line(s, 'creator').bps)
    if (line(s, 'lp-base')) assert.equal(line(s, 'lp-base').bps + line(s, 'lp-variable').bps, line(s, 'lp').bps)
  }
  assert.ok(model.locked?.text)
  assert.match(model.network, /network fee/)
}

test('FP1 percent and XMR text', () => {
  assert.equal(pctText(100n), '1%')
  assert.equal(pctText('25'), '0.25%')
  assert.equal(pctText(475), '4.75%')
  assert.equal(pctText(230n), '2.3%')
  assert.equal(pctText(0n), '0%')
  assert.equal(xmrText(1_500_000_000n), '0.0015')
  assert.equal(xmrText(2_000_000_000_000n), '2')
})

test('FP2 a curve project (new terms): platform, creator part split creator / holder rewards, no LP share, one section', () => {
  const m = market({ total: 300 })
  const model = marketFeeBreakdown(m, { creatorEarnedAtomic: '123000000000' })
  invariants(model)
  assert.equal(model.sections.length, 1)
  const s = model.sections[0]
  assert.equal(s.totalBps, 300n)
  assert.equal(line(s, 'platform').bps, 100n)
  assert.equal(line(s, 'creator').bps, 200n)
  assert.equal(line(s, 'to-creator').bps, 100n)
  assert.equal(line(s, 'to-holders').bps, 100n)
  assert.equal(line(s, 'lp').bps, 0n)
  assert.match(line(s, 'lp').who, /no fee share/i)
  assert.match(s.sub, /curve now/)
  assert.equal(model.locked.hash, 'cd'.repeat(32))
  assert.deepEqual(model.earned.map((e) => e.value), ['0.123 XMR'])
  assert.match(model.earned[0].note, /past/i)
  assert.equal(summaryText(model), '3% in all \u00b7 ceiling 5%')
})

test('FP3 graduated and pool-launch projects say so; the pool tab shows the pool venue only', () => {
  const g = marketFeeBreakdown(market({ graduated: true }))
  assert.match(g.sections[0].sub, /pool now/)
  const p = marketFeeBreakdown(market({ venueMode: 'pool', graduated: true }))
  assert.equal(p.sections.length, 1)
  assert.equal(p.sections[0].id, 'pool')
  const tab = marketFeeBreakdown(market(), { context: 'pool' })
  assert.equal(tab.title, 'Fees in this pool')
  assert.equal(tab.sections.length, 1)
  assert.match(tab.sections[0].sub, /Once this coin moves/)
  invariants(tab)
})

test('FP4 standard launch (no split) is all to the creator; no creator key means platform only', () => {
  const std = marketFeeBreakdown(market({ total: 200, splits: {} }))
  invariants(std)
  assert.equal(line(std.sections[0], 'creator').bps, 100n)
  assert.equal(line(std.sections[0], 'to-holders'), undefined)
  const none = marketFeeBreakdown(market({ key: null }), { creatorEarnedAtomic: '0' })
  invariants(none)
  assert.equal(none.sections[0].totalBps, 100n)
  assert.match(line(none.sections[0], 'creator').who, /None/)
  assert.equal(none.earned.length, 0, 'no creator, no earnings line')
})

test('FP5 legacy market with a locked LP cut: curve and pool sections, the cut kept in the pool, the 6% creator part clamped in the pool', () => {
  const m = market({ total: 600, lpBps: 25, splits: { creator: 10_000 } })
  const model = marketFeeBreakdown(m)
  invariants(model)
  assert.deepEqual(model.sections.map((s) => s.id), ['curve', 'pool'])
  const [curve, pool] = model.sections
  assert.equal(curve.totalBps, 600n)
  assert.equal(line(curve, 'lp'), undefined, 'curve trades never pay the cut')
  assert.equal(line(pool, 'lp').bps, 25n)
  assert.match(line(pool, 'lp').who, /locked/)
  assert.equal(line(pool, 'creator').bps, 475n)
  assert.match(line(pool, 'creator').note, /chose 5%.*4\.75%.*6%/)
  assert.equal(pool.totalBps, 600n)
  // A legacy cut with room to spare: no clamp note.
  const small = marketFeeBreakdown(market({ total: 300, lpBps: 25 }))
  invariants(small)
  assert.equal(line(small.sections[1], 'creator').note, '')
  assert.equal(small.sections[1].totalBps, 325n)
})

const LP_FEE = { ...PAIR_LP_FEE, baseFeeBps: 30n, maxVolatilityBps: 5000n }

function pair({ creatorA = 300, creatorB = 100, base = 30n, kind = 'dynamic', hot = false } = {}) {
  const a = market({ total: creatorA + 100, assetId: 'aa'.repeat(32), symbol: 'AAA' })
  const b = market({ total: creatorB + 100, assetId: 'bb'.repeat(32), symbol: 'BBB' })
  // pairTerms reads the market objects; bring the BigInts back.
  const back = (m) => ({ ...m, platformBps: BigInt(m.platformBps) })
  const lpFee = kind === 'dynamic' ? { ...LP_FEE, baseFeeBps: base } : null
  const terms = pairTerms(back(a), back(b), kind === 'fixed' ? 25n : 0n, lpFee)
  const R = 1_000_000n
  const state = hot ? { vRef: 5000n, vAcc: 5000n, refA: R, refB: R, lastHeight: 100n } : { vRef: 0n, vAcc: 0n, refA: 0n, refB: 0n, lastHeight: -1n }
  const parsed = pairLpFee(terms)
  const dir = (t) => {
    if (!parsed) {
      const lp = pairLpBps(terms)
      const P = BigInt(t.platformBps)
      let C = BigInt(t.creatorBps)
      const cap = BigInt(terms.capBps)
      if (P + lp + C > cap) C = cap - P - lp
      return { platformBps: P, creatorBps: C, baseFeeBps: lp, variableFeeBps: 0n, lpFeeBps: lp, totalBps: P + C + lp, maxLpFeeBps: lp, maxTotalBps: P + C + lp }
    }
    return currentLpFee({ reserveA: R, reserveB: R, state, lpFee: parsed, height: 100n, platformBps: t.platformBps, creatorBps: t.creatorBps, capBps: BigInt(terms.capBps) })
  }
  return json({
    pairId: 'ee'.repeat(32),
    symbolA: 'AAA',
    symbolB: 'BBB',
    terms,
    lpBps: pairLpBps(terms),
    termsHash: termsHash(terms),
    fees: { kind: parsed ? 'dynamic' : pairLpBps(terms) > 0n ? 'fixed' : 'none', sellA: dir(terms.a), sellB: dir(terms.b), lpFeeUnitsKept: { a: 1234n, b: 0n } },
  })
}

test('FP6 dynamic pair, quiet: base + variable now (0) with the most it can reach, per coin sold', () => {
  const model = pairFeeBreakdown(pair())
  invariants(model)
  assert.equal(model.sections.length, 2)
  const [sa, sb] = model.sections
  assert.equal(line(sa, 'lp-base').bps, 30n)
  assert.equal(line(sa, 'lp-variable').bps, 0n)
  // Under the 5% ceiling: AAA's 3% creator part leaves 0.7% of room for the variable part; BBB's 1% leaves the full 2% cap.
  assert.equal(line(sa, 'lp-variable').maxBps, 70n)
  assert.equal(line(sa, 'lp').maxBps, 100n)
  assert.equal(line(sb, 'lp-variable').maxBps, 200n)
  assert.equal(line(sb, 'lp').maxBps, 230n)
  assert.equal(sa.totalBps, 100n + 300n + 30n)
  assert.equal(sa.maxTotalBps, 500n, 'the variable part gives way to the ceiling')
  assert.equal(sb.totalBps, 100n + 100n + 30n)
  assert.equal(sb.maxTotalBps, 100n + 100n + 230n)
  assert.match(line(sa, 'lp-variable').who, /Can reach 0\.7%/)
  assert.equal(summaryText(model), '2.3% to 4.3% in all now, at most 5% \u00b7 ceiling 5%')
  assert.equal(model.locked.hash.length, 64)
  assert.match(model.locked.text, /base of 0\.3%.*at most 2%/)
  assert.deepEqual(model.earned.map((e) => e.label), ['LP fees kept in this pool so far'])
})

test('FP7 dynamic pair at its cap: variable at its most, said in words, total at most the ceiling', () => {
  const model = pairFeeBreakdown(pair({ creatorA: 100, creatorB: 100, hot: true }))
  invariants(model)
  const s = model.sections[0]
  assert.equal(line(s, 'lp-variable').bps, 200n)
  assert.equal(line(s, 'lp-variable').atMost, true)
  assert.match(line(s, 'lp-variable').who, /At its most right now/)
  assert.equal(s.totalBps, 100n + 100n + 230n)
  assert.equal(s.maxTotalBps, s.totalBps)
})

test('FP8 a creator part that fills the ceiling: clamped once at pair creation, no room for a variable part even when hot', () => {
  // AAA launched under the old 6% ceiling with a 5% creator part; a pair opened now locks 5%.
  const model = pairFeeBreakdown(pair({ creatorA: 500, base: 100n, hot: true }))
  invariants(model)
  const s = model.sections[0]
  assert.equal(line(s, 'creator').bps, 300n)
  assert.match(line(s, 'creator').note, /own creator\u2019s share is 5%; in this pool it is 3%/)
  assert.equal(line(s, 'lp-variable').bps, 0n)
  assert.equal(line(s, 'lp-variable').maxBps, 0n)
  assert.match(line(s, 'lp-variable').who, /None: .*fill the 5% ceiling/)
  assert.equal(s.totalBps, 500n)
  assert.equal(s.maxTotalBps, 500n)
})

test('FP9 older pairs: a fixed 0.25% cut (version 2) and no LP fee (version 1); a position adds its own LP fees so far', () => {
  const fixed = pairFeeBreakdown(pair({ kind: 'fixed' }), { mine: { feesEarnedA: '7', feesEarnedB: '3' } })
  invariants(fixed)
  assert.equal(line(fixed.sections[0], 'lp').bps, 25n)
  assert.equal(line(fixed.sections[0], 'lp-variable'), undefined)
  assert.deepEqual(fixed.earned.map((e) => e.value), ['1,234 AAA + 0 BBB', '7 AAA + 3 BBB'])
  const none = pairFeeBreakdown(pair({ kind: 'none' }))
  invariants(none)
  assert.equal(line(none.sections[0], 'lp').bps, 0n)
  assert.match(line(none.sections[0], 'lp').who, /nothing stays/)
  assert.equal(none.earned.length, 0, 'no LP fee, no kept line')
})

test('FP10 Liquid NFT collection: resale platform + royalty + collector rewards under the ceiling; the mint split has no ceiling bar', () => {
  const c = json({
    termsHash: 'ef'.repeat(32),
    fees: {
      mint: { priceAtomic: 1_500_000_000n, platformBps: 100n, backingBps: 5000n, creatorBps: 4900n, platformAtomic: 15_000_000n, backingAtomic: 750_000_000n, creatorAtomic: 735_000_000n },
      resale: { platformBps: 100n, creatorRoyaltyBps: 100n, collectorRewardsBps: 300n, totalBps: 500n, ceilingBps: 500n },
    },
  })
  const model = collectionFeeBreakdown(c)
  invariants(model)
  const [resale, mint] = model.sections
  assert.equal(resale.totalBps, 500n)
  assert.equal(line(resale, 'collector').bps, 300n)
  assert.equal(line(resale, 'royalty').bps, 100n)
  assert.equal(mint.ceilingBps, null)
  assert.deepEqual(mint.bar, [])
  assert.equal(mint.totalBps, 10_000n, 'the mint split is the whole price')
  assert.match(line(mint, 'backing').who, /0\.00075 XMR/)
  assert.equal(model.locked.hash, 'ef'.repeat(32))
  assert.equal(summaryText(model), '5% in all \u00b7 ceiling 5%')
})

test('FP11 terms above the ceiling are never hidden or trimmed: the true total is kept and flagged', () => {
  const bad = json({ fees: { resale: { platformBps: 100n, creatorRoyaltyBps: 500n, collectorRewardsBps: 500n, ceilingBps: 600n }, mint: {} } })
  const s = collectionFeeBreakdown(bad).sections[0]
  assert.equal(s.totalBps, 1100n)
  assert.equal(s.overCeiling, true)
  assert.equal(CEILING_BPS, 500n)
})

test('FP12 wording: the panel, its CSS and the pages it is on never forecast or use money-raising words', () => {
  const FORBIDDEN = /\b(rais(e|es|ed|ing)|dividends?|yields?|returns|invest\w*|profit\w*|APR|APY|projected|projection|forecasts?)\b/i
  const files = ['web/js/fee-panel.js', 'web/fee-panel.css', 'web/js/fees.js', 'web/js/pool.js', 'web/js/pairs.js', 'web/pairs.html', 'web/js/collection.js']
  for (const f of files) {
    // The panel's own header says it is not a forecast; that sentence is the one allowed use.
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').replace('Nothing here is a forecast.', '')
    const m = FORBIDDEN.exec(src)
    assert.equal(m, null, `${f} uses "${m?.[0]}" near: ${src.slice(Math.max(0, (m?.index ?? 0) - 60), (m?.index ?? 0) + 60)}`)
  }
  // Every string a model can carry, for every variant above.
  const models = [
    marketFeeBreakdown(market(), { creatorEarnedAtomic: '1' }),
    marketFeeBreakdown(market({ total: 600, lpBps: 25 })),
    pairFeeBreakdown(pair({ hot: true }), { mine: { feesEarnedA: '1', feesEarnedB: '1' } }),
    pairFeeBreakdown(pair({ kind: 'none' })),
  ]
  for (const model of models) assert.equal(FORBIDDEN.exec(JSON.stringify(model, (_k, x) => (typeof x === 'bigint' ? String(x) : x))), null)
})
