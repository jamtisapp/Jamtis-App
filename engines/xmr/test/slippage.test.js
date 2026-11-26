// V-SLIP1..V-SLIP8: every trade carries a price limit (docs/slippage.md).
//
// The book refuses, with a 400 and before anything else happens, any buy,
// sell, swap or liquidity op whose limit is 0, on every market mode. A limit
// that is exceeded refunds a pay-per-order buy in full and refuses a sell or
// a swap with the note untouched. The pure helpers the web app signs with are
// tested here too, with a fake localStorage.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  boot,
  buy,
  graduate,
  hex,
  keypair,
  lpAdd,
  lpRemove,
  makeMarket,
  sell,
  signOp,
  spendMarkerFor,
  unhex,
  DEPOSIT_CONFIRMATIONS,
} from './attack/helpers.mjs'
import { bootPairs, coin, makePair, noteOf, pairLpAdd, pairLpRemove, route, unitSwap, XMR } from './attack/pair-helpers.mjs'
import { bootChars, makeCollection, mintOp, PRICE } from './attack/characters-helpers.mjs'
import {
  encodeExitBody,
  encodeLpAddBody,
  encodeLpRemoveBody,
  encodeOrderBody,
  encodePairLpAddBody,
  encodePairLpRemoveBody,
  encodePairSwapBody,
  encodeRouteOrderBody,
  encodeCharBuyBody,
  encodeCharMintBody,
  HEADER_LEN,
} from '../shared/ops-codec.js'
import { quoteBuy, quoteSell } from '../server/curve.js'
import { BOOT_CONFIG, classifyChange, rulesFrom } from '../server/rules.js'
import { PRICE_LIMIT_REQUIRED } from '../server/slippage.js'
import {
  SLIPPAGE,
  buyLimitSentence,
  clampSlippageBps,
  loadSlippage,
  maxPriceFromQuote,
  minOutFromQuote,
  saveSlippage,
  sellFloorSentence,
  slippageKey,
  slippageWarning,
  walletIdFromSeed,
} from '../shared/slippage.js'
import { buyLimit, sellFloor } from './limits.mjs'

const NO_LIMIT = /must carry a (price limit|floor|limit)/
const H = (ctx, n = 500) => BigInt(ctx.wallet.blockHeight + n)

function orderOp(assetId, maxPricePerUnit, keys = keypair()) {
  return signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho: crypto.randomBytes(32), maxPricePerUnit, refundTo: 'SIM-slip-refund' }), keys.priv)
}

function exitOp(ctx, { assetId, keys, rho, units, minProceeds }) {
  return signOp(
    encodeExitBody({ assetId: unhex(assetId), value: units, ownerPk: keys.pub, rho, unitsToSell: units, minProceeds, spendMarker: spendMarkerFor(rho, keys.pub), notAfterHeight: H(ctx), payoutTo: 'SIM-slip-exit' }),
    keys.priv,
  )
}

const unspent = (book, keys, rho) => book.notesOf(hex(keys.pub)).find((n) => n.rho === hex(rho))

// ------------------------------------------------------------------ buys

test('V-SLIP1: a buy without a price limit is refused on a curve market, with a 400 and no order', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const before = ctx.db.prepare('SELECT COUNT(*) AS n FROM orders').get().n
  await assert.rejects(ctx.book.submitOrder(orderOp(assetId, 0n)), (err) => err.status === 400 && NO_LIMIT.test(err.message) && /maxPricePerUnit/.test(err.message))
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, before, 'no order row, no subaddress')
  // With a limit, the same buy is accepted.
  const placed = await ctx.book.submitOrder(orderOp(assetId, buyLimit(ctx.book, assetId, 10_000_000_000n)))
  assert.ok(placed.orderId)
})

test('V-SLIP1: a buy without a price limit is refused on a sealed-bid market and on a graduated (pool) market', async () => {
  const ctx = boot({ graduationReserveAtomic: 2n * XMR })
  const sealed = await makeMarket(ctx, { modes: { venue: 'curve', settlement: 'instant', fill: 'sealed' }, sealed: { windowBlocks: 40 } })
  await assert.rejects(ctx.book.submitOrder(orderOp(sealed.assetId, 0n)), (err) => err.status === 400 && NO_LIMIT.test(err.message))
  const { assetId } = await makeMarket(ctx)
  await graduate({ ...ctx, assetId })
  assert.ok(ctx.book.market(assetId).graduated)
  await assert.rejects(ctx.book.submitOrder(orderOp(assetId, 0n)), (err) => err.status === 400 && NO_LIMIT.test(err.message))
})

