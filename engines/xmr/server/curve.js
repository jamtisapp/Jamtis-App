// Pricing. Pure functions, BigInt only, no floats anywhere near money.
//
// Phase 1 - the curve. Price rises linearly with units already sold:
//     price(i) = basePrice + slope * i
// so buying `n` units when `sold` are already gone costs
//     n*basePrice + slope * (n*sold + n*(n-1)/2)
//
// Phase 2 - the pool. Once `graduateAt` units are sold the curve closes and the
// accumulated reserve plus the unsold remainder become a constant-product pool.

import { BPS, FEES, LOCKED_MAX_CREATOR_BPS, LOCKED_MAX_TOTAL_BPS, MAX_TOTAL_BUY_BPS, MIN_BUY_ATOMIC } from './config.js'
import { withdrawalBreakdown } from './referral-v2.js'
import { feeRoom, freshFeeState, pathVolatility, updateReferences, variableFeeForMeanSquare, volatilityAt } from './lpfee.js'

const big = (x, what) => {
  const v = BigInt(x)
  if (v < 0n) throw new Error(`${what} cannot be negative`)
  return v
}

const ceilDiv = (a, b) => (a + b - 1n) / b

/**
 * The creator's fee on this market, in basis points, as actually charged.
 *
 * It is the declared total less the platform floor the schedule was declared
 * against, clamped to LOCKED_MAX_CREATOR_BPS (5%, the most any market was
 * ever created with). Two cases charge nothing:
 *   - no schedule, or a schedule with no creator portion
 *   - no creator key published. A creator fee is only ever collected for
 *     someone who can claim it; markets created before claims existed may
 *     have declared a fee with no key, and charging it would collect money
 *     nobody can ever take out. Those markets keep the platform fee only.
 * A schedule declared under the old 10% ceiling is clamped, never honoured
 * above 5%: the buyer pays less than the receipt says, never more. A market
 * created at up to 5% under the 6% ceiling (2026-10-14 to 2026-10-29) keeps
 * charging exactly what it locked: today's 5% ceiling bounds NEW markets, at
 * creation (Book.createMarket), and never moves an existing one.
 */
export function creatorBpsFor(market) {
  const s = market?.feeSchedule
  if (!s) return 0n
  if (!/^[0-9a-f]{64}$/.test(String(market?.identity?.creator?.pubkey ?? ''))) return 0n
  let c
  try {
    c = BigInt(s.totalBuyBps ?? 0) - BigInt(s.platformBps ?? 0)
  } catch {
    return 0n
  }
  if (c <= 0n) return 0n
  return c > LOCKED_MAX_CREATOR_BPS ? LOCKED_MAX_CREATOR_BPS : c
}

/**
 * Where a creator's part may go, chosen at launch and fixed for ever:
 *   creator  the creator's own balance, claimed with CREATOR_CLAIM
 *   rewards  holder rewards, pro-rata to holders (server/dividends.js)
 * Nothing else (owner decision 2026-10-14): there is no `pool` split and no
 * buyback. Liquidity is added by users after graduation, through LP add.
 * identity.js validateFeeSchedule refuses every other name.
 */
export const SPLIT_NAMES = ['creator', 'rewards']

/**
 * Divide one trade's creator fee across the market's declared splits. Each
 * part is floored on its own share; the rounding remainder goes to the first
 * declared of creator, rewards, so the parts always add up to `total`.
 *
 * Any other stored name is paid to the creator's balance. That covers split
 * names from before names were restricted and a `pool` split stored before
 * it was removed: the market's terms stay exactly as stored (they are locked
 * at creation), only the routing of a name this book no longer pays falls
 * back to the creator.
 */
export function splitCreatorFee(total, splits) {
  const t = big(total ?? 0n, 'creator fee')
  const out = { creator: 0n, rewards: 0n }
  if (t === 0n) return out
  const entries = Object.entries(splits ?? {})
  if (!entries.length) {
    out.creator = t
    return out
  }
  const route = (name) => (name === 'rewards' ? 'rewards' : 'creator')
  let assigned = 0n
  for (const [name, bps] of entries) {
    const part = (t * BigInt(bps)) / BPS
    out[route(name)] += part
    assigned += part
  }
  const remainder = t - assigned
  if (remainder > 0n) {
    const names = new Set(entries.map(([n]) => route(n)))
    out[names.has('creator') ? 'creator' : 'rewards'] += remainder
  }
  return out
}

/** The declared splits of a market, as charged (none when no creator part). */
export const splitsFor = (market) => (creatorBpsFor(market) > 0n ? (market?.feeSchedule?.splits ?? {}) : {})

/**
 * The platform fee of THIS market, in basis points, as locked when it was
 * created (owner decision 2026-10-14). Every pricing and settlement path for a
 * market reads this and never the global FEES.buyBps, so a later rules change
 * to the platform fee reaches only markets created after it takes effect.
 *
 * A book market always carries it: `platformBps` is the markets.platform_bps
 * column, written once at creation (or, for a market from before the column,
 * once by the migration in Book). The schedule's own platformBps and the
 * global constant are fallbacks for market objects that never came from a
 * book (tests, the simulator).
 */
export function platformBpsFor(market) {
  const locked = market?.platformBps
  if (locked !== undefined && locked !== null && locked !== '') return BigInt(locked)
  const declared = market?.feeSchedule?.platformBps
  if (declared !== undefined && declared !== null && declared !== '') return BigInt(declared)
  return FEES.buyBps
}

/**
 * The liquidity cut of THIS market's pool trades, in basis points, locked at
 * creation (markets.lp_bps). 0 for every market created now (the cut was
 * removed 2026-10-16, config.js POOL_LP_BPS), for markets created before it
 * existed and for market objects that never came from a book. 25 only on a
 * market a stagenet book created on the 2026-10-15 build, which keeps it.
 */
export function lpBpsFor(market) {
  const v = market?.lpBps
  if (v === undefined || v === null || v === '') return 0n
  return BigInt(v)
}

/**
 * The creator part a POOL trade of this market pays. The creator chose 0-4%
 * at creation (0-5% before 2026-10-29) and that is what the curve charges,
 * and with no LP cut (every market created now) it is exactly what the pool
 * charges too. Only a legacy market with a locked LP cut (all created under
 * the 6% ceiling) has the creator part clamped in the pool to 6% - platform -
 * LP, so the ceiling it was created under (LOCKED_MAX_TOTAL_BPS) holds there.
 * Derived only from the market's own locked figures, so it is as fixed as
 * they are.
 */
