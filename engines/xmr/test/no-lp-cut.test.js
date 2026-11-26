// Owner decision 2026-10-16 (tasks/owner-decisions-2026-10-16.md), which
// removes the LP part of the 2026-10-15 decision:
//
//   1. NO LP cut on pool trades. Every NEW market and every NEW pair locks
//      lp_bps 0. A pool trade (XMR pool buy and sell, sealed pool clearing,
//      the swap inside a zap in or out, a pair swap, every hop of a route)
//      pays 1% platform + the creator part, nothing else. Liquidity providers
//      earn no fee share; pools are seeded by the team.
//      Team decision 18 Oct narrows this to LAUNCHPAD pools: a coin-coin pair
//      is a liquidity pool and a new one locks a dynamic LP fee (terms v3,
//      test/pairs-dynamic-fee.test.mjs). Everything else here is unchanged.
//   2. The creator maximum on pools is back to the curve's: no 4.75% clamp on
//      new markets. The ceiling holds everywhere (6% then; 5% with a 4%
//      creator maximum since the owner decision of 2026-10-29, while a market
//      launched under 6% keeps its own terms).
//   3. Fees stay locked at creation: a market or pair a previous build created
//      with a locked 25 bps LP cut keeps paying it (and keeps its clamp) for
//      ever. Nothing turns a nonzero LP cut back on for a new market.
//   4. Graduation at 10 XMR stays (from 2026-10-15).
//
// Pure maths first (property tests over random terms on every venue,
// multi-hop routes included), then the book end to end.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  curveReserveAt,
  lpBpsFor,
  marketFees,
  poolBuyFill,
  poolCreatorBpsFor,
  poolSellFill,
  poolTermsFor,
  quoteBuy,
  quoteSell,
  clearingFees,
} from '../server/curve.js'
import { addZap, positionValue } from '../server/amm.js'
import { pairFeeParts, pairLpBps, pairSwapFill, pairTerms, termsHash } from '../server/pairs.js'
import { buildManifest, signManifest, verifyManifest } from '../server/guardians.js'
import { verifyReceipt } from '../server/receipts.js'
import { BOOT_CONFIG, rulesFrom } from '../server/rules.js'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { checkInvariants, summarize } from '../audit/invariants.mjs'
import {
  BPS,
  DEPOSIT_CONFIRMATIONS,
  GRADUATION_RESERVE_ATOMIC,
  LEGACY_GRADUATION_RESERVE_ATOMIC,
  LOCKED_MAX_TOTAL_BPS,
  MAX_TOTAL_BUY_BPS,
  POOL_LP_BPS,
} from '../server/config.js'
import { encodeReferralBindBody } from '../shared/ops-codec.js'
import { boot, buy, hex, keypair, lpAdd, sell, signOp } from './attack/helpers.mjs'
import { bootPairs, coin, makePair, pairLpAdd } from './attack/pair-helpers.mjs'

const XMR = 1_000_000_000_000n
const CEIL = MAX_TOTAL_BUY_BPS
// The ceiling a market launched before 2026-10-29 was created under, and keeps.
const OLD_CEIL = LOCKED_MAX_TOTAL_BPS
const LEGACY_LP = 25n
const rand = (n) => BigInt(crypto.randomInt(Number(n)))

/** A market object as the book builds it, with its locked terms. */
const poolMarket = ({ creatorBps = 100n, platformBps = 100n, lpBps = 0n, splits = { creator: 6_000, rewards: 4_000 }, x = 5n * XMR, y = 200_000n } = {}) => ({
  graduated: true,
  basePrice: 500_250n,
  slope: 495n,
  sold: 200_000n,
  graduateAt: 200_000n,
  reserveAtomic: x,
  poolUnits: y,
  platformBps,
  lpBps,
  feeSchedule: { totalBuyBps: String(platformBps + creatorBps), platformBps: String(platformBps), splits: creatorBps > 0n ? splits : {} },
  identity: { creator: { pubkey: 'c1'.repeat(32) } },
})

/** Pretend a previous build created this market with the 25 bps LP cut locked. */
const lockLegacyLp = (db, assetId) => db.prepare("UPDATE markets SET lp_bps = '25' WHERE asset_id = ?").run(assetId)

// ------------------------------------------------------------- constants

