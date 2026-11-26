// The terminal fee (owner decision 2026-10-19, tasks/fees-final-mvp.md section 3,
// docs/fees.md "Terminal fee", audit/vectors.md V-TERM*).
//
// A trade placed through the pro terminal carries a signed venue 'terminal'
// and pays fees.terminalBps (1%) in XMR on top of the pad fee: on the pad
// spend for buys, on the gross for sells. It is platform revenue (with the
// referral share), sits OUTSIDE the 5% market ceiling, is signed in every
// receipt (v6), and a pad trade, including every op signed before venues
// existed, never pays it.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  OPCODE,
  VENUE,
  VENUE_OPCODES,
  decodeOp,
  encodeBalanceBuyBody,
  encodeBalanceSellBody,
  encodeExitBody,
  encodeOrderBody,
  encodeReferralBindBody,
  encodeRouteOrderBody,
  setNetworkByte,
} from '../shared/ops-codec.js'
import { privateKeyFromSeed, verifyOp } from '../server/ops.js'
import { curveReserveAt, quoteBuy, quoteSell, terminalFeeOn } from '../server/curve.js'
import { receiptBytes, verifyReceipt } from '../server/receipts.js'
import { classifyChange, rulesFrom, BOOT_CONFIG } from '../server/rules.js'
import { BPS, DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, FEES, MAX_TOTAL_BUY_BPS, NETWORK_BYTE, TERMINAL_FEE_BPS } from '../server/config.js'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { checkInvariants, summarize } from '../audit/invariants.mjs'
import { receiptBytes as webReceiptBytes, checkReceiptSignature } from '../web/verify.mjs'
import { boot, buy, hex, keypair, makeMarket, signOp, spendMarkerFor, unhex } from './attack/helpers.mjs'
import { balBoot, deposit, balanceOf, expiry } from './balances-helpers.mjs'
import { maxPriceFromQuote, minOutFromQuote } from '../shared/slippage.js'

const XMR = 1_000_000_000_000n
const b = (n) => new Uint8Array(32).fill(n)
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')

// ---------------------------------------------------------------- the op format

// sha256 of each signed op computed with shared/ops-codec.js as it was at HEAD
// before venues existed (fixed key 0x07.., fixed inputs; ed25519 is
// deterministic). order and exit equal test/links-update.test.js's GOLDEN.
const PRE_VENUE_GOLDEN = {
  order: '42617e9ed0d56e66b7adb1ed3a02ad0ab334bb56d7c2d2c1dcfb19b458e0fde4',
  exit: 'ae957bc82007b16186ad06491a9c23ff059d8575a97b164177e7d1b1a29ec2c6',
  balanceBuy: '929cd8da2ed13e08a3b87b9b4a7c8c7d9424b27c846c1aa19bc5a1399a7a4080',
  balanceSell: 'c9c09d458d5401ab8ce0951ce0c42d6299469627bf0bde5dd8955e6cb072bea0',
}
const H = 3_000_100n
const fixtures = (venue) => ({
  order: encodeOrderBody({ assetId: b(1), buyerPk: b(9), rho: b(2), maxPricePerUnit: 5n, refundTo: 'SIM-r', ...(venue ? { venue } : {}) }),
  exit: encodeExitBody({ assetId: b(1), value: 5n, ownerPk: b(9), rho: b(2), unitsToSell: 5n, minProceeds: 1n, spendMarker: b(3), notAfterHeight: H, payoutTo: 'SIM-p', ...(venue ? { venue } : {}) }),
  balanceBuy: encodeBalanceBuyBody({ balancePk: b(9), assetId: b(1), notePk: b(5), rho: b(2), spendAtomic: 1000n, maxPricePerUnit: 5n, nonce: b(4), notAfterHeight: H, ...(venue ? { venue } : {}) }),
  balanceSell: encodeBalanceSellBody({ ownerPk: b(9), assetId: b(1), rho: b(2), value: 5n, minProceeds: 1n, spendMarker: b(3), balancePk: b(5), notAfterHeight: H, ...(venue ? { venue } : {}) }),
})

function withNetwork2(fn) {
  setNetworkByte(2)
  try {
    return fn()
  } finally {
    setNetworkByte(NETWORK_BYTE)
  }
}

test('V-TERM1 backward compatibility: a pad op (no venue, or venue pad) is byte-identical to the pre-venue op and decodes as pad', () => {
  withNetwork2(() => {
    const priv = privateKeyFromSeed(Buffer.alloc(32, 7))
    for (const venue of [undefined, 'pad']) {
      for (const [name, enc] of Object.entries(fixtures(venue))) {
        const op = signOp(enc, priv)
        assert.equal(sha(op), PRE_VENUE_GOLDEN[name], `${name} (venue ${venue}) bytes changed`)
        const parsed = decodeOp(op, 2)
        assert.equal(parsed.fields.venue, VENUE.PAD, `${name} decodes as pad`)
      }
    }
  })
  // And with a real key, such an op verifies.
  const k = keypair()
  const order = signOp(encodeOrderBody({ assetId: b(1), buyerPk: k.pub, rho: b(2), maxPricePerUnit: 5n, refundTo: '' }), k.priv)
  assert.equal(verifyOp(order).fields.venue, VENUE.PAD)
})

