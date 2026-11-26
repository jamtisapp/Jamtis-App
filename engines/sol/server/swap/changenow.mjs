// ChangeNOW API v2 (https://documenter.getpostman.com/view/8180765/UVJfhuhQ,
// endpoints exchange/range, exchange/estimated-amount, exchange, exchange/by-id).
// Custodial: ChangeNOW receives the deposit and sends the payout, so it holds
// the funds during the swap and can pause one for checks ("verifying").
// Auth: the x-changenow-api-key header. The request and response shapes in
// the test fixtures follow the docs; they were not recorded live because no
// key was available (docs/SWAP-BACKEND.md, "What is verified").

import { numStr, requestJson } from './util.mjs'

/** ChangeNOW ticker + network per card asset. */
export const CN_ASSETS = Object.freeze({
  BTC: { c: 'btc', n: 'btc' },
  SOL: { c: 'sol', n: 'sol' },
  USDC: { c: 'usdc', n: 'sol' },
  ZEC: { c: 'zec', n: 'zec' },
  NEAR: { c: 'near', n: 'near' },
  XMR: { c: 'xmr', n: 'xmr' },
  ETH: { c: 'eth', n: 'eth' },
  LTC: { c: 'ltc', n: 'ltc' },
})

const STATES = {
  new: 'waiting',
  waiting: 'waiting',
  confirming: 'confirming',
  exchanging: 'exchanging',
  sending: 'sending',
  finished: 'finished',
  failed: 'failed',
  refunded: 'refunded',
  verifying: 'held',
  expired: 'expired',
}
export const normalizeChangeNowStatus = (raw) => STATES[String(raw ?? '').toLowerCase().trim()] ?? null
export const changeNowStatusUrl = (id) => `https://changenow.io/exchange/txs/${encodeURIComponent(id)}`

const dec = (v) => (v === null || v === undefined || v === '' ? null : numStr(v))

export class ChangeNowProvider {
  constructor({ apiKey, baseUrl = 'https://api.changenow.io/v2/', feeBps = 0, socks = null, request = requestJson, now = Date.now } = {}) {
    if (!apiKey) throw new Error('the ChangeNOW adapter needs an API key (CHANGENOW_API_KEY)')
    this.id = 'changenow'
    this.name = 'ChangeNOW'
    this.kind = 'custodial'
    this.custody = true
    this.supportsFixed = true
    this.available = true
    this.simulated = false
    this.apiKey = apiKey
    this.base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
    // ChangeNOW's partner fee is set in the partner dashboard, not per call; this
    // declares it so the breakdown can show it (CHANGENOW_FEE_BPS, docs).
    this.feeBps = feeBps
    this.socks = socks
    this.request = request
    this.now = now
    this.rangeCache = new Map()
  }

  supports(from, to) {
    return from in CN_ASSETS && to in CN_ASSETS && from !== to
  }

  async #call(method, path, params, body = null) {
    const qs = params ? `?${new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)]))}` : ''
    const r = await this.request({ method, url: `${this.base}${path}${qs}`, headers: { 'x-changenow-api-key': this.apiKey }, body, socks: this.socks, timeoutMs: 15_000 })
    if (r.status < 200 || r.status >= 300 || r.json === null) {
      const msg = r.json?.message ?? r.json?.error ?? `HTTP ${r.status}`
      throw new Error(`ChangeNOW ${path}: ${String(msg).slice(0, 160)}`)
    }
    return r.json
  }

  #pair(from, to) {
    const f = CN_ASSETS[from]
    const t = CN_ASSETS[to]
    return { fromCurrency: f.c, fromNetwork: f.n, toCurrency: t.c, toNetwork: t.n }
  }

  /** { min, max } in from-asset units; cached ten minutes. */
  async limits({ from, to, fixed }) {
    const key = `${from}|${to}|${fixed ? 1 : 0}`
    const hit = this.rangeCache.get(key)
    if (hit && this.now() - hit.at < 600_000) return hit.value
    const r = await this.#call('GET', 'exchange/range', { ...this.#pair(from, to), flow: fixed ? 'fixed-rate' : 'standard' })
    const value = { min: dec(r.minAmount), max: dec(r.maxAmount) }
    this.rangeCache.set(key, { at: this.now(), value })
    return value
  }

  async quote({ from, to, amount, fixed }) {
    const r = await this.#call('GET', 'exchange/estimated-amount', {
      ...this.#pair(from, to),
      fromAmount: amount,
      flow: fixed ? 'fixed-rate' : 'standard',
      type: 'direct',
      useRateId: fixed ? 'true' : undefined,
    })
    if (r.toAmount === undefined || r.toAmount === null) throw new Error('ChangeNOW returned no estimate')
    if (fixed && !r.rateId) throw new Error('ChangeNOW returned no fixed rate id')
    const valid = Date.parse(r.validUntil ?? '')
    const eta = /(\d+)\s*-\s*(\d+)/.exec(String(r.transactionSpeedForecast ?? ''))
    return {
      provider: this.id,
      amountFrom: numStr(r.fromAmount ?? amount),
      amountTo: numStr(r.toAmount),
      minAmountTo: null,
      fixed: !!fixed,
      rateId: r.rateId ? String(r.rateId) : null,
      etaMinutes: eta ? Number(eta[2]) : null,
      expiresAt: Number.isFinite(valid) ? valid : null,
      fees: { ourBps: this.feeBps, providerFeeBps: null, networkTo: dec(r.withdrawalFee) },
    }
  }

  async create({ from, to, amount, fixed, rateId, destination, refund }) {
    const t = await this.#call('POST', 'exchange', null, {
      ...this.#pair(from, to),
      fromAmount: String(amount),
      address: destination,
      refundAddress: refund,
      flow: fixed ? 'fixed-rate' : 'standard',
      type: 'direct',
      ...(fixed && rateId ? { rateId } : {}),
    })
    if (!t?.id || !t.payinAddress) throw new Error('ChangeNOW returned no deposit address')
    // Pay exactly where asked: an echo of another payout or refund address is refused.
    if (t.payoutAddress && t.payoutAddress !== destination) throw new Error('ChangeNOW echoed a different payout address')
    if (t.refundAddress && refund && t.refundAddress !== refund) throw new Error('ChangeNOW echoed a different refund address')
    const valid = Date.parse(t.validUntil ?? '')
    return {
      provider: this.id,
      ref: String(t.id),
      depositAddress: String(t.payinAddress),
      depositMemo: String(t.payinExtraId ?? ''),
      amountFrom: numStr(t.fromAmount ?? amount),
      amountTo: numStr(t.toAmount),
      fixed: t.flow === 'fixed-rate',
      expiresAt: Number.isFinite(valid) ? valid : null,
      statusUrl: changeNowStatusUrl(String(t.id)),
    }
  }

  async status(ref) {
    const t = await this.#call('GET', 'exchange/by-id', { id: ref })
    return {
      status: normalizeChangeNowStatus(t.status),
      raw: String(t.status ?? ''),
      amountTo: dec(t.amountTo ?? t.expectedAmountTo),
      payoutTxid: String(t.payoutHash ?? ''),
    }
  }
}
