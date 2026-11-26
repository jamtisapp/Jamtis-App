// LP fees on token/XMR (launchpad) pools for NEW markets (owner decision
// 2026-10-20, docs/liquidity-pool-fees.md "Launchpad pools"). It reverses the
// 16 Oct no-LP-cut decision for new launchpad markets only:
//
//   - a market created once the signed rules carry `poolLpFee` locks a
//     dynamic LP fee: a base tier its creator picks (5 / 30 / 100 bps,
//     default 30) plus the pairs-v3 variable part; the pool creator part is
//     clamped once, at creation, so platform + base + creator fit 5%;
//   - every pool path pays it (pool buys and sells, sealed pool clearings,
//     zaps in and out, a route's XMR hop, balance instant trades, terminal
//     trades with the terminal fee outside the ceiling); the curve never does;
//   - quote == settlement at the same height, the fee stays in the reserve,
//     every market keeps the terms it locked.
//
// Vectors V-LPT1..V-LPT12 (audit/vectors.md).

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  clearBatch,
  clearingFees,
  creatorBpsFor,
  marketFees,
  poolBuyFor,
  poolCreatorBpsFor,
  poolLpFeeNow,
  poolSellFor,
  quoteBuy,
  quoteSell,
} from '../server/curve.js'
import { addZap, initialShares, positionValue } from '../server/amm.js'
import { freshFeeState } from '../server/lpfee.js'
import { lockPoolLpTerms, poolLpState, poolLpTermsFromRules } from '../server/poollp.js'
import { buildManifest, signManifest, verifyManifest } from '../server/guardians.js'
import { verifyReceipt } from '../server/receipts.js'
import { BOOT_CONFIG, classifyChange, describeField, diffRules, ownerTermsMessage, rulesFrom } from '../server/rules.js'
import { AC_NOTE } from '../server/autocompound.js'
import { readFileSync } from 'node:fs'
import { identityHash, normaliseIdentity } from '../server/identity.js'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { checkInvariants, summarize } from '../audit/invariants.mjs'
import { BPS, DEPOSIT_CONFIRMATIONS, MAX_TOTAL_BUY_BPS, POOL_LP_FEE } from '../server/config.js'
import { encodeOrderBody, unhex } from '../shared/ops-codec.js'
import { boot, buy, hex, keypair, lpAdd, lpRemove, sell, signOp } from './attack/helpers.mjs'
import { NO_PRICE_CAP } from './limits.mjs'
import { marketFeeBreakdown } from '../web/js/fee-panel.js'

const XMR = 1_000_000_000_000n
const CEIL = MAX_TOTAL_BUY_BPS
const rand = (n) => BigInt(crypto.randomInt(Number(n)))
const RULES_ON = rulesFrom({ ...BOOT_CONFIG, poolLpFee: true })
const RULES_OFF = rulesFrom({ ...BOOT_CONFIG, poolLpFee: false })

const bootOn = (options = {}) => boot({ poolLpFee: true, ...options })