test('V-TERM1 a terminal op is the pad op plus one signed venue byte 0x01; nothing else moves', () => {
  withNetwork2(() => {
    const priv = privateKeyFromSeed(Buffer.alloc(32, 7))
    const pad = fixtures()
    const term = fixtures('terminal')
    for (const name of Object.keys(pad)) {
      assert.equal(term[name].bodyLen, pad[name].bodyLen + 1, name)
      const p = pad[name].op.subarray(0, 7 + pad[name].bodyLen)
      const t = term[name].op.subarray(0, 7 + term[name].bodyLen)
      assert.deepEqual(t.subarray(0, p.length), p, `${name}: the pad body is a prefix`)
      assert.equal(t[t.length - 1], 1, `${name}: venue byte`)
      const parsed = decodeOp(signOp(term[name], priv), 2)
      assert.equal(parsed.fields.venue, VENUE.TERMINAL)
    }
  })
})

test('V-TERM2 the venue is covered by the signature: stripping it from a terminal op or adding it to a pad op fails verification', () => {
  const k = keypair()
  const term = signOp(encodeOrderBody({ assetId: b(1), buyerPk: k.pub, rho: b(2), maxPricePerUnit: 5n, refundTo: 'SIM-r', venue: 'terminal' }), k.priv)
  assert.equal(verifyOp(term).fields.venue, VENUE.TERMINAL)
  // Strip the venue byte, keep the signature: it now parses as a pad order...
  const stripped = new Uint8Array(term.length - 1)
  stripped.set(term.subarray(0, term.length - 65), 0)
  stripped.set(term.subarray(term.length - 64), term.length - 65)
  assert.equal(decodeOp(stripped).fields.venue, VENUE.PAD)
  // ...that no key signed.
  assert.throws(() => verifyOp(stripped), /signature does not match/)

  const pad = signOp(encodeOrderBody({ assetId: b(1), buyerPk: k.pub, rho: b(2), maxPricePerUnit: 5n, refundTo: 'SIM-r' }), k.priv)
  const added = new Uint8Array(pad.length + 1)
  added.set(pad.subarray(0, pad.length - 64), 0)
  added[pad.length - 64] = 1
  added.set(pad.subarray(pad.length - 64), pad.length - 63)
  assert.equal(decodeOp(added).fields.venue, VENUE.TERMINAL)
  assert.throws(() => verifyOp(added), /signature does not match/)

  // Same for a sell, a balance buy and a balance sell.
  for (const enc of [
    encodeExitBody({ assetId: b(1), value: 5n, ownerPk: k.pub, rho: b(2), unitsToSell: 5n, minProceeds: 1n, spendMarker: b(3), notAfterHeight: H, payoutTo: 'SIM-p', venue: 'terminal' }),
    encodeBalanceBuyBody({ balancePk: k.pub, assetId: b(1), notePk: b(5), rho: b(2), spendAtomic: 1000n, maxPricePerUnit: 5n, nonce: b(4), notAfterHeight: H, venue: 'terminal' }),
    encodeBalanceSellBody({ ownerPk: k.pub, assetId: b(1), rho: b(2), value: 5n, minProceeds: 1n, spendMarker: b(3), balancePk: b(5), notAfterHeight: H, venue: 'terminal' }),
  ]) {
    const op = signOp(enc, k.priv)
    assert.equal(verifyOp(op).fields.venue, VENUE.TERMINAL)
    const s = new Uint8Array(op.length - 1)
    s.set(op.subarray(0, op.length - 65), 0)
    s.set(op.subarray(op.length - 64), op.length - 65)
    assert.throws(() => verifyOp(s), /signature does not match/)
  }
})

test('V-TERM2 one encoding per venue: a 0x00 or unknown venue byte, or a venue on an op that has none, is refused', () => {
  const k = keypair()
  const term = encodeOrderBody({ assetId: b(1), buyerPk: k.pub, rho: b(2), maxPricePerUnit: 5n, refundTo: 'SIM-r', venue: 'terminal' })
  for (const v of [0, 2, 255]) {
    const e = { op: Uint8Array.from(term.op), bodyLen: term.bodyLen }
    e.op[7 + e.bodyLen - 1] = v
    assert.throws(() => decodeOp(signOp(e, k.priv)), /venue byte/, `byte ${v}`)
  }
  assert.throws(() => encodeOrderBody({ assetId: b(1), buyerPk: k.pub, rho: b(2), maxPricePerUnit: 5n, refundTo: '', venue: 'lol' }), /unknown trade venue/)
  // ROUTE_ORDER carries no venue: a trailing byte is a length error, as before.
  const route = encodeRouteOrderBody({ buyerPk: k.pub, rho: b(2), assets: [b(1)], minUnitsOut: 1n, notAfterHeight: H, refundTo: 'SIM-r' })
  const longer = new Uint8Array(route.op.length + 1)
  longer.set(route.op.subarray(0, 7 + route.bodyLen), 0)
  longer[7 + route.bodyLen] = 1
  assert.throws(() => decodeOp(signOp({ op: longer, bodyLen: route.bodyLen + 1 }, k.priv)), /length is wrong/)
})

