// A deterministic, simulated provider for tests and local UI work. NOT a
// market: fixed prices, a fixed spread, fake deposit addresses that start with
// "SIM-" and are not valid on any chain. Enabled only by SWAP_SIM=1 (never by
// default) and always labelled "Simulated" in the card.

import crypto from 'node:crypto'
import { ASSETS } from './assets.mjs'
import { baseToDec, decToBase } from './util.mjs'

/** USD per whole unit, as integers of micro-dollars so the math stays in BigInt. */
export const SIM_PRICES = Object.freeze({ BTC: 75_000_000_000n, SOL: 89_000_000n, USDC: 1_000_000n, ZEC: 1_200_000_000n, NEAR: 3_600_000n, XMR: 350_000_000n, ETH: 2_200_000_000n, LTC: 51_000_000n })

export class SimProvider {
  constructor({ id = 'sim', name = 'Simulated', spreadBps = 50n, kind = 'custodial', min = '0.0001', auto = true, supportsFixed = true, now = Date.now } = {}) {
    this.id = id
    this.name = name
    this.kind = kind
    this.custody = kind === 'custodial'
    this.supportsFixed = supportsFixed
    this.available = true
    this.simulated = true
    this.spreadBps = BigInt(spreadBps)
    this.min = min
    this.auto = auto
    this.now = now
    this.trades = new Map()
    this.n = 0
    this.calls = []
    this.failNext = null
    this.delayMs = 0
  }

  supports(from, to) {
    return from in SIM_PRICES && to in SIM_PRICES && from !== to
  }

  async #step(what) {
    this.calls.push(what)
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs))
    if (this.failNext && (this.failNext.what === what || this.failNext.what === '*')) {
      const e = this.failNext
      this.failNext = null
      throw new Error(e.message ?? `sim ${what} failed`)
    }
  }

  #out(from, to, amount) {
    const fd = ASSETS[from].decimals
    const td = ASSETS[to].decimals
    const base = decToBase(amount, fd, { round: 'trunc' })
    const gross = (base * SIM_PRICES[from] * 10n ** BigInt(td)) / (SIM_PRICES[to] * 10n ** BigInt(fd))
    return baseToDec(gross - (gross * this.spreadBps) / 10_000n, td)
  }

  async limits() {
    return { min: this.min, max: null }
  }

  async quote({ from, to, amount, fixed }) {
    await this.#step('quote')
    return {
      provider: this.id,
      amountFrom: String(amount),
      amountTo: this.#out(from, to, amount),
      minAmountTo: null,
      fixed: !!fixed && this.supportsFixed,
      rateId: `sim-rate-${++this.n}`,
      desk: this.kind === 'custodial' ? 'SimDesk' : undefined,
      kyc: this.kind === 'custodial' ? 'B' : undefined,
      etaMinutes: 12,
      expiresAt: this.now() + 10 * 60_000,
      fees: { ourBps: 0, providerFeeBps: Number(this.spreadBps), networkTo: null },
    }
  }

  async create({ from, to, amount, fixed, destination, refund }) {
    await this.#step('create')
    const ref = `sim-${++this.n}-${crypto.randomBytes(4).toString('hex')}`
    const t = { ref, from, to, amountFrom: String(amount), amountTo: this.#out(from, to, amount), fixed: !!fixed, state: 'waiting', destination, refund }
    this.trades.set(ref, t)
    return { provider: this.id, ref, depositAddress: `SIM-deposit-${ref}`, depositMemo: '', amountFrom: t.amountFrom, amountTo: t.amountTo, fixed: t.fixed, desk: 'SimDesk', expiresAt: this.now() + 60 * 60_000, statusUrl: 'https://example.invalid/sim-status' }
  }

  async status(ref) {
    await this.#step('status')
    const t = this.trades.get(ref)
    if (!t) throw new Error('sim has no such trade')
    if (this.auto) this.advance(ref)
    return { status: t.state, raw: `sim:${t.state}`, amountTo: t.amountTo, payoutTxid: t.state === 'finished' ? 'sim-payout-tx' : '' }
  }

  advance(ref) {
    const t = this.trades.get(ref)
    t.state = { waiting: 'confirming', confirming: 'exchanging', exchanging: 'sending', sending: 'finished' }[t.state] ?? t.state
    return t
  }
}
