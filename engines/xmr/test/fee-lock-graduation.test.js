// Owner decisions 2026-10-14:
//   1. every market graduates when its curve reserve reaches 10 XMR (owner
//      decision 2026-10-15; 20 XMR from 2026-10-14)
//   2. every market's fee terms are locked at creation and never change, not
//      even by the operator; owner-list keys may launch with their own,
//      signed, platform terms
//   3. fees on every trade read the market's stored platform fee
//   4. (corrected) there is no `pool` split and no buyback: a creator part
//      goes only to the creator's balance or to holder rewards. Liquidity is
//      added by users, after graduation, through LP add/withdraw.
//
// Pinned end to end through the book, plus static scans of the source for
// the paths that used to let a global fee reach an existing market.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import {
  SPLIT_NAMES,
  curveReserveAt,
  deriveCurve,
  graduationPointFor,
  marketFees,
  platformBpsFor,
  quoteBuy,
  quoteSell,
  smoothSupplyFor,
  splitCreatorFee,
  spotPrice,
} from '../server/curve.js'
import { FEE_SPLIT_NAMES, validateFeeSchedule } from '../server/identity.js'
import { signReceipt, verifyReceipt } from '../server/receipts.js'
import { Rewards } from '../server/rewards.js'
import { BOOT_CONFIG, ownerTermsMessage, rulesFrom } from '../server/rules.js'
import { encodeOrderBody, hex, setNetworkByte, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp } from '../server/ops.js'
import {
  CURVE_DEFAULTS,
  DEPOSIT_CONFIRMATIONS,
  EXIT_FINALITY_CONFIRMATIONS,
  FEES,
  GRADUATION_RESERVE_ATOMIC,
  NETWORK_BYTE,
} from '../server/config.js'
import { NO_PRICE_CAP } from './limits.mjs'

setNetworkByte(NETWORK_BYTE)

const XMR = 1_000_000_000_000n
const TARGET = 10n * XMR

const keypair = () => {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

const symbol = (p = 'FL') => `${p}${crypto.randomBytes(2).toString('hex').toUpperCase()}`

/** Keep the shared FEES object as the rest of this process expects it. */
const restoreFees = (t) => {
  const bps = FEES.buyBps
  t.after(() => {
    FEES.buyBps = bps
  })
}

async function activate(book, wallet, created) {
  wallet.pay(created.feeAddrIndex, created.dueAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.tick()
  assert.equal(book.market(created.assetId).status, 'active')
  return created.assetId
}

async function buy(book, wallet, assetId, atomic, refundTo = 'SIM-change') {
  const keys = keypair()
  const rho = crypto.randomBytes(32)
  const placed = await book.submitOrder(
    signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit: NO_PRICE_CAP, refundTo }), keys.priv),
  )
  wallet.pay(book.orderStatus(placed.orderId).addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS)
  const order = book.orderStatus(placed.orderId)
  assert.equal(order.status, 'filled', order.reason)
  return order
}

// ------------------------------------------------------------ 1. graduation

test('the shipped graduation reserve is 10 XMR', () => {
  assert.equal(GRADUATION_RESERVE_ATOMIC, TARGET)
})

test('graduateAt is the first whole unit whose curve reserve reaches the target', () => {
  const shapes = [
    { basePrice: CURVE_DEFAULTS.basePrice, slope: CURVE_DEFAULTS.slope },
    { basePrice: 1_000_000n, slope: 495n },
    { basePrice: 100_000n, slope: 80n },
    { basePrice: 5_000_000n, slope: 0n },
    { basePrice: 0n, slope: 1_000n },
  ]
  for (const s of shapes) {
    for (const targetAtomic of [TARGET, 7n * XMR + 12_345n, 1_000_000_000n]) {
      const g = graduationPointFor({ ...s, targetAtomic })
      assert.ok(curveReserveAt({ ...s, sold: g }) >= targetAtomic, `reserve at ${g} reaches the target`)
      assert.ok(curveReserveAt({ ...s, sold: g - 1n }) < targetAtomic, `reserve at ${g - 1n} does not`)
    }
  }
  // The shipped defaults graduate at exactly unit 200,000.
  assert.equal(graduationPointFor({ ...CURVE_DEFAULTS, targetAtomic: TARGET }), CURVE_DEFAULTS.graduateAt)
})