test('inventory: every opcode either carries a venue or is named here with why it has none', () => {
  const NO_VENUE = {
    CLAIM: 'claims owed fees; not a trade',
    LP_ADD: 'liquidity, not a terminal trade (the terminal pool panel is the pad pool panel)',
    LP_REMOVE: 'liquidity, not a terminal trade',
    CREATOR_CLAIM: 'claims owed fees',
    CREATOR_TRANSFER_OFFER: 'role handover',
    CREATOR_TRANSFER_ACCEPT: 'role handover',
    CREATOR_TRANSFER_CANCEL: 'role handover',
    REFERRAL_BIND: 'binding',
    REFERRAL_CLAIM: 'claims owed fees',
    ROUTE_ORDER: 'the terminal does not place routes (pairs page only)',
    PAIR_SWAP: 'the terminal does not place pair swaps (pairs page only)',
    PAIR_LP_ADD: 'liquidity',
    PAIR_LP_REMOVE: 'liquidity',
    CHAR_COLLECTION: 'characters are not traded on the terminal',
    CHAR_MINT: 'characters are not traded on the terminal',
    CHAR_LIST: 'characters are not traded on the terminal',
    CHAR_DELIST: 'characters are not traded on the terminal',
    CHAR_BUY: 'characters are not traded on the terminal',
    CHAR_REWARD_CLAIM: 'claims owed rewards',
    CHAR_CREATOR_CLAIM: 'claims owed royalties',
    LINKS_UPDATE: 'moves no money',
    BALANCE_DEPOSIT: 'face-value deposit',
    BALANCE_WITHDRAW: 'face-value withdrawal',
    TRANSFER: 'moves value between keys at no price',
    BALANCE_LAUNCH: 'a launch (its first buy is the creator\'s own, placed on the create page)',
    AUTOCOMPOUND_SET: 'a setting',
    TERMINAL_ORDER: 'signed wrapper binds an inner balance execution that must sign terminal venue; the fee is charged at fill, not placement',
    TERMINAL_CANCEL: 'revokes a resting authorization; no trade or fee',
  }
  const venueNames = Object.entries(OPCODE).filter(([, v]) => VENUE_OPCODES.includes(v)).map(([k]) => k).sort()
  assert.deepEqual(venueNames, ['BALANCE_BUY', 'BALANCE_SELL', 'EXIT', 'ORDER'])
  for (const name of Object.keys(OPCODE)) {
    if (VENUE_OPCODES.includes(OPCODE[name])) continue
    assert.ok(NO_VENUE[name], `opcode ${name} is new: decide whether the terminal can place it (shared/ops-codec.js VENUE_OPCODES) or list it here`)
  }
})

// ---------------------------------------------------------------- pricing

const curveMarket = (creatorBps, sold = 10_000n) => ({
  graduated: false,
  basePrice: 1_000_000n,
  slope: 495n,
  sold,
  graduateAt: 200_000n,
  reserveAtomic: curveReserveAt({ basePrice: 1_000_000n, slope: 495n, sold }),
  poolUnits: 0n,
  feeSchedule: { totalBuyBps: String(100n + creatorBps), platformBps: '100', splits: { creator: 6000, rewards: 4000 } },
  identity: { creator: { pubkey: 'c1'.repeat(32) } },
})

