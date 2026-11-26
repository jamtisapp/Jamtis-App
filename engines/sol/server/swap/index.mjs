// Wires the swap aggregator from the environment and serves its routes:
//   GET  /api/swap/providers     which providers this server has, and why not
//   POST /api/swap/quote         ranked quotes (cached 10 s)
//   POST /api/swap/create        opens a swap with the best provider that accepts it
//   GET  /api/swap/status/:id    normalised state of one of our swaps
// Every route answers this site's pages only (same-origin guard) and has its
// own per-IP limit. Nothing here logs an address, an amount or an IP.
// Env vars: docs/SWAP-BACKEND.md and .env.example.

import { resolve } from 'node:path'
import { SwapAggregator, SwapStore, parseRequest } from './aggregator.mjs'
import { ChangeNowProvider } from './changenow.mjs'
import { NearIntentsProvider, NEAR_ASSETS } from './near-intents.mjs'
import { SimProvider } from './sim.mjs'
import { TrocadorProvider } from './trocador.mjs'
import { parseSocks, requestJson } from './util.mjs'

const off = (id, name, kind, reason) => ({ id, name, kind, custody: kind === 'custodial', available: false, reason, supports: () => false })

/** Provider list from env. Missing keys -> a stub marked unavailable with the reason. Throws on malformed settings. */
export function providersFromEnv(env = process.env, { request = requestJson } = {}) {
  const socksRaw = env.SWAP_SOCKS || ''
  const socks = socksRaw ? parseSocks(socksRaw) : null
  if (socksRaw && !socks) throw new Error('SWAP_SOCKS must be host:port (a Tor SOCKS5 port)')
  const out = []

  const cnFee = Number(env.CHANGENOW_FEE_BPS || 0)
  if (!Number.isInteger(cnFee) || cnFee < 0 || cnFee > 500) throw new Error('CHANGENOW_FEE_BPS must be a whole number 0..500')
  if (env.CHANGENOW_LINK_ID && !/^[A-Za-z0-9_-]{1,64}$/.test(env.CHANGENOW_LINK_ID)) throw new Error('CHANGENOW_LINK_ID must be letters, digits, - or _')
  out.push(env.CHANGENOW_API_KEY ? new ChangeNowProvider({ apiKey: env.CHANGENOW_API_KEY, feeBps: cnFee, socks, request }) : off('changenow', 'ChangeNOW', 'custodial', 'CHANGENOW_API_KEY is not set'))

  const markup = String(env.TROCADOR_MARKUP || '0')
  if (!/^(0|1|1\.65|2|3)$/.test(markup)) throw new Error('TROCADOR_MARKUP must be 0, 1, 1.65, 2 or 3 (percent)')
  const minKyc = String(env.TROCADOR_MIN_KYC || 'C').toUpperCase()
  const tUrl = env.TROCADOR_URL || 'https://api.trocador.app/'
  if (new URL(tUrl).hostname.endsWith('.onion') && !socks) throw new Error('TROCADOR_URL is an onion address; set SWAP_SOCKS')
  out.push(env.TROCADOR_API_KEY ? new TrocadorProvider({ apiKey: env.TROCADOR_API_KEY, baseUrl: tUrl, markup, minKyc, socks, request }) : off('trocador', 'Trocador', 'custodial', 'TROCADOR_API_KEY is not set'))

  if (env.NEAR_INTENTS_DISABLED === '1') out.push(off('near', 'NEAR Intents', 'onchain', 'switched off (NEAR_INTENTS_DISABLED=1)'))
  else {
    const bps = Number(env.NEAR_INTENTS_APP_FEE_BPS || 0)
    if (!Number.isInteger(bps) || bps < 0 || bps > 500) throw new Error('NEAR_INTENTS_APP_FEE_BPS must be a whole number 0..500')
    const recipient = String(env.NEAR_INTENTS_FEE_RECIPIENT || '')
    if (bps > 0 && !/^[a-z0-9._-]{2,64}$/.test(recipient)) throw new Error('NEAR_INTENTS_APP_FEE_BPS needs NEAR_INTENTS_FEE_RECIPIENT (a NEAR account)')
    out.push(new NearIntentsProvider({ apiKey: env.NEAR_INTENTS_API_KEY || '', appFeeBps: bps, feeRecipient: recipient, confidential: env.NEAR_INTENTS_CONFIDENTIAL === '1', socks, request }))
  }

  if (env.SWAP_SIM === '1') out.push(new SimProvider())
  return out
}