async function launch(ctx, over = {}) {
  const creator = over.creator ?? keypair()
  const { creator: _c, ...rest } = over
  const created = await ctx.book.createMarket({
    name: `Lpt ${crypto.randomInt(1e6)}`,
    symbol: `LPT${crypto.randomInt(1e5)}`,
    identity: { creator: { pubkey: hex(creator.pub) } },
    modes: { venue: 'pool' },
    seedAtomic: 2n * XMR,
    ...rest,
  })
  ctx.wallet.pay(created.feeAddrIndex, created.dueAtomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  assert.equal(ctx.book.market(created.assetId).status, 'active')
  return { assetId: created.assetId, created, creator }
}

/** The market as a fill at the NEXT order settlement prices it (buy() mines DEPOSIT_CONFIRMATIONS first). */
const atSettle = (ctx, assetId) => ctx.book.market(assetId, BigInt(ctx.wallet.blockHeight + DEPOSIT_CONFIRMATIONS))
const atNow = (ctx, assetId) => ctx.book.market(assetId, BigInt(ctx.wallet.blockHeight))

const clean = (ctx, label = '') => {
  const v = checkInvariants(ctx.db, { book: ctx.book, outbox: ctx.book.outbox })
  assert.deepEqual(v, [], `${label} ${summarize(v)}`)
}

/** A synthetic graduated market with the dynamic LP fee locked, for the pure tests. */
function dynMarket({ platformBps = 100n, creatorBps = 100n, baseFeeBps = 30n, x = 5n * XMR, y = 200_000n, state = null, height = 1_000n } = {}) {
  const terms = poolLpTermsFromRules(RULES_ON, baseFeeBps)
  const base = {
    feeSchedule: { totalBuyBps: String(platformBps + creatorBps), platformBps: String(platformBps), splits: creatorBps > 0n ? { creator: 6_000, rewards: 4_000 } : {} },
    identity: { creator: { pubkey: 'c1'.repeat(32) } },
  }
  return {
    ...base,
    assetId: 'aa'.repeat(32),
    graduated: true,
    basePrice: 500_250n,
    slope: 495n,
    sold: 200_000n,
    graduateAt: 200_000n,
    reserveAtomic: x,
    poolUnits: y,
    platformBps,
    lpBps: 0n,
    lpShares: 10n ** 15n,
    // Locked the way the book does: from the creator part as charged.
    lpFee: lockPoolLpTerms({ platformBps, creatorBps: creatorBpsFor({ ...base, platformBps }), terms }),
    lpFeeState: state ?? freshFeeState(),
    lpFeeHeight: height,
  }
}

// ------------------------------------------------------------- rules

test('V-LPT1 rules: poolLpFee is signed only when on, every field classed, a raise is risky and waits the notice', () => {
  assert.equal('poolLpFee' in RULES_OFF, false, 'off: the rules document is exactly what it was')
  const r = RULES_ON.poolLpFee
  assert.equal(r.mode, 'dynamic')
  assert.deepEqual(r.baseTiersBps, ['5', '30', '100'])
  assert.equal(r.defaultBaseBps, '30')
  assert.equal(r.variableControl, String(POOL_LP_FEE.variableControl))
  assert.equal(r.variableCapBps, '200')
  assert.equal(r.halfLifeBlocks, '30')
  // Adding the section to a running book: every field is a risky change.
  const added = diffRules(RULES_OFF, RULES_ON)
  assert.ok(added.length >= 13)
  for (const c of added) {
    assert.match(c.field, /^poolLpFee\./)
    assert.equal(c.class, 'risk', c.field)
    assert.notEqual(c.label, c.field, `${c.field} has a label`)
  }
  assert.equal(classifyChange('poolLpFee.variableCapBps', '200', '300'), 'risk', 'raise = risky')
  assert.equal(classifyChange('poolLpFee.variableCapBps', '200', '100'), 'protect')
  assert.equal(classifyChange('poolLpFee.defaultBaseBps', '30', '100'), 'risk')
  assert.equal(classifyChange('poolLpFee.baseTiersBps', '5,30,100', '5,30'), 'risk', 'the tier list waits either way')
})

test('wording: the poolLpFee labels, the market and pool notes and the slider note never say yield, APR, APY, returns, invest, dividends or raise', async () => {
  const FORBIDDEN = /\b(rais(e|es|ed|ing)|dividends?|yields?|returns|invest\w*|APR|APY)\b/i
  const ctx = bootOn()
  const { assetId, created } = await launch(ctx)
  const texts = [
    ...Object.keys(RULES_ON.poolLpFee).map((k) => describeField(`poolLpFee.${k}`)),
    created.fees.lpNote,
    ctx.book.pool(assetId).note,
    AC_NOTE.pool,
    readFileSync(new URL('../docs/liquidity-pool-fees.md', import.meta.url), 'utf8'),
  ]
  for (const t of texts) assert.equal(FORBIDDEN.exec(t), null, t.slice(0, 120))
})

// ------------------------------------------------------------- the create op

test('V-LPT2 the create op: a launch that names no tier signs and hashes the bytes it always did', () => {
  // ownerTermsMessage, as it was before the tier existed, rebuilt here byte for byte.
  const lp = (v) => {
    const b = Buffer.from(String(v), 'utf8')
    const len = Buffer.alloc(4)
    len.writeUInt32BE(b.length)
    return Buffer.concat([len, b])
  }
  const terms = { networkByte: 2, symbol: 'OLD', name: 'Old', platformBps: 50n, totalBuyBps: 150n, splits: { rewards: 4_000, creator: 6_000 } }
  const legacy = Buffer.concat(['XPAD-OWNER-TERMS-V1', '2', 'OLD', 'Old', '50', '150', 'creator=6000,rewards=4000'].map(lp))
  assert.equal(ownerTermsMessage(terms).toString('hex'), legacy.toString('hex'))
  assert.equal(ownerTermsMessage({ ...terms, lpBaseFeeBps: null }).toString('hex'), legacy.toString('hex'))
  assert.equal(ownerTermsMessage({ ...terms, lpBaseFeeBps: '' }).toString('hex'), legacy.toString('hex'))
  const tiered = ownerTermsMessage({ ...terms, lpBaseFeeBps: 100n })
  assert.notEqual(tiered.toString('hex'), legacy.toString('hex'), 'a named tier is signed')
  assert.equal(tiered.toString('hex'), Buffer.concat([legacy, lp('lpBaseFeeBps=100')]).toString('hex'))
  // The metadata hash: the fixed vectors from before (test/links.test.js) still hold.
  assert.equal(identityHash(normaliseIdentity({})), '66ead3e8b84e2150b537dcd8961bedd553d3975f093b84a69cad39767bc26508')
  const id = normaliseIdentity({ creator: { pubkey: 'ab'.repeat(32) } })
  const fees = { totalBuyBps: '200', platformBps: '100', splits: { creator: '10000' } }
  const withLp = identityHash(id, { ...fees, lpFee: lockPoolLpTerms({ platformBps: 100n, creatorBps: 100n, terms: poolLpTermsFromRules(RULES_ON) }) })
  assert.notEqual(withLp, identityHash(id, fees), 'the LP terms are committed when locked')
})

test('V-LPT2 a book with the fee off creates markets exactly as before; naming a tier there is refused', async () => {
  const ctx = boot({ poolLpFee: false })
  assert.equal(ctx.book.activeRules.poolLpFee, undefined)
  const { assetId, created, creator } = await launch(ctx)
  const row = ctx.db.prepare('SELECT lp_bps, lp_fee_json, metadata_hash, fee_schedule_json FROM markets WHERE asset_id = ?').get(assetId)
  assert.equal(row.lp_bps, '0')
  assert.equal(row.lp_fee_json, '')
  const sched = JSON.parse(row.fee_schedule_json)
  assert.equal(row.metadata_hash, identityHash(normaliseIdentity({ creator: { pubkey: hex(creator.pub) } }), { totalBuyBps: sched.totalBuyBps, platformBps: sched.platformBps, splits: sched.splits }))
  assert.equal(created.fees.lpFee, undefined)
  assert.equal(ctx.book.market(assetId).lpFee, undefined)
  assert.equal(ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'market_lp_fee_state'").get(), undefined, 'no new table on a book without it')
  await assert.rejects(
    ctx.book.createMarket({ name: 'Tier', symbol: 'TIERX', identity: { creator: { pubkey: hex(keypair().pub) } }, fees: { lpBaseFeeBps: 30 } }),
    (e) => e.status === 409 && /not in force/.test(e.message),
  )
})

// ------------------------------------------------------------- terms at creation

test('V-LPT3 terms lock at creation: tier default 30, 5 and 100 accepted, others refused; creator clamped to fit 5%', async () => {
  const ctx = bootOn()
  const std = await launch(ctx)
  const t = JSON.parse(ctx.db.prepare('SELECT lp_fee_json FROM markets WHERE asset_id = ?').get(std.assetId).lp_fee_json)
  assert.deepEqual(t, {
    kind: 'dynamic-v1',
    version: '1',
    capBps: '500',
    baseFeeBps: '30',
    variableControl: '10000',
    variableCapBps: '200',
    halfLifeBlocks: '30',
    filterBlocks: '1',
    maxVolatilityBps: '5000',
    poolCreatorBps: '100',
  })
  // Standard launch on a pool trade: 1% + 1% creator + 0.30% base (+ variable).
  assert.equal(std.created.fees.pool.buyBps, 230n)
  assert.equal(std.created.fees.pool.maxBuyBps, 430n)
  assert.equal(std.created.fees.curve.buyBps, 200n, 'the curve never pays an LP fee')
  assert.match(std.created.fees.lpNote, /stays in the pool's reserve for its liquidity providers, the team's seed liquidity included/)

  for (const tier of [5, 100]) {
    const m = await launch(ctx, { fees: { lpBaseFeeBps: tier } })
    assert.equal(ctx.book.market(m.assetId).lpFee.baseFeeBps, String(tier))
  }
  await assert.rejects(launch(ctx, { fees: { lpBaseFeeBps: 50 } }), (e) => e.status === 400 && /one of 5, 30, 100/.test(e.message))
  await assert.rejects(launch(ctx, { fees: { lpBaseFeeBps: 'x' } }), (e) => e.status === 400)

  // The clamp: platform first, base second, creator third, variable last.
  for (const [tier, creator, pool] of [[30, 400n, 370n], [100, 400n, 300n], [5, 400n, 395n], [100, 300n, 300n]]) {
    const m = await launch(ctx, { fees: { totalBuyBps: Number(100n + creator), splits: { creator: 10_000 }, lpBaseFeeBps: tier } })
    const lf = ctx.book.market(m.assetId).lpFee
    assert.equal(lf.poolCreatorBps, String(pool), `${tier}/${creator}`)
    assert.equal(lf.creatorDeclaredBps, pool < creator ? String(creator) : undefined)
    const f = marketFees(ctx.book.market(m.assetId))
    assert.equal(f.curve.creatorBps, creator, 'the curve still charges the declared creator part')
    assert.equal(f.pool.creatorBps, pool)
    assert.ok(f.pool.maxBuyBps <= CEIL)
    assert.equal(f.pool.maxBuyBps, CEIL - (BigInt(tier) + pool + 100n) > 200n ? 100n + pool + BigInt(tier) + 200n : CEIL)
  }
  clean(ctx)
})

// ------------------------------------------------------------- the maths

test('V-LPT4 5% ceiling, property test: pool buy, sell, sealed, zap, route hop, terminal (outside) with base + variable', () => {
  for (let i = 0; i < 300; i++) {
    const platformBps = [0n, 50n, 100n][i % 3]
    const creatorBps = rand(CEIL - platformBps + 1n)
    const baseFeeBps = [5n, 30n, 100n][i % 3]
    const vAcc = rand(5_001n)
    const m = dynMarket({
      platformBps,
      creatorBps,
      baseFeeBps,
      x: XMR / 2n + rand(30n * XMR),
      y: 20_000n + rand(300_000n),
      state: { vRef: rand(5_001n), vAcc, refA: 100_000n + rand(100_000n), refB: XMR + rand(10n * XMR), lastHeight: 900n + rand(150n) },
      height: 1_000n,
    })
    const C = poolCreatorBpsFor(m)
    assert.ok(platformBps + baseFeeBps + C <= CEIL)
    const atomic = 10_000_000n + rand(3n * XMR)
    const b = poolBuyFor(m, atomic)
    assert.equal(b.lpDynamic, true)
    assert.equal(b.baseFeeBps, baseFeeBps)
    assert.ok(b.variableFeeBps <= 200n)
    assert.ok(platformBps + C + b.lpBps <= CEIL, 'the parts fit')
    assert.equal(b.lpBps, b.baseFeeBps + b.variableFeeBps)
    const fees = b.platformFeeAtomic + b.creatorFeeAtomic + b.lpFeeAtomic
    assert.ok(fees * BPS <= b.spentAtomic * CEIL, `buy ${fees} of ${b.spentAtomic}`)
    assert.ok(b.lpBps <= b.maxLpFeeBps && b.maxFeeBps <= CEIL)
    assert.equal(b.nextReserveAtomic - m.reserveAtomic, b.spentAtomic - b.platformFeeAtomic - b.creatorFeeAtomic, 'the LP fee stays in the reserve')
    assert.equal(b.lpFeeAtomic, (b.spentAtomic * b.lpBps) / BPS)

    const units = 1n + rand(m.poolUnits / 3n)
    const s = poolSellFor(m, units)
    assert.ok((s.platformFeeAtomic + s.creatorFeeAtomic + s.lpFeeAtomic) * BPS <= s.grossAtomic * CEIL)
    assert.equal(m.reserveAtomic - s.nextReserveAtomic, s.grossAtomic - s.lpFeeAtomic)

    const bids = [{ id: 'a', atomic, maxPricePerUnit: 0n }, { id: 'b', atomic: atomic / 3n + 1n, maxPricePerUnit: 0n }]
    const c = clearBatch(m, bids)
    if (c.fills.length) {
      assert.ok(c.poolLp, 'a pool clearing carries its one LP rate')
      for (const f of c.fills) {
        const cf = clearingFees(m, f.spentAtomic, c.poolLp)
        assert.ok((cf.platformFeeAtomic + cf.creatorFeeAtomic + cf.lpFeeAtomic) * BPS <= f.spentAtomic * CEIL)
        assert.equal(cf.lpBps, c.poolLp.lpBps)
      }
    }

    // An ordinary buy can afford one unit while a two-sided zap cannot afford
    // its swap AND the matching deposit. Keep those random dust samples and
    // assert the conservative refusal, rather than treating it as a fee failure.
    let z
    try { z = addZap({ reserveAtomic: m.reserveAtomic, poolUnits: m.poolUnits, totalShares: m.lpShares, atomicIn: atomic, platformBps, creatorBps: C, lpBps: baseFeeBps, swapFill: (v) => poolBuyFor(m, v) }) }
    catch (e) {
      assert.match(e.message, /this deposit is too small to buy a single unit for its pool side/)
      assert.ok(b.unitsOut <= 2n, `unexpected zap refusal for ${b.unitsOut} buyable units`)
    }
    if (z) {
      assert.ok((z.platformFeeAtomic + z.creatorFeeAtomic + z.lpFeeAtomic) * BPS <= z.swap.spentAtomic * CEIL)
      if (z.lpDynamic) assert.equal(z.lpFeeAtomic, z.swap.lpFeeAtomic)
    }

    // A route's XMR hop is poolBuyFor against the route's running reserves.
    const hop = poolBuyFor(m, atomic, { reserveAtomic: m.reserveAtomic * 2n, reserveUnits: m.poolUnits * 2n })
    assert.ok((hop.platformFeeAtomic + hop.creatorFeeAtomic + hop.lpFeeAtomic) * BPS <= hop.spentAtomic * CEIL)

    // The terminal fee sits on top, OUTSIDE the ceiling, and never enters the reserve.
    const tq = quoteBuy(m, atomic, { terminalBps: 100n })
    assert.ok((tq.platformFeeAtomic + tq.creatorFeeAtomic + tq.lpFeeAtomic) * BPS <= tq.padSpentAtomic * CEIL)
    assert.equal(tq.terminalFeeAtomic, (tq.padSpentAtomic * 100n) / BPS)
    assert.equal(tq.nextReserveAtomic - m.reserveAtomic, tq.padSpentAtomic - tq.platformFeeAtomic - tq.creatorFeeAtomic)
    const ts = quoteSell(m, units, 0n, { terminalBps: 100n })
    assert.equal(ts.netAtomic, s.netAtomic - (s.grossAtomic * 100n) / BPS)
  }
})

test('V-LPT4 dust can buy one whole unit but cannot fund both sides of a zap', () => {
  const m = dynMarket({ x: 30n * XMR, y: 20_000n, platformBps: 0n, creatorBps: 0n, baseFeeBps: 5n })
  const atomic = 2_000_000_000n
  assert.equal(poolBuyFor(m, atomic).unitsOut, 1n)
  assert.throws(() => addZap({ reserveAtomic: m.reserveAtomic, poolUnits: m.poolUnits, totalShares: m.lpShares, atomicIn: atomic, platformBps: 0n, creatorBps: 0n, lpBps: 5n, swapFill: v => poolBuyFor(m, v) }), /this deposit is too small to buy a single unit for its pool side/)
})

test('V-LPT5 the variable part: 0 on a quiet pool, rises with the move, capped, decays by half-life; deterministic', () => {
  const quiet = dynMarket()
  const small = poolBuyFor(quiet, XMR / 10_000n)
  assert.equal(small.variableFeeBps, 0n, 'a tiny trade on a quiet pool pays the base only')
  const big = poolBuyFor(quiet, 2n * XMR)
  assert.ok(big.variableFeeBps > 0n, 'a big trade pays for its own path')
  assert.ok(big.variableFeeBps <= 200n)
  // Same inputs, same answer, to the unit.
  assert.deepEqual(poolBuyFor(quiet, 2n * XMR), big)
  // After the pump, a small trade one block later pays the decayed volatility.
  const pumped = { ...quiet, reserveAtomic: big.nextReserveAtomic, poolUnits: big.nextReserveUnits, lpFeeState: big.lpFeeNextState }
  const next = (h) => poolLpFeeNow({ ...pumped, lpFeeHeight: BigInt(h) })
  const at1 = next(1_001)
  const at31 = next(1_030)
  const at121 = next(1_120)
  const at301 = next(1_300)
  assert.ok(at1.variableFeeBps > 0n)
  assert.ok(at31.variableFeeBps <= at1.variableFeeBps, 'it never grows while nothing trades')
  assert.ok(at121.variableFeeBps < at1.variableFeeBps, 'four half-lives later the fee is lower')
  assert.equal(at301.variableFeeBps, 0n, 'ten half-lives later it is gone')
  assert.ok(at1.maxTotalBps <= CEIL)
  // Split into ten in the same block vs one swap: within rounding of each other.
  let m = quiet
  let lp = 0n
  for (let i = 0; i < 10; i++) {
    const f = poolBuyFor(m, (2n * XMR) / 10n)
    lp += f.lpFeeAtomic
    m = { ...m, reserveAtomic: f.nextReserveAtomic, poolUnits: f.nextReserveUnits, lpFeeState: f.lpFeeNextState }
  }
  const diff = lp > big.lpFeeAtomic ? lp - big.lpFeeAtomic : big.lpFeeAtomic - lp
  assert.ok(diff * 100n <= big.lpFeeAtomic * 35n, `split ${lp} vs one ${big.lpFeeAtomic}`)
})

test('the fee panel shows the LP fee at pool phase, now and the most it can be; the curve section has none', () => {
  const m = dynMarket({ creatorBps: 100n })
  const fees = marketFees(m)
  const now = poolLpFeeNow(m)
  const model = marketFeeBreakdown({ ...m, fees: { ...fees, maxTotalBps: CEIL }, lpFeeNow: now, venueMode: 'curve' })
  const pool = model.sections.find((s) => s.id === 'pool')
  const curve = model.sections.find((s) => s.id === 'curve')
  assert.ok(pool && curve, 'a dynamic market shows curve and pool apart')
  const lp = pool.lines.find((l) => l.id === 'lp')
  assert.equal(lp.bps, now.lpFeeBps)
  assert.equal(lp.maxBps, fees.pool.maxLpFeeBps)
  assert.match(lp.who, /team\u2019s seed included/)
  assert.equal(curve.lines.find((l) => l.id === 'lp'), undefined, 'the curve pays no LP fee')
  // A market without the fee keeps its old panel.
  const legacy = marketFeeBreakdown({ fees: { ...marketFees({ ...m, lpFee: undefined }), maxTotalBps: CEIL } })
  assert.equal(legacy.sections[0].id, 'all')
})

// ------------------------------------------------------------- the book end to end

test('V-LPT6 pool buy and sell: quote == settlement at the settlement height, fee kept in the reserve, receipt v7 signs base + variable', async () => {
  const ctx = bootOn()
  const { assetId } = await launch(ctx, { fees: { totalBuyBps: 500, splits: { creator: 5_000, rewards: 5_000 } } })
  assert.equal(ctx.book.market(assetId).lpFee.poolCreatorBps, '370', 'a 4% creator part fits 5% with the 0.30% base')
  let growthSum = 0n
  let feeSum = 0n
  for (const atomic of [XMR / 20n, XMR / 2n, XMR]) {
    const before = atSettle(ctx, assetId)
    const q = quoteBuy(before, atomic)
    assert.equal(q.venue, 'pool')
    assert.equal(q.lpDynamic, true)
    const b = await buy({ ...ctx, assetId, atomic, maxPricePerUnit: NO_PRICE_CAP })
    const after = ctx.book.market(assetId)
    assert.equal(b.unitsOut, q.unitsOut, 'units as quoted')
    assert.equal(after.reserveAtomic, q.nextReserveAtomic, 'reserve as quoted')
    assert.equal(after.reserveAtomic - before.reserveAtomic, q.spentAtomic - q.platformFeeAtomic - q.creatorFeeAtomic, 'the LP fee stayed in')
    assert.ok(q.lpFeeAtomic > 0n)
    feeSum += q.lpFeeAtomic
    const receipt = ctx.book.receipts.forNote(hex(b.keys.pub), hex(b.rho))
    assert.equal(receipt.receiptVersion, 7)
    assert.equal(receipt.baseFeeBps, '30')
    assert.equal(receipt.variableFeeBps, String(q.variableFeeBps))
    assert.equal(receipt.lpBps, String(q.lpBps))
    assert.equal(receipt.lpFeeAtomic, String(q.lpFeeAtomic))
    assert.equal(verifyReceipt(receipt).ok, true)
    assert.equal(verifyReceipt({ ...receipt, variableFeeBps: String(q.variableFeeBps + 1n) }).ok, false, 'the variable part is signed')
    assert.equal(verifyReceipt({ ...receipt, baseFeeBps: '5' }).ok, false, 'the base part is signed')
    assert.equal(verifyReceipt({ ...receipt, receiptVersion: 6 }).ok, false, 'a v7 receipt cannot pass as v6')

    const pre = atNow(ctx, assetId)
    const qs = quoteSell(pre, b.unitsOut, ctx.book.exitFeeQuote().atomic)
    const exit = await sell({ ...ctx, assetId, keys: b.keys, rho: b.rho, units: b.unitsOut, value: b.unitsOut })
    assert.equal(BigInt(exit.payoutAtomic), qs.payoutAtomic, 'payout as quoted')
    const post = ctx.book.market(assetId)
    assert.equal(post.reserveAtomic, qs.nextReserveAtomic)
    assert.equal(pre.reserveAtomic - post.reserveAtomic, qs.grossAtomic - qs.lpFeeAtomic, 'the sell left its LP fee in')
    feeSum += qs.lpFeeAtomic
  }
  const st = poolLpState(ctx.db, assetId)
  assert.equal(st.lpFeesAtomic, feeSum, 'every LP fee counted once')
  const rows = ctx.db.prepare('SELECT * FROM pool_lp_fees WHERE asset_id = ? ORDER BY id').all(assetId)
  assert.deepEqual(rows.map((r) => r.kind), ['buy', 'sell', 'buy', 'sell', 'buy', 'sell'])
  for (const r of rows) growthSum += BigInt(r.lp_fee_atomic)
  assert.equal(growthSum, feeSum)
  assert.equal(ctx.book.solvency(assetId).solvent, true)
  clean(ctx)
})

test('V-LPT7 the curve phase pays no LP fee; the first pool trade after graduation does', async () => {
  const ctx = bootOn({ graduationReserveAtomic: XMR })
  const creator = keypair()
  const created = await ctx.book.createMarket({ name: 'Curve', symbol: 'CRVLP', identity: { creator: { pubkey: hex(creator.pub) } } })
  ctx.wallet.pay(created.feeAddrIndex, created.dueAtomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  const assetId = created.assetId
  assert.ok(ctx.book.market(assetId).lpFee, 'the curve market locked its pool LP fee at creation')
  const c = await buy({ ...ctx, assetId, atomic: XMR / 10n, maxPricePerUnit: NO_PRICE_CAP })
  const r = ctx.book.receipts.forNote(hex(c.keys.pub), hex(c.rho))
  assert.equal(r.venue, 'curve')
  assert.equal(r.receiptVersion, 6, 'a curve buy stays v6')
  assert.equal(r.lpFeeAtomic, '0')
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM pool_lp_fees').get().n, 0)
  for (let i = 0; i < 40 && !ctx.book.market(assetId).graduated; i++) await buy({ ...ctx, assetId, atomic: XMR / 2n, maxPricePerUnit: NO_PRICE_CAP })
  assert.ok(ctx.book.market(assetId).graduated)
  // The buy that crossed graduation filled on the curve: still no LP fee row.
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM pool_lp_fees').get().n, 0)
  const q = quoteBuy(atSettle(ctx, assetId), XMR / 10n)
  assert.ok(q.lpFeeAtomic > 0n)
  const p = await buy({ ...ctx, assetId, atomic: XMR / 10n, maxPricePerUnit: NO_PRICE_CAP })
  assert.equal(p.unitsOut, q.unitsOut)
  clean(ctx)
})

test('V-LPT8 zap in and zap out pay the LP fee as quoted; plain withdrawals do not; every share grows, fees earned per position', async () => {
  const ctx = bootOn()
  const { assetId } = await launch(ctx)
  await buy({ ...ctx, assetId, atomic: XMR / 10n, maxPricePerUnit: NO_PRICE_CAP })
  // Zap in, priced as a pool buy of its swap at the settlement height.
  const m = atSettle(ctx, assetId)
  const S = m.lpShares > 0n ? m.lpShares : initialShares({ reserveAtomic: m.reserveAtomic, poolUnits: m.poolUnits })
  const z = addZap({ reserveAtomic: m.reserveAtomic, poolUnits: m.poolUnits, totalShares: S, atomicIn: XMR / 2n, platformBps: 100n, creatorBps: 100n, lpBps: 30n, swapFill: (v) => poolBuyFor(m, v) })
  assert.equal(z.lpDynamic, true)
  const lp = await lpAdd({ ...ctx, assetId, atomic: XMR / 2n, minShares: 1n })
  const zapRow = ctx.db.prepare("SELECT * FROM pool_lp_fees WHERE asset_id = ? AND kind = 'zap-in'").get(assetId)
  assert.ok(zapRow && BigInt(zapRow.lp_fee_atomic) > 0n, 'the zap swap paid the LP fee')
  assert.equal(BigInt(zapRow.lp_fee_atomic), z.lpFeeAtomic, 'the zap LP fee as quoted')
  assert.equal(BigInt(ctx.book.lpPositionsOf(hex(lp.keys.pub))[0].shares), z.shares, 'shares as quoted')
  const pos0 = ctx.book.lpPositionsOf(hex(lp.keys.pub))[0]
  assert.equal(pos0.lpFeesEarnedAtomic, 0n, 'a new position earns nothing from its own zap')
  const mk0 = ctx.book.market(assetId)
  const k0 = mk0.reserveAtomic * mk0.poolUnits
  // Trades grow the value of every share; no shares are minted by swaps.
  for (let i = 0; i < 3; i++) {
    const b = await buy({ ...ctx, assetId, atomic: XMR / 3n, maxPricePerUnit: NO_PRICE_CAP })
    await sell({ ...ctx, assetId, keys: b.keys, rho: b.rho, units: b.unitsOut, value: b.unitsOut })
  }
  const mk = ctx.book.market(assetId)
  const pos1 = ctx.book.lpPositionsOf(hex(lp.keys.pub))[0]
  assert.equal(pos1.shares, pos0.shares)
  assert.ok(pos1.lpFeesEarnedAtomic > 0n, 'fees earned per position')
  // Round trips at the same price leave the LP fees in: k per share squared grows.
  assert.equal(mk.lpShares, mk0.lpShares, 'no shares minted by swaps')
  assert.ok(mk.reserveAtomic * mk.poolUnits > k0, 'the pool (k) grew by the fees it kept')
  const v1 = positionValue({ reserveAtomic: mk.reserveAtomic, poolUnits: mk.poolUnits, totalShares: mk.lpShares, shares: pos1.shares })
  assert.equal(v1.atomic, pos1.valueAtomic)
  // The fee-growth figure is exactly shares x growth since the mark.
  const st = poolLpState(ctx.db, assetId)
  const mark = ctx.db.prepare('SELECT * FROM lp_position_marks WHERE owner_pk = ? AND lp_rho = ?').get(hex(lp.keys.pub), hex(lp.lpRho))
  assert.equal(pos1.lpFeesEarnedAtomic, (pos1.shares * (st.growth - BigInt(mark.growth))) / 10n ** 18n)

  // Zap out: the sell pays the LP fee to the shares left behind.
  const qr = ctx.book.quoteLpRemove(assetId, pos1.shares / 2n, true)
  assert.equal(qr.lpDynamic, true)
  const r = await lpRemove({ ...ctx, assetId, keys: lp.keys, lpRho: lp.lpRho, shares: pos1.shares / 2n, zapOut: true })
  assert.equal(BigInt(r.payoutAtomic), qr.payoutAtomic, 'zap-out payout as quoted')
  const out = ctx.db.prepare("SELECT * FROM pool_lp_fees WHERE asset_id = ? AND kind = 'zap-out'").get(assetId)
  assert.equal(BigInt(out.lp_fee_atomic), qr.lpFeeAtomic)
  const marked = ctx.db.prepare('SELECT * FROM lp_position_marks WHERE owner_pk = ? AND lp_rho = ?').get(hex(lp.keys.pub), hex(lp.lpRho))
  assert.ok(BigInt(marked.earned) > 0n, 'the fees of withdrawn shares stay counted')
  // A plain withdrawal moves no price and pays no LP fee.
  const lp2 = await lpAdd({ ...ctx, assetId, atomic: XMR / 4n, minShares: 1n })
  const n0 = ctx.db.prepare('SELECT COUNT(*) AS n FROM pool_lp_fees').get().n
  const p2 = ctx.book.lpPositionsOf(hex(lp2.keys.pub))[0]
  await lpRemove({ ...ctx, assetId, keys: lp2.keys, lpRho: lp2.lpRho, shares: p2.shares, zapOut: false })
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM pool_lp_fees').get().n, n0)
  clean(ctx)
})

test('V-LPT9 a sealed pool window clears every bid at one LP rate; terminal orders pay the terminal fee outside the ceiling', async () => {
  const ctx = bootOn()
  const { assetId } = await launch(ctx, { modes: { venue: 'pool', fill: 'sealed' }, sealed: { windowBlocks: 5 } })
  const bids = []
  for (const atomic of [XMR / 2n, XMR / 4n, XMR / 4n]) {
    const keys = keypair()
    const rho = crypto.randomBytes(32)
    const placed = await ctx.book.submitOrder(signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit: NO_PRICE_CAP, refundTo: 'SIM-sealed' }), keys.priv))
    ctx.wallet.pay(ctx.book.orderStatus(placed.orderId).addressIndex, atomic)
    bids.push({ keys, rho, atomic, orderId: placed.orderId })
  }
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  for (let i = 0; i < 12; i++) {
    ctx.wallet.mine(1)
    await ctx.book.tick()
  }
  const rows = ctx.db.prepare("SELECT * FROM pool_lp_fees WHERE asset_id = ? AND kind = 'sealed'").all(assetId)
  assert.equal(rows.length, 3, 'one LP fee row per cleared bid')
  assert.equal(new Set(rows.map((r) => `${r.base_bps}:${r.variable_bps}`)).size, 1, 'one LP rate for the window')
  for (const b of bids) {
    const rc = ctx.book.receipts.forNote(hex(b.keys.pub), hex(b.rho))
    assert.equal(rc.receiptVersion, 7)
    assert.equal(verifyReceipt(rc).ok, true)
  }
  clean(ctx, 'sealed')

  // Terminal orders on a continuous dynamic market.
  const t = await launch(ctx)
  const keys = keypair()
  const rho = crypto.randomBytes(32)
  const m = atSettle(ctx, t.assetId)
  const q = quoteBuy(m, XMR / 2n, { terminalBps: ctx.book.terminalBpsFor('terminal') })
  const placed = await ctx.book.submitOrder(signOp(encodeOrderBody({ assetId: unhex(t.assetId), buyerPk: keys.pub, rho, maxPricePerUnit: NO_PRICE_CAP, refundTo: 'SIM-t', venue: 'terminal' }), keys.priv))
  ctx.wallet.pay(ctx.book.orderStatus(placed.orderId).addressIndex, XMR / 2n)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.settleOrders()
  const rc = ctx.book.receipts.forNote(hex(keys.pub), hex(rho))
  assert.equal(rc.orderVenue, 'terminal')
  assert.equal(rc.terminalFeeAtomic, String(q.terminalFeeAtomic))
  assert.equal(rc.lpFeeAtomic, String(q.lpFeeAtomic))
  assert.ok(BigInt(rc.platformFeeAtomic) + BigInt(rc.creatorFeeAtomic) + BigInt(rc.lpFeeAtomic) <= (q.padSpentAtomic * CEIL) / BPS, 'pad fees within 5%; the terminal fee is outside')
  assert.equal(ctx.book.market(t.assetId).reserveAtomic, q.nextReserveAtomic)
  clean(ctx, 'terminal')
})