test('V-TERM5 property: the terminal fee is on top of and separate from the market terms; the 5% ceiling still bounds platform + creator', () => {
  const rand = (n) => BigInt(crypto.randomInt(Number(n)))
  for (let i = 0; i < 400; i++) {
    const creatorBps = rand(MAX_TOTAL_BUY_BPS - FEES.buyBps + 1n)
    const curve = curveMarket(creatorBps, 1_000n + rand(150_000n))
    const pool = { ...curve, graduated: true, reserveAtomic: 50n * XMR + rand(10n * XMR), poolUnits: 50_000n + rand(50_000n) }
    const t = rand(TERMINAL_FEE_BPS * 5n + 1n)
    for (const m of [curve, pool]) {
      const atomic = 100_000_000_000n + rand(5n * XMR)
      const padQ = quoteBuy(m, atomic)
      const termQ = quoteBuy(m, atomic, { terminalBps: t })
      // Pad quote is untouched by the option's existence.
      assert.equal(padQ.terminalFeeAtomic, 0n)
      assert.equal(padQ.padSpentAtomic, padQ.spentAtomic)
      // Terminal: total = pad spend + fee, fee floored on the pad spend, within what was paid.
      assert.equal(termQ.terminalFeeAtomic, (termQ.padSpentAtomic * t) / BPS)
      assert.equal(termQ.spentAtomic, termQ.padSpentAtomic + termQ.terminalFeeAtomic)
      assert.ok(termQ.spentAtomic <= atomic)
      assert.equal(termQ.refundableAtomic, atomic - termQ.spentAtomic)
      // The pad part of a terminal buy is exactly a pad buy of its pad budget.
      const same = quoteBuy(m, (atomic * BPS) / (BPS + t))
      for (const k of ['unitsOut', 'spentAtomic', 'platformFeeAtomic', 'creatorFeeAtomic', 'nextReserveAtomic', 'platformBps', 'creatorBps']) {
        assert.equal(termQ[k === 'spentAtomic' ? 'padSpentAtomic' : k], same[k], k)
      }
      // Market ceiling on the market terms only.
      const cost = m.graduated ? termQ.padSpentAtomic : termQ.padSpentAtomic - termQ.platformFeeAtomic - termQ.creatorFeeAtomic
      assert.ok((termQ.platformFeeAtomic + termQ.creatorFeeAtomic) * BPS <= cost * MAX_TOTAL_BUY_BPS)
      assert.ok(termQ.platformBps + termQ.creatorBps <= MAX_TOTAL_BUY_BPS)

      const units = 1n + rand(m.graduated || curve.sold > 5_000n ? 5_000n : curve.sold - 1n)
      const ps = quoteSell(m, units, 1_000n)
      const ts = quoteSell(m, units, 1_000n, { terminalBps: t })
      assert.equal(ts.grossAtomic, ps.grossAtomic)
      assert.equal(ts.platformFeeAtomic, ps.platformFeeAtomic)
      assert.equal(ts.creatorFeeAtomic, ps.creatorFeeAtomic)
      assert.equal(ts.nextReserveAtomic, ps.nextReserveAtomic)
      assert.equal(ts.terminalFeeAtomic, (ps.grossAtomic * t) / BPS)
      assert.equal(ts.payoutAtomic, ps.payoutAtomic - ts.terminalFeeAtomic)
      assert.ok((ts.platformFeeAtomic + ts.creatorFeeAtomic) * BPS <= ts.grossAtomic * MAX_TOTAL_BUY_BPS)
    }
  }
  assert.throws(() => quoteBuy(curveMarket(100n), XMR, { terminalBps: BPS }), /terminal fee/)
  assert.throws(() => quoteSell(curveMarket(100n), 10n, 0n, { terminalBps: -1n }), /terminal fee/)
})

test('fee math examples (docs/fees.md): 1 XMR terminal buy, 1% terminal fee', () => {
  const m = curveMarket(100n, 50_000n)
  const q = quoteBuy(m, XMR, { terminalBps: 100n })
  // The pad budget is floor(1 XMR * 10000 / 10100) = 0.990099009900 XMR.
  assert.ok(q.padSpentAtomic <= 990_099_009_900n)
  assert.equal(q.terminalFeeAtomic, terminalFeeOn(q.padSpentAtomic, 100n))
  assert.ok(q.spentAtomic <= XMR)
})

// ---------------------------------------------------------------- the book

/** wallet = reserves + fees + residue + escrow + liabilities, to the atomic unit. */
async function assertConserved({ book, wallet }, label) {
  const info = await wallet.info()
  let held = 0n
  for (const m of book.db.prepare('SELECT asset_id FROM markets').all()) {
    const market = book.market(m.asset_id)
    held += market.feesAtomic + market.residueAtomic + market.escrowAtomic
  }
  assert.equal(info.balanceAtomic, held + book.liabilitiesAtomic(), `${label}: wallet vs ledger`)
}

function assertInvariants(ctx, label) {
  const v = checkInvariants(ctx.db, { book: ctx.book })
  assert.equal(v.length, 0, `${label}: ${summarize(v)}`)
}

/** Place a signed order with a venue, pay it, settle it. */
async function order(ctx, { assetId, atomic, venue = 'pad', keys = keypair(), maxPricePerUnit, refundTo = 'SIM-refund', settle = true }) {
  const terminalBps = ctx.book.terminalBpsFor(venue)
  maxPricePerUnit ??= maxPriceFromQuote(quoteBuy(ctx.book.market(assetId), atomic, { terminalBps }), 500)
  const rho = crypto.randomBytes(32)
  const op = signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit, refundTo, venue }), keys.priv)
  const placed = await ctx.book.submitOrder(op)
  const st = ctx.book.orderStatus(placed.orderId)
  ctx.wallet.pay(st.addressIndex, atomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  let result = null
  if (settle) [result] = await ctx.book.settleOrders()
  ctx.wallet.mine(EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS)
  return { result, keys, rho, orderId: placed.orderId, op }
}

function exitOp(ctx, { assetId, keys, rho, units, minProceeds, venue = 'pad' }) {
  return signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: units,
      ownerPk: keys.pub,
      rho,
      unitsToSell: units,
      minProceeds,
      spendMarker: spendMarkerFor(rho, keys.pub),
      notAfterHeight: BigInt(ctx.wallet.blockHeight + 1000),
      payoutTo: 'SIM-exit',
      venue,
    }),
    keys.priv,
  )
}

