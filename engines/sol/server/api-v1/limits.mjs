/* Rate limits for the public API. Fixed windows, in memory, per subject and class.
 * The subject is the API key when one is sent, otherwise the client IP.
 *
 * In memory means limits reset on restart and are per process. That is fine for
 * one Railway instance; a second instance would need a shared store, and the
 * limiter interface (check -> headers or throw) stays the same. */
import { ApiError } from './errors.mjs';

/** Requests per window. anon = no key, keyed = valid API key. */
export const LIMITS = {
  read: { windowSeconds: 60, anon: 60, keyed: 600 },
  quote: { windowSeconds: 60, anon: 30, keyed: 300 },
  build: { windowSeconds: 60, anon: 10, keyed: 120 },
  /** Launch builds: each one is a new coin, so far tighter (Sapling: plant 3/30 per hour). */
  launch: { windowSeconds: 3600, anon: 3, keyed: 30 },
  keys: { windowSeconds: 3600, anon: 5, keyed: 20 },
};

/**
 * Client IP. Behind a proxy (Railway) every socket address is the proxy, so set
 * TRUST_PROXY=1 there: the right-most X-Forwarded-For entry is the one the proxy
 * appended and the only one the client cannot forge. Never trust it otherwise.
 */
export function clientIp(req, trustProxy = process.env.TRUST_PROXY === '1') {
  if (trustProxy) {
    const xff = String(req.headers['x-forwarded-for'] || '');
    const last = xff.split(',').map((s) => s.trim()).filter(Boolean).pop();
    if (last && last.length <= 64) return last;
  }
  return req.socket?.remoteAddress || 'unknown';
}

export function createLimiter({ now = () => Date.now(), limits = LIMITS, maxEntries = 20000 } = {}) {
  const windows = new Map();
  function purge(t) {
    for (const [k, w] of windows) if (w.resetAt <= t) windows.delete(k);
  }
  /**
   * Count one request. Returns the X-RateLimit-* headers, or throws rate_limited.
   * @param {{kind: keyof LIMITS, ip: string, keyId?: string|null}} who
   */
  function check({ kind, ip, keyId = null }) {
    const rule = limits[kind];
    if (!rule) throw new Error(`Unknown limit class: ${kind}`);
    const max = keyId ? rule.keyed : rule.anon;
    const subject = keyId ? `key:${keyId}` : `ip:${ip}`;
    const id = `${kind}|${subject}`;
    const t = now();
    let w = windows.get(id);
    if (!w || w.resetAt <= t) {
      if (windows.size >= maxEntries) purge(t);
      w = { n: 0, resetAt: t + rule.windowSeconds * 1000 };
      windows.set(id, w);
    }
    w.n += 1;
    const resetSeconds = Math.max(1, Math.ceil((w.resetAt - t) / 1000));
    const headers = {
      'x-ratelimit-limit': String(max),
      'x-ratelimit-remaining': String(Math.max(0, max - w.n)),
      'x-ratelimit-reset': String(resetSeconds),
    };
    if (w.n > max) {
      throw new ApiError('rate_limited', `Rate limit reached for ${kind} requests. Retry in ${resetSeconds} s.`, { retryAfter: resetSeconds, headers });
    }
    return headers;
  }
  return { check, size: () => windows.size };
}