test('the shipped constants: 10 XMR graduation, no LP cut, 4% pool creator maximum, 5% ceiling', () => {
  assert.equal(GRADUATION_RESERVE_ATOMIC, 10n * XMR)
  assert.equal(POOL_LP_BPS, 0n)
  assert.equal(CEIL, 500n)
  assert.equal(OLD_CEIL, 600n)
  assert.equal(LEGACY_GRADUATION_RESERVE_ATOMIC, 20n * XMR)
  const r = rulesFrom(BOOT_CONFIG)
  assert.equal(r.fees.poolLpBps, '0')
  assert.equal(r.fees.poolCreatorMaxBps, '400')
  assert.equal(r.fees.creatorMaxBps, '400', 'the curve creator maximum is 4%, the same as the pool')
  assert.equal(r.graduation.reserveAtomic, String(10n * XMR))
  // No knob: the boot configuration has no LP field, and none can be passed in.
  assert.equal('poolLpBps' in BOOT_CONFIG, false)
  const forced = rulesFrom({ ...BOOT_CONFIG, poolLpBps: 25n })
  assert.equal(forced.fees.poolLpBps, '0')
  assert.equal(forced.fees.poolCreatorMaxBps, '400')
})

// ------------------------------------------------------------- the clamp

test('no clamp on new terms; the legacy 25 bps markets keep theirs', () => {
  for (const [creator, platform, lp, pool] of [
    [400n, 100n, 0n, 400n], // new standard terms: 4% creator is 4% in the pool too
    [375n, 100n, 0n, 375n],
    [0n, 100n, 0n, 0n],
    [400n, 0n, 0n, 400n], // an owner launch at 0% platform
    [500n, 100n, 0n, 500n], // launched under the old 6% ceiling: keeps its 5%
    [500n, 100n, LEGACY_LP, 475n], // a market locked with the cut: still clamped
    [450n, 100n, LEGACY_LP, 450n],
  ]) {
    const m = poolMarket({ creatorBps: creator, platformBps: platform, lpBps: lp })
    assert.equal(poolCreatorBpsFor(m), pool, `${creator}/${platform}/${lp}`)
    const f = marketFees(m)
    assert.equal(f.curve.buyBps, platform + creator, 'the curve charges the declared part')
    assert.equal(f.curve.lpBps, 0n)
    assert.equal(f.pool.buyBps, platform + lp + pool)
    assert.equal(f.pool.lpBps, lp)
    // A legacy market answers to the ceiling it was created under.
    const cap = lp > 0n || platform + creator > CEIL ? OLD_CEIL : CEIL
    assert.ok(f.pool.buyBps <= cap && f.curve.buyBps <= cap)
    assert.equal(f.pool.creatorClampedFromBps, pool < creator ? creator : undefined)
  }
  assert.equal(lpBpsFor({}), 0n)
})

// ------------------------------------------------------------- pool maths

test('pool buy: no LP cut, the reserve grows by exactly spend - platform - creator; quote equals the fill', () => {
  for (let i = 0; i < 200; i++) {
    const x = XMR / 10n + rand(20n * XMR)
    const y = 10_000n + rand(500_000n)
    const atomic = 1_000_000_000n + rand(XMR)
    const creatorBps = rand(501n)
    const f = poolBuyFill({ reserveAtomic: x, reserveUnits: y, atomicIn: atomic, platformBps: 100n, creatorBps })
    assert.equal(f.lpFeeAtomic, 0n)
    assert.equal(f.nextReserveAtomic - x, f.spentAtomic - f.platformFeeAtomic - f.creatorFeeAtomic)
    assert.equal(f.swapInAtomic, f.nextReserveAtomic - x)
    assert.ok(f.nextReserveAtomic * f.nextReserveUnits >= x * y, 'k never falls')
    const m = poolMarket({ creatorBps, x, y })
    const q = quoteBuy(m, atomic)
    assert.equal(q.unitsOut, f.unitsOut)
    assert.equal(q.spentAtomic, f.spentAtomic)
    assert.equal(q.creatorBps, creatorBps, 'not clamped')
    assert.equal(q.lpFeeAtomic, 0n)
    // A legacy market's quote still takes its locked 25 bps and keeps it in.
    const legacy = quoteBuy(poolMarket({ creatorBps, x, y, lpBps: LEGACY_LP }), atomic)
    assert.equal(legacy.lpFeeAtomic, (legacy.spentAtomic * LEGACY_LP) / BPS)
    assert.equal(legacy.nextReserveAtomic - x, legacy.spentAtomic - legacy.platformFeeAtomic - legacy.creatorFeeAtomic)
  }
})