// Reference prices for the fee breakdown: 1Click's public token list (USD), plus
// CoinGecko for XMR, which 1Click does not list. Cached five minutes; a miss
// means the breakdown says "in the rate" instead of a number.
const PRICE_TTL = 300_000
let priceCache = { at: 0, value: null }
export function referencePrices({ request = requestJson, now = Date.now } = {}) {
  return async () => {
    if (priceCache.value && now() - priceCache.at < PRICE_TTL) return priceCache.value
    const value = {}
    const [tokens, gecko] = await Promise.allSettled([
      request({ url: 'https://1click.chaindefuser.com/v0/tokens', timeoutMs: 3_000, maxBytes: 2_000_000 }),
      request({ url: 'https://api.coingecko.com/api/v3/simple/price?ids=monero&vs_currencies=usd', timeoutMs: 3_000 }),
    ])
    if (tokens.status === 'fulfilled' && Array.isArray(tokens.value.json)) {
      const byId = new Map(tokens.value.json.map((t) => [t.assetId, Number(t.price)]))
      for (const [k, id] of Object.entries(NEAR_ASSETS)) if (byId.get(id) > 0) value[k] = byId.get(id)
    }
    const xmr = gecko.status === 'fulfilled' ? Number(gecko.value.json?.monero?.usd) : NaN
    if (xmr > 0) value.XMR = xmr
    priceCache = { at: now(), value }
    return value
  }
}

let agg = null
export function swapAggregator() {
  if (!agg) {
    const file = process.env.SWAP_STORE_FILE || resolve(import.meta.dirname, '..', '..', '.data', 'swap-orders.json')
    agg = new SwapAggregator({ providers: providersFromEnv(), prices: referencePrices(), store: new SwapStore({ file: process.env.SWAP_STORE_FILE === 'off' ? null : file }) })
  }
  return agg
}
/** Tests swap in their own aggregator (recorded fixtures, no network). */
export function setSwapAggregator(a) {
  agg = a
}

const STATUS_PATH = /^\/api\/swap\/status\/([A-Za-z0-9_-]{1,64})$/
const ROUTES = new Set(['/api/swap/providers', '/api/swap/quote', '/api/swap/create'])

/** Handles the swap routes; false for any other path (incl. /api/swap/build, the Jupiter builder). */
export async function handleSwapRoutes(req, res, url, { body, limit, respond, requireSameOrigin }) {
  const m = STATUS_PATH.exec(url.pathname)
  if (!m && !ROUTES.has(url.pathname)) return false
  requireSameOrigin(req)
  const a = swapAggregator()
  if (req.method === 'GET' && m) {
    limit(req, 'swap-status', 40)
    respond(res, 200, await a.status(m[1]))
    return true
  }
  if (req.method === 'GET' && url.pathname === '/api/swap/providers') {
    limit(req, 'swap-quote', 30)
    respond(res, 200, { providers: a.list(), linkId: process.env.CHANGENOW_LINK_ID || null })
    return true
  }
  if (req.method !== 'POST' || m) throw Object.assign(new Error('Method not allowed'), { status: 405 })
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw new Error('JSON request required.')
  if (url.pathname === '/api/swap/quote') {
    limit(req, 'swap-quote', 30)
    respond(res, 200, await a.quote(parseRequest(await body(req, 2000))))
    return true
  }
  limit(req, 'swap-create', 6)
  try {
    respond(res, 200, await a.create(await body(req, 4000)))
  } catch (e) {
    if (!e.status || e.status >= 500 || e.code) {
      respond(res, e.status || 502, { error: e.message, code: e.code ?? 'error', attempts: e.attempts ?? undefined, skipped: e.skipped ?? undefined })
      return true
    }
    throw e
  }
  return true
}
