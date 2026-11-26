// Profiles and live chat (XMRPAD_SOCIAL=on), served by the one universe social
// server that Monero World also uses, so the pad's Global room IS the World's
// global chat. That server holds no money and no keys; this file is the pad's
// only link to it.
//
// The browser only ever talks to the pad. This forwards the profile and chat
// routes to the universe as world "pad" with the pad's world token, and it
// forwards exactly four request headers: authorization (the user's universe
// session), content-type, accept and last-event-id. Nothing that identifies
// the user's connection goes out: no IP, no X-Forwarded-For, no cookies, no
// user agent, no referrer. Nothing here is logged.
//
// The one header the pad adds is x-visitor, so the universe can rate-limit
// anonymous calls (sign-in, card lookups) per visitor instead of per pad: the
// first 16 bytes of HMAC-SHA256(salt, client address), base64url. The address
// is taken by the pad's own limiter rule (server/ratelimit.js clientOf). The
// salt is random, memory-only and replaced every 6 hours, so the value cannot
// be turned back into an address, and it links a visitor across neither
// rotations nor sites. A browser-sent x-visitor is never forwarded.
//
// Off (the default): socialFromEnv() is null, so these routes are the pad's
// ordinary 404, /u/@handle is a 404 and no page carries the chat widget.

import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import { RateLimiter } from './ratelimit.js'

/** Profiles, chat, and the XP total the chat panel reads for its emoji set. */
export const SOCIAL_ROUTES = /^\/api\/(u|chat)\/|^\/api\/xp\/me\/[0-9a-f]{32}$/
/** Frens and DMs come after go-live. Until then they are the ordinary 404. */
export const LATER_ROUTES = /^\/api\/(social|dm)\//
export const PASS_HEADERS = Object.freeze(['authorization', 'content-type', 'accept', 'last-event-id'])
const STREAM = /^\/api\/chat\/stream\/[^/]+$/
const HANDLE_PATH = /^\/u\/@[a-z0-9_]{3,20}$/
const CHECKIN = /^\/(?:u\/)?checkin\.html$/
// Pages that are another team's and carry their own social UI.
const NO_WIDGET = /^\/world[\w-]*\.html$/

const LIMITS = Object.freeze({
  bodyBytes: 16 * 1024, // the universe's own largest body is 12 KB
  responseBytes: 1024 * 1024,
  headerChars: 2048,
  timeoutMs: 10_000,
  streamMs: 30 * 60 * 1000, // EventSource reconnects by itself
  streams: 500,
})
export const VISITOR_ROTATE_MS = 6 * 3600 * 1000

const json = (res, status, error, extra = {}) => {
  const body = JSON.stringify({ success: false, error })
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body), ...extra })
  res.end(body)
}

/** A Telegram invite or group link for the chat footer, or '' (hidden). */
export function telegramUrl(raw) {
  const s = String(raw ?? '').trim()
  return /^https:\/\/t\.me\/[A-Za-z0-9_]{4,64}$/.test(s) ? s : ''
}

const attr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// A project room is `coin:<assetId>` (or the bare id in a room path). The
// universe server cannot know which coins exist, so it would open a room for
// any 64-hex id; the pad does know, and refuses the rest here.
const ROOM_PATH = /^\/api\/chat\/(?:room|stream|wait)\/(?:coin:|coin%3A)?([0-9a-f]{64})(?:$|[/?])/i
const ROOM_ID = /^(?:coin:)?([0-9a-f]{64})$/i

function roomOf(id) {
  const m = ROOM_ID.exec(String(id ?? ''))
  return m ? m[1].toLowerCase() : null
}

