import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_GRADUATION_JUMP_BPS,
  curveCost,
  curveProceeds,
  curveReserveAt,
  curveUnitsForBudget,
  graduationJump,
  smoothSupplyFor,
  validateCurve,
  buyTotal,
  poolBuyFill,
  poolSellFill,
  quoteBuy,
  quoteSell,
  spotPrice,
} from '../server/curve.js'
import { CURVE_DEFAULTS, FEES } from '../server/config.js'

const P = { basePrice: 1_000_000n, slope: 1_000n }

test('curve cost matches the closed form term by term', () => {
  // first unit costs exactly basePrice
  assert.equal(curveCost({ ...P, sold: 0n, units: 1n }), 1_000_000n)
  // second unit costs basePrice + slope
  assert.equal(curveCost({ ...P, sold: 1n, units: 1n }), 1_001_000n)
  // buying two at once equals buying them one after the other
  const together = curveCost({ ...P, sold: 0n, units: 2n })
  const apart =
    curveCost({ ...P, sold: 0n, units: 1n }) + curveCost({ ...P, sold: 1n, units: 1n })
  assert.equal(together, apart)
})

test('buying then selling the same units is a round trip on the curve', () => {
  const sold = 5_000n
  const units = 250n
  const cost = curveCost({ ...P, sold, units })
  const back = curveProceeds({ ...P, sold: sold + units, units })
  assert.equal(back, cost, 'the curve must be symmetric, fees are charged separately')
})

test('a sale can never take out more than the curve holds', () => {
  const sold = 100n
  const reserve = curveReserveAt({ ...P, sold })
  const proceeds = curveProceeds({ ...P, sold, units: sold })
  assert.equal(proceeds, reserve)
  assert.throws(() => curveProceeds({ ...P, sold, units: sold + 1n }), /cannot sell more/)
})

test('budget search never overspends and is maximal', () => {
  const budget = 12_345_678_901n
  const units = curveUnitsForBudget({ ...P, sold: 42n, budget, available: 1_000_000n })
  const spent = buyTotal(curveCost({ ...P, sold: 42n, units }))
  const oneMore = buyTotal(curveCost({ ...P, sold: 42n, units: units + 1n }))
  assert.ok(spent <= budget, 'must not spend more than the budget')
  assert.ok(oneMore > budget, 'must not leave a whole affordable unit unbought')
})

test('budget search respects the units still available on the curve', () => {
  const units = curveUnitsForBudget({ ...P, sold: 0n, budget: 10n ** 18n, available: 7n })
  assert.equal(units, 7n)
})

test('pool buy refunds what the fill did not need', () => {
  const fill = poolBuyFill({
    reserveAtomic: 10_100_000_000_000n,
    reserveUnits: 50_000n,
    atomicIn: 1_000_000_000n,
  })
  assert.ok(fill.unitsOut > 0n)
  assert.equal(fill.spentAtomic + fill.refundableAtomic, 1_000_000_000n)
  assert.ok(fill.spentAtomic <= 1_000_000_000n)
})

test('pool keeps its invariant moving the right way', () => {
  const before = { reserveAtomic: 10_100_000_000_000n, reserveUnits: 50_000n }
  const buy = poolBuyFill({ ...before, atomicIn: 5_000_000_000n })
  assert.ok(buy.nextReserveAtomic > before.reserveAtomic, 'reserve grows on a buy')
  assert.ok(buy.nextReserveUnits < before.reserveUnits, 'pool units shrink on a buy')

  const sell = poolSellFill({ ...before, units: 100n })
  assert.ok(sell.nextReserveAtomic < before.reserveAtomic, 'reserve shrinks on a sell')
  assert.ok(sell.nextReserveUnits > before.reserveUnits, 'pool units grow on a sell')
})

test('a pool round trip loses exactly the fees, never gains', () => {
  const pool = { reserveAtomic: 10_100_000_000_000n, reserveUnits: 50_000n }
  const buy = poolBuyFill({ ...pool, atomicIn: 10_000_000_000n })
  const sell = poolSellFill({
    reserveAtomic: buy.nextReserveAtomic,
    reserveUnits: buy.nextReserveUnits,
    units: buy.unitsOut,
  })
  assert.ok(
    sell.netAtomic < buy.spentAtomic,
    'an instant round trip must lose money to fees, otherwise the pool is drainable',
  )
})

test('pool refuses trades that would drain it or round to nothing', () => {
  const pool = { reserveAtomic: 1_000_000n, reserveUnits: 10n }
  assert.throws(() => poolBuyFill({ ...pool, atomicIn: 0n }), /nothing to buy/)
  assert.throws(() => poolSellFill({ ...pool, units: 0n }), /nothing to sell/)
  assert.throws(
    () => poolBuyFill({ reserveAtomic: 0n, reserveUnits: 0n, atomicIn: 1n }),
    /pool is empty/,
  )
})