test('V-LPT10 existing markets are byte-for-byte unchanged across the upgrade; the fee waits the notice, then only new markets lock it', async () => {
  const clock = { t: 1_800_000_000_000 }
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const bootWith = (rules) => new Book(db, wallet, null, null, { rulesOptions: { now: () => clock.t, notify: null, config: rules } })
  const old = bootWith(RULES_OFF)
  const ctx = { db, wallet, book: old }
  const before = await launch(ctx)
  await buy({ ...ctx, assetId: before.assetId, atomic: XMR / 5n, maxPricePerUnit: NO_PRICE_CAP })
  const rowBefore = db.prepare('SELECT * FROM markets WHERE asset_id = ?').get(before.assetId)
  const q0 = quoteBuy(old.market(before.assetId), XMR)
  const s0 = quoteSell(old.market(before.assetId), 1_000n, 0n)

  clock.t += 1_000
  const upgraded = bootWith(RULES_ON)
  const pending = upgraded.rules.pending()
  assert.ok(pending, 'adding the LP fee is a pending, risky change')
  assert.ok(pending.changes.every((c) => c.field.startsWith('poolLpFee.') ? c.class === 'risk' : true))
  assert.ok(pending.changes.some((c) => c.field === 'poolLpFee.mode'))
  const during = await launch({ ...ctx, book: upgraded })
  assert.equal(upgraded.market(during.assetId).lpFee, undefined, 'during the notice a new market locks no LP fee')

  clock.t = pending.effectiveAt
  await upgraded.tick()
  assert.equal(upgraded.activeRules.poolLpFee.mode, 'dynamic')
  const after = await launch({ ...ctx, book: upgraded })
  assert.equal(upgraded.market(after.assetId).lpFee.baseFeeBps, '30')
  // The market from before: its row, its quotes, its fees, all exactly as they were.
  const rowAfter = db.prepare('SELECT * FROM markets WHERE asset_id = ?').get(before.assetId)
  assert.equal(rowAfter.lp_fee_json, '')
  assert.deepEqual(rowAfter, rowBefore)
  assert.deepEqual(quoteBuy(upgraded.market(before.assetId), XMR), q0)
  assert.deepEqual(quoteSell(upgraded.market(before.assetId), 1_000n, 0n), s0)
  assert.equal(upgraded.market(during.assetId).lpFee, undefined, 'the one made during the notice keeps no LP fee for ever')
  const b = await buy({ ...ctx, book: upgraded, assetId: before.assetId, atomic: XMR / 5n, maxPricePerUnit: NO_PRICE_CAP })
  assert.equal(upgraded.receipts.forNote(hex(b.keys.pub), hex(b.rho)).receiptVersion, 6)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pool_lp_fees WHERE asset_id = ?').get(before.assetId).n, 0)
})

