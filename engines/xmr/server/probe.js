// Liveness checking for directory entries.
//
// This is the part that keeps the directory honest. "Last updated 2026-02" is a
// claim by whoever wrote it; "we fetched this URL 40 minutes ago and got a 200"
// is an observation, and observations are what the UI shows.
//
// Deliberately gentle: one request per site, a short timeout, no retries, no
// crawling beyond the single URL, and a small batch per run. Onion addresses are
// recorded as unreachable-without-Tor rather than guessed at.

const UA = 'xmrpad-directory-liveness/0.1 (checks whether listed sites still respond)'

/**
 * Three outcomes, not two. A bot-blocking 403 from Cloudflare is NOT evidence
 * that a business is gone, and recording it as "down" would slander a live shop
 * on the strength of our own user agent being refused. Those are `blocked`, and
 * the UI says "could not be checked", never "dead".
 *
 * We identify honestly as a bot and accept the consequence rather than spoofing
 * a browser to get past the block.
 */
const BLOCKED_STATUSES = new Set([401, 403, 405, 406, 429, 503])

export async function probeUrl(url, { timeoutMs = 10_000 } = {}) {
  if (/\.onion(\/|$)/i.test(url)) {
    return {
      verdict: 'blocked',
      ok: false,
      httpStatus: null,
      detail: 'onion address, not reachable without Tor',
      ms: 0,
    }
  }
  const started = Date.now()
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': UA, accept: 'text/html,*/*' },
    })
    const ms = Date.now() - started
    if (res.status >= 200 && res.status < 400) {
      return { verdict: 'up', ok: true, httpStatus: res.status, detail: '', ms }
    }
    if (BLOCKED_STATUSES.has(res.status)) {
      const server = res.headers.get('server') ?? ''
      return {
        verdict: 'blocked',
        ok: false,
        httpStatus: res.status,
        detail: `refused automated requests (HTTP ${res.status}${server ? `, ${server}` : ''})`,
        ms,
      }
    }
    return { verdict: 'down', ok: false, httpStatus: res.status, detail: `HTTP ${res.status}`, ms }
  } catch (err) {
    const ms = Date.now() - started
    const code = err?.cause?.code ?? err?.name ?? ''
    // A timeout can mean slow, blocked or gone. It is not proof of gone.
    const verdict = err?.name === 'TimeoutError' || code === 'TimeoutError' ? 'blocked' : 'down'
    return {
      verdict,
      ok: false,
      httpStatus: null,
      detail: `${err.message}${code ? ` (${code})` : ''}`.slice(0, 200),
      ms,
    }
  }
}

/**
 * Probe the entries whose check is oldest.
 *
 * `concurrency` stays low on purpose. These are other people's sites and the
 * point is bookkeeping, not throughput; a handful of parallel requests keeps a
 * full sweep to minutes without ever looking like a scan to anyone receiving it.
 */
export async function probeBatch(
  directory,
  { limit = 10, maxAgeMs, timeoutMs, concurrency = 1, onResult } = {},
) {
  const due = directory.needProbing(limit, maxAgeMs)
  const out = []
  const queue = [...due]

  const worker = async () => {
    for (;;) {
      const row = queue.shift()
      if (!row) return
      const result = await probeUrl(row.website, { timeoutMs })
      directory.recordProbe({ slug: row.slug, url: row.website, ...result })
      const record = { slug: row.slug, url: row.website, ...result }
      out.push(record)
      onResult?.(record, out.length, due.length)
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, Math.min(8, concurrency)) }, worker))
  return out
}
