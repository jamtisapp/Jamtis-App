// Profiles + chat proxy (XMRPAD_SOCIAL, server/social.js), against a stub
// universe server running in this process. Pins: off means no routes and no
// widget; on, exactly four request headers go out (plus the pad's world
// identity), nothing that identifies the user's connection, nothing from the
// universe's response but the type; SSE streams through; errors are plain;
// frens/DMs stay closed until they ship.

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const keyDir = mkdtempSync(join(tmpdir(), 'xmrpad-social-'))
process.env.XMRPAD_OPERATOR_KEY = join(keyDir, 'operator.key')
test.after(() => rmSync(keyDir, { recursive: true, force: true }))

const { openDb } = await import('../server/db.js')
const { Book } = await import('../server/book.js')
const { SimWallet } = await import('../server/wallet.js')
const { createServer } = await import('../server/index.js')
const { createSocial, socialFromEnv, telegramUrl, PASS_HEADERS } = await import('../server/social.js')

const TOKEN = 'pad-world-token-for-tests-0123456789'

/** A stand-in universe: records every request it gets and answers per path. */
async function stubUniverse(handlers = {}) {
  const seen = []
  const streams = new Set()
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const rec = { method: req.method, url: req.url, headers: { ...req.headers }, body: Buffer.concat(chunks).toString() }
    seen.push(rec)
    const url = new URL(req.url, 'http://u')
    const fn = handlers[url.pathname]
    if (fn) return fn(req, res, rec)
    if (url.pathname.startsWith('/api/chat/stream/')) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', 'set-cookie': 'u=1' })
      res.write('retry: 5000\nevent: ready\ndata: {}\n\n')
      streams.add(res)
      res.on('close', () => streams.delete(res))
      return
    }
    res.writeHead(200, {
      'content-type': 'application/json',
      'set-cookie': 'universe=secret',
      'x-powered-by': 'universe',
      'access-control-allow-origin': '*',
      'x-universe-internal': 'yes',
    })
    res.end(JSON.stringify({ ok: true, path: url.pathname, q: url.search }))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return {
    seen,
    streams,
    port,
    url: `http://127.0.0.1:${port}/`,
    update: () => {
      for (const s of streams) s.write('event: update\ndata: {"room":"global"}\n\n')
    },
    close: () => new Promise((r) => { for (const s of streams) s.destroy(); server.closeAllConnections?.(); server.close(r) }),
  }
}

async function boot(social) {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const server = createServer({ db, wallet, book, social })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return { port, base: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r) }) }
}