test('deriveCurve: defaults derive the shipped supply, and the pool opens at or below the last curve price', () => {
  const d = deriveCurve({ basePrice: CURVE_DEFAULTS.basePrice, slope: CURVE_DEFAULTS.slope }, TARGET)
  assert.equal(d.graduateAt, CURVE_DEFAULTS.graduateAt)
  assert.equal(d.supply, CURVE_DEFAULTS.supply)
  assert.equal(d.supply, smoothSupplyFor(d))
  assert.equal(d.graduationReserveAtomic, TARGET)
  assert.ok(d.reserveAtGraduationAtomic >= TARGET)
  assert.ok(d.poolOpeningUnitAtomic <= d.topCurveUnitAtomic)
})

test('deriveCurve refuses what cannot graduate at the target, with the reason', () => {
  const base = { basePrice: CURVE_DEFAULTS.basePrice, slope: CURVE_DEFAULTS.slope }
  assert.throws(() => deriveCurve({ ...base, graduateAt: 150_000n }, TARGET), /graduateAt is not set by the creator.*unit 200000/)
  // An explicit graduateAt equal to the derived one is accepted (old clients).
  assert.equal(deriveCurve({ ...base, graduateAt: 200_000n }, TARGET).graduateAt, 200_000n)
  // Supply too small to reach 10 XMR with anything left for the pool.
  assert.throws(() => deriveCurve({ ...base, supply: 200_000n }, TARGET), /reaches its .* graduation reserve only at unit 200000/)
  // Too steep: the last curve unit would cost more than the minimum buy.
  assert.throws(() => deriveCurve({ basePrice: 1_000_000n, slope: 1_000_000n }, TARGET), /more than the .* minimum buy/)
  // Free units never reach any reserve.
  assert.throws(() => graduationPointFor({ basePrice: 0n, slope: 0n, targetAtomic: TARGET }), /never reach/)
  // A supply that opens the pool above the last curve price, even before fees.
  assert.throws(() => deriveCurve({ ...base, supply: CURVE_DEFAULTS.supply - 1_000n }, TARGET), /above the .* the last curve buyer paid/)
  // A supply far above smooth: the 5% graduation jump check still applies.
  assert.throws(() => deriveCurve({ ...base, supply: 400_000n }, TARGET), /would jump/)
})

const probeGrad = (env) =>
  spawnSync(
    process.execPath,
    ['--input-type=module', '-e', "const c = await import('./server/config.js'); console.log(String(c.GRADUATION_RESERVE_ATOMIC))"],
    { env: { ...process.env, XMRPAD_TEST_GRADUATION_RESERVE_ATOMIC: '', ...env }, encoding: 'utf8' },
  )

test('XMRPAD_TEST_GRADUATION_RESERVE_ATOMIC works on test networks and is refused on mainnet', () => {
  assert.equal(probeGrad({ XMRPAD_NETWORK: 'stagenet' }).stdout.trim(), String(TARGET))
  const low = probeGrad({ XMRPAD_NETWORK: 'stagenet', XMRPAD_TEST_GRADUATION_RESERVE_ATOMIC: '5000000000' })
  assert.equal(low.status, 0, low.stderr)
  assert.equal(low.stdout.trim(), '5000000000')
  const main = probeGrad({ XMRPAD_NETWORK: 'mainnet', XMRPAD_TEST_GRADUATION_RESERVE_ATOMIC: '5000000000' })
  assert.notEqual(main.status, 0)
  assert.match(main.stderr, /refused on mainnet/)
  for (const v of ['0', '-1', '2.5', 'x']) {
    assert.notEqual(probeGrad({ XMRPAD_NETWORK: 'stagenet', XMRPAD_TEST_GRADUATION_RESERVE_ATOMIC: v }).status, 0, v)
  }
})

