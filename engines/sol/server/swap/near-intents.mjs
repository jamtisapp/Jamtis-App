// NEAR Intents 1Click (https://1click.chaindefuser.com, OpenAPI 0.1.10 read
// 2026-11-08). On-chain settlement: solvers fill the swap through the NEAR
// Intents verifier contract; nobody runs an account for the user.
//
// Measured 2026-11-08 without an API key:
//   - POST /v0/quote answers (201) for SOL -> BTC; no key needed.
//   - With no appFees, 1Click adds its own 20 bps appFee to the quote.
//   - With appFees [{ recipient, fee: 50 }], 1Click splits it 25 / 25 with itself.
//   - confidentiality "basic" answers 401 "User authentication is required for
//     confidential intent quotes", so keyless quotes are public.
// No XMR: NEAR Intents lists no Monero asset.

import { baseToDec, decToBase, requestJson } from './util.mjs'
import { ASSETS, PLACEHOLDER } from './assets.mjs'

export const NEAR_ASSETS = Object.freeze({
  BTC: 'nep141:btc.omft.near',
  SOL: 'nep141:sol.omft.near',
  USDC: 'nep141:sol-5ce3bf3a31af18be40ba30f721101b4341690186.omft.near',
  ZEC: 'nep141:zec.omft.near',
  NEAR: 'nep141:wrap.near',
  ETH: 'nep141:eth.omft.near',
  LTC: 'nep141:ltc.omft.near',
})

const STATES = {
  PENDING_DEPOSIT: 'waiting',
  KNOWN_DEPOSIT_TX: 'confirming',
  INCOMPLETE_DEPOSIT: 'held',
  PROCESSING: 'exchanging',
  SUCCESS: 'finished',
  REFUNDED: 'refunded',
  FAILED: 'failed',
}
export const normalizeNearStatus = (raw) => STATES[String(raw ?? '').toUpperCase().trim()] ?? null

/** NEAR Intents explorer link for a deposit address. UNVERIFIED path; see docs/SWAP-BACKEND.md. */
export const nearStatusUrl = (depositAddress) => `https://explorer.near-intents.org/transactions/${encodeURIComponent(depositAddress)}`

export class NearIntentsProvider {
  constructor({ apiKey = '', baseUrl = 'https://1click.chaindefuser.com/', appFeeBps = 0, feeRecipient = '', confidential = false, slippageBps = 100, deadlineMs = 2 * 3600_000, socks = null, request = requestJson, now = Date.now } = {}) {
    this.id = 'near'
    this.name = 'NEAR Intents'
    this.kind = 'onchain'
    this.custody = false
    this.supportsFixed = false
    this.available = true
    this.simulated = false
    this.apiKey = apiKey
    this.base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
    this.appFeeBps = feeRecipient ? appFeeBps : 0
    this.feeRecipient = feeRecipient
    this.confidential = confidential && !!apiKey
    this.slippageBps = slippageBps
    this.deadlineMs = deadlineMs
    this.socks = socks
    this.request = request
    this.now = now
  }

  supports(from, to) {
    return from in NEAR_ASSETS && to in NEAR_ASSETS && from !== to
  }