test('pool sell: no LP cut, the reserve falls by exactly the gross; legacy sells keep their 25 bps in', () => {
  for (let i = 0; i < 200; i++) {
    const x = XMR / 10n + rand(20n * XMR)
    const y = 10_000n + rand(500_000n)
    const units = 1n + rand(y / 2n)
    const creatorBps = rand(501n)
    const s = poolSellFill({ reserveAtomic: x, reserveUnits: y, units, platformBps: 100n, creatorBps })
    assert.equal(s.lpFeeAtomic, 0n)
    assert.equal(x - s.nextReserveAtomic, s.grossAtomic)
    assert.equal(s.netAtomic, s.grossAtomic - s.platformFeeAtomic - s.creatorFeeAtomic)
    assert.equal(quoteSell(poolMarket({ creatorBps, x, y }), units, 0n).netAtomic, s.netAtomic)
    const legacy = poolSellFill({ reserveAtomic: x, reserveUnits: y, units, platformBps: 100n, creatorBps, lpBps: LEGACY_LP })
    assert.equal(legacy.nextReserveAtomic - s.nextReserveAtomic, legacy.lpFeeAtomic)
  }
})

test('5% ceiling: property test over random terms on curve, pool, sealed, zap, pair and multi-hop (new and legacy terms)', () => {
  for (let i = 0; i < 400; i++) {
    const platformBps = [0n, 50n, 100n][i % 3]
    const lpBps = [0n, LEGACY_LP][i % 2]
    // New terms fit 5% (up to 4% creator; 5% on a 0% owner launch). A legacy
    // 25 bps market was created under 6% and keeps it.
    const ceil = lpBps > 0n ? OLD_CEIL : MAX_TOTAL_BUY_BPS
    const creatorBps = rand(ceil - platformBps + 1n)
    const m = poolMarket({ platformBps, creatorBps, lpBps, x: XMR + rand(30n * XMR), y: 50_000n + rand(300_000n) })
    const atomic = 100_000_000n + rand(2n * XMR)
    const T = poolTermsFor(m)
    assert.ok(T.platformBps + T.creatorBps + T.lpBps <= ceil)
    if (lpBps === 0n) assert.equal(T.creatorBps, creatorBps > 500n ? 500n : creatorBps, 'new terms: the pool charges the curve creator part')
    const CEIL = ceil

    const curve = { ...m, graduated: false, sold: 1_000n, reserveAtomic: curveReserveAt({ basePrice: m.basePrice, slope: m.slope, sold: 1_000n }), poolUnits: 0n }
    const cb = quoteBuy(curve, atomic)
    assert.equal(cb.lpFeeAtomic, 0n)
    assert.ok((cb.platformFeeAtomic + cb.creatorFeeAtomic) * BPS <= (cb.spentAtomic - cb.platformFeeAtomic - cb.creatorFeeAtomic) * CEIL)
    const cs = quoteSell(curve, 1n + rand(999n), 0n)
    assert.ok((cs.platformFeeAtomic + cs.creatorFeeAtomic + cs.lpFeeAtomic) * BPS <= cs.grossAtomic * CEIL)

    const pb = quoteBuy(m, atomic)
    const fees = pb.platformFeeAtomic + pb.creatorFeeAtomic + pb.lpFeeAtomic
    assert.ok(fees * BPS <= pb.spentAtomic * CEIL, `pool buy fees ${fees} on ${pb.spentAtomic}`)
    const free = poolBuyFill({ reserveAtomic: m.reserveAtomic, reserveUnits: m.poolUnits, atomicIn: pb.spentAtomic, platformBps: 0n })
    assert.ok(pb.unitsOut * BPS >= free.unitsOut * (BPS - CEIL) - BPS, 'units within the ceiling')

    const ps = quoteSell(m, 1n + rand(m.poolUnits / 3n), 0n)
    assert.ok((ps.grossAtomic - ps.netAtomic) * BPS <= ps.grossAtomic * CEIL)

    const sf = clearingFees(m, atomic)
    assert.ok((sf.platformFeeAtomic + sf.creatorFeeAtomic + sf.lpFeeAtomic) * BPS <= atomic * CEIL)
    if (lpBps === 0n) assert.equal(sf.intoReserveAtomic, atomic - sf.platformFeeAtomic - sf.creatorFeeAtomic)

    // Random pools may price one indivisible unit above this trade's entire
    // budget. The fee-ceiling property needs an executable zap, not dust.
    // Reserve sixteen units of budget for its swap and matching deposit.
    const zapAtomic = atomic + (16n * m.reserveAtomic) / m.poolUnits + 1n
    const z = addZap({ reserveAtomic: m.reserveAtomic, poolUnits: m.poolUnits, totalShares: 10n ** 15n, atomicIn: zapAtomic, ...T })
    assert.ok((z.platformFeeAtomic + z.creatorFeeAtomic + z.lpFeeAtomic) * BPS <= z.swap.spentAtomic * CEIL)
    if (lpBps === 0n) assert.equal(z.lpFeeAtomic, 0n)

    // A pair hop and a two-hop route: XMR -> A (pool) -> B (pair) -> C (pair).
    const units = 20n + rand(50_000n)
    const pairCreator = rand(CEIL - 100n - lpBps + 1n)
    const fp = pairFeeParts(units, { platformBps: 100n, creatorBps: pairCreator, lpBps, capBps: CEIL })
    assert.ok((fp.totalUnits + fp.lpUnits) * BPS <= units * CEIL, `pair hop ${fp.totalUnits}+${fp.lpUnits} of ${units}`)
    assert.equal(fp.lpUnits, (units * lpBps) / BPS)
    if (lpBps === 0n) assert.equal(fp.creatorBps, pairCreator, 'a new pair never clamps a creator part that fits')
    let carried = pb.unitsOut
    for (const hop of [0, 1]) {
      const rIn = 100_000n + rand(1_000_000n)
      const rOut = 100_000n + rand(1_000_000n)
      if (carried < 20n) break
      const h = pairSwapFill({ reserveIn: rIn, reserveOut: rOut, unitsIn: carried, platformBps: 100n, creatorBps: rand(CEIL - 100n + 1n), lpBps, capBps: CEIL })
      assert.ok((h.feeUnits + h.lpUnits) * BPS <= carried * CEIL, `hop ${hop}`)
      assert.equal(h.nextReserveIn, rIn + carried - h.feeUnits)
      assert.ok(h.nextReserveIn * h.nextReserveOut >= rIn * rOut)
      carried = h.unitsOut
    }
  }
})