export function poolCreatorBpsFor(market) {
  const creator = creatorBpsFor(market)
  // A market with the dynamic LP fee had its pool creator part clamped once,
  // at creation, so platform + base LP fee + creator fit the ceiling; the
  // variable part takes only what is left (lpfee.js feeRoom). Never more than
  // the creator part charged now (0 when no creator key is published).
  const dyn = poolLpFeeTermsFor(market)
  if (dyn) {
    const locked = BigInt(dyn.poolCreatorBps)
    return creator < locked ? creator : locked
  }
  const room = LOCKED_MAX_TOTAL_BPS - platformBpsFor(market) - lpBpsFor(market)
  if (room <= 0n) return 0n
  return creator > room ? room : creator
}

/**
 * The dynamic LP fee terms THIS market locked at creation for its pool
 * trades (markets.lp_fee_json, docs/liquidity-pool-fees.md "Launchpad
 * pools"), or null: every market created before them, and every market
 * created while the active rules do not carry `poolLpFee`.
 */
export function poolLpFeeTermsFor(market) {
  const t = market?.lpFee
  return t && t.kind === 'dynamic-v1' ? t : null
}

/**
 * Everything a pool trade of this market charges at its BASE rates, for
 * poolBuyFill / poolSellFill / addZap. On a market with the dynamic LP fee
 * the variable part depends on the trade's own path: price a trade with
 * poolBuyFor / poolSellFor, which add it.
 */
export function poolTermsFor(market) {
  const dyn = poolLpFeeTermsFor(market)
  return {
    platformBps: platformBpsFor(market),
    creatorBps: poolCreatorBpsFor(market),
    lpBps: dyn ? BigInt(dyn.baseFeeBps) : lpBpsFor(market),
    splits: splitsFor(market),
  }
}

const minBig = (a, b) => (a < b ? a : b)

/**
 * The ceiling a market's dynamic LP terms locked at creation (lockPoolLpTerms
 * writes capBps): 6% before 2026-10-29, 5% after. Never today's constant, so
 * a market keeps the room it was created with.
 */
const lockedCapBps = (t) => (t?.capBps !== undefined && t?.capBps !== null && t?.capBps !== '' ? BigInt(t.capBps) : MAX_TOTAL_BUY_BPS)

/**
 * The fee ceiling THIS market answers to, for disclosure: the one its dynamic
 * LP terms locked; otherwise `today` (the active rules' ceiling), unless the
 * market already charges more than that, which only a market created under
 * the old 6% ceiling can, and then that one.
 */
export function marketCeilingBps(market, today = MAX_TOTAL_BUY_BPS) {
  const t = poolLpFeeTermsFor(market)
  if (t) return lockedCapBps(t)
  const P = platformBpsFor(market)
  const charged = [P + creatorBpsFor(market), P + lpBpsFor(market) + poolCreatorBpsFor(market)]
  return charged.some((c) => c > BigInt(today)) ? LOCKED_MAX_TOTAL_BPS : BigInt(today)
}

/** The chain height a market's dynamic LP fee is priced at (set by the book; the last trade's otherwise). */
const lpHeightOf = (market) => BigInt(market?.lpFeeHeight ?? market?.lpFeeState?.lastHeight ?? 0n)

/**
 * One pool trade of a market with the dynamic LP fee: the same five steps as
 * a coin-coin pair hop (pairs.js dynamicPairHop), on the XMR pool. The price
 * is XMR per unit, P = reserveAtomic / poolUnits (lpfee.js with A = units,
 * B = XMR).
 *
 *   1. references for this height (updateReferences)
 *   2. probe: the trade at the base fee only, to find where it takes the price
 *   3. mean(v^2) over that price path (pathVolatility)
 *   4. variable = min(cap, A mean(v^2) / 1e8), cut to the room left under
 *      the ceiling the market locked (terms.capBps)
 *   5. the real fill at base + variable; the accumulator is set from the price
 *      the real fill leaves
 *
 * `fillAt(lpBps)` is poolBuyFill or poolSellFill at that LP rate, so the LP
 * fee stays in the reserve exactly as the legacy fixed cut did.
 */
function dynamicPoolFill(market, t, x, y, fillAt) {
  const P = platformBpsFor(market)
  const room = feeRoom({ platformBps: P, creatorBps: poolCreatorBpsFor(market), baseFeeBps: BigInt(t.baseFeeBps), capBps: lockedCapBps(t) })
  const height = lpHeightOf(market)
  const refs = updateReferences(market.lpFeeState ?? freshFeeState(), height, y, x, t)
  const probe = fillAt(room.baseFeeBps, room.creatorBps)
  const path = pathVolatility(refs, y, x, probe.nextReserveUnits, probe.nextReserveAtomic, t)
  const wanted = variableFeeForMeanSquare(path.meanSq, t)
  const variable = minBig(wanted, room.variableRoomBps)
  const fill = variable === 0n ? probe : fillAt(room.baseFeeBps + variable, room.creatorBps)
  const varCap = minBig(BigInt(t.variableCapBps), room.variableRoomBps)
  return {
    ...fill,
    lpDynamic: true,
    baseFeeBps: room.baseFeeBps,
    variableFeeBps: variable,
    // What the variable part would have been without the ceiling.
    variableWantedBps: wanted,
    volatilityBps: path.effectiveBps,
    maxLpFeeBps: room.baseFeeBps + varCap,
    maxFeeBps: room.platformBps + room.creatorBps + room.baseFeeBps + varCap,
    lpFeeHeight: height,
    lpFeeRefs: refs,
    lpFeeNextState: poolLpNextState(t, refs, fill.nextReserveAtomic, fill.nextReserveUnits),
  }
}

/** A market's dynamic-fee state after a trade that left the pool at (reserveAtomic, reserveUnits). */
export function poolLpNextState(terms, refs, reserveAtomic, reserveUnits) {
  return { ...refs, vAcc: volatilityAt(refs, reserveUnits, reserveAtomic, terms) }
}

// A market without the dynamic LP fee prices exactly as before: the same
// fill object, field for field, so its quotes and settlements are unchanged.
const fixedLpFields = (fill) => fill

/**
 * A pool BUY of this market for `atomicIn`, with every fee it locked: the
 * dynamic LP fee when it has one, its fixed cut (0, or the legacy 25 bps)
 * otherwise. `at` prices it against other reserves (a zap's bisection, a
 * route hop); the fee state is always the market's own.
 */
export function poolBuyFor(market, atomicIn, at = {}) {
  const x = BigInt(at.reserveAtomic ?? market.reserveAtomic)
  const y = BigInt(at.reserveUnits ?? market.poolUnits)
  const terms = poolTermsFor(market)
  const fillAt = (lpBps, creatorBps = terms.creatorBps) => poolBuyFill({ reserveAtomic: x, reserveUnits: y, atomicIn, ...terms, creatorBps, lpBps })
  const t = poolLpFeeTermsFor(market)
  if (!t) return fixedLpFields(fillAt(terms.lpBps))
  return dynamicPoolFill(market, t, x, y, fillAt)
}