/** A raw request so every header goes out exactly as written. */
function raw(port, path, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => {
      const lines = [`${method} ${path} HTTP/1.1`, 'Host: pad.example', 'Connection: close']
      for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`)
      if (body) lines.push(`Content-Length: ${Buffer.byteLength(body)}`)
      s.write(`${lines.join('\r\n')}\r\n\r\n${body}`)
    })
    let buf = ''
    s.setTimeout(5000, () => s.destroy())
    s.on('data', (d) => (buf += d.toString('latin1')))
    s.on('close', () => {
      const [head, ...rest] = buf.split('\r\n\r\n')
      resolve({ status: Number(head.split(' ')[1]), head: head.toLowerCase(), body: rest.join('\r\n\r\n') })
    })
    s.on('error', (e) => resolve({ status: 0, head: '', body: String(e) }))
  })
}

const IDENTIFYING = {
  cookie: 'session=abc; xmrpad.acct=1',
  'x-forwarded-for': '203.0.113.7',
  'x-real-ip': '203.0.113.7',
  forwarded: 'for=203.0.113.7',
  via: '1.1 proxy',
  'true-client-ip': '203.0.113.7',
  'cf-connecting-ip': '203.0.113.7',
  'user-agent': 'Mozilla/5.0 (Fingerprint) Gecko/20100101',
  referer: 'https://pad.example/token.html?asset=abc',
  origin: 'https://pad.example',
  'accept-language': 'de-CH',
  'x-world': 'monero',
  'x-world-token': 'forged',
  'x-visitor': 'AAAAAAAAAAAAAAAAAAAAAA',
}
const VISITOR = /^[A-Za-z0-9_-]{21}[AQgw]$/

// ---------------------------------------------------------------- flag off

test('flag off: socialFromEnv is null unless exactly on with a URL and token; bad URLs fail closed', () => {
  const orig = console.error
  console.error = () => {}
  try {
    assert.equal(socialFromEnv({}), null)
    assert.equal(socialFromEnv({ XMRPAD_SOCIAL: 'true', XMRPAD_SOCIAL_URL: 'http://127.0.0.1:1', XMRPAD_SOCIAL_TOKEN: 't' }), null)
    assert.equal(socialFromEnv({ XMRPAD_SOCIAL: 'on' }), null, 'no URL')
    assert.equal(socialFromEnv({ XMRPAD_SOCIAL: 'on', XMRPAD_SOCIAL_URL: 'http://127.0.0.1:1' }), null, 'no token')
    assert.equal(socialFromEnv({ XMRPAD_SOCIAL: 'on', XMRPAD_SOCIAL_URL: 'http://universe.example', XMRPAD_SOCIAL_TOKEN: 't' }), null, 'plain http off this machine')
    assert.equal(socialFromEnv({ XMRPAD_SOCIAL: 'on', XMRPAD_SOCIAL_URL: 'https://u:p@universe.example', XMRPAD_SOCIAL_TOKEN: 't' }), null, 'credentials in URL')
    assert.equal(socialFromEnv({ XMRPAD_SOCIAL: 'on', XMRPAD_SOCIAL_URL: 'file:///etc/passwd', XMRPAD_SOCIAL_TOKEN: 't' }), null)
    assert.ok(socialFromEnv({ XMRPAD_SOCIAL: 'on', XMRPAD_SOCIAL_URL: 'https://universe.example', XMRPAD_SOCIAL_TOKEN: 't' }))
    assert.ok(socialFromEnv({ XMRPAD_SOCIAL: 'on', XMRPAD_SOCIAL_URL: 'http://127.0.0.1:5390', XMRPAD_SOCIAL_TOKEN: 't' }))
  } finally {
    console.error = orig
  }
})

test('flag off: every social path is the plain 404, no page carries the widget, /u/@handle does not exist', async (t) => {
  const u = await stubUniverse()
  t.after(u.close)
  const s = await boot(null)
  t.after(s.close)
  for (const [method, path] of [
    ['GET', '/api/u/challenge'],
    ['POST', '/api/u/signin'],
    ['GET', '/api/u/card/@alice'],
    ['GET', '/api/u/handles?q=al'],
    ['GET', '/api/chat/room/global'],
    ['GET', '/api/chat/stream/global'],
    ['POST', '/api/chat/post'],
    ['GET', `/api/xp/me/${'a'.repeat(32)}`],
    ['GET', '/api/social/frens'],
    ['GET', '/api/dm/threads'],
  ]) {
    const r = await raw(s.port, path, { method, body: method === 'POST' ? '{}' : '', headers: method === 'POST' ? { 'content-type': 'application/json' } : {} })
    assert.equal(r.status, 404, `${method} ${path}`)
    assert.equal(JSON.parse(r.body).error, `no route for ${method} ${path.split('?')[0]}`, `${method} ${path}`)
  }
  for (const path of ['/u/@alice', '/u.html', '/web/u.html', '/U.HTML']) assert.equal((await raw(s.port, path)).status, 404, path)
  assert.equal((await raw(s.port, '/checkin.html?w=@alice')).status, 404)
  for (const page of ['/', '/index.html', '/token.html', '/wallet.html']) {
    const r = await raw(s.port, page)
    assert.equal(r.status, 200, page)
    assert.ok(!r.body.includes('social-widget'), `${page} carries the widget with the flag off`)
    assert.ok(!r.body.includes('xmrpad-social-tg'), page)
  }
  assert.equal(u.seen.length, 0, 'nothing reached the universe')
})

// ---------------------------------------------------------------- headers

test('only authorization, content-type, accept and last-event-id are forwarded; the world identity is the pad', async (t) => {
  const u = await stubUniverse()
  t.after(u.close)
  const s = await boot(createSocial({ url: u.url, token: TOKEN }))
  t.after(s.close)
  assert.deepEqual(PASS_HEADERS, ['authorization', 'content-type', 'accept', 'last-event-id'])

  const r = await raw(s.port, '/api/u/handles?q=al', {
    headers: { ...IDENTIFYING, authorization: 'Bearer tok.mac', accept: 'application/json', 'last-event-id': '7', 'content-type': 'text/plain' },
  })
  assert.equal(r.status, 200)
  assert.deepEqual(JSON.parse(r.body), { ok: true, path: '/api/u/handles', q: '?q=al' })
  const got = u.seen.at(-1).headers
  assert.equal(got['x-world'], 'pad')
  assert.equal(got['x-world-token'], TOKEN)
  assert.equal(got.authorization, 'Bearer tok.mac')
  assert.equal(got.accept, 'application/json')
  assert.equal(got['last-event-id'], '7')
  assert.equal(got['content-type'], 'text/plain')
  assert.equal(got['user-agent'], 'xmrpad', 'the browser user agent is not forwarded')
  for (const h of ['cookie', 'x-forwarded-for', 'x-real-ip', 'forwarded', 'via', 'true-client-ip', 'cf-connecting-ip', 'referer', 'origin']) {
    assert.equal(got[h], undefined, `${h} was forwarded`)
  }
  assert.notEqual(got['accept-language'], 'de-CH')
  // the one header the pad adds: its own per-visitor bucket name, never the browser's
  assert.match(got['x-visitor'], VISITOR)
  assert.notEqual(got['x-visitor'], IDENTIFYING['x-visitor'], 'a browser-sent x-visitor was forwarded')
  // Only the allow-list, the pad's identity and what the HTTP client itself adds.
  const allowed = new Set([...PASS_HEADERS, 'x-world', 'x-world-token', 'x-visitor', 'user-agent', 'host', 'connection', 'content-length', 'accept-encoding', 'accept-language', 'sec-fetch-mode', 'transfer-encoding'])
  for (const h of Object.keys(got)) assert.ok(allowed.has(h), `unexpected header ${h}`)
  // No value anywhere carries the client's address, cookie or page.
  const values = JSON.stringify(Object.entries(got).filter(([k]) => k !== 'host'))
  for (const leak of ['203.0.113.7', '127.0.0.1', 'session=abc', 'pad.example', 'Fingerprint']) assert.ok(!values.includes(leak), `forwarded ${leak}`)
})

test('x-visitor: an opaque per-visitor bucket, stable within a 6 h rotation, new after it, different per address, never the address', async (t) => {
  const u = await stubUniverse()
  t.after(u.close)
  let clock = Date.UTC(2026, 9, 19, 0, 0, 1)
  const s = await boot(createSocial({ url: u.url, token: TOKEN, trustProxy: true, now: () => clock }))
  t.after(s.close)
  const A = '198.51.100.23'
  const B = '2001:db8::7'
  const v = async (xff) => {
    const r = await raw(s.port, '/api/u/challenge', { headers: xff ? { 'x-forwarded-for': xff } : {} })
    assert.equal(r.status, 200)
    return u.seen.at(-1).headers['x-visitor']
  }
  const a1 = await v(A)
  assert.match(a1, VISITOR)
  assert.equal(await v(A), a1, 'stable within a rotation')
  const b1 = await v(B)
  assert.notEqual(b1, a1, 'differs per address')
  // the same hop rule as the pad's own limiter: only the entry our proxy appended counts
  assert.equal(await v(`203.0.113.99, ${A}`), a1)
  assert.notEqual(await v(`${A}, 203.0.113.99`), a1)
  clock += 6 * 3600 * 1000 - 2000
  assert.equal(await v(A), a1, 'still the same rotation')
  clock += 2000
  const a2 = await v(A)
  assert.match(a2, VISITOR)
  assert.notEqual(a2, a1, 'a new rotation, a new value')
  assert.equal(await v(A), a2)
  assert.notEqual(await v(B), b1)
  // never the address, in any spelling
  for (const [addr, val] of [[A, a1], [A, a2], [B, b1]]) {
    const bytes = Buffer.from(val, 'base64url')
    assert.equal(bytes.length, 16)
    for (const form of [addr, Buffer.from(addr).toString('base64url'), Buffer.from(addr).toString('hex'), addr.replace(/[.:]/g, '')]) {
      assert.ok(!val.includes(form) && !bytes.toString('latin1').includes(addr), `${val} carries ${addr}`)
    }
  }
  for (const rec of u.seen) {
    const values = JSON.stringify(Object.entries(rec.headers).filter(([k]) => k !== 'host'))
    for (const addr of [A, B, '203.0.113.99', '127.0.0.1']) assert.ok(!values.includes(addr), `forwarded ${addr}`)
  }
})

test('x-visitor: without a trusted proxy, x-forwarded-for is ignored and the socket address is the visitor', async (t) => {
  const u = await stubUniverse()
  t.after(u.close)
  const s = await boot(createSocial({ url: u.url, token: TOKEN, trustProxy: false }))
  t.after(s.close)
  const seen = new Set()
  for (const xff of ['', '198.51.100.1', '198.51.100.2', '10.0.0.1, 10.0.0.2']) {
    await raw(s.port, '/api/u/card/@alice', { headers: xff ? { 'x-forwarded-for': xff } : {} })
    seen.add(u.seen.at(-1).headers['x-visitor'])
  }
  assert.equal(seen.size, 1, 'a forged x-forwarded-for minted a new bucket')
  assert.match([...seen][0], VISITOR)
})

test('sign-out routes reach the universe with the session, and the pad sign-out revokes before it forgets', async (t) => {
  const u = await stubUniverse()
  t.after(u.close)
  const s = await boot(createSocial({ url: u.url, token: TOKEN }))
  t.after(s.close)
  for (const path of ['/api/u/signout', '/api/u/signout-all']) {
    const r = await raw(s.port, path, { method: 'POST', headers: { authorization: 'Bearer tok.mac', accept: 'application/json' } })
    assert.equal(r.status, 200, path)
    const got = u.seen.at(-1)
    assert.equal(got.url, path)
    assert.equal(got.method, 'POST')
    assert.equal(got.headers.authorization, 'Bearer tok.mac')
    assert.match(got.headers['x-visitor'], VISITOR)
  }
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../web/js/social-signin.js', import.meta.url), 'utf8')
  const body = /export function signOut\(\) \{([\s\S]*?)\n\}/.exec(src)?.[1] ?? ''
  const call = body.indexOf("fetch('/api/u/signout'")
  assert.ok(call >= 0, 'signOut() calls /api/u/signout')
  assert.ok(call < body.indexOf('forget()'), 'the token is revoked before it is dropped')
  assert.match(body, /authorization: `Bearer \$\{token\}`/)
})

test('the universe response is cut down to its type: no cookies, CORS, banners or internal headers reach the browser', async (t) => {
  const u = await stubUniverse()
  t.after(u.close)
  const s = await boot(createSocial({ url: u.url, token: TOKEN }))
  t.after(s.close)
  const r = await raw(s.port, '/api/u/card/@alice')
  assert.equal(r.status, 200)
  assert.match(r.head, /content-type: application\/json/)
  assert.match(r.head, /cache-control: no-store/)
  assert.match(r.head, /x-content-type-options: nosniff/)
  for (const h of ['set-cookie', 'x-powered-by', 'access-control-allow-origin', 'x-universe-internal', 'server']) {
    assert.ok(!new RegExp(`^${h}:`, 'm').test(r.head), `${h} reached the browser`)
  }
})

test('POST bodies pass through; oversize bodies stop at the pad (413) and never reach the universe', async (t) => {
  const u = await stubUniverse()
  t.after(u.close)
  const s = await boot(createSocial({ url: u.url, token: TOKEN }))
  t.after(s.close)
  const body = JSON.stringify({ room: 'global', text: 'hello <b>there</b>' })
  const r = await raw(s.port, '/api/chat/post', { method: 'POST', body, headers: { 'content-type': 'application/json', authorization: 'Bearer x' } })
  assert.equal(r.status, 200)
  assert.equal(u.seen.at(-1).body, body)
  assert.equal(u.seen.at(-1).method, 'POST')
  const before = u.seen.length
  const big = JSON.stringify({ room: 'global', text: 'x'.repeat(20_000) })
  const r2 = await raw(s.port, '/api/chat/post', { method: 'POST', body: big, headers: { 'content-type': 'application/json' } })
  assert.equal(r2.status, 413)
  assert.equal(JSON.parse(r2.body).success, false)
  assert.equal(u.seen.length, before)
})

test('project rooms exist only for coins this book has: unknown ids stop at the pad (404) and never reach the universe', async (t) => {
  const u = await stubUniverse()
  t.after(u.close)
  const known = 'a'.repeat(64)
  const unknown = 'b'.repeat(64)
  const s = await boot(createSocial({ url: u.url, token: TOKEN, roomExists: (id) => id === known }))
  t.after(s.close)
  const before = u.seen.length
  for (const path of [`/api/chat/room/${unknown}`, `/api/chat/room/coin:${unknown}`, `/api/chat/wait/coin:${unknown}?after=0`]) {
    const r = await raw(s.port, path)
    assert.equal(r.status, 404, path)
  }
  for (const room of [`coin:${unknown}`, unknown]) {
    const r = await raw(s.port, '/api/chat/post', { method: 'POST', body: JSON.stringify({ room, text: 'hi' }), headers: { 'content-type': 'application/json' } })
    assert.equal(r.status, 404, room)
  }
  assert.equal(u.seen.length, before, 'nothing reached the universe')
  assert.equal((await raw(s.port, `/api/chat/room/${known}`)).status, 200)
  assert.equal((await raw(s.port, '/api/chat/post', { method: 'POST', body: JSON.stringify({ room: `coin:${known}`, text: 'hi' }), headers: { 'content-type': 'application/json' } })).status, 200)
  assert.equal((await raw(s.port, '/api/chat/room/global')).status, 200)
})

test('only GET and POST; frens and DMs stay closed until they ship', async (t) => {
  const u = await stubUniverse()
  t.after(u.close)
  const s = await boot(createSocial({ url: u.url, token: TOKEN }))
  t.after(s.close)
  assert.equal((await raw(s.port, '/api/chat/post', { method: 'PUT', body: '{}' })).status, 405)
  assert.equal((await raw(s.port, '/api/u/card', { method: 'DELETE' })).status, 405)
  for (const path of ['/api/social/frens', '/api/dm/threads', '/api/home/x', '/api/mod/audit', '/api/world/say', `/api/xp/me/${'a'.repeat(31)}`]) {
    assert.equal((await raw(s.port, path)).status, 404, path)
  }
  assert.equal(u.seen.length, 0)
})

// ---------------------------------------------------------------- SSE

test('SSE: events stream through as they happen, and a closed tab closes the upstream stream', async (t) => {
  const u = await stubUniverse()
  t.after(u.close)
  const social = createSocial({ url: u.url, token: TOKEN })
  const s = await boot(social)
  t.after(s.close)

  const ac = new AbortController()
  const res = await fetch(`${s.base}/api/chat/stream/global`, { headers: { accept: 'text/event-stream', 'last-event-id': '3' }, signal: ac.signal })
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /^text\/event-stream/)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(res.headers.get('x-accel-buffering'), 'no')
  assert.equal(res.headers.get('set-cookie'), null)
  const reader = res.body.getReader()
  const dec = new TextDecoder()
  let text = ''
  const until = async (re) => {
    const end = Date.now() + 3000
    while (!re.test(text)) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${re}: ${text}`)
      const { value, done } = await reader.read()
      if (done) break
      text += dec.decode(value)
    }
  }
  await until(/event: ready/)
  assert.equal(social.openStreams, 1)
  assert.equal(u.seen.at(-1).headers['last-event-id'], '3')
  u.update()
  await until(/event: update/)
  assert.match(text, /data: \{"room":"global"\}/)

  ac.abort()
  const end = Date.now() + 3000
  while ((u.streams.size || social.openStreams) && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
  assert.equal(u.streams.size, 0, 'the universe stream was not closed')
  assert.equal(social.openStreams, 0)
})