test('a zap below one indivisible unit is refused rather than treated as a fee-ceiling violation', () => {
  assert.throws(() => addZap({ reserveAtomic: 31n * XMR, poolUnits: 50_000n, totalShares: 10n ** 15n,
    atomicIn: 100_000_000n, platformBps: 100n, creatorBps: 100n, lpBps: 0n }), /too small to buy a single unit/)
})

// ------------------------------------------------------------- the book

async function launch(ctx, over = {}) {
  const creator = over.creator ?? keypair()
  const created = await ctx.book.createMarket({
    name: `Lp ${crypto.randomInt(1e6)}`,
    symbol: `LP${crypto.randomInt(1e5)}`,
    identity: { creator: { pubkey: hex(creator.pub) } },
    ...over,
  })
  ctx.wallet.pay(created.feeAddrIndex, created.dueAtomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  assert.equal(ctx.book.market(created.assetId).status, 'active')
  return { assetId: created.assetId, created, creator }
}

const noViolations = (ctx) => {
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], summarize(v))
}

test('a new pool market locks lp_bps 0 and a 4% creator part unclamped; quote == settlement, receipts verify', async () => {
  const ctx = boot()
  const { assetId, created } = await launch(ctx, { modes: { venue: 'pool' }, seedAtomic: 2n * XMR, fees: { totalBuyBps: 500, splits: { creator: 5_000, rewards: 5_000 } } })
  assert.equal(ctx.db.prepare('SELECT lp_bps FROM markets WHERE asset_id = ?').get(assetId).lp_bps, '0')
  assert.equal(created.fees.pool.lpBps, 0n)
  assert.equal(created.fees.pool.creatorBps, 400n, 'no clamp')
  assert.equal(created.fees.pool.buyBps, 500n)
  assert.equal(created.fees.pool.creatorClampedFromBps, undefined)
  assert.doesNotMatch(created.feeSentence, /stays in the pool|rather than/)
  assert.match(created.feeSentence, /^You pay 5% on every buy and every sell/)
  assert.match(created.fees.lpNote, /earn no fee share/)
  assert.match(created.fees.lpNote, /seeded by the team/)
  const pool = ctx.book.pool(assetId)
  assert.equal(pool.liquidityFeeBps, 0n)
  assert.equal(pool.creatorFeeBps, 400n)
  assert.equal(pool.swapFeeBps, 500n)
  assert.match(pool.note, /earn no fee share; pools are seeded by the team/)

  await buy({ ...ctx, assetId, atomic: XMR / 10n })
  for (const atomic of [XMR / 20n, XMR / 3n]) {
    const before = ctx.book.market(assetId)
    const owed0 = ctx.book.creatorFees.owedAtomic(assetId)
    const rewards0 = ctx.book.dividends.totalOwed(assetId)
    const q = quoteBuy(before, atomic)
    const b = await buy({ ...ctx, assetId, atomic })
    const after = ctx.book.market(assetId)
    assert.equal(b.unitsOut, q.unitsOut, 'units as quoted')
    assert.equal(after.reserveAtomic, q.nextReserveAtomic)
    assert.equal(q.lpFeeAtomic, 0n)
    assert.equal(after.reserveAtomic - before.reserveAtomic, q.spentAtomic - q.platformFeeAtomic - q.creatorFeeAtomic, 'no LP cut: spend - platform - creator')
    assert.equal(q.creatorFeeAtomic, (q.spentAtomic * 500n) / BPS - (q.spentAtomic * 100n) / BPS, 'the creator part is the full 4%')
    assert.equal(ctx.book.creatorFees.owedAtomic(assetId) - owed0, q.creatorPartsAtomic.creator)
    assert.equal(ctx.book.dividends.totalOwed(assetId) - rewards0, q.creatorPartsAtomic.rewards)
    const receipt = ctx.book.receipts.forNote(hex(b.keys.pub), hex(b.rho))
    assert.equal(receipt.receiptVersion, 6)
    assert.equal(receipt.lpBps, '0')
    assert.equal(receipt.lpFeeAtomic, '0')
    assert.equal(receipt.creatorBps, '400')
    assert.equal(verifyReceipt(receipt).ok, true)
    assert.equal(verifyReceipt({ ...receipt, lpBps: '25' }).ok, false, 'the LP rate is signed')

    const pre = ctx.book.market(assetId)
    const qs = quoteSell(pre, b.unitsOut, ctx.book.exitFeeQuote().atomic)
    const exit = await sell({ ...ctx, assetId, keys: b.keys, rho: b.rho, units: b.unitsOut, value: b.unitsOut })
    assert.equal(exit.status, 'paid')
    assert.equal(BigInt(exit.payoutAtomic), qs.payoutAtomic)
    const post = ctx.book.market(assetId)
    assert.equal(post.reserveAtomic, qs.nextReserveAtomic)
    assert.equal(pre.reserveAtomic - post.reserveAtomic, qs.grossAtomic, 'the reserve falls by exactly the gross')
    assert.equal(qs.lpFeeAtomic, 0n)
  }
  assert.equal(ctx.book.solvency(assetId).solvent, true)
  noViolations(ctx)
})

