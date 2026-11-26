// Trocador (https://trocador.app, API docs https://noscript.trocador.app/en/docs/).
// Adapted from engines/xmr/server/swap-providers.js TrocadorProvider: same
// endpoints (new_rate, new_trade, trade), same API-Key header, same status
// map and the same payout/refund echo checks, generalised from SOL/USDC<->XMR
// to any pair of the card's eight assets.
//
// Trocador is itself an aggregator of exchanges, each with a KYC rating
// A (no KYC) .. D (may freeze funds until KYC). Like Cake Wallet we ask with
// min_kycrating and then re-check every quote: only A..C (or tighter, by
// TROCADOR_MIN_KYC) may win; D is never shown.
//
// Tickers / networks below are this build's best reading of Trocador's coin
// list; USDC-on-Solana and ETH networks are UNVERIFIED until the `coins`
// endpoint is read with a real key.

import { numStr, requestJson } from './util.mjs'

export const TROCADOR_COINS = Object.freeze({
  BTC: { ticker: 'btc', network: 'Mainnet' },
  SOL: { ticker: 'sol', network: 'Mainnet' },
  USDC: { ticker: 'usdc', network: 'sol' }, // UNVERIFIED (Cake Wallet's driver lowercases its SOL tag)
  ZEC: { ticker: 'zec', network: 'Mainnet' },
  NEAR: { ticker: 'near', network: 'Mainnet' },
  XMR: { ticker: 'xmr', network: 'Mainnet' },
  ETH: { ticker: 'eth', network: 'ERC20' }, // UNVERIFIED
  LTC: { ticker: 'ltc', network: 'Mainnet' },
})

const STATES = {
  new: 'waiting',
  waiting: 'waiting',
  confirming: 'confirming',
  exchanging: 'exchanging',
  sending: 'sending',
  finished: 'finished',
  failed: 'failed',
  expired: 'expired',
  halted: 'held',
  refunded: 'refunded',
  'paid partially': 'held',
}
export const normalizeTrocadorStatus = (raw) => STATES[String(raw ?? '').toLowerCase().trim()] ?? null
export const trocadorStatusUrl = (id) => `https://trocador.app/en/checkout/${encodeURIComponent(id)}`

const KYC_ORDER = ['A', 'B', 'C', 'D']
const truthy = (v) => v === true || String(v).toLowerCase() === 'true'

export class TrocadorProvider {
  constructor({ apiKey, baseUrl = 'https://api.trocador.app/', socks = null, markup = '0', minKyc = 'C', request = requestJson } = {}) {
    if (!apiKey) throw new Error('the Trocador adapter needs an API key (TROCADOR_API_KEY)')
    if (!/^[ABC]$/.test(minKyc)) throw new Error('TROCADOR_MIN_KYC must be A, B or C (D is never offered)')
    this.id = 'trocador'
    this.name = 'Trocador'
    this.kind = 'custodial'
    this.custody = true
    this.supportsFixed = true
    this.available = true
    this.simulated = false
    this.apiKey = apiKey
    this.base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
    this.socks = socks
    this.markup = String(markup)
    this.minKyc = minKyc
    this.request = request
  }

  supports(from, to) {
    return from in TROCADOR_COINS && to in TROCADOR_COINS && from !== to
  }

  /** Ratings this build accepts: A up to minKyc. */
  allowedKyc(rating) {
    const i = KYC_ORDER.indexOf(String(rating ?? '').toUpperCase())
    return i >= 0 && i <= KYC_ORDER.indexOf(this.minKyc)
  }

  async #get(path, params) {
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)]))
    const r = await this.request({ method: 'GET', url: `${this.base}${path}?${qs}`, headers: { 'API-Key': this.apiKey }, socks: this.socks, timeoutMs: 15_000 })
    if (r.status !== 200 || r.json === null) {
      const msg = r.json?.message ?? r.json?.error ?? `HTTP ${r.status}`
      throw new Error(`Trocador ${path}: ${String(msg).slice(0, 160)}`)
    }
    return r.json
  }

  #pair(from, to) {
    const f = TROCADOR_COINS[from]
    const t = TROCADOR_COINS[to]
    return { ticker_from: f.ticker, network_from: f.network, ticker_to: t.ticker, network_to: t.network }
  }

  async quote({ from, to, amount }) {
    const r = await this.#get('new_rate', { ...this.#pair(from, to), amount_from: amount, min_kycrating: this.minKyc, markup: this.markup, best_only: 'False' })
    if (!r.trade_id) throw new Error('Trocador new_rate returned no rate')
    const list = Array.isArray(r.quotes?.quotes) ? r.quotes.quotes : []
    // Re-check the rating ourselves; Trocador's own filter is not the last word.
    const ok = list.filter((q) => q.provider && q.amount_to !== undefined && this.allowedKyc(q.kycrating))
    ok.sort((a, b) => Number(b.amount_to) - Number(a.amount_to))
    const best = ok[0]
    if (!best) throw Object.assign(new Error(`no exchange rated A-${this.minKyc} quoted this pair`), { code: 'no_kyc_ok' })
    const eta = Number(best.eta)
    return {
      provider: this.id,
      amountFrom: numStr(r.amount_from ?? amount),
      amountTo: numStr(best.amount_to),
      minAmountTo: null,
      fixed: truthy(best.fixed ?? r.fixed),
      rateId: String(r.trade_id),
      desk: String(best.provider).slice(0, 40),
      kyc: String(best.kycrating).toUpperCase(),
      etaMinutes: Number.isFinite(eta) && eta > 0 && eta < 1440 ? Math.ceil(eta) : null,
      expiresAt: null,
      fees: { ourBps: Math.round(Number(this.markup) * 100), providerFeeBps: null, networkTo: null },
    }
  }

  async create({ from, to, amount, rateId, desk, fixed, destination, refund }) {
    const r = await this.#get('new_trade', {
      id: rateId,
      ...this.#pair(from, to),
      amount_from: amount,
      address: destination,
      address_memo: '0',
      refund,
      refund_memo: '0',
      provider: desk,
      fixed: fixed ? 'True' : 'False',
      min_kycrating: this.minKyc,
      markup: this.markup,
    })
    const t = Array.isArray(r) ? r[0] : r
    if (!t?.trade_id || !t.address_provider) throw new Error('Trocador new_trade returned no deposit address')
    if (t.address_user && t.address_user !== destination) throw new Error('Trocador new_trade echoed a different payout address')
    if (t.refund_address && refund && t.refund_address !== refund) throw new Error('Trocador new_trade echoed a different refund address')
    const memo = String(t.address_provider_memo ?? '').trim()
    const expires = Date.parse(t.quotes?.expiresAt ?? '')
    return {
      provider: this.id,
      ref: String(t.trade_id),
      depositAddress: String(t.address_provider),
      depositMemo: memo && memo !== '0' && memo.toLowerCase() !== 'none' ? memo : '',
      amountFrom: numStr(t.amount_from ?? amount),
      amountTo: numStr(t.amount_to),
      fixed: truthy(t.fixed),
      desk: String(t.provider ?? desk ?? '').slice(0, 40),
      expiresAt: Number.isFinite(expires) ? expires : null,
      statusUrl: trocadorStatusUrl(String(t.trade_id)),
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
    }
  }
}