test('V-LPT11 replay and restore: the same trades at the same heights give the same fees to the unit; a restart prices the next trade the same', async () => {
  const seedTrades = [XMR / 3n, XMR / 7n, XMR, XMR / 2n]
  const run = async () => {
    const ctx = bootOn()
    const created = await ctx.book.createMarket({ name: 'Replay', symbol: 'RPLY', identity: { creator: { pubkey: hex(keypair().pub) } }, modes: { venue: 'pool' }, seedAtomic: 2n * XMR })
    ctx.wallet.pay(created.feeAddrIndex, created.dueAtomic)
    ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
    await ctx.book.tick()
    for (const atomic of seedTrades) await buy({ ...ctx, assetId: created.assetId, atomic, maxPricePerUnit: NO_PRICE_CAP })
    const fees = ctx.db.prepare('SELECT kind, trade_atomic, base_bps, variable_bps, lp_fee_atomic, height FROM pool_lp_fees ORDER BY id').all()
    const state = ctx.db.prepare('SELECT v_ref, v_acc, ref_a, ref_b, last_height, lp_fees_atomic FROM market_lp_fee_state').all()
    const m = ctx.book.market(created.assetId)
    return { ctx, assetId: created.assetId, fees, state, reserve: m.reserveAtomic, units: m.poolUnits }
  }
  const a = await run()
  const b = await run()
  assert.deepEqual(a.fees, b.fees)
  assert.deepEqual(a.state, b.state)
  assert.equal(a.reserve, b.reserve)
  assert.equal(a.units, b.units)
  assert.ok(a.fees.some((f) => BigInt(f.variable_bps) > 0n), 'the variable part was exercised')
  // Restart: a new Book on the same database prices the next trade identically.
  const h = BigInt(a.ctx.wallet.blockHeight + 3)
  const q1 = quoteBuy(a.ctx.book.market(a.assetId, h), XMR / 4n)
  const restarted = new Book(a.ctx.db, a.ctx.wallet, null, null, { poolLpFee: true })
  const q2 = quoteBuy(restarted.market(a.assetId, h), XMR / 4n)
  assert.deepEqual(q2, q1)
})