test('a legacy market locked with 25 bps keeps paying it: quote == settlement, clamp kept, receipts verify', async () => {
  const ctx = boot()
  const { assetId } = await launch(ctx, { modes: { venue: 'pool' }, seedAtomic: 2n * XMR, fees: { totalBuyBps: 500, splits: { creator: 5_000, rewards: 5_000 } } })
  lockLegacyLp(ctx.db, assetId)
  // The LP-cut build ran under the 6% ceiling: its markets locked up to 5% creator.
  ctx.db.prepare('UPDATE markets SET fee_schedule_json = ? WHERE asset_id = ?').run(JSON.stringify({ totalBuyBps: '600', platformBps: '100', creatorBps: '500', splits: { creator: '5000', rewards: '5000' } }), assetId)
  const m = ctx.book.market(assetId)
  assert.equal(m.lpBps, LEGACY_LP)
  const d = ctx.book.decorate(m)
  assert.equal(d.fees.pool.lpBps, LEGACY_LP)
  assert.equal(d.fees.pool.creatorBps, 475n)
  assert.match(d.fees.lpNote, /locked at creation/)
  assert.match(d.feeSentence, /0\.25% that stays in the pool/)
  const pool = ctx.book.pool(assetId)
  assert.equal(pool.liquidityFeeBps, LEGACY_LP)
  assert.equal(pool.creatorFeeBps, 475n)
  assert.equal(pool.swapFeeBps, 600n)

  await buy({ ...ctx, assetId, atomic: XMR / 10n })
  const before = ctx.book.market(assetId)
  const q = quoteBuy(before, XMR / 4n)
  assert.ok(q.lpFeeAtomic > 0n)
  const b = await buy({ ...ctx, assetId, atomic: XMR / 4n })
  const after = ctx.book.market(assetId)
  assert.equal(b.unitsOut, q.unitsOut)
  assert.equal(after.reserveAtomic, q.nextReserveAtomic)
  assert.equal(after.reserveAtomic - before.reserveAtomic, q.swapInAtomic + q.lpFeeAtomic)
  const receipt = ctx.book.receipts.forNote(hex(b.keys.pub), hex(b.rho))
  assert.equal(receipt.lpBps, '25')
  assert.equal(receipt.lpFeeAtomic, String(q.lpFeeAtomic))
  assert.equal(receipt.creatorBps, '475')
  assert.equal(verifyReceipt(receipt).ok, true)
  assert.equal(verifyReceipt({ ...receipt, lpFeeAtomic: '0' }).ok, false)

  const pre = ctx.book.market(assetId)
  const qs = quoteSell(pre, b.unitsOut, ctx.book.exitFeeQuote().atomic)
  const exit = await sell({ ...ctx, assetId, keys: b.keys, rho: b.rho, units: b.unitsOut, value: b.unitsOut })
  assert.equal(BigInt(exit.payoutAtomic), qs.payoutAtomic)
  assert.equal(pre.reserveAtomic - ctx.book.market(assetId).reserveAtomic, qs.grossAtomic - qs.lpFeeAtomic)
  noViolations(ctx)
})

