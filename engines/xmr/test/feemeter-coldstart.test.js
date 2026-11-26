// Cold start: what an exit costs before any payout has been observed.
//
// The drill measured the old behaviour exactly. With a flat 0.0005 XMR fee
// against a real payout cost of 0.00261 on the private chain, 97 exits spent
// 0.227868 XMR to collect 0.048500, losing 0.179368 XMR. The fee meter fixes
// this once it has data, but it cannot watch a payout that has not happened.
//
// The tempting patch was to raise the constant to the measured figure. These
// tests exist largely to pin down why that is wrong: the measurement came from
// regtest, mainnet fees are far lower, and a constant that overcharges every
// real user is a worse bug than one that undercharges early adopters, because
// it is silent and permanent rather than loud and temporary.

import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { FeeMeter, MIN_OBSERVED_SAMPLES } from '../server/feemeter.js'

const FLOOR = 500_000_000n // 0.0005 XMR, the fallback constant
const CEILING = FLOOR * 40n

function meter() {
  return new FeeMeter(new DatabaseSync(':memory:'), {
    floorAtomic: FLOOR,
    ceilingAtomic: CEILING,
  })
}

test('with no data and no estimate, the fallback says so loudly', () => {
  const q = meter().quote()
  assert.equal(q.basis, 'fallback')
  assert.equal(q.tier, 'fallback')
  assert.equal(q.atomic, FLOOR)
  assert.match(q.note, /fault worth investigating/i)
})

test('a live estimate is preferred over the fallback constant', () => {
  const m = meter()
  // 1,000,000 atomic/byte on a 1000-byte payout = 1_000_000_000, plus 20% margin.
  m.setEstimate(1_000_000_000n)
  const q = m.quote()
  assert.equal(q.basis, 'estimated')
  assert.equal(q.atomic, 1_200_000_000n)
  assert.notEqual(q.atomic, FLOOR)
})

test('a mainnet-scale estimate charges the floor, not the regtest measurement', () => {
  // The whole reason the measured regtest figure was not hardcoded: a typical
  // mainnet payout costs a small fraction of what the private chain quoted.
  // It still pays the floor, exactly as it would after the first payout is
  // observed — the observed branch has always applied the floor, and a cold
  // book charging less than a warm one was the gap red team H3a walked into.
  const m = meter()
  m.setEstimate(30_000_000n) // 0.00003 XMR
  const q = m.quote()
  assert.equal(q.atomic, FLOOR)
  assert.ok(q.atomic < 2_611_000_000n, 'and far below the regtest-measured payout cost')
  assert.equal(q.basis, 'estimated')
})

test('H3a: a lying cheap estimate cannot price an exit below the floor before any payout', () => {
  // Reproduces the red team figure: a daemon answering { fee: 1 } on a
  // 2000-byte payout gave an estimate of 2000, quoted at 2400 with margin.
  const m = meter()
  m.setEstimate(2_000n)
  const q = m.quote()
  assert.equal(q.atomic, FLOOR, `cold-start quote must respect the floor, got ${q.atomic}`)
  // And cold start now agrees with warm: one observed cheap payout quotes the same.
  const warm = meter()
  warm.record({ kind: 'exit', feeAtomic: 2_000n })
  assert.equal(warm.quote().atomic, q.atomic)
})

test('a regtest-scale estimate covers what the drill actually paid', () => {
  // The drill's real payouts cost 0.00261, and the flat fee collected 0.0005.
  const m = meter()
  m.setEstimate(2_611_000_000n)
  const q = m.quote()
  assert.ok(
    q.atomic >= 2_611_000_000n,
    `must cover the measured payout cost, got ${q.atomic}`,
  )
})

test('the estimate is still clamped, so a malfunctioning daemon cannot price exits out', () => {
  const m = meter()
  m.setEstimate(CEILING * 1000n)
  assert.equal(m.quote().atomic, CEILING)
})

test('observed cost wins over the estimate once enough payouts exist', () => {
  const m = meter()
  m.setEstimate(40_000_000n)
  assert.equal(m.quote().basis, 'estimated')

  // One payout that spent many small outputs must not set the price alone.
  for (let i = 1; i < MIN_OBSERVED_SAMPLES; i++) {
    m.record({ kind: 'exit', feeAtomic: 2_611_000_000n })
    assert.equal(m.quote().basis, 'estimated', `${i} observation(s) are not yet enough`)
  }
  m.record({ kind: 'exit', feeAtomic: 2_611_000_000n })
  const q = m.quote()
  assert.equal(q.basis, 'observed', 'reality beats an estimate')
  assert.ok(q.atomic > 2_611_000_000n, 'and it covers what was actually paid')
})

test('a rubbish estimate cannot poison an already-learned price', () => {
  const m = meter()
  for (let i = 0; i < 20; i++) m.record({ kind: 'exit', feeAtomic: 2_600_000_000n })
  const learned = m.quote().atomic
  m.setEstimate(1n)
  assert.equal(m.quote().atomic, learned, 'the estimate is ignored once data exists')
})

test('the drill scenario no longer loses money', () => {
  // Replay it: 97 payouts at the measured cost, priced from a live estimate
  // instead of the constant, with the meter learning as it goes.
  const m = meter()
  m.setEstimate(2_611_000_000n)

  const REAL_COST = 2_611_000_000n
  let collected = 0n
  let spent = 0n
  for (let i = 0; i < 97; i++) {
    collected += m.quote().atomic
    spent += REAL_COST
    m.record({ kind: 'exit', feeAtomic: REAL_COST })
  }

  assert.ok(
    collected >= spent,
    `must not subsidise exits: collected ${collected}, spent ${spent}, net ${collected - spent}`,
  )
  // For contrast, the old flat fee over the same 97 payouts.
  const oldNet = FLOOR * 97n - spent
  assert.ok(oldNet < 0n, 'the old flat fee did lose money, which is why this exists')
})

test('coverage reports the subsidy rather than hiding it', () => {
  const m = meter()
  for (let i = 0; i < 10; i++) m.record({ kind: 'exit', feeAtomic: 2_600_000_000n })
  const c = m.coverage()
  assert.equal(c.samples, 10)
  assert.equal(c.covered, true)
  assert.equal(c.underchargedCount, 0)
})