/** A pool SELL of `units` of this market, with every fee it locked (see poolBuyFor). */
export function poolSellFor(market, units, at = {}) {
  const x = BigInt(at.reserveAtomic ?? market.reserveAtomic)
  const y = BigInt(at.reserveUnits ?? market.poolUnits)
  const terms = poolTermsFor(market)
  const fillAt = (lpBps, creatorBps = terms.creatorBps) => poolSellFill({ reserveAtomic: x, reserveUnits: y, units, ...terms, creatorBps, lpBps })
  const t = poolLpFeeTermsFor(market)
  if (!t) return fixedLpFields(fillAt(terms.lpBps))
  return dynamicPoolFill(market, t, x, y, fillAt)
}

/**
 * The LP fee a pool trade of this market pays right now, for a trade too
 * small to move the price, and the most it can be: { baseFeeBps,
 * variableFeeBps, lpFeeBps, maxLpFeeBps, totalBps, maxTotalBps, volatilityBps }.
 */
export function poolLpFeeNow(market) {
  const P = platformBpsFor(market)
  const C = poolCreatorBpsFor(market)
  const t = poolLpFeeTermsFor(market)
  if (!t) {
    const lp = lpBpsFor(market)
    return { kind: lp > 0n ? 'fixed' : 'none', baseFeeBps: lp, variableFeeBps: 0n, lpFeeBps: lp, maxLpFeeBps: lp, totalBps: P + C + lp, maxTotalBps: P + C + lp, volatilityBps: 0n }
  }
  const room = feeRoom({ platformBps: P, creatorBps: C, baseFeeBps: BigInt(t.baseFeeBps), capBps: lockedCapBps(t) })
  const varCap = minBig(BigInt(t.variableCapBps), room.variableRoomBps)
  let variable = 0n
  let volatilityBps = 0n
  const x = BigInt(market.reserveAtomic ?? 0n)
  const y = BigInt(market.poolUnits ?? 0n)
  if (market.graduated && x > 0n && y > 0n) {
    const refs = updateReferences(market.lpFeeState ?? freshFeeState(), lpHeightOf(market), y, x, t)
    volatilityBps = volatilityAt(refs, y, x, t)
    variable = minBig(variableFeeForMeanSquare(volatilityBps * volatilityBps, t), room.variableRoomBps)
  }
  return {
    kind: 'dynamic',
    baseFeeBps: room.baseFeeBps,
    variableFeeBps: variable,
    lpFeeBps: room.baseFeeBps + variable,
    maxLpFeeBps: room.baseFeeBps + varCap,
    totalBps: P + room.creatorBps + room.baseFeeBps + variable,
    maxTotalBps: P + room.creatorBps + room.baseFeeBps + varCap,
    volatilityBps,
    atHeight: lpHeightOf(market),
  }
}

/**
 * What a curve buy of `cost` is charged, split by where each part goes. The
 * platform and creator parts are floored separately, so each is exactly what
 * its own rate says and the total is their sum.
 */
export function curveCharge(cost, platformBps = FEES.buyBps, creatorBps = 0n) {
  const c = big(cost, 'cost')
  const platform = (c * big(platformBps, 'platformBps')) / BPS
  const creator = (c * big(creatorBps, 'creatorBps')) / BPS
  return { platformFeeAtomic: platform, creatorFeeAtomic: creator, totalAtomic: c + platform + creator }
}

/** Platform basis points left after a rewards-tier discount (a percent of the fee). */
export const discountedBps = (bps, discountPct = 0n) => {
  const b = big(bps, 'bps')
  const pct = BigInt(discountPct ?? 0n)
  if (pct <= 0n) return b
  if (pct >= 100n) return 0n
  return b - (b * pct) / 100n
}

/** Cost in atomic units of taking `units` off the curve, fee excluded. */
export function curveCost({ basePrice, slope, sold, units }) {
  const p0 = big(basePrice, 'basePrice')
  const k = big(slope, 'slope')
  const s = big(sold, 'sold')
  const n = big(units, 'units')
  if (n === 0n) return 0n
  return n * p0 + k * (n * s + (n * (n - 1n)) / 2n)
}

/** Atomic units returned for putting `units` back on the curve, fee excluded. */
export function curveProceeds({ basePrice, slope, sold, units }) {
  const n = big(units, 'units')
  const s = big(sold, 'sold')
  if (n > s) throw new Error('cannot sell more units than the curve has sold')
  return curveCost({ basePrice, slope, sold: s - n, units: n })
}

/** Reserve the curve holds once `sold` units are gone. */
export const curveReserveAt = ({ basePrice, slope, sold }) =>
  curveCost({ basePrice, slope, sold: 0n, units: sold })

/** The platform's curve fee on `cost`. `bps` defaults to the floor in force. */
export const buyFee = (cost, bps = FEES.buyBps) => (big(cost, 'cost') * big(bps, 'bps')) / BPS

export const buyTotal = (cost, bps = FEES.buyBps) => big(cost, 'cost') + buyFee(cost, bps)

/**
 * Largest number of units buyable on the curve for `budget` atomic units,
 * fees included, without exceeding `available`.
 * Exact integer binary search - no floating point, no drift.
 */
export function curveUnitsForBudget({
  basePrice,
  slope,
  sold,
  budget,
  available,
  platformBps = FEES.buyBps,
  creatorBps = 0n,
}) {
  const cap = big(available, 'available')
  const b = big(budget, 'budget')
  if (cap === 0n) return 0n
  let lo = 0n
  let hi = cap
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n
    const total = curveCharge(curveCost({ basePrice, slope, sold, units: mid }), platformBps, creatorBps).totalAtomic
    if (total <= b) lo = mid
    else hi = mid - 1n
  }
  return lo
}

/**
 * Units the pool gives for `atomicIn`, plus what was actually spent.
 *
 * The platform fee, the creator fee and the LP cut are taken off the top
 * before the swap is priced. The platform and creator parts leave the pool.
 * `lpBps` is 0 on every market created now (no LP cut, 2026-10-16), so the
 * reserve grows by exactly spend - platform - creator. Only a legacy market
 * with a locked LP cut adds that cut to the reserve on top of the swap.
 */