test('V-SLIP1: POST /api/order without a price limit answers 400 with the reason', async () => {
  const { bootHttp } = await import('./attack/helpers.mjs')
  const h = await bootHttp()
  try {
    const { assetId } = await makeMarket(h)
    const res = await fetch(`${h.base}/api/order`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(orderOp(assetId, 0n)) })
    const body = await res.json()
    assert.equal(res.status, 400)
    assert.match(body.error, /price limit/)
  } finally {
    await h.close()
  }
})

test('V-SLIP2: a pay-per-order buy whose fill price would exceed its limit is refunded in full', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  // The limit is quoted for 0.01 XMR at 5%; the buyer then pays 50 XMR, whose
  // average price is far above it: the price "moved" before the fill.
  const limit = buyLimit(ctx.book, assetId, 10_000_000_000n)
  const paid = 50n * XMR
  const r = await buy({ ...ctx, assetId, atomic: paid, maxPricePerUnit: limit, refundTo: 'SIM-slip-refund' })
  assert.equal(r.status, 'refunded')
  assert.match(r.reason, /above the .* limit set in the order/)
  assert.equal(ctx.book.market(assetId).sold, 0n, 'nothing filled')
  const sent = ctx.wallet.sent.filter((s) => s.address === 'SIM-slip-refund')
  assert.equal(sent.length, 1)
  const fee = ctx.book.exitFeeQuote().atomic
  assert.ok(sent[0].amount <= paid && sent[0].amount >= paid - fee, `refund ${sent[0].amount} of ${paid}: all of it less at most the network fee`)
  // The same limit with the amount it was quoted for fills.
  const ok = await buy({ ...ctx, assetId, atomic: 10_000_000_000n, maxPricePerUnit: limit })
  assert.equal(ok.status, 'filled')
})

// ------------------------------------------------------------------ sells

test('V-SLIP3: a sell without minProceeds is refused and the note stays unspent', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const b = await buy({ ...ctx, assetId, atomic: 20_000_000_000n })
  await assert.rejects(ctx.book.submitExit(exitOp(ctx, { assetId, keys: b.keys, rho: b.rho, units: b.units, minProceeds: 0n })), (err) => err.status === 400 && /minProceeds/.test(err.message))
  assert.equal(unspent(ctx.book, b.keys, b.rho)?.spent, false)
})

test('V-SLIP4: a sell that would pay less than minProceeds is refused and the note stays unspent', async () => {
  const ctx = boot()
  const { assetId } = await makeMarket(ctx)
  const b = await buy({ ...ctx, assetId, atomic: 20_000_000_000n })
  const quoted = quoteSell(ctx.book.market(assetId), b.units, ctx.book.exitFeeQuote().atomic).payoutAtomic
  await assert.rejects(
    ctx.book.submitExit(exitOp(ctx, { assetId, keys: b.keys, rho: b.rho, units: b.units, minProceeds: quoted + 1n })),
    (err) => err.status === 409 && /below the .* floor set in the op/.test(err.message),
  )
  assert.equal(unspent(ctx.book, b.keys, b.rho)?.spent, false)
  const paid = await sell({ ...ctx, assetId, keys: b.keys, rho: b.rho, units: b.units, value: b.units })
  assert.ok(paid.payoutAtomic >= sellFloor(ctx.book, assetId, b.units) || paid.payoutAtomic > 0n)
})

// ------------------------------------------------------------------ liquidity

test('V-SLIP5: liquidity deposits and withdrawals without their floors are refused', async () => {
  const ctx = boot({ graduationReserveAtomic: 2n * XMR })
  const { assetId } = await makeMarket(ctx)
  await graduate({ ...ctx, assetId })
  const k = keypair()
  const add = signOp(encodeLpAddBody({ assetId: unhex(assetId), ownerPk: k.pub, lpRho: crypto.randomBytes(32), minShares: 0n, notAfterHeight: H(ctx), refundTo: 'SIM-slip-lp' }), k.priv)
  await assert.rejects(ctx.book.submitLpAdd(add), (err) => err.status === 400 && /minShares/.test(err.message))

  const pos = await lpAdd({ ...ctx, assetId, atomic: XMR })
  const shares = BigInt(ctx.db.prepare('SELECT shares FROM lp_positions WHERE lp_rho = ?').get(hex(pos.lpRho)).shares)
  const rm = (over) =>
    signOp(encodeLpRemoveBody({ assetId: unhex(assetId), ownerPk: pos.keys.pub, lpRho: pos.lpRho, shares, newRho: crypto.randomBytes(32), minAtomic: 1n, minUnits: 1n, zapOut: false, notAfterHeight: H(ctx), payoutTo: 'SIM-slip-lpout', ...over }), pos.keys.priv)
  await assert.rejects(ctx.book.submitLpRemove(rm({ minAtomic: 0n })), (err) => err.status === 400 && /minAtomic/.test(err.message))
  await assert.rejects(ctx.book.submitLpRemove(rm({ minUnits: 0n })), (err) => err.status === 400 && /minUnits/.test(err.message))
  // A zap-out returns no units, so only the XMR floor is required.
  const out = await lpRemove({ ...ctx, assetId, keys: pos.keys, lpRho: pos.lpRho, shares, zapOut: true })
  assert.ok(out)
})