test('V-LPT12 recovery manifest (rule 2): never pays more than the reserve; providers are paid their slice with the fees accrued in it', async () => {
  const ctx = bootOn()
  const { assetId } = await launch(ctx)
  const lp = await lpAdd({ ...ctx, assetId, atomic: XMR, minShares: 1n })
  const pos0 = ctx.book.lpPositionsOf(hex(lp.keys.pub))[0]
  const m0 = ctx.book.market(assetId)
  const slice0 = (pos0.shares * m0.reserveAtomic) / m0.lpShares
  for (let i = 0; i < 4; i++) {
    const b = await buy({ ...ctx, assetId, atomic: XMR / 2n, maxPricePerUnit: NO_PRICE_CAP })
    await sell({ ...ctx, assetId, keys: b.keys, rho: b.rho, units: b.unitsOut, value: b.unitsOut })
  }
  const m1 = ctx.book.market(assetId)
  assert.ok(poolLpState(ctx.db, assetId).lpFeesAtomic > 0n)
  const slice1 = (pos0.shares * m1.reserveAtomic) / m1.lpShares
  assert.ok(slice1 > slice0, 'the provider slice of the XMR side grew with the fees')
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
  assert.ok(BigInt(provider.poolAtomic) <= slice1 && BigInt(provider.poolAtomic) > slice0, 'the provider row includes the accrued fees, never more than a withdrawal')
  assert.deepEqual(verifyManifest(signManifest(manifest, ctx.book.receipts.key)).problems, [])
  clean(ctx)
  assert.equal(ctx.book.solvency(assetId).solvent, true)
})