test('a new market graduates exactly at 10 XMR; the crossing buy fills up to it and gets change', async () => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const created = await book.createMarket({ name: 'Twenty', symbol: symbol('TW') })
  assert.equal(created.curve.graduateAt, 200_000n)
  assert.equal(created.curve.graduationReserveAtomic, TARGET)
  const assetId = await activate(book, wallet, created)

  // A first buy well short of the threshold does not graduate.
  await buy(book, wallet, assetId, 2n * XMR)
  assert.equal(book.market(assetId).graduated, false)

  // One buy far past it: fills to the graduation unit, the rest comes back.
  const sent = 30n * XMR
  const order = await buy(book, wallet, assetId, sent)
  const m = book.market(assetId)
  assert.equal(m.graduated, true)
  assert.equal(m.sold, m.graduateAt)
  assert.equal(m.poolUnits, m.supply - m.graduateAt)
  // No creator key, so no pool part: the reserve is exactly the curve's.
  assert.equal(m.reserveAtomic, curveReserveAt({ ...m, sold: m.graduateAt }))
  assert.ok(m.reserveAtomic >= TARGET)
  assert.ok(curveReserveAt({ ...m, sold: m.graduateAt - 1n }) < TARGET)
  assert.ok(order.refundAtomic > 0n, 'change is returned')
  assert.equal(order.refundAtomic, sent - order.spentAtomic)
  // The pool opens at or below the last curve price.
  assert.ok(spotPrice(m) <= m.basePrice + m.slope * (m.graduateAt - 1n))
  assert.equal(book.solvency(assetId).solvent, true)
})

test('the book refuses a creator-chosen graduateAt, and a test book can lower the reserve', async () => {
  const book = new Book(openDb(':memory:'), new SimWallet())
  await assert.rejects(book.createMarket({ name: 'Bad', symbol: symbol('BD'), curve: { graduateAt: '1000' } }), /graduateAt is not set/)
  const small = new Book(openDb(':memory:'), new SimWallet(), null, null, { graduationReserveAtomic: XMR })
  const c = await small.createMarket({ name: 'Small', symbol: symbol('SM') })
  assert.equal(c.curve.graduateAt, graduationPointFor({ ...CURVE_DEFAULTS, targetAtomic: XMR }))
  assert.ok(c.curve.graduateAt < 200_000n)
})

// -------------------------------------------------------- 2/3. locked fees

function rulesHarness() {
  const clock = { t: 1_800_000_000_000 }
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const boot = (over = null) =>
    new Book(db, wallet, null, null, {
      rulesOptions: { now: () => clock.t, notify: null, ...(over ? { config: rulesFrom({ ...BOOT_CONFIG, ...over }) } : {}) },
    })
  return { clock, db, wallet, boot }
}

test('a rules change to the platform fee never alters an existing market; new markets get the new fee', async (t) => {
  restoreFees(t)
  const h = rulesHarness()
  const book = h.boot()
  const creator = keypair()
  const old = await activate(
    book,
    h.wallet,
    await book.createMarket({ name: 'Before', symbol: symbol('BF'), identity: { creator: { pubkey: hex(creator.pub) } } }),
  )
  await buy(book, h.wallet, old, 2n * XMR)
  const before = book.market(old)
  assert.equal(before.platformBps, 100n)
  const qBuy = quoteBuy(before, XMR)
  const qSell = quoteSell(before, 1_000n)
  // The market's own terms; maxTotalBps is the book-wide ceiling for new markets.
  const termsOf = (b, m) => {
    const { maxTotalBps, ...terms } = b.decorate(m).fees
    return terms
  }
  const fees = termsOf(book, before)

  // A protective cut (immediate) and then a raise (after notice).
  h.clock.t += 1000
  const cut = h.boot({ platformBps: 50n, maxTotalBps: 550n })
  assert.equal(FEES.buyBps, 50n)
  assert.deepEqual(quoteBuy(cut.market(old), XMR), qBuy)
  assert.deepEqual(quoteSell(cut.market(old), 1_000n), qSell)
  assert.deepEqual(termsOf(cut, cut.market(old)), fees)

  h.clock.t += 1000
  const raise = h.boot({ platformBps: 150n, maxTotalBps: 650n })
  h.clock.t = raise.rules.pending().effectiveAt
  await raise.tick()
  assert.equal(FEES.buyBps, 150n)
  assert.deepEqual(quoteBuy(raise.market(old), XMR), qBuy, 'the old market still quotes its own 1%')
  // Settlement agrees with the quote: a fill on the old market pays 100 bps.
  const o = await buy(raise, h.wallet, old, XMR)
  assert.ok(o.spentAtomic > 0n)
  assert.equal(raise.market(old).platformBps, 100n)

  const fresh = await raise.createMarket({ name: 'After', symbol: symbol('AF') })
  assert.equal(fresh.feeSchedule.platformBps, 150n)
  assert.equal(raise.market(fresh.assetId).platformBps, 150n)
})