test('V-TERM3 stagenet plan in miniature: one pad buy and one terminal buy of the same size; only the terminal one pays, once, and the receipts say so', async () => {
  const ctx = boot()
  assert.equal(ctx.book.terminalBps, TERMINAL_FEE_BPS, 'a fresh book signs 1% from its first rules version')
  const { assetId } = await makeMarket(ctx)
  await assertConserved(ctx, 'start')
  const size = XMR

  const before = ctx.book.market(assetId)
  const expectPad = quoteBuy(before, size)
  const pad = await order(ctx, { assetId, atomic: size })
  assert.equal(pad.result.status, 'filled')
  assert.equal(pad.result.unitsOut, expectPad.unitsOut, 'pad: quote == settlement')
  const afterPad = ctx.book.market(assetId)
  assert.equal(afterPad.feesAtomic - before.feesAtomic, expectPad.platformFeeAtomic, 'pad: only the platform fee')

  const expectTerm = quoteBuy(afterPad, size, { terminalBps: 100n })
  const term = await order(ctx, { assetId, atomic: size, venue: 'terminal' })
  assert.equal(term.result.status, 'filled')
  assert.equal(term.result.unitsOut, expectTerm.unitsOut, 'terminal: quote == settlement')
  assert.equal(term.result.spentAtomic, expectTerm.spentAtomic)
  const afterTerm = ctx.book.market(assetId)
  assert.equal(afterTerm.feesAtomic - afterPad.feesAtomic, expectTerm.platformFeeAtomic + expectTerm.terminalFeeAtomic, 'terminal: platform + terminal fee kept')
  assert.equal(afterTerm.reserveAtomic, expectTerm.nextReserveAtomic, 'nothing of the terminal fee enters the reserve')
  assert.ok(expectTerm.terminalFeeAtomic > 0n)

  // Receipts: both v6, both verify; only the terminal one names a fee.
  const rp = ctx.book.receipts.forNote(hex(pad.keys.pub), hex(pad.rho))
  const rt = ctx.book.receipts.forNote(hex(term.keys.pub), hex(term.rho))
  for (const r of [rp, rt]) {
    assert.equal(r.receiptVersion, 6)
    assert.equal(verifyReceipt(r).ok, true)
    assert.deepEqual(webReceiptBytes(r), receiptBytes(r), 'web/verify.mjs signs the same bytes')
    assert.equal(checkReceiptSignature(r).valid, true)
  }
  assert.equal(rp.orderVenue, 'pad')
  assert.equal(rp.terminalBps, '0')
  assert.equal(rp.terminalFeeAtomic, '0')
  assert.equal(rt.orderVenue, 'terminal')
  assert.equal(rt.terminalBps, '100')
  assert.equal(rt.terminalFeeAtomic, String(expectTerm.terminalFeeAtomic))
  assert.equal(rt.pricePerUnitAtomic, String(expectTerm.padSpentAtomic / expectTerm.unitsOut), 'the receipt price is the market price; the terminal fee is its own field')
  assert.equal(rt.platformFeeAtomic, String(expectTerm.platformFeeAtomic))

  // Revenue by source.
  const rev = ctx.book.platformRevenue(assetId)
  assert.equal(rev.terminal.feeAtomic, expectTerm.terminalFeeAtomic)
  assert.equal(rev.pad.feeAtomic, expectPad.platformFeeAtomic + expectTerm.platformFeeAtomic)
  assert.equal(rev.total.feeAtomic, rev.pad.feeAtomic + rev.terminal.feeAtomic + rev.create.feeAtomic + rev.withdrawal.feeAtomic)

  // Idempotency: more ticks charge nothing again.
  for (let i = 0; i < 3; i++) {
    ctx.wallet.mine(1)
    await ctx.book.tick()
  }
  assert.equal(ctx.book.market(assetId).feesAtomic, afterTerm.feesAtomic, 'no second charge on retries')
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM platform_revenue WHERE source = 'terminal'").get().n, 1)
  // Replaying the signed terminal order is refused: one note identifier, one order.
  await assert.rejects(ctx.book.submitOrder(term.op), /already/)

  await assertConserved(ctx, 'after both buys')
  assertInvariants(ctx, 'after both buys')
})

test('V-TERM4 tampering a stored receipt: a terminal receipt relabelled pad, stripped to v5, or with its fee zeroed no longer verifies', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const term = await order(ctx, { assetId, atomic: XMR, venue: 'terminal' })
  const r = ctx.book.receipts.forNote(hex(term.keys.pub), hex(term.rho))
  assert.equal(verifyReceipt(r).ok, true)
  const tampered = [
    { ...r, orderVenue: 'pad' },
    { ...r, orderVenue: 'pad', terminalBps: '0', terminalFeeAtomic: '0', terminalReferrerAtomic: '0' },
    { ...r, terminalFeeAtomic: '0' },
    { ...r, terminalBps: '0' },
    (() => {
      const v5 = { ...r, receiptVersion: 5 }
      delete v5.orderVenue
      delete v5.terminalBps
      delete v5.terminalFeeAtomic
      delete v5.terminalReferrerAtomic
      return v5
    })(),
  ]
  for (const t of tampered) {
    assert.equal(verifyReceipt(t).ok, false, JSON.stringify({ orderVenue: t.orderVenue, v: t.receiptVersion, fee: t.terminalFeeAtomic }))
    assert.equal(checkReceiptSignature(t).valid, false)
  }
  // The standalone CLI agrees.
  const dir = join(tmpdir(), `xmrpad-term-${crypto.randomBytes(4).toString('hex')}`)
  mkdirSync(dir, { recursive: true })
  const good = join(dir, 'good.json')
  const bad = join(dir, 'bad.json')
  writeFileSync(good, JSON.stringify(r))
  writeFileSync(bad, JSON.stringify(tampered[0]))
  const ok = spawnSync(process.execPath, ['tools/verify-receipt.mjs', good], { encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stdout + ok.stderr)
  assert.match(ok.stdout, /the terminal: terminal fee/)
  assert.equal(spawnSync(process.execPath, ['tools/verify-receipt.mjs', bad], { encoding: 'utf8' }).status, 1)
})