// ------------------------------------------------------------------ pairs

test('V-SLIP6: route orders, pair swaps and pair liquidity without limits are refused; a swap below minUnitsOut is refused with the note untouched', async () => {
  const ctx = bootPairs()
  // A pair stores its coins in id order: A is the smaller id.
  const [A, B] = [(await coin(ctx)).assetId, (await coin(ctx)).assetId].sort()
  const pair = await makePair(ctx, A, B)
  const k = keypair()
  const noteA = await noteOf(ctx, A, XMR, k)
  const noteB = await noteOf(ctx, B, XMR, k)
  const added = await pairLpAdd(ctx, { pairId: pair.pairId, keys: k, noteA, noteB })
  assert.ok(added)

  const r = keypair()
  const routeOp = signOp(encodeRouteOrderBody({ buyerPk: r.pub, rho: crypto.randomBytes(32), assets: [unhex(A)], minUnitsOut: 0n, notAfterHeight: H(ctx), refundTo: 'SIM-r' }), r.priv)
  await assert.rejects(ctx.book.pairs.submitRoute(routeOp), (err) => err.status === 400 && /minUnitsOut/.test(err.message))

  const t = keypair()
  const note = await noteOf(ctx, A, XMR / 2n, t)
  const swap = (minUnitsOut) =>
    signOp(encodePairSwapBody({ ownerPk: t.pub, noteRho: note.rho, noteValue: note.units, spendMarker: spendMarkerFor(note.rho, t.pub), newRho: crypto.randomBytes(32), minUnitsOut, notAfterHeight: H(ctx), assets: [unhex(A), unhex(B)] }), t.priv)
  await assert.rejects(ctx.book.pairs.submitSwap(swap(0n)), (err) => err.status === 400 && /minUnitsOut/.test(err.message))
  const quoted = ctx.book.pairs.quoteRoute({ assets: [A, B], units: note.units }).unitsOut
  await assert.rejects(ctx.book.pairs.submitSwap(swap(quoted + 1n)), (err) => err.status === 409 && /below the .* limit set in the op/.test(err.message))
  assert.equal(unspent(ctx.book, t, note.rho)?.spent, false, 'a refused swap leaves the note unspent')
  const done = await unitSwap(ctx, { keys: t, note, assets: [A, B] })
  assert.ok(done.unitsOut > 0n)

  const k2 = keypair()
  const nA = await noteOf(ctx, A, XMR / 2n, k2)
  const nB = await noteOf(ctx, B, XMR / 2n, k2)
  const lpAddZero = signOp(
    encodePairLpAddBody({ ownerPk: k2.pub, pairId: unhex(pair.pairId), lpRho: crypto.randomBytes(32), noteRhoA: nA.rho, noteValueA: nA.units, spendMarkerA: spendMarkerFor(nA.rho, k2.pub), noteRhoB: nB.rho, noteValueB: nB.units, spendMarkerB: spendMarkerFor(nB.rho, k2.pub), minShares: 0n, notAfterHeight: H(ctx) }),
    k2.priv,
  )
  await assert.rejects(ctx.book.pairs.submitLpAdd(lpAddZero), (err) => err.status === 400 && /minShares/.test(err.message))

  // A route with a real limit (the helper's quote less 5%) runs.
  const ran = await route(ctx, { assets: [A, B], atomic: XMR / 2n })
  assert.equal(ran.order.status, 'filled', ran.order.reason)

  const shares = BigInt(added.shares)
  const rmZero = signOp(encodePairLpRemoveBody({ ownerPk: k.pub, pairId: unhex(pair.pairId), lpRho: added.lpRho, shares, newRhoA: crypto.randomBytes(32), newRhoB: crypto.randomBytes(32), minUnitsA: 1n, minUnitsB: 0n, notAfterHeight: H(ctx) }), k.priv)
  await assert.rejects(ctx.book.pairs.submitLpRemove(rmZero), (err) => err.status === 400 && /minUnitsA and minUnitsB/.test(err.message))
  const removed = await pairLpRemove(ctx, { pairId: pair.pairId, keys: k, lpRho: added.lpRho, shares })
  assert.ok(removed)
})