test('LP shares: no fee growth on a new market, growth on a legacy one; the recovery manifest (rule 2) holds on both', async () => {
  for (const legacy of [false, true]) {
    const ctx = boot()
    const { assetId } = await launch(ctx, { modes: { venue: 'pool' }, seedAtomic: 2n * XMR })
    if (legacy) lockLegacyLp(ctx.db, assetId)
    const lp = await lpAdd({ ...ctx, assetId, atomic: XMR / 2n })
    const pos0 = ctx.book.lpPositionsOf(hex(lp.keys.pub))[0]
    assert.ok(pos0 && pos0.shares > 0n)
    const m0 = ctx.book.market(assetId)
    const k0 = m0.reserveAtomic * m0.poolUnits
    let lpTaken = 0n
    await buy({ ...ctx, assetId, atomic: XMR / 10n })
    for (let i = 0; i < 4; i++) {
      const q = quoteBuy(ctx.book.market(assetId), XMR / 4n)
      lpTaken += q.lpFeeAtomic
      const b = await buy({ ...ctx, assetId, atomic: XMR / 4n })
      const qs = quoteSell(ctx.book.market(assetId), b.unitsOut, ctx.book.exitFeeQuote().atomic)
      lpTaken += qs.lpFeeAtomic
      await sell({ ...ctx, assetId, keys: b.keys, rho: b.rho, units: b.unitsOut, value: b.unitsOut })
    }
    const m1 = ctx.book.market(assetId)
    assert.equal(lpTaken > 0n, legacy, legacy ? 'the legacy market keeps its cut' : 'no LP cut on a new market')
    assert.ok(m1.reserveAtomic * m1.poolUnits >= k0, 'k never falls')
    assert.equal(ctx.book.lpPositionsOf(hex(lp.keys.pub))[0].shares, pos0.shares, 'no shares minted by swaps')

    const manifest = buildManifest({
      network: 'stagenet',
      operatorPk: ctx.book.receipts.operatorPk,
      markets: [ctx.book.decorate(m1)],
      notes: ctx.book.receipts.outstandingNotes(),
      addresses: new Map([[`${hex(lp.keys.pub)}:${hex(lp.lpRho)}`, 'SIM-lp']]),
    })
    const a = manifest.assets[0]
    const paid = a.payouts.reduce((t, p) => t + BigInt(p.shareAtomic), 0n) + a.providers.reduce((t, p) => t + BigInt(p.atomicOut), 0n)
    assert.ok(paid <= BigInt(a.reserveAtomic), `pays ${paid} from ${a.reserveAtomic}`)
    const provider = a.providers[0]
    const v = positionValue({ reserveAtomic: m1.reserveAtomic, poolUnits: m1.poolUnits, totalShares: m1.lpShares, shares: pos0.shares })
    assert.ok(BigInt(provider.poolAtomic) <= v.atomic, 'rule 2: never more XMR than a withdrawal')
    assert.deepEqual(verifyManifest(signManifest(manifest, ctx.book.receipts.key)).problems, [])
    noViolations(ctx)
  }
})

test('a referral share is still taken from the platform part only', async () => {
  const ctx = boot()
  const { assetId } = await launch(ctx, { modes: { venue: 'pool' }, seedAtomic: 2n * XMR })
  const referrer = keypair()
  const k = keypair()
  await ctx.book.submitReferralBind(
    signOp(encodeReferralBindBody({ referredPk: k.pub, referrerPk: referrer.pub, nonce: crypto.randomBytes(32), notAfterHeight: BigInt(ctx.wallet.blockHeight + 50) }), k.priv),
  )
  const before = ctx.book.market(assetId)
  const q = quoteBuy(before, XMR / 5n)
  const b = await buy({ ...ctx, assetId, atomic: XMR / 5n, keys: k })
  const after = ctx.book.market(assetId)
  const r = ctx.book.receipts.forNote(hex(k.pub), hex(b.rho))
  assert.equal(r.referrerPk, hex(referrer.pub))
  assert.equal(BigInt(r.referrerAtomic), (q.platformFeeAtomic * 2_500n) / BPS)
  assert.equal(after.feesAtomic - before.feesAtomic, q.platformFeeAtomic - BigInt(r.referrerAtomic))
  assert.equal(after.reserveAtomic - before.reserveAtomic, q.spentAtomic - q.platformFeeAtomic - q.creatorFeeAtomic)
  noViolations(ctx)
})