export function poolBuyFill({
  reserveAtomic,
  reserveUnits,
  atomicIn,
  platformBps = FEES.buyBps,
  creatorBps = 0n,
  lpBps = 0n,
  splits = null,
}) {
  const x = big(reserveAtomic, 'reserveAtomic')
  const y = big(reserveUnits, 'reserveUnits')
  const paid = big(atomicIn, 'atomicIn')
  if (paid === 0n) throw new Error('nothing to buy with')
  if (x === 0n || y === 0n) throw new Error('pool is empty')

  const P = big(platformBps, 'platformBps')
  const L = big(lpBps, 'lpBps')
  const outsideBps = P + big(creatorBps, 'creatorBps')
  if (outsideBps + L >= BPS) throw new Error('fees cannot take the whole payment')
  const effective = paid - (paid * outsideBps) / BPS - (paid * L) / BPS
  if (effective <= 0n) throw new Error('payment is entirely consumed by fees')

  const unitsOut = (y * effective) / (x + effective)
  if (unitsOut <= 0n) {
    const needed = ceilDiv(x, y - 1n)
    throw new Error(
      `payment too small to buy a single unit; one unit needs about ${needed} atomic units at this pool price`,
    )
  }
  if (unitsOut >= y) throw new Error('payment would drain the pool')

  // Charge only what those units actually needed, refund the rest.
  // spent * (BPS - all fees) / BPS >= usedEffective, and each fee below is
  // floored, so what is left for the swap still covers the units.
  const minEffective = ceilDiv(unitsOut * x, y - unitsOut)
  const usedEffective = minEffective < effective ? minEffective : effective
  const spent = ceilDiv(usedEffective * BPS, BPS - outsideBps - L)
  const spentFinal = spent < paid ? spent : paid
  const outsideFinal = (spentFinal * outsideBps) / BPS
  const lpFee = (spentFinal * L) / BPS
  // Everything not leaving as platform or creator fee stays in the pool: the
  // swap input plus the LP cut.
  const keptByPool = spentFinal - outsideFinal
  // The platform's part is floored on its own rate; the creator gets the rest
  // of what was taken off the top, so the two always add up exactly.
  const platformFee = (spentFinal * P) / BPS
  const creatorFee = outsideFinal - platformFee
  const parts = splitCreatorFee(creatorFee, splits)

  return {
    unitsOut,
    spentAtomic: spentFinal,
    refundableAtomic: paid - spentFinal,
    platformBps: P,
    creatorBps: big(creatorBps, 'creatorBps'),
    lpBps: L,
    platformFeeAtomic: platformFee,
    creatorFeeAtomic: creatorFee,
    creatorPartsAtomic: parts,
    lpFeeAtomic: lpFee,
    swapInAtomic: keptByPool - lpFee,
    nextReserveAtomic: x + keptByPool,
    nextReserveUnits: y - unitsOut,
  }
}

/**
 * Atomic units the pool pays out for selling `units` into it.
 *
 * The gross is priced on the curve x*y=k; the platform part, the creator part
 * and the LP cut are each floored on the gross. The LP cut never leaves the
 * pool: the reserve falls by the gross less the LP cut, so it ends exactly
 * the LP cut higher than a sale without one would leave it.
 */
export function poolSellFill({
  reserveAtomic,
  reserveUnits,
  units,
  platformBps = FEES.buyBps,
  creatorBps = 0n,
  lpBps = 0n,
  splits = null,
}) {
  const x = big(reserveAtomic, 'reserveAtomic')
  const y = big(reserveUnits, 'reserveUnits')
  const u = big(units, 'units')
  if (u === 0n) throw new Error('nothing to sell')
  if (x === 0n || y === 0n) throw new Error('pool is empty')

  const gross = (x * u) / (y + u)
  if (gross <= 0n) throw new Error('sale too small to return a single atomic unit')
  const platformFee = (gross * big(platformBps, 'platformBps')) / BPS
  const creatorFee = (gross * big(creatorBps, 'creatorBps')) / BPS
  const lpFee = (gross * big(lpBps, 'lpBps')) / BPS
  const parts = splitCreatorFee(creatorFee, splits)

  return {
    grossAtomic: gross,
    platformBps: big(platformBps, 'platformBps'),
    creatorBps: big(creatorBps, 'creatorBps'),
    lpBps: big(lpBps, 'lpBps'),
    platformFeeAtomic: platformFee,
    creatorFeeAtomic: creatorFee,
    creatorPartsAtomic: parts,
    lpFeeAtomic: lpFee,
    netAtomic: gross - platformFee - creatorFee - lpFee,
    nextReserveAtomic: x - gross + lpFee,
    nextReserveUnits: y + u,
  }
}

/** Units the pool gives for `atomicIn` - quote form, no state change. */
export const poolQuoteBuy = (args) => poolBuyFill(args).unitsOut

/**
 * Every fee this market charges, per venue, in basis points: the figures a
 * buyer is shown before paying and the figures the engine charges. One
 * function so the disclosure and the charge cannot drift apart.
 */
export function marketFees(market) {
  const creator = creatorBpsFor(market)
  const platform = platformBpsFor(market)
  const splits = splitsFor(market)
  // Each split as basis points of the trade, for display. Settlement splits
  // the atomic creator fee itself (splitCreatorFee), never these figures.
  const ofTrade = (name) => (creator * BigInt(splits[name] ?? 0)) / BPS
  const toRewards = ofTrade('rewards')
  const lp = lpBpsFor(market)
  const poolCreator = poolCreatorBpsFor(market)
  const curve = {
    buyBps: platform + creator,
    sellBps: platform + creator,
    platformBps: platform,
    creatorBps: creator,
    lpBps: 0n,
  }
  // Owner decisions 2026-10-14 and 2026-10-16: one platform fee (1%) on
  // every trade of every token and the creator part (0-4% for markets created
  // from 2026-10-29, 0-5% before) on every trade,
  // curve and pool alike; no LP cut. A legacy market that locked the 25 bps
  // LP cut (2026-10-15 build) pays it on pool trades and has its pool creator
  // part clamped to fit the 6% ceiling it was created under (poolCreatorBpsFor). The network exit
  // fee is separate.
  // A market with the dynamic LP fee (owner decision 2026-10-20): the pool
  // figures are the base rate; the variable part (0 on a quiet pool, at most
  // `maxBuyBps - buyBps`) rides on top and is stated per trade.
  const dyn = poolLpFeeTermsFor(market)
  const base = dyn ? BigInt(dyn.baseFeeBps) : lp
  const dynMax = dyn ? poolLpFeeNow({ ...market, graduated: false }).maxLpFeeBps : base
  const pool = {
    buyBps: platform + base + poolCreator,
    sellBps: platform + base + poolCreator,
    platformBps: platform,
    creatorBps: poolCreator,
    lpBps: base,
    ...(dyn ? { lpFeeKind: 'dynamic', baseFeeBps: base, maxLpFeeBps: dynMax, maxBuyBps: platform + dynMax + poolCreator, maxSellBps: platform + dynMax + poolCreator } : {}),
    ...(poolCreator < creator ? { creatorClampedFromBps: creator } : {}),
  }
  return {
    platformBps: platform,
    creatorBps: creator,
    lpBps: base,
    ...(dyn
      ? {
          lpFee: {
            kind: 'dynamic',
            baseFeeBps: base,
            variableControl: BigInt(dyn.variableControl),
            variableCapBps: BigInt(dyn.variableCapBps),
            maxLpFeeBps: dynMax,
            halfLifeBlocks: BigInt(dyn.halfLifeBlocks),
            filterBlocks: BigInt(dyn.filterBlocks),
            maxVolatilityBps: BigInt(dyn.maxVolatilityBps),
            ...(dyn.creatorDeclaredBps !== undefined ? { creatorDeclaredBps: BigInt(dyn.creatorDeclaredBps) } : {}),
          },
        }
      : {}),
    poolCreatorBps: poolCreator,
    totalBps: platform + creator,
    poolTotalBps: platform + base + poolCreator,
    splits: Object.fromEntries(Object.entries(splits).map(([k, v]) => [k, BigInt(v)])),
    splitsFixed: true,
    curve,
    // Equal to `curve` on every market created now; differs only on a legacy
    // market with a locked LP cut, which stays in the pool's reserve.
    pool,
    toHolderRewardsBps: toRewards,
    // Everything not sent to holder rewards is the creator's, including the
    // share of a name this book no longer pays (see splitCreatorFee).
    toCreatorBps: creator - toRewards,
    // Every figure above was fixed when the market was created and can never
    // change for it, not even by the operator (owner decision 2026-10-14).
    locked: true,
  }
}