// ------------------------------------------------------------------ characters

test('V-SLIP7: a character mint or buy without maxPrice is refused; maxPrice below the price is refused', async () => {
  const ctx = bootChars()
  const c = await makeCollection(ctx)
  const k = keypair()
  // The encoder refuses a 0 limit, so forge one: sign a valid op, zero its
  // maxPrice (after buyerPk, subject and nonce: body bytes 96..104), re-sign.
  const zeroed = (encode, fields) => {
    assert.throws(() => encode({ ...fields, maxPrice: 0n }), /price limit/)
    const enc = encode({ ...fields, maxPrice: 1n })
    enc.op.fill(0, HEADER_LEN + 96, HEADER_LEN + 104)
    return signOp(enc, k.priv)
  }
  const base = { buyerPk: k.pub, nonce: crypto.randomBytes(32), notAfterHeight: H(ctx), refundTo: 'SIM-x' }
  await assert.rejects(ctx.book.characters.submitMint(zeroed(encodeCharMintBody, { ...base, collectionId: unhex(c.collectionId) })), (err) => err.status === 400 && /price limit/.test(err.message))
  await assert.rejects(ctx.book.characters.submitBuy(zeroed(encodeCharBuyBody, { ...base, listingId: crypto.randomBytes(32) })), (err) => err.status === 400 && /price limit/.test(err.message))
  await assert.rejects(ctx.book.characters.submitMint(mintOp(ctx, { collectionId: c.collectionId, keys: k, maxPrice: PRICE - 1n })), /the order's limit is/)
  const placed = await ctx.book.characters.submitMint(mintOp(ctx, { collectionId: c.collectionId, keys: k, maxPrice: PRICE }))
  assert.ok(placed.orderId)
})

// ------------------------------------------------------------------ in-app balances

test('V-SLIP11: an in-app balance sell without minProceeds, or a balance buy without a price limit, is refused', async (t) => {
  const codec = await import('../shared/ops-codec.js')
  if (codec.OPCODE.BALANCE_SELL === undefined) return t.skip('no in-app balances in this tree')
  const ctx = boot({ balances: true })
  if (!ctx.book.balances) return t.skip('balances could not be switched on here')
  const k = keypair()
  const rho = crypto.randomBytes(32)
  const sellZero = signOp(
    codec.encodeBalanceSellBody({ ownerPk: k.pub, assetId: crypto.randomBytes(32), rho, value: 5n, minProceeds: 0n, spendMarker: spendMarkerFor(rho, k.pub), balancePk: keypair().pub, notAfterHeight: H(ctx) }),
    k.priv,
  )
  await assert.rejects(ctx.book.balances.submitSell(sellZero), (err) => err.status === 400 && /minProceeds/.test(err.message))
  // The encoder refuses a 0 buy limit; forge one (maxPricePerUnit is body bytes 136..144).
  const enc = codec.encodeBalanceBuyBody({ balancePk: k.pub, assetId: crypto.randomBytes(32), notePk: keypair().pub, rho, spendAtomic: XMR, maxPricePerUnit: 1n, nonce: crypto.randomBytes(32), notAfterHeight: H(ctx) })
  enc.op.fill(0, HEADER_LEN + 136, HEADER_LEN + 144)
  await assert.rejects(ctx.book.balances.submitBuy(signOp(enc, k.priv)), (err) => err.status === 400 && /price limit/.test(err.message))
})

// ------------------------------------------------------------------ rules

test('V-SLIP8: the requirement is a signed rules item; switching it off is a risky change', async () => {
  assert.equal(PRICE_LIMIT_REQUIRED, true)
  assert.equal(rulesFrom().trading.priceLimitRequired, 'on')
  assert.equal(rulesFrom({ ...BOOT_CONFIG, network: 'mainnet' }).trading.priceLimitRequired, 'on', 'never off on mainnet')
  assert.equal(classifyChange('trading.priceLimitRequired', 'on', 'off'), 'risk')
  assert.equal(classifyChange('trading.priceLimitRequired', 'off', 'on'), 'protect')
  const ctx = boot()
  assert.equal(ctx.book.rules.active().rules.trading.priceLimitRequired, 'on')
})

// ------------------------------------------------------------------ the pure helpers the UI signs with

test('slippage: limits derived from a quote round the safe way and are never 0', () => {
  // 1,000 atomic for 10 units = 100 per unit; +5% = 105.
  assert.equal(maxPriceFromQuote({ spentAtomic: 1_000n, unitsOut: 10n }, 500), 105n)
  // Rounded up: 1,000 / 3 = 333.3..., +1% = 336.66... -> 337.
  assert.equal(maxPriceFromQuote({ spentAtomic: 1_000n, unitsOut: 3n }, 100), 337n)
  // A price under one atomic per unit still signs a limit of at least 1.
  assert.equal(maxPriceFromQuote({ spentAtomic: 1n, unitsOut: 1_000n }, 50), 1n)
  assert.throws(() => maxPriceFromQuote({ spentAtomic: 1n, unitsOut: 0n }, 500), /no units/)
  // Floors round down and never reach 0.
  assert.equal(minOutFromQuote(1_000n, 100), 990n)
  assert.equal(minOutFromQuote(999n, 50), 994n)
  assert.equal(minOutFromQuote(1n, 2_000), 1n)
  assert.throws(() => minOutFromQuote(0n, 100), /nothing/)
  // Outside 0.5-20% is clamped; garbage takes the default for its kind.
  assert.equal(clampSlippageBps(10), SLIPPAGE.MIN_BPS)
  assert.equal(clampSlippageBps(9_999), SLIPPAGE.MAX_BPS)
  assert.equal(clampSlippageBps('x', 'instant'), 100)
  assert.equal(slippageWarning(1_000), false)
  assert.equal(slippageWarning(1_001), true)
})

test('slippage: the UI defaults are 5% for pay-per-order buys, 1% for instant trades and 1% for liquidity', () => {
  assert.deepEqual({ ...SLIPPAGE.DEFAULT_BPS }, { order: 500, instant: 100, lp: 100 })
  const fake = fakeStorage()
  assert.deepEqual(loadSlippage(fake, 'w1'), { order: 500, instant: 100, lp: 100 })
  // The default applied to a real quote is the limit the page signs.
  const ctx = boot()
  return makeMarket(ctx).then(({ assetId }) => {
    const q = quoteBuy(ctx.book.market(assetId), 10_000_000_000n)
    assert.equal(buyLimit(ctx.book, assetId, 10_000_000_000n), maxPriceFromQuote(q, 500))
    assert.ok(buyLimit(ctx.book, assetId, 10_000_000_000n) > q.spentAtomic / q.unitsOut)
  })
})

function fakeStorage() {
  const m = new Map()
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _m: m }
}

