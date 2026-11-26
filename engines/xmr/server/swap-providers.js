// Swap provider adapters for the one-tap SOL / USDC on-ramp and the cash-out
// off-ramp (server/swap.js, docs/onramp.md, docs/onramp-providers.md).
//
// The interface every adapter implements, in coin units as decimal strings
// (never floats) so nothing is rounded on the way through:
//
//   id, name, simulated
//   quote({ direction, asset, amountFrom, minKyc })
//     -> { rateId, desk, fixed, amountFrom, amountTo, etaMinutes, expiresAt }
//   create({ direction, asset, rateId, desk, fixed, amountFrom, payoutAddress,
//            refundAddress, webhookUrl, webhookKey, minKyc })
//     -> { ref, depositAddress, depositMemo, amountFrom, amountTo, fixed,
//          expiresAt, supportUrl }
//   status(ref)
//     -> { status, raw, amountTo, payoutTxid, supportUrl }
//
// `direction` is 'in' (asset -> XMR) or 'out' (XMR -> asset). `status` is
// normalised to one of PROVIDER_STATES. A provider's word is never what
// credits anything: server/swap.js matches the XMR on our own wallet before a
// swap counts as arrived (V-SWAP4).
//
// Every call is server-side. The user's IP, user agent and email never reach
// the provider; with XMRPAD_ONRAMP_SOCKS set, calls go through a SOCKS5 proxy
// (Tor), so the provider does not learn the server's address either.

import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import { base58Encode } from './solana.js'

/** Normalised provider states. `held` is a provider hold for checks (AML/KYC). */
export const PROVIDER_STATES = Object.freeze(['waiting', 'confirming', 'exchanging', 'sending', 'finished', 'held', 'refunded', 'failed', 'expired'])

/** The assets this build swaps, with their Solana decimals. */
export const SWAP_ASSETS = Object.freeze({
  SOL: { decimals: 9, mint: false, label: 'SOL' },
  'USDC-SOL': { decimals: 6, mint: true, label: 'USDC on Solana' },
})
export const XMR_DECIMALS = 12

// ---------- decimal strings, no floats ----------

/** "1.5" with `decimals` -> 1500000000n. `round` 'down' refuses extra digits unless 'up' or 'trunc'. */
export function decToBase(input, decimals, { round = 'exact' } = {}) {
  let s = String(input ?? '').trim()
  if (/^[0-9]+(\.[0-9]+)?[eE][-+]?[0-9]+$/.test(s)) s = expandExponent(s)
  const m = /^([0-9]*)(?:\.([0-9]*))?$/.exec(s)
  if (!m || (m[1] === '' && !m[2])) throw new Error(`${input} is not a decimal amount`)
  const frac = m[2] ?? ''
  const keep = frac.slice(0, decimals).padEnd(decimals, '0')
  let v = BigInt(m[1] || '0') * 10n ** BigInt(decimals) + BigInt(keep || '0')
  if (/[1-9]/.test(frac.slice(decimals))) {
    if (round === 'exact') throw new Error(`${input} has more than ${decimals} decimal places`)
    if (round === 'up') v += 1n
  }
  return v
}

export function baseToDec(v, decimals) {
  const n = BigInt(v)
  const neg = n < 0n
  const a = neg ? -n : n
  const unit = 10n ** BigInt(decimals)
  const frac = (a % unit).toString().padStart(decimals, '0').replace(/0+$/, '')
  return `${neg ? '-' : ''}${a / unit}${frac ? `.${frac}` : ''}`
}

function expandExponent(s) {
  const [mant, expRaw] = s.toLowerCase().split('e')
  const exp = Number(expRaw)
  const [w, f = ''] = mant.split('.')
  const digits = w + f
  let point = w.length + exp
  if (point <= 0) return `0.${'0'.repeat(-point)}${digits}`
  if (point >= digits.length) return digits + '0'.repeat(point - digits.length)
  return `${digits.slice(0, point)}.${digits.slice(point)}`
}

