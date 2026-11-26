// The swap aggregator: Cake Wallet's selection logic (docs/SWAP-PROVIDERS.md)
// with jamtis's disclosure rules. Architecture, state machine and failure
// handling: docs/SWAP-BACKEND.md.
//
//   quote:  candidates (mode, pair, fixed) -> limits filter -> parallel quotes,
//           7 s timeout each -> rank by amount received after every fee.
//   create: re-quote now, then try providers in rank order; a failed create
//           falls through to the next one. Only create sends the user's
//           payout and refund addresses to a provider.
//   status: our swap id -> the provider's own record, normalised.

import crypto from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { ASSETS, assertAddress } from './assets.mjs'
import { decToBase } from './util.mjs'

export const STATES = Object.freeze(['waiting', 'confirming', 'exchanging', 'sending', 'finished', 'held', 'refunded', 'failed', 'expired'])
export const FINAL = Object.freeze(new Set(['finished', 'refunded', 'failed', 'expired']))
export const MODES = Object.freeze(['best', 'onchain', 'provider'])
export const QUOTE_TIMEOUT_MS = 7_000
export const REFRESH_MS = 10_000

const err = (message, status = 400, code = 'bad_request') => Object.assign(new Error(message), { status, code })

export function withTimeout(promise, ms, what = 'request') {
  let t
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error(`${what} timed out after ${ms / 1000}s`), { code: 'timeout' })), ms) })]).finally(() => clearTimeout(t))
}

/** Validates and normalises a quote / create request body. */
export function parseRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw err('Send a JSON object.')
  const from = String(input.from ?? '').toUpperCase()
  const to = String(input.to ?? '').toUpperCase()
  if (!(from in ASSETS) || !(to in ASSETS)) throw err('Pick two of: BTC, SOL, USDC, ZEC, NEAR, XMR, ETH, LTC.', 400, 'bad_asset')
  if (from === to) throw err('Pick two different assets.', 400, 'same_asset')
  const amount = String(input.amount ?? '').trim()
  if (!/^\d{1,20}(\.\d{1,24})?$/.test(amount)) throw err('Enter an amount like 1.5.', 400, 'bad_amount')
  const base = decToBase(amount, ASSETS[from].decimals, { round: 'trunc' })
  if (base <= 0n) throw err(`Enter an amount above zero (at most ${ASSETS[from].decimals} decimals).`, 400, 'bad_amount')
  const mode = String(input.mode ?? 'best')
  if (!MODES.includes(mode)) throw err('Mode must be best, onchain or provider.', 400, 'bad_mode')
  const provider = mode === 'provider' ? String(input.provider ?? '') : ''
  if (mode === 'provider' && !/^[a-z0-9-]{2,20}$/.test(provider)) throw err('Pick a provider.', 400, 'bad_provider')
  return { from, to, amount, mode, provider, fixed: input.fixed === true }
}

const cmpAmount = (to) => (a, b) => {
  const d = ASSETS[to].decimals
  const x = decToBase(a.amountTo, d, { round: 'trunc' })
  const y = decToBase(b.amountTo, d, { round: 'trunc' })
  return x === y ? 0 : x > y ? -1 : 1
}

/** Below / above the provider's own limits, as a decimal comparison. */
function outside(amount, lim, decimals) {
  if (!lim) return null
  const v = decToBase(amount, decimals, { round: 'trunc' })
  if (lim.min && v < decToBase(lim.min, decimals, { round: 'up' })) return { code: 'below_min', min: lim.min }
  if (lim.max && v > decToBase(lim.max, decimals, { round: 'trunc' })) return { code: 'above_max', max: lim.max }
  return null
}

/**
 * Percent breakdown of what the swap costs, against a reference USD price.
 * Display only (Number math on percentages, never on amounts). Every field is
 * null when it cannot be known honestly.
 */