/**
 * One quote surface for the whole market lifetime. The caller does not need to
 * know which phase the market is in.
 *
 * `platformDiscountPct` is the buyer's rewards-tier discount. It applies to
 * the platform's curve fee only: the creator's fee is theirs, not ours to
 * waive, and is charged in full.
 */
export function quoteBuy(market, atomicIn, { platformDiscountPct = 0n, terminalBps = 0n } = {}) {
  const t = terminalBpsChecked(terminalBps)
  if (t === 0n) {
    const q = padQuoteBuy(market, atomicIn, { platformDiscountPct })
    return { ...q, padSpentAtomic: q.spentAtomic, ...noTerminalFee() }
  }
  // A terminal buy (docs/fees.md, "Terminal fee"): the pad trade gets the
  // largest budget whose spend plus the terminal fee on that spend fits in
  // what was paid, so pad + terminal never exceeds atomicIn. The terminal fee
  // is floored on the pad spend (platform + creator + cost, i.e. everything
  // the pad trade costs) and leaves as platform revenue; nothing of it enters
  // the reserve. `spentAtomic` is the TOTAL, so the buyer's signed price
  // limit and the change owed both include the terminal fee.
  const paid = big(atomicIn, 'atomicIn')
  const pad = padQuoteBuy(market, (paid * BPS) / (BPS + t), { platformDiscountPct })
  const fee = terminalFeeOn(pad.spentAtomic, t)
  const spent = pad.spentAtomic + fee
  return { ...pad, padSpentAtomic: pad.spentAtomic, spentAtomic: spent, refundableAtomic: paid - spent, terminalBps: t, terminalFeeAtomic: fee }
}

/** The terminal fee on `atomic` (a buy's pad spend or a sell's gross), floored. */
export const terminalFeeOn = (atomic, bps) => (big(atomic, 'atomic') * big(bps, 'terminalBps')) / BPS

const terminalBpsChecked = (bps) => {
  const t = BigInt(bps ?? 0n)
  if (t < 0n || t >= BPS) throw new Error('the terminal fee must be between 0 and 100%')
  return t
}
const noTerminalFee = () => ({ terminalBps: 0n, terminalFeeAtomic: 0n })

function padQuoteBuy(market, atomicIn, { platformDiscountPct = 0n } = {}) {
  const creatorBps = creatorBpsFor(market)
  const splits = splitsFor(market)
  if (market.graduated) {
    return { venue: 'pool', ...poolBuyFor(market, atomicIn) }
  }
  const platformBps = discountedBps(platformBpsFor(market), platformDiscountPct)
  const available = BigInt(market.graduateAt) - BigInt(market.sold)
  const units = curveUnitsForBudget({
    basePrice: market.basePrice,
    slope: market.slope,
    sold: market.sold,
    budget: atomicIn,
    available,
    platformBps,
    creatorBps,
  })
  if (units === 0n) {
    throw new Error('payment is below the price of one unit at the current curve position')
  }
  const cost = curveCost({
    basePrice: market.basePrice,
    slope: market.slope,
    sold: market.sold,
    units,
  })
  const charge = curveCharge(cost, platformBps, creatorBps)
  const parts = splitCreatorFee(charge.creatorFeeAtomic, splits)
  return {
    venue: 'curve',
    unitsOut: units,
    spentAtomic: charge.totalAtomic,
    refundableAtomic: BigInt(atomicIn) - charge.totalAtomic,
    platformBps,
    creatorBps,
    platformFeeAtomic: charge.platformFeeAtomic,
    creatorFeeAtomic: charge.creatorFeeAtomic,
    creatorPartsAtomic: parts,
    // No LP cut on the curve: there is no pool to provide liquidity to yet.
    lpBps: 0n,
    lpFeeAtomic: 0n,
    nextReserveAtomic: BigInt(market.reserveAtomic) + cost,
    nextReserveUnits: 0n,
  }
}

export function quoteSell(market, units, exitFeeAtomic = FEES.exitAtomic, { terminalBps = 0n, withdrawalBps = 0n } = {}) {
  const t = terminalBpsChecked(terminalBps)
  const q = padQuoteSell(market, units, exitFeeAtomic)
  // A terminal sell: the terminal fee is floored on the GROSS proceeds, like
  // the platform and creator parts, and comes out of what the seller is paid.
  // The reserve moves exactly as for a pad sell. `payoutAtomic` is net of it,
  // so the seller's signed floor (minProceeds) includes the terminal fee.
  const fee = terminalFeeOn(q.grossAtomic, t)
  const netAtomic = q.netAtomic - fee
  const payout = netAtomic - q.exitFeeAtomic
  const result = { ...q, netAtomic, payoutAtomic: payout, payable: payout > 0n, terminalBps: t, terminalFeeAtomic: fee }
  if (BigInt(withdrawalBps) === 0n) return result
  const w = withdrawalBreakdown({ amountAtomic: netAtomic, networkFeeAtomic: q.exitFeeAtomic, withdrawalBps })
  return { ...result, withdrawalBps: w.withdrawalBps, withdrawalFeeAtomic: w.withdrawalFeeAtomic, payoutAtomic: w.payoutAtomic, payable: w.payable }
}