/** A provider number (JSON number or string) as a decimal string, without float artefacts. */
export function numStr(v) {
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v < 0) throw new Error(`bad amount ${v}`)
    // JavaScript's shortest round-trip form of the double the provider sent;
    // noise beyond the asset's decimals is cut by decToBase's rounding.
    const s = String(v)
    return /e/i.test(s) ? expandExponent(s) : s
  }
  return String(v ?? '').trim()
}

// ---------- HTTP, optionally through SOCKS5 ----------

/** "host:port" -> { host, port }, or null. */
export function parseSocks(v) {
  const m = /^([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\]):(\d{1,5})$/.exec(String(v ?? '').trim())
  if (!m) return null
  return { host: m[1].replace(/^\[|\]$/g, ''), port: Number(m[2]) }
}

/** A SOCKS5 CONNECT (no auth) to host:port by name, so the proxy (Tor) resolves it. */
export function socksConnect({ host: proxyHost, port: proxyPort }, host, port, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, proxyHost)
    let stage = 0
    let buf = Buffer.alloc(0)
    const fail = (msg) => {
      sock.destroy()
      reject(new Error(`socks: ${msg}`))
    }
    sock.setTimeout(timeoutMs, () => fail('timed out'))
    sock.once('error', (e) => fail(e.message))
    sock.once('connect', () => sock.write(Buffer.from([5, 1, 0])))
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (stage === 0) {
        if (buf.length < 2) return
        if (buf[0] !== 5 || buf[1] !== 0) return fail('proxy refused no-auth')
        buf = buf.subarray(2)
        stage = 1
        const name = Buffer.from(host, 'utf8')
        if (name.length > 255) return fail('host name too long')
        const req = Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 0xff])])
        sock.write(req)
      }
      if (stage === 1) {
        if (buf.length < 5) return
        if (buf[0] !== 5 || buf[1] !== 0) return fail(`connect refused (code ${buf[1]})`)
        const atyp = buf[3]
        const len = atyp === 1 ? 10 : atyp === 4 ? 22 : atyp === 3 ? 7 + buf[4] : -1
        if (len < 0) return fail('bad reply')
        if (buf.length < len) return
        sock.removeListener('data', onData)
        sock.setTimeout(0)
        sock.removeAllListeners('error')
        const rest = buf.subarray(len)
        if (rest.length) sock.unshift(rest)
        stage = 2
        resolve(sock)
      }
    }
    sock.on('data', onData)
  })
}

/**
 * One JSON request. `socks` routes it through a SOCKS5 proxy; https is
 * wrapped in TLS over the tunnel. Bodies are capped; nothing from the user's
 * request is forwarded (no client IP header, no user agent of theirs).
 */
export async function requestJson({ method = 'GET', url, headers = {}, body = null, socks = null, timeoutMs = 20_000, maxBytes = 1_000_000 }) {
  const u = new URL(url)
  const secure = u.protocol === 'https:'
  const port = Number(u.port || (secure ? 443 : 80))
  let createConnection
  if (socks) {
    const raw = await socksConnect(socks, u.hostname, port, timeoutMs)
    const sock = secure ? tls.connect({ socket: raw, servername: u.hostname }) : raw
    createConnection = () => sock
  }
  const payload = body === null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  const opts = {
    method,
    hostname: u.hostname,
    port,
    path: u.pathname + u.search,
    headers: { accept: 'application/json', 'user-agent': 'xmrpad', connection: 'close', ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}), ...headers },
    // With an agent (even agent: false) Node ignores createConnection and dials
    // the host itself, resolving it in local DNS: a leak of the provider's
    // name and a bypass of the proxy. The tunnel's socket is used alone.
    ...(createConnection ? { createConnection } : { agent: false }),
  }
  return new Promise((resolve, reject) => {
    const req = (secure && !socks ? https : http).request(opts, (res) => {
      const chunks = []
      let size = 0
      res.on('data', (c) => {
        size += c.length
        if (size > maxBytes) req.destroy(new Error('response too large'))
        else chunks.push(c)
      })
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try {
          json = text ? JSON.parse(text) : null
        } catch {
          json = null
        }
        resolve({ status: res.statusCode ?? 0, json, text: text.slice(0, 300) })
      })
      res.on('error', reject)
    })
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