export function feeBreakdown(q, { from, to, amount }, prices) {
  const pf = prices?.[from]
  const pt = prices?.[to]
  const ourBps = Number(q.fees?.ourBps ?? 0)
  const providerFeeBps = q.fees?.providerFeeBps ?? null
  if (!pf || !pt) return { allInBps: null, ourBps, networkBps: null, providerBps: providerFeeBps, networkTo: q.fees?.networkTo ?? null, reference: false }
  const inUsd = Number(amount) * pf
  const outUsd = Number(q.amountTo) * pt
  const allInBps = Math.round((1 - outUsd / inUsd) * 10_000)
  // Paying out more than 1% above the reference means the reference is stale or wrong, not that the swap is free.
  if (!Number.isFinite(allInBps) || allInBps < -100 || allInBps > 5_000) return { allInBps: null, ourBps, networkBps: null, providerBps: providerFeeBps, networkTo: q.fees?.networkTo ?? null, reference: false }
  const networkBps = q.fees?.networkTo ? Math.round(((Number(q.fees.networkTo) * pt) / inUsd) * 10_000) : null
  // Whatever is left after our fee and the payout network fee is the provider's spread and fee (incl. market move since the reference price).
  const providerBps = allInBps - ourBps - (networkBps ?? 0)
  return { allInBps, ourBps, networkBps, providerBps, networkTo: q.fees?.networkTo ?? null, reference: true }
}

// ---------- the order store: no payout or refund address is ever written ----------

export class SwapStore {
  constructor({ file = null, ttlMs = 14 * 86_400_000, max = 50_000, now = Date.now } = {}) {
    this.file = file
    this.ttlMs = ttlMs
    this.max = max
    this.now = now
    this.map = new Map()
    this.timer = null
    if (file) {
      try {
        for (const r of JSON.parse(readFileSync(file, 'utf8'))) if (r?.id && now() - r.createdAt < ttlMs) this.map.set(r.id, r)
      } catch {}
    }
  }

  get(id) {
    return this.map.get(id) ?? null
  }

  put(rec) {
    this.map.set(rec.id, rec)
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value)
    this.#save()
    return rec
  }

  #save() {
    if (!this.file || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      const cut = this.now() - this.ttlMs
      const rows = [...this.map.values()].filter((r) => r.createdAt >= cut)
      try {
        mkdirSync(dirname(this.file), { recursive: true })
        writeFileSync(`${this.file}.tmp`, JSON.stringify(rows))
        renameSync(`${this.file}.tmp`, this.file)
      } catch (e) {
        console.error('swap store: could not save', e.message)
      }
    }, 250)
    this.timer.unref?.()
  }
}

export class SwapAggregator {
  /**
   * providers: adapters (or { id, name, kind, available: false, reason } stubs).
   * prices: async () => ({ BTC: usd, ... }) reference prices, or null.
   */
  constructor({ providers = [], prices = null, store = new SwapStore(), timeoutMs = QUOTE_TIMEOUT_MS, createTimeoutMs = 20_000, cacheMs = REFRESH_MS, now = Date.now } = {}) {
    this.providers = providers
    this.prices = prices
    this.store = store
    this.timeoutMs = timeoutMs
    this.createTimeoutMs = createTimeoutMs
    this.cacheMs = cacheMs
    this.now = now
    this.cache = new Map()
    this.statusCache = new Map()
  }

  get(id) {
    return this.providers.find((p) => p.id === id) ?? null
  }

  /** Public list for the card: id, name, settlement kind, availability and why not. */
  list() {
    return this.providers.map((p) => ({ id: p.id, name: p.name, kind: p.kind, custody: !!p.custody, available: !!p.available, simulated: !!p.simulated, fixed: !!p.supportsFixed, reason: p.available ? null : p.reason ?? 'not configured' }))
  }