test('SSE: a cap on open streams answers 503, and the streams that are open still work', async (t) => {
  const u = await stubUniverse()
  t.after(u.close)
  const social = createSocial({ url: u.url, token: TOKEN, limits: { streams: 1 } })
  const s = await boot(social)
  t.after(s.close)
  const ac = new AbortController()
  t.after(() => ac.abort())
  const first = await fetch(`${s.base}/api/chat/stream/global`, { signal: ac.signal })
  assert.equal(first.status, 200)
  const second = await raw(s.port, '/api/chat/stream/global')
  assert.equal(second.status, 503)
  assert.match(second.head, /retry-after: 10/)
})

// ---------------------------------------------------------------- errors

test('errors: down is a plain 502, slow is a 504, redirects are not followed, universe refusals pass through', async (t) => {
  const u = await stubUniverse({
    '/api/u/slow': () => {},
    '/api/u/redirect': (_req, res) => {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' })
      res.end()
    },
    '/api/chat/post': (_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3' })
      res.end(JSON.stringify({ error: 'Slow down a little.', retryMs: 3000 }))
    },
    '/api/chat/hold': (_req, res) => {
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Held for a moderator.', held: true }))
    },
    '/api/u/huge': (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('x'.repeat(2 * 1024 * 1024))
    },
  })
  t.after(u.close)
  const s = await boot(createSocial({ url: u.url, token: TOKEN, limits: { timeoutMs: 300 } }))
  t.after(s.close)

  const slow = await raw(s.port, '/api/u/slow')
  assert.equal(slow.status, 504)
  assert.match(JSON.parse(slow.body).error, /not answering/)

  const redirect = await raw(s.port, '/api/u/redirect')
  assert.equal(redirect.status, 502)
  assert.ok(!redirect.head.includes('169.254'))

  const limited = await raw(s.port, '/api/chat/post', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
  assert.equal(limited.status, 429)
  assert.deepEqual(JSON.parse(limited.body), { error: 'Slow down a little.', retryMs: 3000 })
  assert.match(limited.head, /retry-after: 3/)

  const held = await raw(s.port, '/api/chat/hold', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })
  assert.equal(held.status, 202)

  const huge = await raw(s.port, '/api/u/huge')
  assert.equal(huge.status, 502)

  await u.close()
  const down = await raw(s.port, '/api/u/challenge')
  assert.equal(down.status, 502)
  const err = JSON.parse(down.body)
  assert.equal(err.success, false)
  assert.equal(err.error, 'Chat is not answering right now. Trading is not affected.')
  assert.ok(!/127\.0\.0\.1|ECONNREFUSED|fetch failed|\n\s+at /.test(down.body), 'the error names an address or a stack')
})