// ---------- Trocador ----------

/**
 * Trocador (https://trocador.app, API docs read 2026-10-19 at
 * https://noscript.trocador.app/en/docs/). Endpoints used: new_rate,
 * new_trade, trade. Auth: the API-Key header. Coin tickers and networks
 * below are this build's best reading and are marked unverified in
 * docs/onramp.md until the `coins` endpoint is read with a real key.
 */
export const TROCADOR_COINS = Object.freeze({
  XMR: { ticker: 'xmr', network: 'Mainnet' },
  SOL: { ticker: 'sol', network: 'Mainnet' },
  'USDC-SOL': { ticker: 'usdc', network: 'sol' }, // UNVERIFIED: Cake Wallet's driver lowercases its SOL tag
})

const TROCADOR_STATES = {
  new: 'waiting',
  waiting: 'waiting',
  confirming: 'confirming',
  sending: 'sending',
  finished: 'finished',
  failed: 'failed',
  expired: 'expired',
  halted: 'held',
  refunded: 'refunded',
  'paid partially': 'held',
}

export function normalizeTrocadorStatus(raw) {
  return TROCADOR_STATES[String(raw ?? '').toLowerCase().trim()] ?? null
}

const truthy = (v) => v === true || String(v).toLowerCase() === 'true'

function supportUrlOf(trade) {
  const s = trade?.quotes?.support ?? trade?.support
  const pick = (v) => (typeof v === 'string' && /^https:\/\/[^\s"'<>]{1,300}$/.test(v) ? v : '')
  if (typeof s === 'string') return pick(s)
  if (s && typeof s === 'object') for (const v of Object.values(s)) if (pick(v)) return pick(v)
  return trade?.trade_id ? `https://trocador.app/en/checkout/${encodeURIComponent(String(trade.trade_id))}` : ''
}

export class TrocadorProvider {
  constructor({ apiKey, baseUrl = 'https://api.trocador.app/', socks = null, markup = '0', request = requestJson } = {}) {
    if (!apiKey) throw new Error('the Trocador adapter needs an API key (XMRPAD_ONRAMP_API_KEY)')
    this.id = 'trocador'
    this.name = 'Trocador'
    this.simulated = false
    this.apiKey = apiKey
    this.base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
    this.socks = socks
    this.markup = String(markup)
    this.request = request
  }

  async #get(path, params) {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)]))
    const r = await this.request({ method: 'GET', url: `${this.base}${path}?${qs}`, headers: { 'API-Key': this.apiKey }, socks: this.socks })
    if (r.status !== 200 || r.json === null) {
      const msg = r.json?.message ?? r.json?.error ?? `HTTP ${r.status}`
      throw new Error(`Trocador ${path}: ${String(msg).slice(0, 160)}`)
    }
    return r.json
  }

  #pair(direction, asset) {
    const coin = TROCADOR_COINS[asset]
    if (!coin) throw new Error(`${asset} is not swappable`)
    return direction === 'in' ? { from: coin, to: TROCADOR_COINS.XMR } : { from: TROCADOR_COINS.XMR, to: coin }
  }

  async quote({ direction, asset, amountFrom, minKyc }) {
    const { from, to } = this.#pair(direction, asset)
    const r = await this.#get('new_rate', {
      ticker_from: from.ticker,
      network_from: from.network,
      ticker_to: to.ticker,
      network_to: to.network,
      amount_from: amountFrom,
      min_kycrating: minKyc,
      markup: this.markup,
      best_only: 'True',
    })
    if (!r.trade_id || !r.provider || r.amount_to === undefined) throw new Error('Trocador new_rate returned no usable rate')
    const best = Array.isArray(r.quotes?.quotes) ? r.quotes.quotes.find((q) => q.provider === r.provider) : null
    const eta = Number(best?.eta)
    return {
      rateId: String(r.trade_id),
      desk: String(r.provider),
      fixed: truthy(r.fixed),
      amountFrom: numStr(r.amount_from ?? amountFrom),
      amountTo: numStr(r.amount_to),
      etaMinutes: Number.isFinite(eta) && eta > 0 && eta < 1440 ? Math.ceil(eta) : null,
      expiresAt: null,
    }
  }

  async create({ direction, asset, rateId, desk, fixed, amountFrom, payoutAddress, refundAddress, webhookUrl, webhookKey, minKyc }) {
    const { from, to } = this.#pair(direction, asset)
    const r = await this.#get('new_trade', {
      id: rateId,
      ticker_from: from.ticker,
      network_from: from.network,
      ticker_to: to.ticker,
      network_to: to.network,
      amount_from: amountFrom,
      address: payoutAddress,
      address_memo: '0',
      refund: refundAddress,
      refund_memo: '0',
      provider: desk,
      fixed: fixed ? 'True' : 'False',
      min_kycrating: minKyc,
      markup: this.markup,
      webhook: webhookUrl || undefined,
      webhook_key: webhookUrl ? webhookKey : undefined,
    })
    const t = Array.isArray(r) ? r[0] : r
    if (!t?.trade_id || !t.address_provider) throw new Error('Trocador new_trade returned no deposit address')
    // The provider must pay exactly where we asked: a trade echoing another
    // payout or refund address is refused before anyone is told to pay it.
    if (t.address_user && t.address_user !== payoutAddress) throw new Error('Trocador new_trade echoed a different payout address')
    if (t.refund_address && refundAddress && t.refund_address !== refundAddress) throw new Error('Trocador new_trade echoed a different refund address')
    const memo = String(t.address_provider_memo ?? '').trim()
    const expires = Date.parse(t.quotes?.expiresAt ?? '')
    return {
      ref: String(t.trade_id),
      depositAddress: String(t.address_provider),
      depositMemo: memo && memo !== '0' && memo.toLowerCase() !== 'none' ? memo : '',
      amountFrom: numStr(t.amount_from ?? amountFrom),
      amountTo: numStr(t.amount_to),
      fixed: truthy(t.fixed),
      expiresAt: Number.isFinite(expires) ? expires : null,
      supportUrl: supportUrlOf(t),
    }
  }

  async status(ref) {
    const r = await this.#get('trade', { id: ref })
    const t = Array.isArray(r) ? r[0] : r
    if (!t) throw new Error('Trocador trade returned nothing')
    return {
      status: normalizeTrocadorStatus(t.status),
      raw: String(t.status ?? ''),
      amountTo: t.amount_to === undefined ? null : numStr(t.amount_to),
      payoutTxid: String(t.details?.hashout ?? ''),
      supportUrl: supportUrlOf(t),
    }
  }
}