  async #call(method, path, body) {
    const headers = this.apiKey ? { 'X-API-Key': this.apiKey } : {}
    const r = await this.request({ method, url: `${this.base}${path}`, headers, body, socks: this.socks, timeoutMs: 15_000 })
    if (r.status < 200 || r.status >= 300 || r.json === null) {
      const msg = String(r.json?.message ?? `HTTP ${r.status}`)
      throw Object.assign(new Error(`NEAR Intents: ${msg.slice(0, 160)}`), { upstreamStatus: r.status, upstreamMessage: msg })
    }
    return r.json
  }

  #body({ from, to, amount, dry, destination, refund, confidential }) {
    return {
      dry,
      swapType: 'EXACT_INPUT',
      slippageTolerance: this.slippageBps,
      originAsset: NEAR_ASSETS[from],
      depositType: 'ORIGIN_CHAIN',
      destinationAsset: NEAR_ASSETS[to],
      amount: decToBase(amount, ASSETS[from].decimals, { round: 'trunc' }).toString(),
      refundTo: refund || PLACEHOLDER[from],
      refundType: 'ORIGIN_CHAIN',
      recipient: destination || PLACEHOLDER[to],
      recipientType: 'DESTINATION_CHAIN',
      deadline: new Date(this.now() + this.deadlineMs).toISOString(),
      quoteWaitingTimeMs: 3000,
      referral: 'jamtis',
      ...(this.appFeeBps > 0 ? { appFees: [{ recipient: this.feeRecipient, fee: this.appFeeBps }] } : {}),
      ...(confidential ? { confidentiality: 'basic' } : {}),
    }
  }

  async #quote(args) {
    const want = this.#body({ ...args, confidential: this.confidential })
    let r
    let confidential = this.confidential
    try {
      r = await this.#call('POST', 'v0/quote', want)
    } catch (e) {
      // A confidential quote that needs a user session falls back to public, and says so.
      if (!confidential || e.upstreamStatus !== 401) throw e
      confidential = false
      r = await this.#call('POST', 'v0/quote', this.#body({ ...args, confidential: false }))
    }
    const q = r.quote ?? {}
    const echo = r.quoteRequest ?? {}
    // The quote must be for exactly what was asked: same assets, amount, payout and refund.
    for (const k of ['originAsset', 'destinationAsset', 'amount', 'recipient', 'refundTo']) {
      if (echo[k] !== undefined && String(echo[k]) !== String(want[k])) throw new Error(`NEAR Intents quote echoed a different ${k}`)
    }
    if (!/^\d+$/.test(String(q.amountOut ?? ''))) throw new Error('NEAR Intents returned no usable amount')
    const toDec = ASSETS[args.to].decimals
    const fees = Array.isArray(echo.appFees) ? echo.appFees : []
    const ourBps = fees.filter((f) => this.feeRecipient && f.recipient === this.feeRecipient).reduce((s, f) => s + Number(f.fee || 0), 0)
    const providerBps = fees.filter((f) => !this.feeRecipient || f.recipient !== this.feeRecipient).reduce((s, f) => s + Number(f.fee || 0), 0)
    const eta = Number(q.timeEstimate)
    return {
      raw: r,
      quote: {
        provider: this.id,
        amountFrom: baseToDec(q.amountIn ?? want.amount, ASSETS[args.from].decimals),
        amountTo: baseToDec(q.amountOut, toDec),
        minAmountTo: /^\d+$/.test(String(q.minAmountOut ?? '')) ? baseToDec(q.minAmountOut, toDec) : null,
        fixed: false,
        rateId: null,
        etaMinutes: Number.isFinite(eta) && eta > 0 ? Math.ceil(eta / 60) : null,
        expiresAt: null,
        confidential: echo.confidentiality ? echo.confidentiality !== 'public' : confidential,
        fees: {
          ourBps,
          providerFeeBps: providerBps,
          networkTo: /^\d+$/.test(String(q.withdrawFee ?? '')) ? baseToDec(q.withdrawFee, toDec) : null,
        },
      },
    }
  }

  async quote({ from, to, amount }) {
    try {
      return (await this.#quote({ from, to, amount, dry: true })).quote
    } catch (e) {
      // "Amount is too low for bridge, try at least 1000000" -> a minimum the card can show.
      const m = /at least (\d+)/i.exec(e.upstreamMessage ?? '')
      if (m) throw Object.assign(new Error('below the minimum'), { code: 'below_min', min: baseToDec(m[1], ASSETS[from].decimals) })
      throw e
    }
  }

  async create({ from, to, amount, destination, refund }) {
    const { raw, quote } = await this.#quote({ from, to, amount, dry: false, destination, refund })
    const dep = String(raw.quote?.depositAddress ?? '')
    if (!dep) throw new Error('NEAR Intents returned no deposit address')
    const deadline = Date.parse(raw.quote?.deadline ?? '')
    return {
      ...quote,
      ref: dep,
      depositAddress: dep,
      depositMemo: String(raw.quote?.depositMemo ?? ''),
      expiresAt: Number.isFinite(deadline) ? deadline : null,
      statusUrl: nearStatusUrl(dep),
      // 1Click asks integrators to keep the signed quote to settle disputes.
      proof: { signature: String(raw.signature ?? '').slice(0, 200), timestamp: String(raw.timestamp ?? '').slice(0, 40) },
    }
  }

  async status(ref, rec = {}) {
    const qs = new URLSearchParams({ depositAddress: ref, ...(rec.depositMemo ? { depositMemo: rec.depositMemo } : {}) })
    const r = await this.#call('GET', `v0/status?${qs}`, null)
    let status = normalizeNearStatus(r.status)
    if (status === 'waiting' && rec.expiresAt && this.now() > rec.expiresAt) status = 'expired'
    const d = r.swapDetails ?? {}
    const out = Array.isArray(d.destinationChainTxHashes) ? d.destinationChainTxHashes[0] : null
    return {
      status,
      raw: String(r.status ?? ''),
      amountTo: /^\d+$/.test(String(d.amountOut ?? '')) && rec.to ? baseToDec(d.amountOut, ASSETS[rec.to].decimals) : null,
      payoutTxid: String(out?.hash ?? ''),
    }
  }
}