// ---------------------------------------------------------------- pages

test('flag on: /u/@handle is the profile page, chat author links redirect there, every pad page but the World gets the widget', async (t) => {
  const u = await stubUniverse()
  t.after(u.close)
  const s = await boot(createSocial({ url: u.url, token: TOKEN, tgUrl: 'https://t.me/xmrpad_chat' }))
  t.after(s.close)

  const page = await raw(s.port, '/u/@alice_1')
  assert.equal(page.status, 200)
  assert.match(page.head, /content-type: text\/html/)
  assert.ok(page.body.includes('/js/profile.js'))
  assert.ok(page.body.includes('/js/social-widget.js'))
  for (const bad of ['/u/@a', '/u/@Alice', '/u/@alice/x', '/u/alice', '/u/@' + 'a'.repeat(21), '/u/@al%69ce']) {
    assert.equal((await raw(s.port, bad)).status, 404, bad)
  }
  const r = await raw(s.port, '/checkin.html?w=@alice_1')
  assert.equal(r.status, 302)
  assert.match(r.head, /location: \/u\/@alice_1\r?\n?/)
  assert.match((await raw(s.port, '/u/checkin.html?w=@bob_2')).head, /location: \/u\/@bob_2/)
  for (const w of ['https://evil.example', '//evil.example', '@a', '@x/../y', '']) {
    const x = await raw(s.port, `/checkin.html?w=${encodeURIComponent(w)}`)
    assert.equal(x.status, 302)
    assert.match(x.head, /location: \/\r\n|location: \/$/m, w)
  }
  for (const p of ['/', '/index.html', '/token.html', '/terminal.html', '/wallet.html', '/markets.html', '/u.html']) {
    const x = await raw(s.port, p)
    assert.equal(x.status, 200, p)
    assert.equal((x.body.match(/<script type="module" src="\/js\/social-widget\.js"><\/script>/g) || []).length, 1, `${p} widget tag`)
    assert.ok(x.body.includes('<meta name="xmrpad-social-tg" content="https://t.me/xmrpad_chat" />'), `${p} tg meta`)
  }
  assert.equal(u.seen.length, 0, 'serving pages calls nothing on the universe')
})

test('the Telegram footer link is only ever a t.me link, else hidden', async (t) => {
  for (const bad of ['', 'javascript:alert(1)', 'http://t.me/x_chat', 'https://t.me.evil.example/abcde', 'https://evil.example/t.me/abcde', 'https://t.me/abc"><script>', 'https://t.me/+invite']) {
    assert.equal(telegramUrl(bad), '', bad)
  }
  assert.equal(telegramUrl(' https://t.me/xmrpad_chat '), 'https://t.me/xmrpad_chat')
  const u = await stubUniverse()
  t.after(u.close)
  const s = await boot(createSocial({ url: u.url, token: TOKEN, tgUrl: 'javascript:alert(1)' }))
  t.after(s.close)
  const x = await raw(s.port, '/index.html')
  assert.ok(x.body.includes('social-widget'))
  assert.ok(!x.body.includes('xmrpad-social-tg'))
})