// ------------------------------------------------------------- pairs

// Team decision 18 Oct (docs/liquidity-pool-fees.md): the 2026-10-16 removal
// stands for LAUNCHPAD pools (a coin against XMR), but a pair is a LIQUIDITY
// pool and a new one locks version 3 terms with a dynamic LP fee. The XMR
// buy hop below is a launchpad pool trade and still pays no LP cut.
test('a new pair locks version 3 terms (dynamic LP fee), its XMR buy hop none; a legacy version 2 pair with 25 bps keeps it on every hop', async () => {
  const ctx = bootPairs()
  const A = (await coin(ctx, { creatorBps: 400n })).assetId
  const B = (await coin(ctx)).assetId
  assert.equal(ctx.book.market(A).lpBps, 0n)
  const p = await makePair(ctx, A, B)
  const pair = ctx.book.pairs.get(p.pairId)
  assert.equal(pair.terms.version, 3)
  assert.equal(pair.terms.lpBps, undefined)
  assert.equal(pairLpBps(pair.terms), 0n, 'no fixed cut: the LP fee is the dynamic one')
  assert.equal(pair.terms.lpFee.baseFeeBps, '30')
  const lpk = keypair()
  const nA = await buy({ ...ctx, assetId: A, atomic: 2n * XMR, keys: lpk })
  const nB = await buy({ ...ctx, assetId: B, atomic: 2n * XMR, keys: lpk })
  const [na, nb] = A < B ? [nA, nB] : [nB, nA]
  await pairLpAdd(ctx, { pairId: p.pairId, keys: lpk, noteA: na, noteB: nb })

  const fresh = ctx.book.pairs.quoteRoute({ assets: [A, B], atomic: XMR })
  const [buyStep, hop] = fresh.steps
  assert.deepEqual([buyStep.platformBps, buyStep.creatorBps, buyStep.lpBps, buyStep.lpFeeAtomic], [100n, 400n, 0n, 0n])
  assert.deepEqual([hop.platformBps, hop.creatorBps, hop.baseFeeBps, hop.variableFeeBps], [100n, 370n, 30n, 0n])
  assert.ok(hop.lpUnits > 0n, 'the pair keeps its LP fee')

  // The same pair as a previous build would have stored it: terms v2, 25 bps.
  const legacy = pairTerms(ctx.book.market(pair.assetA), ctx.book.market(pair.assetB), LEGACY_LP)
  assert.equal(legacy.version, 2)
  ctx.db.prepare('UPDATE pairs SET terms_json = ?, terms_hash = ? WHERE pair_id = ?').run(JSON.stringify(legacy), termsHash(legacy), p.pairId)
  const old = ctx.book.pairs.quoteRoute({ assets: [A, B], atomic: XMR })
  assert.equal(old.steps[1].lpBps, LEGACY_LP)
  assert.ok(old.steps[1].lpUnits > 0n)
  assert.equal(old.steps[1].creatorBps, 375n, 'the v2 pair keeps its clamp under the ceiling it locked')
  noViolations(ctx)
})

// ------------------------------------------------------------- rules with notice

function rulesHarness() {
  const clock = { t: 1_800_000_000_000 }
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const bootWith = (rules) => new Book(db, wallet, null, null, { rulesOptions: { now: () => clock.t, notify: null, config: rules } })
  return { clock, db, wallet, bootWith }
}

/** The rules a book signed before either field existed (as the oldest stagenet books did). */
function preLpRules() {
  const r = rulesFrom(BOOT_CONFIG)
  delete r.fees.poolLpBps
  delete r.fees.poolCreatorMaxBps
  delete r.graduation
  return r
}

/** The rules the 2026-10-15 build signed: 25 bps LP cut, 4.75% pool creator maximum. */
function lpEraRules() {
  const r = rulesFrom(BOOT_CONFIG)
  r.fees.poolLpBps = '25'
  r.fees.poolCreatorMaxBps = '475'
  return r
}

