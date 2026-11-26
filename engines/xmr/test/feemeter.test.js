// The exit fee, learned from reality instead of guessed.
//
// The drill measured a real payout at 0.001812 XMR against a flat 0.0005 XMR
// charge: a standing loss of 0.0013 on every sell, at ordinary fee levels.
// These tests are about whether the replacement actually covers what payouts
// cost, and whether it degrades safely when it has nothing to go on.

import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../server/db.js'
import { FeeMeter } from '../server/feemeter.js'

const meter = (opts) =>
  new FeeMeter(openDb(':memory:'), {
    floorAtomic: 200_000_000n,
    ceilingAtomic: 20_000_000_000n,
    ...opts,
  })

// What the drill actually measured, in atomic units.
const REAL_PAYOUT = 1_812_037_113n
const OLD_FLAT_FEE = 500_000_000n

test('with no data and no live estimate it charges the fallback and flags it', () => {
  // This used to be described as self-correcting, which was too comfortable.
  // It only self-corrects after the first payout, and the drill showed the
  // fallback losing 0.179 XMR across 97 exits before that happened. A book in
  // this state is misconfigured, not merely new: it means the daemon could not
  // be reached either. See feemeter-coldstart.test.js.
  const m = meter()
  const q = m.quote()
  assert.equal(q.atomic, 200_000_000n)
  assert.equal(q.basis, 'fallback')
  assert.equal(q.samples, 0)
  assert.match(q.note, /fault worth investigating/i)
})

test('it charges at least what real payouts cost', () => {
  const m = meter()
  // Twenty payouts around the measured figure.
  for (let i = 0; i < 20; i++) {
    m.record({ feeAtomic: REAL_PAYOUT + BigInt(i) * 10_000_000n, bytes: 1510 })
  }
  const q = m.quote()
  assert.ok(
    q.atomic >= REAL_PAYOUT,
    `charging ${q.atomic} against a real cost of ${REAL_PAYOUT} still loses money`,
  )
  assert.ok(q.atomic > OLD_FLAT_FEE * 3n, 'the old flat fee was more than 3x too low')
  assert.equal(q.basis, 'observed')
})

test('the old flat fee is provably inadequate against the measured data', () => {
  const m = meter()
  for (let i = 0; i < 30; i++) m.record({ feeAtomic: REAL_PAYOUT })
  const q = m.quote()
  assert.ok(
    OLD_FLAT_FEE < q.atomic,
    'this test exists to record why the flat fee was replaced',
  )
})

test('it follows the network up', () => {
  const m = meter()
  for (let i = 0; i < 30; i++) m.record({ feeAtomic: 500_000_000n })
  const calm = m.quote().atomic

  // Congestion: fees jump tenfold.
  for (let i = 0; i < 30; i++) m.record({ feeAtomic: 5_000_000_000n })
  const busy = m.quote().atomic

  assert.ok(busy > calm * 2n, `charge barely moved: ${calm} -> ${busy}`)
})

test('and back down again', () => {
  const m = meter()
  for (let i = 0; i < 60; i++) m.record({ feeAtomic: 5_000_000_000n })
  const busy = m.quote().atomic
  for (let i = 0; i < 60; i++) m.record({ feeAtomic: 400_000_000n })
  const calm = m.quote().atomic
  assert.ok(calm < busy, 'the charge must fall when the network calms down')
})

test('the expensive payouts are paid for in total, even though the median is cheap', () => {
  const m = meter({ marginBps: 0n })
  // Most payouts cheap, a few expensive: a median alone would run at a loss.
  for (let i = 0; i < 45; i++) m.record({ feeAtomic: 400_000_000n })
  for (let i = 0; i < 5; i++) m.record({ feeAtomic: 4_000_000_000n })

  const c = m.coverage()
  const q = m.quote()
  assert.ok(q.atomic >= c.meanAtomic, 'the charge covers the average payout, outliers included')
  assert.ok(q.outlierPremiumBps > 10_000n, 'via the outlier premium, not by charging the outliers')
  assert.equal(c.covered, true)
})