test('migration: a market with no stored platform fee gets the one in force, once, and keeps it', async (t) => {
  restoreFees(t)
  const h = rulesHarness()
  const book = h.boot()
  const id = await activate(book, h.wallet, await book.createMarket({ name: 'Legacy', symbol: symbol('LG') }))
  h.db.prepare("UPDATE markets SET platform_bps = '' WHERE asset_id = ?").run(id) // as before the column
  assert.equal(h.db.prepare('SELECT platform_bps FROM markets WHERE asset_id = ?').get(id).platform_bps, '')
  h.boot()
  assert.equal(h.db.prepare('SELECT platform_bps FROM markets WHERE asset_id = ?').get(id).platform_bps, '100')
  // A later rules change and restart does not touch it again.
  h.clock.t += 1000
  h.boot({ platformBps: 50n, maxTotalBps: 550n })
  assert.equal(FEES.buyBps, 50n)
  assert.equal(h.db.prepare('SELECT platform_bps FROM markets WHERE asset_id = ?').get(id).platform_bps, '100')
})

test('owner launches: custom platform terms need the owner key and its signature over the exact terms', async () => {
  const owner = keypair()
  const stranger = keypair()
  const book = new Book(openDb(':memory:'), new SimWallet(), null, null, { ownerKeys: [hex(owner.pub)] })
  const terms = { platformBps: 0n, totalBuyBps: 100n, splits: { creator: 10_000n } }
  const sign = (keys, name, sym, tt = terms) =>
    crypto.sign(null, ownerTermsMessage({ networkByte: NETWORK_BYTE, symbol: sym, name, ...tt }), keys.priv).toString('hex')
  const req = (keys, sym, sig, fees = { platformBps: 0, totalBuyBps: 100, splits: { creator: 10_000 } }) =>
    book.createMarket({ name: 'Owner', symbol: sym, identity: { creator: { pubkey: hex(keys.pub) } }, fees, ownerTermsSig: sig })

  const sym = symbol('OW')
  const ok = await req(owner, sym, sign(owner, 'Owner', sym))
  assert.equal(ok.feeSchedule.platformBps, 0n)
  assert.equal(ok.fees.platformBps, 0n)
  const stored = book.market(ok.assetId)
  assert.equal(stored.platformBps, 0n)
  assert.equal(platformBpsFor(stored), 0n)

  const s2 = symbol('OW')
  await assert.rejects(req(owner, s2, ''), /ownerTermsSig/, 'no signature')
  await assert.rejects(req(owner, s2, sign(stranger, 'Owner', s2)), /ownerTermsSig/, 'a copied owner pubkey signed by someone else')
  await assert.rejects(req(owner, s2, sign(owner, 'Owner', 'OTHER')), /ownerTermsSig/, 'a signature for another market')
  await assert.rejects(
    req(owner, s2, sign(owner, 'Owner', s2, { ...terms, totalBuyBps: 50n, splits: { creator: 10_000n } })),
    /ownerTermsSig/,
    'a signature for other terms',
  )
  await assert.rejects(req(stranger, s2, sign(stranger, 'Owner', s2)), /only an owner launch/, 'not on the owner list')
  await assert.rejects(
    req(owner, s2, '', { platformBps: 200, totalBuyBps: 300, splits: { creator: 10_000 } }),
    /from 0 to 100/,
    'never above the public fee',
  )
  // Asking for the public fee is the same as not asking, for anyone.
  const pub = await req(stranger, s2, '', { platformBps: 100, totalBuyBps: 200, splits: { creator: 10_000 } })
  assert.equal(book.market(pub.assetId).platformBps, 100n)
})

// ------------------------------------------------- static: no path mutates

/** The source of each class method / top-level function, by name. */
function methods(src) {
  const lines = src.split('\n')
  const out = []
  let cur = null
  for (const line of lines) {
    const m = /^(?: {2}(?:async |static )?(#?[A-Za-z_]\w*)\s*\(|(?:export )?(?:async )?function (\w+)\s*\()/.exec(line)
    if (m && !/^\s*(if|for|while|switch|return)\b/.test(line)) {
      cur = { name: m[1] ?? m[2], body: [] }
      out.push(cur)
    }
    if (cur) cur.body.push(line)
  }
  // Code only: comments may name FEES.buyBps to explain why it is not read.
  const code = (ls) => ls.filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l)).map((l) => l.replace(/\s\/\/.*$/, ''))
  return out.map((x) => ({ name: x.name, body: code(x.body).join('\n') }))
}