function padQuoteSell(market, units, exitFeeAtomic = FEES.exitAtomic) {
  // The exit fee is passed in rather than read from config, because a flat
  // constant was measured losing money on every payout. The book supplies a
  // figure learned from what payouts actually cost. Defaulting to the config
  // value keeps this function usable on its own and in tests.
  const exitFee = BigInt(exitFeeAtomic)
  const u = big(units, 'units')
  const creatorBps = creatorBpsFor(market)
  const splits = splitsFor(market)
  if (market.graduated) {
    const fill = poolSellFor(market, u)
    const net = fill.netAtomic - exitFee
    return {
      venue: 'pool',
      ...fill,
      exitFeeAtomic: exitFee,
      payoutAtomic: net,
      payable: net > 0n,
    }
  }
  const gross = curveProceeds({
    basePrice: market.basePrice,
    slope: market.slope,
    sold: market.sold,
    units: u,
  })
  // Before 2026-10-14 a curve sell paid only the network exit fee. It now pays
  // the same platform 1% and creator part as every other trade, each floored
  // on the gross proceeds, exactly as a pool sell is.
  const platformBps = platformBpsFor(market)
  const platformFee = (gross * platformBps) / BPS
  const creatorFee = (gross * creatorBps) / BPS
  const parts = splitCreatorFee(creatorFee, splits)
  const netAtomic = gross - platformFee - creatorFee
  const net = netAtomic - exitFee
  return {
    venue: 'curve',
    grossAtomic: gross,
    platformBps,
    creatorBps,
    platformFeeAtomic: platformFee,
    creatorFeeAtomic: creatorFee,
    creatorPartsAtomic: parts,
    lpBps: 0n,
    lpFeeAtomic: 0n,
    netAtomic,
    exitFeeAtomic: exitFee,
    payoutAtomic: net,
    payable: net > 0n,
    nextReserveAtomic: BigInt(market.reserveAtomic) - gross,
    nextReserveUnits: 0n,
  }
}

/**
 * The price discontinuity at graduation.
 *
 * The curve's last unit costs `basePrice + slope * (graduateAt - 1)`. The
 * pool's first unit costs `reserve / poolUnits`. Nothing makes those two equal
 * unless the supply held back was chosen to make them equal — and if they are
 * not, whoever buys just after graduation pays a different price from whoever
 * bought seconds earlier, for no reason anyone could explain.
 *
 * The defaults originally produced a 2.02x jump: 0.0001 XMR for the last curve
 * unit, 0.000202 for the first pool unit. That is not a market move, it is an
 * artifact of dividing a reserve sized for 200,000 units across only 50,000.
 * On launch day it would read as a rug.
 */
export function graduationJump({ supply, graduateAt, basePrice, slope }) {
  const g = big(graduateAt, 'graduateAt')
  const poolUnits = big(supply, 'supply') - g
  if (poolUnits <= 0n || g === 0n) return null
  const lastCurvePrice = big(basePrice, 'basePrice') + big(slope, 'slope') * (g - 1n)
  const reserve = curveReserveAt({ basePrice, slope, sold: g })
  const poolOpenPrice = reserve / poolUnits
  if (lastCurvePrice === 0n) return null
  return {
    lastCurvePriceAtomic: lastCurvePrice,
    poolOpenPriceAtomic: poolOpenPrice,
    reserveAtGraduationAtomic: reserve,
    poolUnits,
    // In basis points, signed: positive means the pool opens above the curve.
    jumpBps: ((poolOpenPrice - lastCurvePrice) * 10_000n) / lastCurvePrice,
  }
}

/**
 * The supply that makes graduation seamless: hold back exactly enough units
 * that the reserve divided across them lands on the curve's final price.
 */
export function smoothSupplyFor({ graduateAt, basePrice, slope }) {
  const g = big(graduateAt, 'graduateAt')
  const lastCurvePrice = big(basePrice, 'basePrice') + big(slope, 'slope') * (g - 1n)
  if (lastCurvePrice === 0n) return g * 2n
  const reserve = curveReserveAt({ basePrice, slope, sold: g })
  // Rounded up, so the pool opens at or a hair below the last curve price,
  // never above it (reserve / poolUnits <= lastCurvePrice).
  const poolUnits = ceilDiv(reserve, lastCurvePrice)
  return g + (poolUnits > 0n ? poolUnits : 1n)
}

/** How far the price may jump at graduation before we refuse the market. */
export const MAX_GRADUATION_JUMP_BPS = 500n // 5%

/**
 * Reject curve parameters that produce a market nobody can trade.
 * Returns the derived figures a creator should see before paying the fee.
 */
export function validateCurve({ supply, graduateAt, basePrice, slope }) {
  const s = big(supply, 'supply')
  const g = big(graduateAt, 'graduateAt')
  const p0 = big(basePrice, 'basePrice')
  const k = big(slope, 'slope')
  if (g >= s) {
    throw new Error('the market must hold some supply back for the pool it graduates into')
  }
  if (g === 0n) throw new Error('graduateAt must be at least one unit')

  const topCurvePrice = p0 + k * (g - 1n)
  if (topCurvePrice > MIN_BUY_ATOMIC) {
    throw new Error(
      `at graduation one unit would cost ${topCurvePrice} atomic units, more than the ${MIN_BUY_ATOMIC} minimum buy, so the last buyers could not buy a whole unit. Lower the slope or raise the supply.`,
    )
  }

  const reserveAtGraduation = curveReserveAt({ basePrice: p0, slope: k, sold: g })
  const poolUnits = s - g
  const poolPrice = reserveAtGraduation / poolUnits
  if (poolPrice > MIN_BUY_ATOMIC) {
    throw new Error(
      `after graduation one unit would cost about ${poolPrice} atomic units, more than the ${MIN_BUY_ATOMIC} minimum buy. Hold back more supply for the pool.`,
    )
  }

  // A market whose price leaps the instant it graduates is a market that will
  // be accused of rugging, and the accusation would be reasonable. Refuse it
  // at creation, and say what supply would fix it.
  const jump = graduationJump({ supply: s, graduateAt: g, basePrice: p0, slope: k })
  if (jump) {
    const magnitude = jump.jumpBps < 0n ? -jump.jumpBps : jump.jumpBps
    if (magnitude > MAX_GRADUATION_JUMP_BPS) {
      const suggested = smoothSupplyFor({ graduateAt: g, basePrice: p0, slope: k })
      throw new Error(
        `the price would jump ${Number(jump.jumpBps) / 100}% the moment this market graduates, ` +
          `from ${jump.lastCurvePriceAtomic} to ${jump.poolOpenPriceAtomic} atomic units per unit. ` +
          `Hold back more supply: a total supply of about ${suggested} would make graduation seamless.`,
      )
    }
  }

  return {
    supply: s,
    graduateAt: g,
    basePrice: p0,
    slope: k,
    firstUnitAtomic: p0,
    topCurveUnitAtomic: topCurvePrice,
    reserveAtGraduationAtomic: reserveAtGraduation,
    poolUnits,
    poolOpeningUnitAtomic: poolPrice,
    graduationJumpBps: jump?.jumpBps ?? 0n,
    smoothSupply: smoothSupplyFor({ graduateAt: g, basePrice: p0, slope: k }),
  }
}

