// Shared plumbing for the swap aggregator (server/swap/*). Copied from the
// Monero engine (engines/xmr/server/swap-providers.js) so both engines keep the
// same exact-decimal rules and the same SOCKS5 (Tor) path; only the user agent
// differs. No floats touch an amount. Every provider call is server-side and
// forwards nothing from the user's request (no IP, no user agent, no cookie).

import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'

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
    headers: { accept: 'application/json', 'user-agent': 'jamtis', connection: 'close', ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}), ...headers },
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