test('no code path updates a market\'s fee terms after creation', () => {
  const src = readFileSync(new URL('../server/book.js', import.meta.url), 'utf8')
  const allowed = new Set(['createMarket', '#lockLegacyFeeTerms'])
  for (const { name, body } of methods(src)) {
    for (const stmt of body.match(/UPDATE markets SET[\s\S]*?WHERE/g) ?? []) {
      if (/platform_bps|fee_schedule_json|lp_bps/.test(stmt)) {
        assert.ok(allowed.has(name), `${name} writes fee terms: ${stmt}`)
      }
    }
  }
  // The migration only ever fills a blank.
  const mig = methods(src).find((m) => m.name === '#lockLegacyFeeTerms').body
  assert.match(mig, /UPDATE markets SET platform_bps = \? WHERE asset_id = \? AND platform_bps = ''/)
  // Every other server file: no write to the fee columns at all.
  for (const file of ['db.js', 'rules.js', 'opsactions.js', 'index.js', 'reconcile.js', 'creator.js', 'identity.js']) {
    const s = readFileSync(new URL(`../server/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(s, /UPDATE markets SET[^;`]*(platform_bps|fee_schedule_json|lp_bps)/, file)
  }
})

test('no pricing path for an existing market reads the global platform fee', () => {
  const curve = readFileSync(new URL('../server/curve.js', import.meta.url), 'utf8')
  for (const { name, body } of methods(curve)) {
    if (['marketFees', 'quoteBuy', 'quoteSell', 'padQuoteBuy', 'padQuoteSell', 'clearBatch', 'clearingFees'].includes(name)) {
      assert.doesNotMatch(body, /FEES\.buyBps/, `curve.js ${name} reads FEES.buyBps`)
    }
    // Every pool price reads the market's locked pool terms (LP cut included).
    // quoteBuy / quoteSell add the terminal fee around padQuoteBuy / padQuoteSell.
    // Since the dynamic LP fee (2026-10-20) the pool fills go through
    // poolBuyFor / poolSellFor, which read poolTermsFor(market) themselves.
    if (['padQuoteBuy', 'padQuoteSell', 'clearBatch', 'clearingFees'].includes(name)) {
      assert.match(body, /poolTermsFor\(market\)|pool(Buy|Sell)For\(market,/, `curve.js ${name} prices its pool from the locked pool terms`)
    }
    if (['poolBuyFor', 'poolSellFor'].includes(name)) {
      assert.match(body, /poolTermsFor\(market\)/, `curve.js ${name} prices its pool from the locked pool terms`)
      assert.doesNotMatch(body, /FEES\.buyBps/, `curve.js ${name} reads FEES.buyBps`)
    }
  }
  const book = readFileSync(new URL('../server/book.js', import.meta.url), 'utf8')
  const mayRead = new Set(['createMarket', '#ownerPlatformBps', '#applyRules', '#lockLegacyFeeTerms', 'constructor'])
  for (const { name, body } of methods(book)) {
    if (!mayRead.has(name)) assert.doesNotMatch(body, /FEES\.buyBps/, `book.js ${name} reads FEES.buyBps`)
    // Every pool fill the book builds itself passes the market's own locked
    // pool terms: platform fee, clamped creator part and LP cut together.
    for (const call of body.match(/(addZap|poolSellFill|poolBuyFill)\(\{[^}]*\}/g) ?? []) {
      // #zapTerms(market) is poolTermsFor(market) plus the dynamic LP fee's swap (checked below).
      assert.match(call, /\.\.\.(poolTermsFor|this\.#zapTerms)\(market\)/, `book.js ${name}: ${call}`)
    }
    if (name === '#zapTerms') assert.match(body, /poolTermsFor\(market\)/)
  }
})


// ------------------------------------- 4. only two splits: creator, rewards

test('a creator part may go only to the creator or to holder rewards', () => {
  assert.deepEqual(SPLIT_NAMES, ['creator', 'rewards'])
  assert.deepEqual(FEE_SPLIT_NAMES, ['creator', 'rewards'])
  const limits = { platformBps: 100n, maxTotalBps: 500n }
  for (const name of ['pool', 'buyback', 'dev', 'liquidity']) {
    assert.throws(
      () => validateFeeSchedule({ totalBuyBps: 300, splits: { [name]: 10_000 } }, limits),
      (err) => /creator \(your balance\) and rewards \(holder rewards\)/.test(err.message) && new RegExp(name).test(err.message),
      name,
    )
  }
  assert.throws(() => validateFeeSchedule({ totalBuyBps: 300, splits: { creator: 5_000, pool: 5_000 } }, limits), /pool/)
  const ok = validateFeeSchedule({ totalBuyBps: 300, splits: { creator: 6_000, rewards: 4_000 } }, limits)
  assert.deepEqual(ok.splits, { creator: 6_000n, rewards: 4_000n })
})

test('the book refuses a pool split at creation, before any money is asked for', async () => {
  const book = new Book(openDb(':memory:'), new SimWallet())
  await assert.rejects(
    book.createMarket({
      name: 'Pooled',
      symbol: symbol('PL'),
      identity: { creator: { pubkey: hex(keypair().pub) } },
      fees: { totalBuyBps: 500, splits: { pool: 10_000 } },
    }),
    (err) => err.status === 400 && /creator .* and rewards/.test(err.message),
  )
  assert.equal(book.db.prepare('SELECT COUNT(*) AS n FROM markets').get().n, 0)
})

test('fee parts have no pool part; an unsupported stored name is paid to the creator', () => {
  assert.deepEqual(splitCreatorFee(1_001n, { creator: 5_000, rewards: 5_000 }), { creator: 501n, rewards: 500n })
  // A schedule stored before `pool` was removed: its share is the creator's.
  assert.deepEqual(splitCreatorFee(1_001n, { rewards: 5_000, pool: 5_000 }), { creator: 501n, rewards: 500n })
  assert.deepEqual(splitCreatorFee(7n, { pool: 10_000 }), { creator: 7n, rewards: 0n })
  const f = marketFees({
    feeSchedule: { totalBuyBps: '600', platformBps: '100', splits: { pool: '10000' } },
    identity: { creator: { pubkey: 'c1'.repeat(32) } },
  })
  assert.equal(f.toCreatorBps, 500n)
  assert.equal(f.toPoolBps, undefined)
  assert.equal(f.pool.liquidityBps, undefined)
})

test('a market stored with a pool split: its terms stay as stored, the share routes to the creator, nothing is parked', async () => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const creator = keypair()
  const created = await book.createMarket({
    name: 'Legacy Pool',
    symbol: symbol('LP'),
    identity: { creator: { pubkey: hex(creator.pub) } },
    fees: { totalBuyBps: 500, splits: { creator: 5_000, rewards: 5_000 } },
  })
  // As a database from before the removal would hold it (fees are locked at
  // creation, so the stored names are never rewritten).
  const legacy = { totalBuyBps: '600', platformBps: '100', creatorBps: '500', splits: { rewards: '5000', pool: '5000' } }
  db.prepare('UPDATE markets SET fee_schedule_json = ? WHERE asset_id = ?').run(JSON.stringify(legacy), created.assetId)
  const assetId = await activate(book, wallet, created)
  assert.deepEqual(book.market(assetId).feeSchedule.splits, legacy.splits)

  await buy(book, wallet, assetId, 2n * XMR) // a first holder for the rewards half
  for (const atomic of [3n * XMR, 30n * XMR]) {
    const before = book.market(assetId)
    const q = quoteBuy(before, atomic)
    assert.equal(q.creatorPartsAtomic.pool, undefined)
    const earned0 = book.creatorFees.earnedAtomic(assetId)
    const rewards0 = book.dividends.totalOwed(assetId)
    const o = await buy(book, wallet, assetId, atomic)
    const m = book.market(assetId)
    // Nothing parked in the reserve: it is exactly what the curve owes.
    assert.equal(m.reserveAtomic, curveReserveAt({ ...m, sold: m.sold }))
    const creatorPart = book.creatorFees.earnedAtomic(assetId) - earned0
    const rewardsPart = book.dividends.totalOwed(assetId) - rewards0
    assert.equal(creatorPart + rewardsPart, q.creatorFeeAtomic)
    assert.ok(creatorPart >= rewardsPart, 'the pool half went to the creator')
    const receipt = book.receipts.forNote(o.buyerPk, o.rho)
    assert.equal(receipt.receiptVersion, 6, 'version 4 plus the LP cut fields (5) plus the terminal fee fields (6)')
    assert.equal(receipt.poolShareAtomic, undefined)
    assert.deepEqual(receipt.splits, legacy.splits)
    assert.equal(receipt.creatorShareAtomic, String(creatorPart))
    assert.equal(verifyReceipt(receipt).ok, true)
  }
  const m = book.market(assetId)
  assert.equal(m.graduated, true)
  // With no fee parked, the pool opens at or below the last curve price.
  assert.ok(spotPrice(m) <= m.basePrice + m.slope * (m.graduateAt - 1n))
  // After graduation too: a pool trade's whole creator part leaves the pool.
  const x0 = book.market(assetId)
  const q = quoteBuy(x0, XMR)
  await buy(book, wallet, assetId, XMR)
  const x1 = book.market(assetId)
  assert.equal(x1.reserveAtomic - x0.reserveAtomic, q.spentAtomic - q.platformFeeAtomic - q.creatorFeeAtomic)
  assert.equal(book.solvency(assetId).solvent, true)
})

test('a version-2 receipt issued before the removal, pool share included, still verifies, here and standalone', () => {
  const key = { privateKey: privateKeyFromSeed(crypto.randomBytes(32)) }
  key.publicKey = rawPublicKey(crypto.createPublicKey(key.privateKey))
  const v2 = signReceipt(
    {
      assetId: 'aa'.repeat(32),
      symbol: 'OLD',
      ownerPk: 'bb'.repeat(32),
      rho: 'cc'.repeat(32),
      units: '10',
      pricePerUnitAtomic: '5',
      paidAtomic: '50',
      paidTxid: 'dd'.repeat(32),
      height: 1,
      issuedAt: 1,
      venue: 'curve',
      settlementMode: 'instant',
      metadataHash: '',
      receiptVersion: 2,
      platformBps: '100',
      creatorBps: '500',
      splits: { creator: '5000', pool: '5000' },
      platformFeeAtomic: '1',
      creatorFeeAtomic: '4',
      creatorShareAtomic: '2',
      holderRewardsAtomic: '0',
      poolShareAtomic: '2',
    },
    key,
  )
  assert.equal(verifyReceipt(v2).ok, true)
  assert.equal(verifyReceipt({ ...v2, poolShareAtomic: '3' }).ok, false, 'its pool share is still signed')
  assert.equal(verifyReceipt({ ...v2, receiptVersion: 3 }).ok, false, 'it cannot be relabelled version 3')
  const dir = mkdtempSync(join(tmpdir(), 'xmrpad-v2-'))
  const file = join(dir, 'r.json')
  writeFileSync(file, JSON.stringify(v2))
  assert.equal(spawnSync(process.execPath, ['tools/verify-receipt.mjs', file], { encoding: 'utf8' }).status, 0)
})

test('no source still routes a pool split', () => {
  for (const file of ['curve.js', 'book.js', 'amm.js', 'receipts.js', 'identity.js']) {
    const s = readFileSync(new URL(`../server/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(s, /parts\.pool|capPoolPart|poolSplitRoom|toPoolBps|poolShareAtomic: String\(fees/, file)
  }
})

// ------------------------------------------------ rewards fee in context

test('the rewards fee figure uses the market in context, and says when it is the default', async () => {
  const owner = keypair()
  const book = new Book(openDb(':memory:'), new SimWallet(), null, null, { ownerKeys: [hex(owner.pub)] })
  const sym = symbol('RZ')
  const terms = { platformBps: 0n, totalBuyBps: 100n, splits: { creator: 10_000n } }
  const sig = crypto.sign(null, ownerTermsMessage({ networkByte: NETWORK_BYTE, symbol: sym, name: 'Zero', ...terms }), owner.priv).toString('hex')
  const c = await book.createMarket({
    name: 'Zero',
    symbol: sym,
    identity: { creator: { pubkey: hex(owner.pub) } },
    fees: { platformBps: 0, totalBuyBps: 100, splits: { creator: 10_000 } },
    ownerTermsSig: sig,
  })
  const pk = 'ab'.repeat(32)
  const general = book.rewards.profile(pk)
  assert.equal(general.platformBps, FEES.buyBps)
  assert.equal(general.feeBasis, 'new-markets')
  const here = book.rewards.profile(pk, { platformBps: platformBpsFor(book.market(c.assetId)) })
  assert.equal(here.platformBps, 0n)
  assert.equal(here.effectiveBuyFeeBps, 0n)
  assert.equal(here.feeBasis, 'market')
  assert.equal(new Rewards(book.db).buyFeeBpsFor(pk, 0n), 0n)
  assert.equal(new Rewards(book.db).buyFeeBpsFor(pk, 250n), 250n)
})