test('V-TERM6 slippage includes the terminal fee: a buy limited to the pad price is refunded, a sell floored at the pad payout is refused', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  // Warm the curve so a small buy's average price barely moves with its size.
  await buy({ ...ctx, assetId, atomic: 3n * XMR })
  const m = ctx.book.market(assetId)
  const size = XMR / 2n
  const padQ = quoteBuy(m, size)
  const termQ = quoteBuy(m, size, { terminalBps: 100n })
  const padLimit = padQ.spentAtomic / padQ.unitsOut
  const termExec = termQ.spentAtomic / termQ.unitsOut
  assert.ok(termExec > padLimit, 'precondition: the terminal fee lifts the per-unit price above the pad quote')

  // Limit = the pad price exactly: the terminal order is refunded, not filled.
  const refused = await order(ctx, { assetId, atomic: size, venue: 'terminal', maxPricePerUnit: padLimit })
  assert.notEqual(refused.result.status, 'filled')
  assert.match(String(refused.result.reason ?? ctx.book.orderStatus(refused.orderId).reason), /limit/)
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM platform_revenue WHERE source = 'terminal'").get().n, 0, 'a refunded order pays no terminal fee')

  // Limit = the terminal quote exactly: fills at exactly the quote.
  const fresh = ctx.book.market(assetId)
  const exact = quoteBuy(fresh, size, { terminalBps: 100n })
  const filled = await order(ctx, { assetId, atomic: size, venue: 'terminal', maxPricePerUnit: exact.spentAtomic / exact.unitsOut })
  assert.equal(filled.result.status, 'filled')
  assert.equal(filled.result.spentAtomic, exact.spentAtomic)

  // Sell: the floor is compared with the payout AFTER the terminal fee.
  const units = filled.result.unitsOut
  const exitFee = ctx.book.exitFeeQuote().atomic
  const padSell = quoteSell(ctx.book.market(assetId), units, exitFee)
  const termSell = quoteSell(ctx.book.market(assetId), units, exitFee, { terminalBps: 100n })
  assert.ok(termSell.payoutAtomic < padSell.payoutAtomic)
  await assert.rejects(
    ctx.book.submitExit(exitOp(ctx, { assetId, keys: filled.keys, rho: filled.rho, units, minProceeds: padSell.payoutAtomic, venue: 'terminal' })),
    /below the .* floor/,
  )
  const feesBefore = ctx.book.market(assetId).feesAtomic
  const sold = await ctx.book.submitExit(exitOp(ctx, { assetId, keys: filled.keys, rho: filled.rho, units, minProceeds: termSell.payoutAtomic, venue: 'terminal' }))
  assert.equal(sold.payoutAtomic, termSell.payoutAtomic, 'sell: quote == settlement')
  assert.equal(sold.terminalFeeAtomic, termSell.terminalFeeAtomic)
  assert.equal(ctx.book.market(assetId).feesAtomic - feesBefore, termSell.platformFeeAtomic + termSell.terminalFeeAtomic + termSell.exitFeeAtomic)
  // A replay of the same signed sell cannot charge (or pay) twice.
  await assert.rejects(
    ctx.book.submitExit(exitOp(ctx, { assetId, keys: filled.keys, rho: filled.rho, units, minProceeds: 1n, venue: 'terminal' })),
    /already spent/,
  )
  assert.equal(ctx.db.prepare("SELECT COUNT(*) AS n FROM platform_revenue WHERE source = 'terminal' AND trade = 'terminal-sell'").get().n, 1)
  await ctx.book.tick()
  // Not to the atomic unit here: the refunded order above left the book the
  // exit-fee estimate it withheld from that refund (the simulated wallet's real
  // network fee is lower). Conservation to the unit is V-TERM3's, with no refund.
  const info = await ctx.wallet.info()
  let held = 0n
  for (const row of ctx.db.prepare('SELECT asset_id FROM markets').all()) {
    const mk = ctx.book.market(row.asset_id)
    held += mk.feesAtomic + mk.residueAtomic + mk.escrowAtomic
  }
  assert.ok(info.balanceAtomic >= held + ctx.book.liabilitiesAtomic(), 'the wallet covers the ledger')
  assertInvariants(ctx, 'after the terminal sell')
})