// ---------- the deterministic mock (tests and development only) ----------

/**
 * Fixed fake rates, atomic XMR per whole unit. NOT a market; refused on
 * mainnet by server/config.js. SOL quotes are fixed-rate and USDC quotes
 * float, so both paths are exercised.
 */
export const MOCK_RATES = Object.freeze({ SOL: 170_000_000_000n, 'USDC-SOL': 1_650_000_000n })
export const MOCK_SPREAD_BPS = 50n

export class MockSwapProvider {
  /**
   * `auto`: each status() poll moves a live trade one step (development, so a
   * browser flow runs end to end against the simulated wallet). `deliver`:
   * (address, atomic) => txid|null, called when an on-ramp trade finishes;
   * the desk wires it to the simulated wallet. Tests drive steps by hand.
   */
  constructor({ auto = false, deliver = null, quoteTtlMs = 10 * 60_000, now = Date.now } = {}) {
    this.id = 'mock'
    this.name = 'Mock swap desk (simulated)'
    this.simulated = true
    this.auto = auto
    this.deliver = deliver
    this.quoteTtlMs = quoteTtlMs
    this.now = now
    this.trades = new Map()
    this.n = 0
    this.calls = []
    this.failNext = null
  }

  #maybeFail(what) {
    this.calls.push(what)
    if (this.failNext && (this.failNext.what === what || this.failNext.what === '*')) {
      const e = this.failNext
      this.failNext = null
      throw new Error(e.message ?? `mock ${what} failed`)
    }
  }

  #rate(direction, asset, amountFrom) {
    const a = SWAP_ASSETS[asset]
    const rate = MOCK_RATES[asset]
    if (direction === 'in') {
      const base = decToBase(amountFrom, a.decimals, { round: 'trunc' })
      const gross = (base * rate) / 10n ** BigInt(a.decimals)
      return baseToDec(gross - (gross * MOCK_SPREAD_BPS) / 10_000n, XMR_DECIMALS)
    }
    const atomic = decToBase(amountFrom, XMR_DECIMALS, { round: 'trunc' })
    const gross = (atomic * 10n ** BigInt(a.decimals)) / rate
    return baseToDec(gross - (gross * MOCK_SPREAD_BPS) / 10_000n, a.decimals)
  }

  async quote({ direction, asset, amountFrom, minKyc }) {
    this.#maybeFail('quote')
    this.lastMinKyc = minKyc
    return {
      rateId: `mock-rate-${++this.n}`,
      desk: 'MockDesk',
      fixed: asset === 'SOL',
      amountFrom: String(amountFrom),
      amountTo: this.#rate(direction, asset, amountFrom),
      etaMinutes: 10,
      expiresAt: this.now() + this.quoteTtlMs,
    }
  }

  async create({ direction, asset, fixed, amountFrom, payoutAddress, refundAddress, webhookUrl, webhookKey, minKyc }) {
    this.#maybeFail('create')
    const ref = `mock-trade-${++this.n}`
    const depositAddress = direction === 'in' ? mockSolanaAddress(ref) : `SIM-mock-swapdep-${this.n}`
    const amountTo = this.#rate(direction, asset, amountFrom)
    this.trades.set(ref, { ref, direction, asset, fixed, amountFrom, amountTo, payoutAddress, refundAddress, webhookUrl, webhookKey, minKyc, state: 'waiting', payoutTxid: '', paid: false })
    return { ref, depositAddress, depositMemo: '', amountFrom: String(amountFrom), amountTo, fixed, expiresAt: this.now() + this.quoteTtlMs, supportUrl: 'https://example.invalid/mock-support' }
  }

  async status(ref) {
    this.#maybeFail('status')
    const t = this.trades.get(ref)
    if (!t) throw new Error(`mock has no trade ${ref}`)
    if (this.auto && ['waiting', 'confirming', 'exchanging', 'sending'].includes(t.state)) this.advance(ref)
    return { status: t.state, raw: `mock:${t.state}`, amountTo: t.amountTo, payoutTxid: t.payoutTxid, supportUrl: 'https://example.invalid/mock-support' }
  }

  // --- controls ---

  trade(ref) {
    return this.trades.get(ref)
  }

  set(ref, state) {
    this.trades.get(ref).state = state
    return this
  }

  /** waiting -> confirming -> exchanging -> sending -> finished (pays on finish if `deliver`). */
  advance(ref) {
    const t = this.trades.get(ref)
    const next = { waiting: 'confirming', confirming: 'exchanging', exchanging: 'sending', sending: 'finished' }[t.state]
    if (!next) return t
    t.state = next
    if (next === 'finished' && !t.paid) {
      t.paid = true
      if (t.direction === 'in' && this.deliver) t.payoutTxid = this.deliver(t.payoutAddress, decToBase(t.amountTo, XMR_DECIMALS, { round: 'trunc' })) ?? ''
    }
    return t
  }
}

/** A deterministic, valid-looking Solana address for a mock deposit. */
export function mockSolanaAddress(seed) {
  return base58Encode(crypto.createHash('sha256').update(`xmrpad-mock-deposit:${seed}`).digest())
}