/**
 * The graduation point of a curve: the fewest units whose curve reserve
 * reaches `targetAtomic`. Graduation is defined by money, not by units (owner
 * decision 2026-10-14: every market graduates at 20 XMR of reserve), so this
 * turns that amount into the unit count the engine compares `sold` against.
 * Because units are whole, the reserve at graduation is the target plus less
 * than one unit's price: reserve(g - 1) < target <= reserve(g).
 *
 * The reserve counted is what the curve owes, curveReserveAt(g). No fee is
 * ever kept in the reserve, so fees can neither hasten nor delay graduation.
 */
export function graduationPointFor({ basePrice, slope, targetAtomic }) {
  const p0 = big(basePrice, 'basePrice')
  const k = big(slope, 'slope')
  const target = big(targetAtomic, 'graduation reserve')
  if (target === 0n) throw new Error('the graduation reserve must be more than zero')
  if (p0 === 0n && k === 0n) throw new Error('a curve whose every unit is free can never reach its graduation reserve')
  const at = (n) => curveReserveAt({ basePrice: p0, slope: k, sold: n })
  let hi = 1n
  while (at(hi) < target) hi *= 2n
  let lo = 1n
  while (lo < hi) {
    const mid = (lo + hi) / 2n
    if (at(mid) >= target) hi = mid
    else lo = mid + 1n
  }
  return lo
}

/**
 * The curve a NEW market is created with: graduateAt derived from the
 * graduation reserve, supply either the creator's or, when omitted, the
 * smooth supply for that graduation point. Refuses, with the reason:
 *   - a graduateAt that is not the derived one (it is not the creator's to set)
 *   - a supply that cannot reach the graduation reserve with units to spare
 *     for the pool
 *   - everything validateCurve refuses (top price above the minimum buy,
 *     pool price above it, a graduation jump over 5%)
 *   - a supply so small that the pool would open above the last curve price:
 *     the price must never jump UP the moment a market graduates, so the
 *     last curve buyer never paid less than the next pool buyer. Downward
 *     (more supply held back) stays within validateCurve's 5%.
 * Existing markets keep the graduateAt they were stored with; this runs only
 * at creation.
 */
export function deriveCurve({ supply, graduateAt, basePrice, slope }, targetAtomic) {
  const p0 = big(basePrice, 'basePrice')
  const k = big(slope, 'slope')
  const g = graduationPointFor({ basePrice: p0, slope: k, targetAtomic })
  if (graduateAt !== undefined && graduateAt !== null && big(graduateAt, 'graduateAt') !== g) {
    throw new Error(
      `graduateAt is not set by the creator: every market graduates when its curve reserve reaches ${targetAtomic} atomic units, ` +
        `which on this curve is unit ${g}. Leave graduateAt out.`,
    )
  }
  const s = supply === undefined || supply === null ? smoothSupplyFor({ graduateAt: g, basePrice: p0, slope: k }) : big(supply, 'supply')
  if (g >= s) {
    throw new Error(
      `this curve reaches its ${targetAtomic} atomic unit graduation reserve only at unit ${g}, ` +
        `which needs a supply above ${g} so some is held back for the pool; ` +
        `about ${smoothSupplyFor({ graduateAt: g, basePrice: p0, slope: k })} would make graduation seamless`,
    )
  }
  const v = validateCurve({ supply: s, graduateAt: g, basePrice: p0, slope: k })
  if (v.poolOpeningUnitAtomic > v.topCurveUnitAtomic) {
    throw new Error(
      `with a supply of ${s} the pool would open at ${v.poolOpeningUnitAtomic} atomic units per unit, above the ` +
        `${v.topCurveUnitAtomic} the last curve buyer paid. Hold back more supply: about ` +
        `${smoothSupplyFor({ graduateAt: g, basePrice: p0, slope: k })} makes graduation seamless.`,
    )
  }
  return { ...v, graduationReserveAtomic: big(targetAtomic, 'graduation reserve') }
}

/**
 * Sealed-bid clearing. Every bid in the window pays the SAME price, so being
 * first buys nothing and there is nothing for a sniper to race.
 *
 * Bids carry an optional per-unit limit. Any bid whose limit falls below the
 * clearing price is dropped and refunded in full, which changes total demand
 * and therefore the clearing price, so this repeats until the set is stable.
 * It always terminates because each pass can only drop bids.
 *
 * A bid is also dropped when its fill would be DUST: worth less than
 * `minFillValueAtomic` at the clearing price. The book passes a multiple of
 * the exit fee, because a note worth less than the fee to sell it can never
 * be sold, and refunding the bid is strictly better than issuing an asset that
 * is trapped on arrival.
 *
 * Scope, stated precisely because it was first overstated: this stops notes
 * that are dust AT ISSUE. The one-unit dust notes the simulation found were
 * not that — each was worth 1.8-6x this floor when issued and fell below the
 * exit fee when its market dropped 74-92%. No issuance rule can protect a
 * holder from the price falling; that is the regressive flat exit fee, see
 * docs/simulation.md sections 4 and 7. The check lives inside the stabilising loop, not after it,
 * because clearing is uniform: a dust bid's money raises the price everyone
 * pays, so it must leave BEFORE the price is fixed. Dropping bids only lowers
 * the price, so survivors get more units and the loop still terminates.
 *
 * @param {object} market  current market state
 * @param {Array<{id: string, atomic: bigint, maxPricePerUnit: bigint}>} bids
 * @param {{minFillValueAtomic?: bigint}} [opts]
 */