test('V-TERM2 a pad sell is never charged, whatever the terminal fee is', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const bought = await order(ctx, { assetId, atomic: XMR })
  const units = bought.result.unitsOut
  const q = quoteSell(ctx.book.market(assetId), units, ctx.book.exitFeeQuote().atomic)
  const sold = await ctx.book.submitExit(exitOp(ctx, { assetId, keys: bought.keys, rho: bought.rho, units, minProceeds: q.payoutAtomic }))
  assert.equal(sold.payoutAtomic, q.payoutAtomic)
  assert.equal(sold.terminalFeeAtomic, 0n)
  assert.equal(ctx.book.platformRevenue().terminal.feeAtomic, 0n)
})

test('V-TERM7 the referral share includes the terminal fee, from the platform\'s cut', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const referrer = keypair()
  const trader = keypair()
  await ctx.book.submitReferralBind(
    signOp(encodeReferralBindBody({ referredPk: trader.pub, referrerPk: referrer.pub, nonce: crypto.randomBytes(32), notAfterHeight: BigInt(ctx.wallet.blockHeight + 100) }), trader.priv),
  )
  const market = ctx.book.market(assetId)
  const share = market.referralBps
  assert.ok(share > 0n)
  const q = quoteBuy(market, XMR, { terminalBps: 100n })
  const t = await order(ctx, { assetId, atomic: XMR, venue: 'terminal', keys: trader })
  assert.equal(t.result.status, 'filled')
  const owed = ctx.book.referrals.owedAtomic(hex(referrer.pub))
  const platformShare = (q.platformFeeAtomic * share) / BPS
  const terminalShare = (q.terminalFeeAtomic * share) / BPS
  assert.equal(owed, platformShare + terminalShare)
  const r = ctx.book.receipts.forNote(hex(trader.pub), hex(t.rho))
  assert.equal(r.referrerAtomic, String(platformShare))
  assert.equal(r.terminalReferrerAtomic, String(terminalShare))
  const rev = ctx.book.platformRevenue(assetId)
  assert.equal(rev.terminal.referralAtomic, terminalShare)
  assert.equal(rev.terminal.keptAtomic, q.terminalFeeAtomic - terminalShare)
  // The referred volume is counted once, not again for the terminal fee.
  const stats = ctx.book.referrals.stats(hex(referrer.pub))
  assert.equal(stats.referredVolumeAtomic, q.padSpentAtomic)
  assertInvariants(ctx, 'referral')
})

test('V-TERM8 a sealed-bid market refuses a terminal order before any money moves', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx, { modes: { fill: 'sealed' } })
  assert.equal(ctx.book.market(assetId).fillMode, 'sealed')
  const k = keypair()
  const op = signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: k.pub, rho: crypto.randomBytes(32), maxPricePerUnit: 10n ** 12n, refundTo: 'SIM-r', venue: 'terminal' }), k.priv)
  await assert.rejects(ctx.book.submitOrder(op), /sealed/)
})

test('V-TERM9 balances: a terminal buy debits pad + terminal fee, a terminal sell credits net of it; receipts sign it', async () => {
  const env = balBoot()
  const { assetId } = await makeMarket(env)
  const bal = keypair()
  await deposit(env, bal, 3n * XMR)
  const spend = XMR
  const m = env.book.market(assetId)
  const q = quoteBuy(m, spend, { terminalBps: 100n })
  const note = keypair()
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeBalanceBuyBody({ balancePk: bal.pub, assetId: unhex(assetId), notePk: note.pub, rho, spendAtomic: spend, maxPricePerUnit: maxPriceFromQuote(q, 100), nonce: crypto.randomBytes(32), notAfterHeight: expiry(env), venue: 'terminal' }),
    bal.priv,
  )
  const before = balanceOf(env, bal)
  const r = await env.book.balances.submitBuy(op)
  assert.equal(r.unitsOut, q.unitsOut)
  assert.equal(r.spentAtomic, q.spentAtomic)
  assert.equal(r.terminalFeeAtomic, q.terminalFeeAtomic)
  assert.equal(before - balanceOf(env, bal), q.spentAtomic, 'the debit includes the terminal fee')
  assert.equal(r.receipt.orderVenue, 'terminal')
  assert.equal(r.receipt.terminalFeeAtomic, String(q.terminalFeeAtomic))
  assert.equal(verifyReceipt(r.receipt).ok, true)
  // A nonce replay is refused: one charge.
  await assert.rejects(env.book.balances.submitBuy(op), /nonce|already/)

  const s = quoteSell(env.book.market(assetId), r.unitsOut, 0n, { terminalBps: 100n })
  const sellOp = signOp(
    encodeBalanceSellBody({ ownerPk: note.pub, assetId: unhex(assetId), rho, value: r.unitsOut, minProceeds: s.payoutAtomic, spendMarker: spendMarkerFor(rho, note.pub), balancePk: bal.pub, notAfterHeight: expiry(env), venue: 'terminal' }),
    note.priv,
  )
  const mid = balanceOf(env, bal)
  const sold = await env.book.balances.submitSell(sellOp)
  assert.equal(sold.creditedAtomic, s.payoutAtomic)
  assert.equal(sold.terminalFeeAtomic, s.terminalFeeAtomic)
  assert.equal(balanceOf(env, bal) - mid, s.payoutAtomic)
  assert.equal(sold.receipt.orderVenue, 'terminal')
  assert.equal(env.book.platformRevenue(assetId).terminal.feeAtomic, q.terminalFeeAtomic + s.terminalFeeAtomic)
  const v = checkInvariants(env.db, { book: env.book })
  assert.equal(v.length, 0, summarize(v))
})