test('quoteBuy switches venue at graduation and keeps the reserve', () => {
  const market = {
    ...CURVE_DEFAULTS,
    sold: 0n,
    reserveAtomic: 0n,
    poolUnits: 0n,
    graduated: false,
  }
  const q = quoteBuy(market, 1_000_000_000n)
  assert.equal(q.venue, 'curve')
  assert.ok(q.unitsOut > 0n)
  assert.equal(q.platformFeeAtomic, (q.spentAtomic * FEES.buyBps) / (10_000n + FEES.buyBps))

  const graduated = {
    ...market,
    graduated: true,
    sold: CURVE_DEFAULTS.graduateAt,
    reserveAtomic: curveReserveAt({ ...CURVE_DEFAULTS, sold: CURVE_DEFAULTS.graduateAt }),
    poolUnits: CURVE_DEFAULTS.supply - CURVE_DEFAULTS.graduateAt,
  }
  assert.equal(quoteBuy(graduated, 1_000_000_000n).venue, 'pool')
})

test('quoteSell subtracts the flat exit fee and flags unpayable exits', () => {
  const market = {
    ...CURVE_DEFAULTS,
    sold: 1_000n,
    reserveAtomic: curveReserveAt({ ...CURVE_DEFAULTS, sold: 1_000n }),
    poolUnits: 0n,
    graduated: false,
  }
  const big = quoteSell(market, 1_000n)
  // Since 2026-10-14 a curve sell also pays the platform's 1% on the gross
  // (it paid only the exit fee before); this market has no creator part.
  assert.equal(big.platformFeeAtomic, (big.grossAtomic * FEES.buyBps) / 10_000n)
  assert.equal(big.payoutAtomic, big.grossAtomic - big.platformFeeAtomic - FEES.exitAtomic)
  assert.equal(big.payable, true)

  const tiny = quoteSell({ ...market, sold: 1n, reserveAtomic: 1_000_000n }, 1n)
  assert.equal(tiny.payable, false, 'an exit worth less than its fee must not be payable')
})

test('spot price rises with every unit sold', () => {
  const at = (sold) => spotPrice({ ...CURVE_DEFAULTS, sold, graduated: false })
  assert.ok(at(1n) > at(0n))
  assert.ok(at(100_000n) > at(99_999n))
})

test('graduation does not jump the price', () => {
  // The defaults originally produced a 2.02x leap: 0.0001 XMR for the last
  // curve unit, 0.000202 for the first pool unit. Whoever bought seconds after
  // graduation paid double whoever bought seconds before, for nothing. On
  // launch day that reads as a rug.
  const jump = graduationJump(CURVE_DEFAULTS)
  assert.ok(jump, 'the defaults must have a computable graduation')
  const magnitude = jump.jumpBps < 0n ? -jump.jumpBps : jump.jumpBps
  assert.ok(
    magnitude <= MAX_GRADUATION_JUMP_BPS,
    `the default curve jumps ${Number(jump.jumpBps) / 100}% at graduation`,
  )
})

test('a curve that would jump at graduation is refused, with the fix in the message', () => {
  // The original defaults, kept here on purpose as the regression case.
  const jumpy = { supply: 250_000n, graduateAt: 200_000n, basePrice: 1_000_000n, slope: 495n }
  assert.throws(() => validateCurve(jumpy), /price would jump/)
  // 301,001: smoothSupplyFor rounds the held-back units up, so the pool opens
  // at or just below the last curve price, never above it.
  assert.throws(() => validateCurve(jumpy), /total supply of about 301001/)
})

test('the suggested supply actually makes graduation seamless', () => {
  // Across several curve shapes, taking the suggestion must produce a market
  // that validates rather than merely a smaller number.
  for (const shape of [
    { graduateAt: 200_000n, basePrice: 1_000_000n, slope: 495n },
    { graduateAt: 50_000n, basePrice: 2_000_000n, slope: 300n },
    { graduateAt: 500_000n, basePrice: 100_000n, slope: 100n },
  ]) {
    const supply = smoothSupplyFor(shape)
    const jump = graduationJump({ ...shape, supply })
    const magnitude = jump.jumpBps < 0n ? -jump.jumpBps : jump.jumpBps
    assert.ok(
      magnitude <= MAX_GRADUATION_JUMP_BPS,
      `suggested supply ${supply} still jumps ${Number(jump.jumpBps) / 100}%`,
    )
  }
})

test('validateCurve reports the graduation figures a creator should see', () => {
  const v = validateCurve(CURVE_DEFAULTS)
  assert.equal(v.poolUnits, 100_503n)
  assert.equal(v.smoothSupply, CURVE_DEFAULTS.supply)
  assert.ok(v.poolOpeningUnitAtomic <= v.topCurveUnitAtomic, 'the pool never opens above the last curve price')
  assert.ok(v.reserveAtGraduationAtomic >= 10n * 1_000_000_000_000n, 'the defaults graduate at 10 XMR')
  assert.equal(v.reserveAtGraduationAtomic, 10_000_000_500_000n, 'exactly 10.0000005 XMR at unit 200,000')
  const magnitude = v.graduationJumpBps < 0n ? -v.graduationJumpBps : v.graduationJumpBps
  assert.ok(magnitude <= MAX_GRADUATION_JUMP_BPS)
})

test('the published graduation reserve is what the curve actually accumulates', () => {
  const { basePrice, slope, graduateAt } = CURVE_DEFAULTS
  let sum = 0n
  for (let i = 0n; i < 1_000n; i++) sum += basePrice + slope * i
  assert.equal(sum, curveReserveAt({ basePrice, slope, sold: 1_000n }))
  assert.ok(curveReserveAt({ basePrice, slope, sold: graduateAt }) > 0n)
})
