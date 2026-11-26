/**
 * Rate limiting for a service that promises not to watch its users.
 *
 * The tension is real and this file is where it is resolved: a limiter needs
 * to tell clients apart, and the client address is the one thing this server
 * otherwise never holds. So the address is hashed with a key that exists only
 * for the life of the process, kept only in memory, and never written to a
 * log, a response, or the database. After a restart the key is gone and
 * yesterday's buckets mean nothing, which is exactly the property wanted: the
 * limiter can count, but nobody — including the operator — can read back who
 * was counted.
 *
 * Limits are set for a Tor-shaped userbase. Many honest users share one exit
 * address, so a per-address limit is really a per-crowd limit, and meanness
 * here would punish exactly the users this pad exists for. Reads are therefore
 * generous. The tight ceilings sit only where a request spends the operator's
 * resources: every order creates a wallet subaddress and a database row, and
 * every market creation does the same plus more, so those are the routes a
 * flood actually hurts.
 *
 * Loopback is NOT exempt by default (red team H4). Behind a local tunnel or a
 * Tor hidden service every client arrives on loopback, so the old automatic
 * exemption meant the documented deployment had no rate limiting at all. The
 * operator's own tools can be exempted with XMRPAD_LOOPBACK_EXEMPT=on, and even
 * then only a bare loopback request is exempt, never one carrying a forwarded
 * client address. The health endpoint says which mode is in force.
 */

import crypto from 'node:crypto'
import { LOOPBACK_EXEMPT, RATE_LIMITS, TRUST_PROXY } from './config.js'

/** Sweep when the bucket map grows past this, dropping full-and-idle entries.
 *  Lazy sweeping instead of a timer: no interval to leak, no work when idle. */
const SWEEP_AT = 10_000

export class RateLimiter {
  constructor({ limits = RATE_LIMITS, trustProxy = TRUST_PROXY, loopbackExempt = LOOPBACK_EXEMPT } = {}) {
    this.limits = limits
    this.trustProxy = trustProxy
    this.loopbackExempt = loopbackExempt
    /** Per-boot secret. Its loss on restart is the point, not a defect. */
    this.key = crypto.randomBytes(32)
    this.buckets = new Map()
  }

  /**
   * The client address for limiting purposes.
   *
   * x-forwarded-for is honoured only behind TRUST_PROXY, and only its LAST
   * entry: that is the address our own proxy appended. Every earlier entry was
   * supplied by the client, and taking the first one (as this once did) let a
   * fresh forged value per request mint a fresh bucket per request.
   */
  clientOf(req) {
    if (this.trustProxy) {
      const fwd = this.#forwarded(req)
      if (fwd) return fwd
    }
    return req.socket?.remoteAddress ?? ''
  }

  #forwarded(req) {
    const parts = String(req.headers?.['x-forwarded-for'] ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)
    return parts.length ? parts[parts.length - 1] : ''
  }

  static isLoopback(address) {
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
  }

  /**
   * The per-boot pseudonym this limiter would key `req` on, or null for an
   * exempt operator tool. For other per-client counters (unpaid market claims,
   * red team M5) so they inherit the same privacy: never an address.
   */
  clientKey(req) {
    if (
      this.loopbackExempt &&
      RateLimiter.isLoopback(req.socket?.remoteAddress ?? '') &&
      !this.#forwarded(req)
    ) {
      return null
    }
    const address = this.clientOf(req)
    return address ? this.#pseudonym(address) : null
  }

  /** Memory-only pseudonym for an address. Never logged, never persisted. */
  #pseudonym(address) {
    return crypto.createHmac('sha256', this.key).update(address).digest('base64url')
  }

  /**
   * Take one token for `cls` on behalf of `req`.
   * Returns { ok: true } or { ok: false, retryAfterSec } — and no identifier,
   * so a caller cannot accidentally log one.
   */
  take(req, cls) {
    const limit = this.limits[cls]
    if (!limit) return { ok: true }

    const address = this.clientOf(req)
    // Only the operator's own tools: a bare loopback request, exemption opted in.
    if (
      this.loopbackExempt &&
      RateLimiter.isLoopback(req.socket?.remoteAddress ?? '') &&
      !this.#forwarded(req)
    ) {
      return { ok: true }
    }
    if (address === '') return { ok: true } // no address, nothing to key on

    const key = `${cls}:${this.#pseudonym(address)}`
    const nowMs = Date.now()
    let b = this.buckets.get(key)
    if (!b) {
      if (this.buckets.size >= SWEEP_AT) this.#sweep(nowMs)
      b = { tokens: limit.burst, at: nowMs }
      this.buckets.set(key, b)
    }

    // Continuous refill: burst tokens spend instantly, then the sustained
    // rate takes over. perMinute/60000 tokens per millisecond, capped at burst.
    const refilled = b.tokens + ((nowMs - b.at) * limit.perMinute) / 60_000
    b.tokens = refilled > limit.burst ? limit.burst : refilled
    b.at = nowMs

    if (b.tokens >= 1) {
      b.tokens -= 1
      return { ok: true }
    }
    const deficitTokens = 1 - b.tokens
    const retryAfterSec = Math.ceil((deficitTokens * 60_000) / limit.perMinute / 1_000)
    return { ok: false, retryAfterSec }
  }

  /** Drop buckets that have fully refilled: indistinguishable from absent. */
  #sweep(nowMs) {
    for (const [key, b] of this.buckets) {
      const cls = key.slice(0, key.indexOf(':'))
      const limit = this.limits[cls]
      if (!limit) {
        this.buckets.delete(key)
        continue
      }
      const refilled = b.tokens + ((nowMs - b.at) * limit.perMinute) / 60_000
      if (refilled >= limit.burst) this.buckets.delete(key)
    }
  }

  /** For /api/health: the policy, never the participants. */
  status() {
    return {
      enabled: true,
      trustProxy: this.trustProxy,
      loopbackExempt: this.loopbackExempt,
      note:
        (this.trustProxy
          ? 'Limits are keyed on the last x-forwarded-for entry (the one our proxy appended), else the socket address.'
          : 'Limits are keyed on the socket address; behind a tunnel or proxy all clients share one bucket unless XMRPAD_TRUST_PROXY is on.') +
        (this.loopbackExempt ? ' Bare loopback requests (operator tools) are exempt.' : ' Loopback is not exempt.'),
      limits: this.limits,
    }
  }
}

/**
 * Which bucket a request draws from.
 *
 * expensive — the operator's wallet does work: a subaddress is created or a
 *             market is opened. This is what a flood actually costs money.
 * write     — state changes guarded by signatures; cheap but not free.
 * read      — everything else under /api. Generous: Tor exits are crowds.
 */
export function classify(pathname, method) {
  if (pathname === '/api/referral/alias' || pathname.startsWith('/api/referral/alias/')) return 'referral-alias'
  if (
    method === 'POST' &&
    (pathname === '/api/order' ||
      pathname === '/api/market' ||
      pathname === '/api/media' ||
      pathname === '/api/lp/add' ||
      pathname === '/api/pair/create' ||
      pathname === '/api/pair/route' ||
      pathname === '/api/collection/create' ||
      pathname === '/api/character/mint' ||
      pathname === '/api/character/buy')
  ) {
    return 'expensive'
  }
  if (method === 'POST') return 'write'
  return 'read'
}