test('a burst of expensive payouts cannot double what every seller pays', () => {
  // The shape the drill measured: payouts almost constant at ~0.00182 XMR,
  // then a burst of many-input payouts. The old p90 went from 0.00182 to
  // 0.00582 and charged sellers 0.00449 against 0.00226 actually spent.
  const m = meter({ marginBps: 2_000n })
  for (let i = 0; i < 280; i++) m.record({ kind: 'exit', feeAtomic: 1_818_000_000n })
  const calm = m.quote().atomic
  for (let i = 0; i < 8; i++) m.record({ kind: 'refund', feeAtomic: 18_636_000_000n }) // ~10x each
  const burst = m.quote().atomic

  // What the old rule would have charged: p90 of the last 50, plus margin.
  const last50 = m.recent(50).map((s) => s.fee).sort((a, b) => (a < b ? -1 : 1))
  const oldP90 = last50[Math.floor(50 * 0.9)]
  const oldCharge = oldP90 + (oldP90 * 2_000n) / 10_000n

  assert.ok(burst < oldCharge / 3n, `burst charge ${burst} must be far below the old ${oldCharge}`)
  assert.ok(burst >= m.coverage().meanAtomic, 'while still covering the burst in aggregate')
  assert.ok(burst < (calm * 3n) / 2n, 'a burst of 8 moves the charge by well under 50%')
})

test('a genuine rise in network fees reaches the charge quickly', () => {
  // The long mean lags a real rise; the recent median must not.
  const m = meter({ marginBps: 0n })
  for (let i = 0; i < 400; i++) m.record({ feeAtomic: 1_000_000_000n })
  for (let i = 0; i < 30; i++) m.record({ feeAtomic: 3_000_000_000n }) // fees tripled
  const q = m.quote()
  assert.equal(q.medianAtomic, 3_000_000_000n, 'the price level moved to the new fees after 30 payouts')
  // Honest tolerance: while the two eras mix in the long window, the premium
  // reads the new level as "outliers" and adds a little on top.
  assert.ok(q.atomic >= 3_000_000_000n && q.atomic <= 3_600_000_000n, `charged ${q.atomic}`)
})

test('after a sustained spike ends, the charge falls with it', () => {
  // The failure a plain long-run mean had: charging the old spike level until
  // hundreds of payouts aged out. As a ratio, the long window cannot do that.
  const m = meter({ marginBps: 0n })
  for (let i = 0; i < 300; i++) m.record({ feeAtomic: 8_000_000_000n }) // long congestion
  for (let i = 0; i < 50; i++) m.record({ feeAtomic: 400_000_000n }) // calm again
  const q = m.quote()
  assert.equal(q.medianAtomic, 400_000_000n)
  assert.equal(q.atomic, 400_000_000n, 'charged the calm level, not the memory of the spike')
})

test('one absurd observation cannot make exiting unaffordable', () => {
  const m = meter({ ceilingAtomic: 3_000_000_000n })
  for (let i = 0; i < 30; i++) m.record({ feeAtomic: 500_000_000n })
  m.record({ feeAtomic: 900_000_000_000n }) // a malfunction, or a wallet quirk
  const q = m.quote()
  assert.ok(q.atomic <= 3_000_000_000n, 'the ceiling must hold')
})

test('the floor holds when the network is very cheap', () => {
  const m = meter({ floorAtomic: 200_000_000n })
  for (let i = 0; i < 20; i++) m.record({ feeAtomic: 1_000n })
  const q = m.quote()
  assert.equal(q.atomic, 200_000_000n)
  assert.equal(q.basis, 'floor')
})