export function createSocial({ url, token, tgUrl = '', fetchImpl = globalThis.fetch, limits = {}, roomExists = null, trustProxy, now = Date.now }) {
  const base = new URL(url)
  if (!/^https?:$/.test(base.protocol)) throw new Error('the social server URL must be http or https')
  // the world token rides in a header: plain http only to this machine
  if (base.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) throw new Error('the social server URL must be https unless it is on this machine')
  if (base.username || base.password) throw new Error('the social server URL must not carry a user or password')
  if (!token) throw new Error('the social server needs a world token')
  const L = { ...LIMITS, ...limits }
  const tg = telegramUrl(tgUrl)
  let streams = 0
  // only for its address rule (socket, or the trusted proxy's x-forwarded-for hop)
  const addresses = new RateLimiter({ limits: {}, trustProxy })
  let salt = null
  let saltPeriod = -1

  /** The visitor's bucket name for the universe, or null when there is no address. */
  function visitorOf(req) {
    const address = addresses.clientOf(req)
    if (!address) return null
    const period = Math.floor(now() / VISITOR_ROTATE_MS)
    if (period !== saltPeriod) {
      salt = crypto.randomBytes(32)
      saltPeriod = period
    }
    return crypto.createHmac('sha256', salt).update(`xmrpad-visitor:${address}`).digest().subarray(0, 16).toString('base64url')
  }

  async function readBody(req) {
    const declared = Number(req.headers['content-length'] ?? 0)
    if (declared > L.bodyBytes) return null
    const chunks = []
    let size = 0
    for await (const c of req) {
      size += c.length
      if (size > L.bodyBytes) return null
      chunks.push(c)
    }
    return Buffer.concat(chunks)
  }

  async function forward(req, res, reqUrl) {
    const method = req.method ?? 'GET'
    if (method !== 'GET' && method !== 'POST') return json(res, 405, 'method not allowed', { allow: 'GET, POST' })
    const stream = method === 'GET' && STREAM.test(reqUrl.pathname)
    const headers = { 'x-world': 'pad', 'x-world-token': token, 'user-agent': 'xmrpad' }
    for (const h of PASS_HEADERS) {
      const v = req.headers[h]
      if (typeof v === 'string' && v.length <= L.headerChars) headers[h] = v
    }
    const visitor = visitorOf(req)
    if (visitor) headers['x-visitor'] = visitor
    let body
    if (method === 'POST') {
      body = await readBody(req)
      if (body === null) return json(res, 413, 'That is too long to send.')
    }
    if (roomExists) {
      let asset = null
      const pm = ROOM_PATH.exec(reqUrl.pathname)
      if (pm) asset = pm[1].toLowerCase()
      else if (method === 'POST' && body?.length) {
        try {
          asset = roomOf(JSON.parse(body.toString('utf8'))?.room)
        } catch {}
      }
      if (asset && !roomExists(asset)) return json(res, 404, 'There is no project with that id on this pad.')
    }
    if (stream && streams >= L.streams) return json(res, 503, 'Chat is busy. It will reconnect by itself.', { 'retry-after': '10' })

    const ac = new AbortController()
    const onClose = () => ac.abort()
    res.on('close', onClose)
    const timer = setTimeout(() => ac.abort(), L.timeoutMs)
    let up
    try {
      up = await fetchImpl(new URL(reqUrl.pathname + reqUrl.search, base), { method, headers, body, signal: ac.signal, redirect: 'error' })
    } catch {
      clearTimeout(timer)
      res.off('close', onClose)
      if (res.headersSent || res.destroyed) return
      return json(res, ac.signal.aborted ? 504 : 502, 'Chat is not answering right now. Trading is not affected.')
    }
    const out = { 'cache-control': 'no-store' }
    const type = up.headers.get('content-type')
    if (type) out['content-type'] = type
    const retry = up.headers.get('retry-after')
    if (retry && /^\d{1,5}$/.test(retry)) out['retry-after'] = retry

    if (stream && up.ok && /^text\/event-stream/.test(type ?? '')) {
      clearTimeout(timer)
      streams++
      const stop = setTimeout(() => ac.abort(), L.streamMs)
      let done = false
      const finish = () => {
        if (done) return
        done = true
        streams--
        clearTimeout(stop)
        res.off('close', onClose)
        res.end()
      }
      res.on('close', finish)
      out['x-accel-buffering'] = 'no'
      res.writeHead(up.status, out)
      res.flushHeaders?.()
      Readable.fromWeb(up.body).on('error', finish).on('end', finish).pipe(res, { end: false })
      return
    }

    let bytes
    try {
      const reader = up.body?.getReader()
      const parts = []
      let size = 0
      while (reader) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.length
        if (size > L.responseBytes) {
          ac.abort()
          throw new Error('too large')
        }
        parts.push(value)
      }
      bytes = Buffer.concat(parts)
    } catch {
      clearTimeout(timer)
      res.off('close', onClose)
      if (res.headersSent || res.destroyed) return
      return json(res, 502, 'Chat is not answering right now. Trading is not affected.')
    }
    clearTimeout(timer)
    res.off('close', onClose)
    out['content-length'] = bytes.length
    res.writeHead(up.status, out)
    res.end(bytes)
  }

  /**
   * Page routes. '/u/@handle' is the profile page; the shared chat panel links
   * authors to 'checkin.html?w=@handle', which goes to the same profile.
   * Returns { serve } or { redirect } or null.
   */
  function page(reqUrl) {
    if (HANDLE_PATH.test(reqUrl.pathname)) return { serve: '/u.html' }
    if (CHECKIN.test(reqUrl.pathname)) {
      const w = reqUrl.searchParams.get('w') ?? ''
      return { redirect: /^@[a-z0-9_]{3,20}$/.test(w) ? `/u/${w}` : '/' }
    }
    return null
  }

  /** The chat widget on every pad page (not the World's, which has its own chat). */
  function inject(html, pathname) {
    if (NO_WIDGET.test(pathname)) return html
    let s = String(html)
    if (!s.includes('</body>')) return html
    const meta = tg ? `<meta name="xmrpad-social-tg" content="${attr(tg)}" />` : ''
    if (meta && s.includes('</head>')) s = s.replace('</head>', `${meta}\n</head>`)
    s = s.replace('</body>', '<script type="module" src="/js/social-widget.js"></script>\n</body>')
    return Buffer.from(s)
  }

  return {
    matches: (p) => SOCIAL_ROUTES.test(p),
    forward,
    page,
    inject,
    get openStreams() {
      return streams
    },
  }
}

/** Null (off) unless XMRPAD_SOCIAL=on and the server URL and world token are set. */
export function socialFromEnv(env = process.env, { roomExists = null } = {}) {
  if (env.XMRPAD_SOCIAL !== 'on') return null
  try {
    return createSocial({ url: env.XMRPAD_SOCIAL_URL ?? '', token: env.XMRPAD_SOCIAL_TOKEN ?? '', tgUrl: env.XMRPAD_SOCIAL_TG_URL ?? '', roomExists })
  } catch (err) {
    console.error(`[xmrpad] social stays off: set XMRPAD_SOCIAL_URL and XMRPAD_SOCIAL_TOKEN (${err.message})`)
    return null
  }
}