export function clearBatch(market, bids, { minFillValueAtomic = 0n } = {}) {
  let included = bids.filter((b) => big(b.atomic, 'bid amount') > 0n)
  const excluded = []
  // The same fees as a continuous buy on this venue, creator fee included, so
  // a sealed window is never a way around what the market charges.
  const creatorBps = creatorBpsFor(market)
  const platformBps = platformBpsFor(market)
  let poolLp = null

  for (let pass = 0; pass < bids.length + 1; pass++) {
    if (included.length === 0) {
      return { clearingPriceAtomic: 0n, totalUnits: 0n, fills: [], excluded, passes: pass }
    }
    const total = included.reduce((sum, b) => sum + BigInt(b.atomic), 0n)

    let units
    if (market.graduated || market.venueMode === 'pool') {
      // On a market with the dynamic LP fee the whole window is ONE trade:
      // every bid pays the LP rate the window's total takes the price through.
      const whole = poolBuyFor(market, total)
      units = whole.unitsOut
      poolLp = whole.lpDynamic ? { lpBps: whole.lpBps, baseFeeBps: whole.baseFeeBps, variableFeeBps: whole.variableFeeBps, maxLpFeeBps: whole.maxLpFeeBps, maxFeeBps: whole.maxFeeBps, volatilityBps: whole.volatilityBps, lpFeeRefs: whole.lpFeeRefs, lpFeeHeight: whole.lpFeeHeight } : null
    } else {
      units = curveUnitsForBudget({
        basePrice: market.basePrice,
        slope: market.slope,
        sold: market.sold,
        budget: total,
        available: BigInt(market.graduateAt) - BigInt(market.sold),
        platformBps,
        creatorBps,
      })
    }
    if (units === 0n) {
      // Not even one unit at any size: everybody is refunded, nobody is filled.
      return {
        clearingPriceAtomic: 0n,
        totalUnits: 0n,
        fills: [],
        excluded: [...excluded, ...included.map((b) => ({ ...b, reason: 'the window did not raise enough to buy a single unit' }))],
        passes: pass,
      }
    }

    // One price for everyone: what the marginal unit actually cost.
    const clearing = total / units

    // A limit of 0 still reads as "no limit" here, for bids locked before the
    // book started refusing limitless sealed orders (red team A8, see
    // Book.submitOrder). New sealed bids cannot reach this with 0.
    const withinLimit = (b) =>
      BigInt(b.maxPricePerUnit ?? 0n) === 0n || BigInt(b.maxPricePerUnit) >= clearing
    const fillValue = (b) => (BigInt(b.atomic) / clearing) * clearing
    const notDust = (b) => minFillValueAtomic === 0n || fillValue(b) >= minFillValueAtomic
    const survivors = included.filter((b) => withinLimit(b) && notDust(b))
    if (survivors.length !== included.length) {
      for (const b of included) {
        if (survivors.includes(b)) continue
        excluded.push({
          ...b,
          reason: !withinLimit(b)
            ? `the window cleared at ${clearing} per unit, above this bid's ${b.maxPricePerUnit} limit`
            : `at the clearing price of ${clearing} per unit this bid would buy holdings worth ${fillValue(b)}, too little to ever sell after the exit fee; refunded rather than issued as a note that could never be sold`,
        })
      }
      included = survivors
      continue
    }

    // Stable. Each bid buys as many WHOLE units as its money covers at the one
    // clearing price.
    //
    // This deliberately does not distribute a rounding remainder. Any scheme
    // for handing out a leftover unit has to pick somebody, and every tie-break
    // available (first seen, largest bid, lowest id) is an advantage bought by
    // something other than price — which is the exact thing a sealed-bid window
    // exists to eliminate. Two equal bids therefore always receive equal units,
    // and a leftover unit simply stays unsold.
    const fills = included.map((b) => {
      const atomic = BigInt(b.atomic)
      const unitsOut = atomic / clearing
      const spent = unitsOut * clearing
      return {
        id: b.id,
        atomic,
        units: unitsOut,
        spentAtomic: spent,
        refundableAtomic: atomic - spent,
      }
    })

    return {
      clearingPriceAtomic: clearing,
      totalUnits: units,
      totalAtomic: total,
      ...(poolLp ? { poolLp } : {}),
      fills: fills.filter((f) => f.units > 0n),
      excluded: [
        ...excluded,
        ...fills
          .filter((f) => f.units === 0n)
          .map((f) => ({ ...f, reason: 'this bid was too small to receive a whole unit at the clearing price' })),
      ],
      passes: pass + 1,
    }
  }
  throw new Error('sealed-bid clearing failed to stabilise')
}

/**
 * Fees inside one sealed-bid fill of `spentAtomic`, at the same rates as a
 * continuous buy on the same venue. On the curve the fee is inside the price
 * (`spent = cost * (1 + rate)`) and none of it stays in the reserve; on the
 * pool the platform and creator parts come off the top and leave, and the LP
 * cut stays in the reserve with the swap input (`intoReserveAtomic`).
 */
export function clearingFees(market, spentAtomic, poolLp = null) {
  const s = big(spentAtomic, 'spentAtomic')
  const creator = creatorBpsFor(market)
  const splits = splitsFor(market)
  const platform = platformBpsFor(market)
  if (market.graduated || market.venueMode === 'pool') {
    const t = poolTermsFor(market)
    // The window's one dynamic LP rate (clearBatch poolLp), else the locked fixed cut.
    const lpBps = poolLp ? BigInt(poolLp.lpBps) : t.lpBps
    const outside = (s * (platform + t.creatorBps)) / BPS
    const platformFee = (s * platform) / BPS
    const parts = splitCreatorFee(outside - platformFee, splits)
    return {
      venue: 'pool',
      platformBps: platform,
      creatorBps: t.creatorBps,
      lpBps,
      platformFeeAtomic: platformFee,
      creatorFeeAtomic: outside - platformFee,
      creatorPartsAtomic: parts,
      lpFeeAtomic: (s * lpBps) / BPS,
      intoReserveAtomic: s - outside,
      ...(poolLp ? { lpDynamic: true, baseFeeBps: BigInt(poolLp.baseFeeBps), variableFeeBps: BigInt(poolLp.variableFeeBps), maxLpFeeBps: poolLp.maxLpFeeBps, maxFeeBps: poolLp.maxFeeBps } : {}),
    }
  }
  const rate = platform + creator
  const fee = (s * rate) / (BPS + rate)
  const platformFee = rate === 0n ? 0n : (fee * platform) / rate
  const parts = splitCreatorFee(fee - platformFee, splits)
  return {
    venue: 'curve',
    platformBps: platform,
    creatorBps: creator,
    platformFeeAtomic: platformFee,
    creatorFeeAtomic: fee - platformFee,
    creatorPartsAtomic: parts,
    intoReserveAtomic: s - fee,
  }
}

/** Spot price of the next single unit, atomic units. */
export function spotPrice(market) {
  if (market.graduated) {
    const y = BigInt(market.poolUnits)
    if (y === 0n) return 0n
    return BigInt(market.reserveAtomic) / y
  }
  return BigInt(market.basePrice) + BigInt(market.slope) * BigInt(market.sold)
}