test('zero and negative observations are ignored rather than dragging the quote down', () => {
  const m = meter()
  for (let i = 0; i < 10; i++) m.record({ feeAtomic: REAL_PAYOUT })
  const before = m.quote().atomic
  m.record({ feeAtomic: 0n })
  m.record({ feeAtomic: -5n })
  assert.equal(m.quote().atomic, before, 'a nonsense reading must not move the charge')
})

test('coverage reports honestly when the charge is short', () => {
  // A ceiling below the real average cost is what an undercharging
  // configuration looks like. The point is that coverage() SAYS it is short
  // rather than reporting a comfortable-looking number.
  const m = meter({ ceilingAtomic: 1_000_000_000n, marginBps: 0n })
  for (let i = 0; i < 10; i++) m.record({ feeAtomic: 400_000_000n })
  for (let i = 0; i < 10; i++) m.record({ feeAtomic: 4_000_000_000n })

  const c = m.coverage()
  assert.ok(c.underchargedCount > 0, 'half of these payouts cost more than the charge')
  assert.equal(c.covered, false, 'and coverage must say so rather than looking fine')
  assert.ok(c.underchargedPct >= 40, `only ${c.underchargedPct}% reported as undercharged`)
})

test('coverage says covered when the charge is genuinely above every observation', () => {
  const m = meter({ marginBps: 2_000n })
  for (let i = 0; i < 20; i++) m.record({ feeAtomic: REAL_PAYOUT })
  const c = m.coverage()
  assert.equal(c.covered, true)
  assert.equal(c.underchargedCount, 0)
})

test('only the recent window counts, so old conditions stop mattering', () => {
  const m = meter()
  for (let i = 0; i < 80; i++) m.record({ feeAtomic: 8_000_000_000n }) // ancient spike
  for (let i = 0; i < 60; i++) m.record({ feeAtomic: 400_000_000n }) // calm since
  const q = m.quote()
  assert.ok(
    q.atomic < 2_000_000_000n,
    `a spike from long ago is still dominating the charge: ${q.atomic}`,
  )
})

test('vault sweeps are recorded but never price an exit', () => {
  // When custody went live, sweeps that spent thousands of inputs landed in
  // the same window as exit payouts and the exit quote jumped from 0.00218 to
  // 0.00793 XMR: every seller paying for the cost of moving the reserve.
  const m = meter()
  for (let i = 0; i < 20; i++) m.record({ kind: 'exit', feeAtomic: 2_000_000_000n })
  const before = m.quote().atomic
  for (let i = 0; i < 20; i++) m.record({ kind: 'sweep', feeAtomic: 500_000_000_000n })
  assert.equal(m.quote().atomic, before, 'the sweep fees changed nothing')
  assert.equal(m.recent().length, 20, 'only the payouts are in the window')
})

test('mid-transition after a spike: no era is mistaken for outliers', () => {
  // The long-mean/long-median ratio charged up to 10x here, with the window
  // about half spike and half calm.
  for (const calm of [260, 300, 400]) {
    const m = meter({ marginBps: 0n })
    for (let i = 0; i < 300; i++) m.record({ feeAtomic: 8_000_000_000n })
    for (let i = 0; i < calm; i++) m.record({ feeAtomic: 400_000_000n })
    assert.equal(m.quote().atomic, 400_000_000n, `${calm} calm payouts after the spike`)
  }
})

test('at the start of a spike, the new level is charged, not a multiple of it', () => {
  // Comparing each payout only against the payouts BEFORE it counted the
  // first ~25 of a new era as outliers and charged ~2x for 500 payouts.
  for (const spike of [30, 150, 300]) {
    const m = meter({ marginBps: 0n })
    for (let i = 0; i < 300; i++) m.record({ feeAtomic: 400_000_000n })
    for (let i = 0; i < spike; i++) m.record({ feeAtomic: 8_000_000_000n })
    assert.equal(m.quote().atomic, 8_000_000_000n, `${spike} payouts into the spike`)
  }
})