test('slippage: the setting persists per wallet and is clamped on the way in and out', () => {
  const s = fakeStorage()
  const w1 = walletIdFromSeed('aa'.repeat(32))
  const w2 = walletIdFromSeed('bb'.repeat(32))
  assert.notEqual(w1, w2)
  assert.match(w1, /^[0-9a-f]{8}$/)
  assert.ok(!slippageKey(w1).includes('aa'.repeat(4)), 'the storage key never repeats the seed')
  assert.equal(saveSlippage(s, w1, 'order', 300), 300)
  assert.equal(saveSlippage(s, w1, 'lp', 5_000), SLIPPAGE.MAX_BPS)
  assert.deepEqual(loadSlippage(s, w1), { order: 300, instant: 100, lp: 2_000 })
  assert.deepEqual(loadSlippage(s, w2), { order: 500, instant: 100, lp: 100 }, 'another wallet keeps its own defaults')
  // A tampered value is clamped when read.
  s.setItem(slippageKey(w2), JSON.stringify({ order: 1 }))
  assert.equal(loadSlippage(s, w2).order, SLIPPAGE.MIN_BPS)
  s.setItem(slippageKey(w2), '{not json')
  assert.deepEqual(loadSlippage(s, w2), { order: 500, instant: 100, lp: 100 })
  assert.throws(() => saveSlippage(s, w1, 'nope', 100), /unknown slippage kind/)
  // core.js's store wrapper (get/set) works the same.
  const m = new Map()
  const store = { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v) }
  saveSlippage(store, w1, 'instant', 150)
  assert.equal(loadSlippage(store, w1).instant, 150)
})

test('slippage: the plain words next to the buttons', () => {
  assert.equal(buyLimitSentence(500), 'If the price moves more than 5% before your order fills, you get a full refund.')
  assert.equal(buyLimitSentence(50), 'If the price moves more than 0.5% before your order fills, you get a full refund.')
  assert.equal(sellFloorSentence('0.0123'), 'You get at least 0.0123 XMR or the sale does not happen.')
})