test('V-TERM10 rules: fees.terminalBps is signed; adding or raising it waits out the notice, lowering applies at once', async () => {
  assert.equal(rulesFrom(BOOT_CONFIG).fees.terminalBps, '100')
  assert.equal(classifyChange('fees.terminalBps', '100', '200'), 'risk')
  assert.equal(classifyChange('fees.terminalBps', '100', '50'), 'protect')
  assert.equal(classifyChange('fees.terminalBps', undefined, '100'), 'risk')

  const clock = { t: 1_800_000_000_000 }
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const bootWith = (rules) => new Book(db, wallet, null, null, { rulesOptions: { now: () => clock.t, notify: null, config: rules } })
  const old = rulesFrom(BOOT_CONFIG)
  delete old.fees.terminalBps
  const before = bootWith(old)
  assert.equal(before.terminalBps, 0n, 'a book whose rules never signed it charges nothing')

  clock.t += 1_000
  const upgraded = bootWith(rulesFrom(BOOT_CONFIG))
  const pending = upgraded.rules.pending()
  assert.ok(pending)
  const change = pending.changes.find((c) => c.field === 'fees.terminalBps')
  assert.ok(change, 'the new field is a pending change')
  assert.equal(change.class, 'risk')
  assert.equal(upgraded.terminalBps, 0n, 'not charged during the notice')
  clock.t = pending.effectiveAt
  await upgraded.tick()
  assert.equal(upgraded.terminalBps, 100n)

  // A raise waits; a cut applies at once.
  clock.t += 1_000
  const raised = bootWith(rulesFrom({ ...BOOT_CONFIG, terminalBps: 200n }))
  assert.equal(raised.terminalBps, 100n)
  assert.ok(raised.rules.pending().changes.some((c) => c.field === 'fees.terminalBps' && c.class === 'risk'))
  clock.t += 1_000
  const cut = bootWith(rulesFrom({ ...BOOT_CONFIG, terminalBps: 50n }))
  assert.equal(cut.terminalBps, 50n)
})

test('GET /api/quote?venue=terminal returns the terminal fee separately and equals settlement', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const { createServer } = await import('../server/index.js')
  const server = createServer({ db: ctx.db, book: ctx.book, wallet: ctx.wallet })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const base = `http://127.0.0.1:${server.address().port}`
    const get = async (p) => (await (await fetch(base + p)).json()).data
    const term = await get(`/api/quote?side=buy&asset=${assetId}&atomic=${XMR}&venue=terminal`)
    const pad = await get(`/api/quote?side=buy&asset=${assetId}&atomic=${XMR}`)
    assert.equal(pad.orderVenue, 'pad')
    assert.equal(BigInt(pad.terminalFeeAtomic), 0n)
    assert.equal(term.orderVenue, 'terminal')
    assert.equal(BigInt(term.terminalBps), 100n)
    assert.ok(BigInt(term.terminalFeeAtomic) > 0n)
    assert.equal(BigInt(term.spentAtomic), BigInt(term.padSpentAtomic) + BigInt(term.terminalFeeAtomic))
    const bad = await fetch(`${base}/api/quote?side=buy&asset=${assetId}&atomic=${XMR}&venue=moon`)
    assert.equal(bad.status, 400)
    const filled = await order(ctx, { assetId, atomic: XMR, venue: 'terminal' })
    assert.equal(filled.result.unitsOut, BigInt(term.unitsOut))
    assert.equal(filled.result.spentAtomic, BigInt(term.spentAtomic))
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test('the project page never signs venue terminal; the terminal always does', async () => {
  const { readFileSync } = await import('node:fs')
  const trade = readFileSync('web/js/trade.js', 'utf8')
  assert.doesNotMatch(trade, /venue:\s*(['"]terminal['"]|VENUE)|venue=terminal/, 'web/js/trade.js (the project page) must never sign venue terminal')
  const terminal = readFileSync('web/js/terminal.js', 'utf8')
  for (const call of ['buildOrder({', 'buildExit({', 'bal.instantBuy({', 'bal.sellToBalance({']) {
    for (const at of [...terminal.matchAll(new RegExp(call.replace(/[.({]/g, (c) => `\\${c}`), 'g'))].map((x) => x.index)) {
      const chunk = terminal.slice(at, terminal.indexOf('})', at) + 2)
      assert.match(chunk, /venue: VENUE/, `${call} in terminal.js signs venue terminal`)
    }
  }
  assert.match(terminal, /const VENUE = 'terminal'/)
  const html = readFileSync('web/terminal.html', 'utf8')
  assert.match(html, /Trade on the coin page to pay the pad fee only\./)
  assert.match(html, /id="padlink"/)
  // The book defaults every op without a venue to pad.
  assert.equal(FEES.buyBps > 0n, true)
})