test('a pre-LP live book: the new fields and the 10 XMR graduation wait out the notice; no market ever locks an LP cut', async () => {
  const h = rulesHarness()
  const old = h.bootWith(preLpRules())
  assert.equal(old.graduationReserveAtomic, LEGACY_GRADUATION_RESERVE_ATOMIC)
  assert.equal(old.poolLpBps, 0n)
  const ctx = { db: h.db, wallet: h.wallet, book: old }
  const before = await launch(ctx)
  const stored = old.market(before.assetId)
  assert.equal(stored.lpBps, 0n)
  assert.ok(curveReserveAt({ ...stored, sold: stored.graduateAt }) >= 20n * XMR, 'graduates at 20 XMR')

  h.clock.t += 1_000
  const upgraded = h.bootWith(rulesFrom(BOOT_CONFIG))
  const pending = upgraded.rules.pending()
  assert.ok(pending, 'pending')
  const fields = pending.changes.map((c) => c.field).sort()
  for (const f of ['fees.poolCreatorMaxBps', 'fees.poolLpBps', 'graduation.reserveAtomic']) assert.ok(fields.includes(f), f)
  assert.equal(upgraded.graduationReserveAtomic, LEGACY_GRADUATION_RESERVE_ATOMIC)

  h.clock.t = pending.effectiveAt
  await upgraded.tick()
  assert.equal(upgraded.poolLpBps, 0n)
  assert.equal(upgraded.graduationReserveAtomic, 10n * XMR)
  const after = await launch({ ...ctx, book: upgraded })
  const fresh = upgraded.market(after.assetId)
  assert.equal(fresh.lpBps, 0n)
  assert.ok(curveReserveAt({ ...fresh, sold: fresh.graduateAt }) >= 10n * XMR)
  assert.ok(curveReserveAt({ ...fresh, sold: fresh.graduateAt - 1n }) < 10n * XMR)
  const kept = upgraded.market(before.assetId)
  assert.equal(kept.graduateAt, stored.graduateAt)
  assert.deepEqual(quoteBuy(kept, XMR), quoteBuy(stored, XMR))
})

test('an LP-era live book (25/475 signed): new markets lock 0 at once; the LP field and the 4% pool maximum apply at once (both lower); legacy markets keep 25', async () => {
  const h = rulesHarness()
  const lpEra = h.bootWith(lpEraRules())
  // Even with 25 in its active rules, this build never locks an LP cut.
  assert.equal(lpEra.poolLpBps, 0n)
  const ctx = { db: h.db, wallet: h.wallet, book: lpEra }
  const legacy = await launch(ctx)
  lockLegacyLp(h.db, legacy.assetId)

  h.clock.t += 1_000
  const upgraded = h.bootWith(rulesFrom(BOOT_CONFIG))
  const active = upgraded.rules.active().rules
  assert.equal(active.fees.poolLpBps, '0', 'lowering the LP cut is protective: in force at once')
  // 475 -> 400 under the 5% ceiling is a cut too (it was a 475 -> 500 raise under 6%).
  assert.equal(active.fees.poolCreatorMaxBps, '400')
  assert.equal(upgraded.rules.pending(), null, 'nothing waits: both changes lower costs')
  const during = await launch({ ...ctx, book: upgraded })
  assert.equal(upgraded.market(during.assetId).lpBps, 0n)

  h.clock.t += 72 * 3_600_000
  await upgraded.tick()
  assert.equal(upgraded.rules.active().rules.fees.poolCreatorMaxBps, '400')
  assert.equal(upgraded.market(legacy.assetId).lpBps, LEGACY_LP, 'locked at creation: kept for ever')
  const fresh = await launch({ ...ctx, book: upgraded })
  assert.equal(upgraded.market(fresh.assetId).lpBps, 0n)
})

test('graduation at exactly 10 XMR: the buy that crosses it fills to the graduation unit; the first pool trade pays no LP cut', async () => {
  const ctx = boot()
  const { assetId } = await launch(ctx)
  const m0 = ctx.book.market(assetId)
  assert.equal(m0.graduateAt, 200_000n)
  assert.equal(m0.lpBps, 0n)
  await buy({ ...ctx, assetId, atomic: 4n * XMR })
  assert.equal(ctx.book.market(assetId).graduated, false)
  const big = await buy({ ...ctx, assetId, atomic: 9n * XMR, refundTo: 'SIM-change' })
  const m = ctx.book.market(assetId)
  assert.equal(m.graduated, true)
  assert.equal(m.sold, m.graduateAt)
  assert.equal(m.reserveAtomic, curveReserveAt({ ...m, sold: m.graduateAt }))
  assert.equal(m.reserveAtomic, 10_000_000_500_000n)
  const receipt = ctx.book.receipts.forNote(hex(big.keys.pub), hex(big.rho))
  assert.equal(receipt.venue, 'curve')
  assert.equal(receipt.lpFeeAtomic, '0')
  const q = quoteBuy(m, XMR / 10n)
  assert.equal(q.venue, 'pool')
  assert.equal(q.lpFeeAtomic, 0n)
  noViolations(ctx)
})
