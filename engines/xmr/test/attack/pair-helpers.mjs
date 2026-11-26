// Shared harness for coin-coin pool tests (server/pairs.js). A book with
// pairs switched on and a 2 XMR graduation reserve, so a coin graduates in one
// or two buys; everything else is the ordinary attack-suite harness.

import crypto from 'node:crypto'
import { boot, buy, graduate, keypair, makeMarket, signOp, spendMarkerFor, DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, FEES } from './helpers.mjs'
import {
  encodePairLpAddBody,
  encodePairLpRemoveBody,
  encodePairSwapBody,
  encodeRouteOrderBody,
  hex,
  unhex,
} from '../../shared/ops-codec.js'
import { DEFAULT_INSTANT_BPS, pairAddFloor, pairRemoveFloors, routeFloor } from '../limits.mjs'

export const XMR = 1_000_000_000_000n

export function bootPairs(options = {}) {
  return boot({ pairPools: true, graduationReserveAtomic: 2n * XMR, ...options })
}

/** A graduated coin. `creatorBps` > 0 gives it a creator key and fee. */
export async function coin(ctx, { creatorBps = 0n, splits = { creator: 5_000, rewards: 5_000 } } = {}) {
  const creator = keypair()
  const over =
    creatorBps > 0n
      ? { fees: { totalBuyBps: Number(FEES.buyBps + creatorBps), splits }, identity: { creator: { pubkey: hex(creator.pub) } } }
      : {}
  const { assetId } = await makeMarket(ctx, over)
  await graduate({ ...ctx, assetId })
  // Depth on the XMR pool, so fee conversions and routes have room.
  await buy({ ...ctx, assetId, atomic: 3n * XMR })
  return { assetId, creator }
}

/** Request a pair, pay its fee, settle it. Returns the pair id. */
export async function makePair(ctx, a, b, { refundTo = 'SIM-pair-refund', pay = true } = {}) {
  const req = await ctx.book.pairs.requestPair({ assetA: a, assetB: b, refundTo })
  if (!pay) return req
  ctx.wallet.pay(req.feeAddrIndex, req.feeAtomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  await ctx.book.tick()
  return req
}

/** A note of `assetId` bought with `atomic` XMR, past exit finality. */
export async function noteOf(ctx, assetId, atomic, keys = keypair()) {
  const r = await buy({ ...ctx, assetId, atomic, keys, refundTo: 'SIM-pair-change' })
  return { assetId, keys, rho: r.rho, units: r.units }
}

const notAfter = (ctx, n = 500) => BigInt(ctx.wallet.blockHeight + n)

export async function pairLpAdd(ctx, { pairId, keys, noteA, noteB, lpRho = crypto.randomBytes(32), minShares, expiry }) {
  minShares ??= pairAddFloor(ctx.book, pairId, noteA.units, noteB.units)
  const op = signOp(
    encodePairLpAddBody({
      ownerPk: keys.pub,
      pairId: unhex(pairId),
      lpRho,
      noteRhoA: noteA.rho,
      noteValueA: noteA.units,
      spendMarkerA: spendMarkerFor(noteA.rho, keys.pub),
      noteRhoB: noteB.rho,
      noteValueB: noteB.units,
      spendMarkerB: spendMarkerFor(noteB.rho, keys.pub),
      minShares,
      notAfterHeight: expiry ?? notAfter(ctx),
    }),
    keys.priv,
  )
  const out = await ctx.book.pairs.submitLpAdd(op)
  return { ...out, lpRho, op }
}

export async function pairLpRemove(ctx, { pairId, keys, lpRho, shares, newRhoA = crypto.randomBytes(32), newRhoB = crypto.randomBytes(32), minUnitsA, minUnitsB, expiry }) {
  const floors = pairRemoveFloors(ctx.book, pairId, shares)
  minUnitsA ??= floors.minUnitsA
  minUnitsB ??= floors.minUnitsB
  const op = signOp(
    encodePairLpRemoveBody({ ownerPk: keys.pub, pairId: unhex(pairId), lpRho, shares, newRhoA, newRhoB, minUnitsA, minUnitsB, notAfterHeight: expiry ?? notAfter(ctx) }),
    keys.priv,
  )
  const out = await ctx.book.pairs.submitLpRemove(op)
  return { ...out, newRhoA, newRhoB, op }
}

/** Swap a whole note along `assets` (assets[0] is the note's coin). */
export async function unitSwap(ctx, { keys, note, assets, minUnitsOut, newRho = crypto.randomBytes(32), expiry }) {
  minUnitsOut ??= routeFloor(ctx.book, { assets, units: note.units }, DEFAULT_INSTANT_BPS)
  const op = signOp(
    encodePairSwapBody({
      ownerPk: keys.pub,
      noteRho: note.rho,
      noteValue: note.units,
      spendMarker: spendMarkerFor(note.rho, keys.pub),
      newRho,
      minUnitsOut,
      notAfterHeight: expiry ?? notAfter(ctx),
      assets: assets.map(unhex),
    }),
    keys.priv,
  )
  const out = await ctx.book.pairs.submitSwap(op)
  return { ...out, note: { assetId: out.assetOut, keys, rho: newRho, units: out.unitsOut }, op }
}

/** Place a route order, pay it, settle. Returns the settle result and the order. */
export async function route(ctx, { assets, atomic, minUnitsOut, keys = keypair(), rho = crypto.randomBytes(32), refundTo = 'SIM-route-refund' }) {
  minUnitsOut ??= routeFloor(ctx.book, { assets, atomic })
  const op = signOp(
    encodeRouteOrderBody({ buyerPk: keys.pub, rho, assets: assets.map(unhex), minUnitsOut, notAfterHeight: notAfter(ctx), refundTo }),
    keys.priv,
  )
  const placed = await ctx.book.pairs.submitRoute(op)
  const order = ctx.book.orderStatus(placed.orderId)
  ctx.wallet.pay(order.addressIndex, atomic)
  ctx.wallet.mine(DEPOSIT_CONFIRMATIONS)
  const results = await ctx.book.settleOrders()
  ctx.wallet.mine(EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS)
  const result = results.find((r) => r?.orderId === placed.orderId)
  return { result, placed, keys, rho, op, order: ctx.book.orderStatus(placed.orderId) }
}

/** Per-coin unit conservation: unspent notes + XMR-pool units + pair reserves. */
export function unitsAccounted(db, assetId) {
  const sum = (sql, ...a) => db.prepare(sql).all(...a).reduce((t, r) => t + BigInt(Object.values(r)[0]), 0n)
  const notes = sum('SELECT units FROM notes WHERE asset_id = ? AND spent = 0', assetId)
  const pool = BigInt(db.prepare('SELECT pool_units FROM markets WHERE asset_id = ?').get(assetId).pool_units)
  const pairs = sum('SELECT reserve_a FROM pairs WHERE asset_a = ?', assetId) + sum('SELECT reserve_b FROM pairs WHERE asset_b = ?', assetId)
  return { notes, pool, pairs, total: notes + pool + pairs }
}

export { keypair, hex, unhex }
