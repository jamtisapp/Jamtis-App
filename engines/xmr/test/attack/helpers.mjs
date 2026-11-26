// Shared harness for the attack suite (`test/attack/*`). Everything boots an
// in-memory book against the simulated wallet, so no Monero node, no faucet
// and no real money is ever involved. HTTP-layer attacks boot a real server
// on an ephemeral loopback port instead.

import crypto from 'node:crypto'
import http from 'node:http'
import { openDb } from '../../server/db.js'
import { Book } from '../../server/book.js'
import { SimWallet } from '../../server/wallet.js'
import { createServer } from '../../server/index.js'
import {
  encodeClaimBody,
  encodeExitBody,
  encodeLpAddBody,
  encodeLpRemoveBody,
  encodeOrderBody,
  hex,
  setNetworkByte,
  unhex,
} from '../../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../../server/ops.js'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, FEES, NETWORK_BYTE } from '../../server/config.js'
import { buyLimit, lpAddFloor, lpRemoveFloors, sellFloor } from '../limits.mjs'

setNetworkByte(NETWORK_BYTE)

export { hex, unhex, spendMarkerFor, signOp }
export { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, FEES, NETWORK_BYTE }

export function keypair() {
  const priv = privateKeyFromSeed(crypto.randomBytes(32))
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

/** A fresh book: in-memory DB, simulated wallet at height 3,000,000.
 *  `options` go to the Book (e.g. a smaller graduationReserveAtomic). */
export function boot(options = {}) {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet, null, null, options)
  return { db, wallet, book }
}

/** Create a market and pay its way to `active`. */
export async function makeMarket({ book, wallet }, over = {}) {
  const created = await book.createMarket({ name: `Atk ${crypto.randomInt(1e6)}`, symbol: `ATK${crypto.randomInt(1e5)}`, ...over })
  wallet.pay(created.feeAddrIndex, FEES.createAtomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleCreateFees?.()
  await book.tick()
  return { assetId: created.assetId, created }
}

/** Place a signed order, pay it, let it fill. Returns the fill result. */
export async function buy({ book, wallet, assetId, atomic, keys = keypair(), maxPricePerUnit, refundTo = '', pay = true }) {
  // A real limit, from a quote plus the 5% pay-per-order default
  // (docs/slippage.md): the book refuses an order without one.
  maxPricePerUnit ??= buyLimit(book, assetId, atomic)
  const rho = crypto.randomBytes(32)
  const op = signOp(
    encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho, maxPricePerUnit, refundTo }),
    keys.priv,
  )
  const placed = await book.submitOrder(op)
  const order = book.orderStatus(placed.orderId)
  if (pay) wallet.pay(order.addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  const [result] = await book.settleOrders()
  // Move past exit finality so a following sell is not held back.
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS)
  return { ...result, units: result?.unitsOut ?? 0n, keys, rho, orderId: placed.orderId }
}

/** Sell a whole note back to the book. */
export async function sell({ book, wallet, assetId, keys, rho, units, value, payoutTo = 'SIM-atk-exit', minProceeds }) {
  minProceeds ??= sellFloor(book, assetId, units)
  const op = signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value,
      ownerPk: keys.pub,
      rho,
      unitsToSell: units,
      minProceeds,
      spendMarker: spendMarkerFor(rho, keys.pub),
      notAfterHeight: BigInt(wallet.blockHeight + 1000),
      payoutTo,
    }),
    keys.priv,
  )
  return book.submitExit(op)
}

/** Drive a market past graduation into its AMM pool. Buys are sized well
 *  above the live minBuy floor (0.82 XMR at sim fee levels). */
export async function graduate({ book, wallet, assetId }) {
  for (let i = 0; i < 150 && !book.market(assetId).graduated; i++) {
    await buy({ book, wallet, assetId, atomic: 2_000_000_000_000n }) // 2 XMR
  }
  const now = book.market(assetId)
  if (!now.graduated) throw new Error(`market did not graduate; sold=${now.sold}/${now.graduateAt}`)
  return now
}

export async function lpAdd({ book, wallet, assetId, atomic, keys = keypair(), lpRho = crypto.randomBytes(32), minShares, refundTo = 'SIM-atk-lp' }) {
  minShares ??= lpAddFloor(book, assetId, atomic)
  const op = signOp(
    encodeLpAddBody({
      assetId: unhex(assetId),
      ownerPk: keys.pub,
      lpRho,
      minShares,
      notAfterHeight: BigInt(wallet.blockHeight + 1000),
      refundTo,
    }),
    keys.priv,
  )
  const placed = await book.submitLpAdd(op)
  const order = book.orderStatus(placed.orderId)
  wallet.pay(order.addressIndex, atomic)
  wallet.mine(DEPOSIT_CONFIRMATIONS)
  await book.settleOrders()
  wallet.mine(EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS + 1)
  return { keys, lpRho, orderId: placed.orderId, placed }
}

export async function lpRemove({ book, wallet, assetId, keys, lpRho, shares, newRho = crypto.randomBytes(32), zapOut = false, minAtomic, minUnits, payoutTo = 'SIM-atk-lpout' }) {
  const floors = lpRemoveFloors(book, assetId, shares, zapOut)
  minAtomic ??= floors.minAtomic
  minUnits ??= floors.minUnits
  const op = signOp(
    encodeLpRemoveBody({
      assetId: unhex(assetId),
      ownerPk: keys.pub,
      lpRho,
      shares,
      newRho,
      minAtomic,
      minUnits,
      zapOut,
      notAfterHeight: BigInt(wallet.blockHeight + 1000),
      payoutTo,
    }),
    keys.priv,
  )
  return book.submitLpRemove(op)
}

export async function claimDividends({ book, wallet, assetId, keys, payoutTo = 'SIM-atk-div', over = {} }) {
  const op = signOp(
    encodeClaimBody({
      assetId: unhex(assetId),
      ownerPk: keys.pub,
      nonce: crypto.randomBytes(32),
      minProceeds: 0n,
      notAfterHeight: BigInt(wallet.blockHeight + 500),
      payoutTo,
      ...over,
    }),
    keys.priv,
  )
  return book.submitClaim(op)
}

/**
 * A programmable monerod on loopback. `script` maps method -> value or
 * function(params, callCount). Point a DaemonClient at `.url`, or stub a
 * book's `daemon`/`reorgWatch.daemon` with a DaemonClient pointed here.
 */
export async function fakeDaemon(script) {
  const counts = new Map()
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const { method, params } = JSON.parse(body)
      const n = (counts.get(method) ?? 0) + 1
      counts.set(method, n)
      const entry = script[method]
      const result = typeof entry === 'function' ? entry(params, n) : entry
      if (result === undefined) {
        res.writeHead(500).end(JSON.stringify({ error: { message: `unscripted ${method}` } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: '0', result }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}/json_rpc`,
    counts,
    close: () => new Promise((r) => server.close(r)),
  }
}

/** Boot the real HTTP server on an ephemeral port, sim wallet. */
export async function bootHttp() {
  const { db, wallet, book } = boot()
  const server = createServer({ db, wallet, book })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const api = async (method, path, body, headers = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }
  return { db, wallet, book, server, base, api, close: () => new Promise((r) => server.close(r)) }
}

/** Deterministic PRNG (mulberry32) so a failing loop seed replayed exactly. */
export function prng(seed) {
  let a = seed >>> 0
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