  #candidates({ from, to, mode, provider, fixed }) {
    const skipped = []
    const out = []
    for (const p of this.providers) {
      const info = { id: p.id, name: p.name }
      if (mode === 'provider' && p.id !== provider) continue
      if (mode === 'onchain' && p.kind !== 'onchain') continue
      if (!p.available) skipped.push({ ...info, code: 'unavailable', reason: p.reason ?? 'not configured' })
      else if (!p.supports(from, to)) skipped.push({ ...info, code: 'unsupported', reason: `${p.name} does not swap ${from} to ${to}` })
      else if (fixed && !p.supportsFixed) skipped.push({ ...info, code: 'no_fixed', reason: `${p.name} has no fixed rate` })
      else out.push(p)
    }
    if (mode === 'provider' && !this.get(provider)) throw err('Unknown provider.', 400, 'bad_provider')
    return { out, skipped }
  }

  async #prices() {
    if (!this.prices) return null
    try {
      return await withTimeout(Promise.resolve(this.prices()), 3_000, 'prices')
    } catch {
      return null
    }
  }

  async #one(p, req) {
    const info = { id: p.id, name: p.name }
    try {
      if (p.limits) {
        const lim = await withTimeout(p.limits(req), this.timeoutMs, `${p.name} limits`)
        const o = outside(req.amount, lim, ASSETS[req.from].decimals)
        if (o) return { skip: { ...info, ...o, reason: o.code === 'below_min' ? `minimum ${o.min} ${req.from}` : `maximum ${o.max} ${req.from}` } }
      }
      const q = await withTimeout(p.quote(req), this.timeoutMs, `${p.name} quote`)
      if (req.fixed && !q.fixed) return { skip: { ...info, code: 'no_fixed', reason: `${p.name} offered only a floating rate` } }
      return { quote: q }
    } catch (e) {
      if (e.code === 'below_min') return { skip: { ...info, code: 'below_min', min: e.min, reason: `minimum ${e.min} ${req.from}` } }
      return { skip: { ...info, code: e.code === 'timeout' ? 'timeout' : 'error', reason: String(e.message).slice(0, 160) } }
    }
  }

  /** Raw quotes from every candidate in parallel, best (most received) first. */
  async #gather(req) {
    const { out, skipped } = this.#candidates(req)
    const [results, prices] = await Promise.all([Promise.all(out.map((p) => this.#one(p, req))), this.#prices()])
    const quotes = []
    for (const r of results) if (r.quote) quotes.push(r.quote)
    else skipped.push(r.skip)
    quotes.sort(cmpAmount(req.to))
    return { quotes, skipped, prices }
  }

  /** Ranked quotes for a validated request, cached 10 s (the card refreshes every 10 s). */
  async quote(req) {
    const key = JSON.stringify([req.from, req.to, req.amount, req.mode, req.provider, req.fixed])
    const hit = this.cache.get(key)
    if (hit && this.now() - hit.at < this.cacheMs) return hit.value
    const { quotes, skipped, prices } = await this.#gather(req)
    const value = {
      from: req.from,
      to: req.to,
      amount: req.amount,
      mode: req.mode,
      fixed: req.fixed,
      at: this.now(),
      refreshMs: REFRESH_MS,
      quotes: quotes.map((q, i) => this.#present(q, req, prices, i === 0)),
      skipped,
      providers: this.list(),
    }
    this.cache.set(key, { at: this.now(), value })
    if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value)
    return value
  }

  #present(q, req, prices, best) {
    const p = this.get(q.provider)
    return {
      provider: q.provider,
      name: p?.name ?? q.provider,
      kind: p?.kind ?? 'custodial',
      custody: !!p?.custody,
      simulated: !!p?.simulated,
      best,
      amountFrom: q.amountFrom,
      amountTo: q.amountTo,
      minAmountTo: q.minAmountTo ?? null,
      fixed: !!q.fixed,
      desk: q.desk ?? null,
      kyc: q.kyc ?? null,
      confidential: !!q.confidential,
      etaMinutes: q.etaMinutes ?? null,
      expiresAt: q.expiresAt ?? null,
      fees: feeBreakdown(q, req, prices),
    }
  }

  /**
   * Creates a swap: fresh quotes in the chosen mode, then providers in rank
   * order until one opens a deposit address. Returns the public order.
   */
  async create(input) {
    const req = parseRequest(input)
    const destination = String(input.destination ?? '')
    const refund = String(input.refund ?? '')
    assertAddress(req.to, destination, 'destination')
    assertAddress(req.from, refund, 'refund')
    const scrub = (m) => String(m).split(destination).join('[payout address]').split(refund).join('[refund address]').slice(0, 160)
    // Never create on a cached price: quote again now, in the same mode.
    const q = await this.#gather(req)
    if (!q.quotes.length) {
      const min = q.skipped.find((s) => s.code === 'below_min')
      throw Object.assign(err(min ? `Below the minimum for every provider (${min.reason}).` : 'No provider can quote this swap right now.', 409, min ? 'below_min' : 'no_quote'), { skipped: q.skipped })
    }
    const attempts = []
    for (const raw of q.quotes) {
      const p = this.get(raw.provider)
      try {
        const c = await withTimeout(p.create({ ...req, ...raw, amount: req.amount, destination, refund }), this.createTimeoutMs, `${p.name} create`)
        const id = crypto.randomBytes(12).toString('base64url')
        const rec = this.store.put({
          id,
          provider: p.id,
          ref: c.ref,
          from: req.from,
          to: req.to,
          amountFrom: c.amountFrom,
          amountTo: c.amountTo,
          fixed: !!c.fixed,
          depositAddress: c.depositAddress,
          depositMemo: c.depositMemo || '',
          expiresAt: c.expiresAt ?? null,
          statusUrl: c.statusUrl ?? '',
          desk: c.desk ?? raw.desk ?? null,
          kyc: raw.kyc ?? null,
          proof: c.proof ?? null,
          createdAt: this.now(),
          status: 'waiting',
        })
        return { ...this.#order(rec), attempts }
      } catch (e) {
        attempts.push({ provider: p.id, name: p.name, error: scrub(e.message) })
      }
    }
    throw Object.assign(err('Every provider refused to open this swap. Nothing was sent; try again or change the amount.', 502, 'create_failed'), { attempts })
  }

  #order(rec) {
    const p = this.get(rec.provider)
    return {
      id: rec.id,
      provider: rec.provider,
      name: p?.name ?? rec.provider,
      kind: p?.kind ?? 'custodial',
      custody: !!p?.custody,
      simulated: !!p?.simulated,
      ref: rec.ref,
      from: rec.from,
      to: rec.to,
      amountFrom: rec.amountFrom,
      amountTo: rec.amountTo,
      fixed: rec.fixed,
      depositAddress: rec.depositAddress,
      depositMemo: rec.depositMemo,
      expiresAt: rec.expiresAt,
      statusUrl: rec.statusUrl,
      desk: rec.desk,
      kyc: rec.kyc,
      status: rec.status,
      createdAt: rec.createdAt,
    }
  }

  /** Normalised status for our swap id. Polls the provider at most every 10 s per swap. */
  async status(id) {
    if (!/^[A-Za-z0-9_-]{16}$/.test(String(id))) throw err('Unknown swap ID.', 404, 'not_found')
    const rec = this.store.get(id)
    if (!rec) throw err('Unknown swap ID. Swap IDs are kept for 14 days.', 404, 'not_found')
    const p = this.get(rec.provider)
    const hit = this.statusCache.get(id)
    let note = null
    if (!FINAL.has(rec.status) && !(hit && this.now() - hit < this.cacheMs)) {
      this.statusCache.set(id, this.now())
      if (this.statusCache.size > 5000) this.statusCache.delete(this.statusCache.keys().next().value)
      if (!p?.available) note = 'The provider is not configured on this server right now; use its status page.'
      else {
        try {
          const s = await withTimeout(p.status(rec.ref, rec), this.timeoutMs, `${p.name} status`)
          if (s.status && STATES.includes(s.status)) {
            rec.status = s.status
            rec.raw = String(s.raw ?? '').slice(0, 40)
            if (s.amountTo) rec.amountTo = s.amountTo
            if (s.payoutTxid) rec.payoutTxid = String(s.payoutTxid).slice(0, 140)
            rec.updatedAt = this.now()
            this.store.put(rec)
          } else note = 'The provider answered with a state this build does not know; use its status page.'
        } catch {
          note = 'Could not reach the provider just now; the last known state is shown.'
        }
      }
    }
    return { ...this.#order(rec), raw: rec.raw ?? '', payoutTxid: rec.payoutTxid ?? '', updatedAt: rec.updatedAt ?? rec.createdAt, note }
  }
}
