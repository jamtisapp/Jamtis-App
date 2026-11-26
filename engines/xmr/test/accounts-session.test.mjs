// Spec items: sessions (cookies, rotation, expiry, revoke), CSRF + Origin on
// every state-changing endpoint, JSON-only responses, key (seed) login.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { A, accountKey, boot, keyLogin, signProof } from './accounts-helpers.mjs'

const SESSION_POSTS = Object.entries(A.ROUTES)
  .filter(([k, v]) => v.session && k.startsWith('POST '))
  .map(([k]) => k.slice(5))
const ALL_POSTS = Object.keys(A.ROUTES)
  .filter((k) => k.startsWith('POST '))
  .map((k) => k.slice(5))

test('V-ACC1: key login proves the account key, creates the account once, and refuses a bad or replayed proof', async (t) => {
  const s = await boot()
  t.after(s.close)
  const c = s.client()
  const key = accountKey()
  const ch = (await c.post('/api/account/key/challenge', { purpose: 'login' })).data.challenge
  const forged = signProof(accountKey(), 'login', ch)
  const bad = await c.post('/api/account/key/login', { accountPk: key.pk, ...forged })
  assert.equal(bad.status, 401)
  // The challenge was spent by the failed attempt.
  const replay = await c.post('/api/account/key/login', { accountPk: key.pk, ...signProof(key, 'login', ch) })
  assert.equal(replay.status, 401)
  const first = await keyLogin(c, key)
  assert.equal(first.res.data.created, true)
  assert.equal(first.res.data.accountPk, key.pk)
  const again = await keyLogin(s.client(), key)
  assert.equal(again.res.data.created, false)
  // A login proof does not work as a wrap proof and vice versa.
  const ch2 = (await c.post('/api/account/key/challenge', { purpose: 'login' })).data.challenge
  const cross = await c.post('/api/account/key/login', { accountPk: key.pk, ...signProof(key, 'wrap', ch2) })
  assert.equal(cross.status, 401)
})

test('V-ACC2: cookie is HttpOnly, SameSite=Strict, Secure on https, Path=/; the token is stored only as a hash', async (t) => {
  const s = await boot()
  t.after(s.close)
  const c = s.client()
  const { res } = await keyLogin(c)
  const ck = res.setCookie
  assert.match(ck, /^__Host-xmrpad-session=[A-Za-z0-9_-]{43}; /)
  for (const attr of ['HttpOnly', 'SameSite=Strict', 'Secure', 'Path=/']) assert.ok(ck.includes(attr), attr)
  const token = c.cookie.split('=')[1]
  const rows = s.adb.prepare('SELECT * FROM account_sessions').all()
  assert.equal(rows.length, 1)
  assert.ok(!JSON.stringify(rows).includes(token), 'raw token never stored')
  assert.equal(rows[0].token_hash, crypto.createHash('sha256').update(token).digest('hex'))
  assert.ok(!res.text.includes(token), 'token not echoed in the body')
})

test('V-ACC3: session fixation: a new token at every login, and a planted token is revoked, not adopted', async (t) => {
  const s = await boot()
  t.after(s.close)
  const c = s.client()
  const key = accountKey()
  await keyLogin(c, key)
  const before = c.cookie
  await keyLogin(c, key)
  const after = c.cookie
  assert.notEqual(after, before, 'token rotated at login')
  const old = await c.get('/api/account/me', { cookie: before })
  assert.equal(old.status, 401, 'the token presented at login no longer works')
  assert.equal((await c.get('/api/account/me')).status, 200)
  // An attacker's own valid session planted into the victim's browser is
  // dropped when the victim logs in, not upgraded to the victim's account.
  const attacker = s.client()
  await keyLogin(attacker)
  const planted = attacker.cookie
  const victim = s.client()
  victim.cookie = planted
  await keyLogin(victim)
  assert.notEqual(victim.cookie, planted)
  assert.equal((await attacker.get('/api/account/me')).status, 401, 'planted session revoked')
})

test('V-ACC4: idle and absolute expiry', async (t) => {
  const s = await boot()
  t.after(s.close)
  const c = s.client()
  const key = accountKey()
  await keyLogin(c, key)
  s.c.advance(A.DEFAULTS.sessionIdleMs - 1000)
  assert.equal((await c.get('/api/account/me')).status, 200, 'activity inside the idle window')
  s.c.advance(A.DEFAULTS.sessionIdleMs + 1)
  assert.equal((await c.get('/api/account/me')).status, 401, 'idle expiry')
  await keyLogin(c, key)
  const start = s.c.t
  while (s.c.t - start < A.DEFAULTS.sessionAbsoluteMs - A.DEFAULTS.sessionIdleMs) {
    s.c.advance(A.DEFAULTS.sessionIdleMs - 60_000)
    assert.equal((await c.get('/api/account/me')).status, 200)
  }
  s.c.advance(A.DEFAULTS.sessionIdleMs - 60_000)
  assert.equal((await c.get('/api/account/me')).status, 401, 'absolute expiry despite activity')
})

test('V-ACC5: session list, revoke one, log out, log out everywhere', async (t) => {
  const s = await boot()
  t.after(s.close)
  const key = accountKey()
  const a = s.client()
  const b = s.client()
  const d = s.client()
  await keyLogin(a, key)
  await keyLogin(b, key)
  await keyLogin(d, key)
  const list = (await a.get('/api/account/sessions')).data
  assert.equal(list.length, 3)
  assert.equal(list.filter((x) => x.current).length, 1)
  for (const x of list) assert.deepEqual(Object.keys(x).sort(), ['createdAt', 'current', 'expiresAt', 'id', 'lastSeenAt', 'method'])
  const bId = (await b.get('/api/account/me')).data.session.id
  assert.equal((await a.post('/api/account/sessions/revoke', { id: bId })).data.revoked, true)
  assert.equal((await b.get('/api/account/me')).status, 401)
  assert.equal((await d.post('/api/account/logout', {})).status, 200)
  assert.equal((await d.get('/api/account/me')).status, 401)
  await keyLogin(b, key)
  const all = await a.post('/api/account/logout-all', {})
  assert.equal(all.data.revoked, 2)
  assert.equal((await a.get('/api/account/me')).status, 401)
  assert.equal((await b.get('/api/account/me')).status, 401)
  // Another account cannot revoke this one's sessions by id.
  const other = s.client()
  await keyLogin(other)
  await keyLogin(a, key)
  const aId = (await a.get('/api/account/me')).data.session.id
  assert.equal((await other.post('/api/account/sessions/revoke', { id: aId })).data.revoked, false)
  assert.equal((await a.get('/api/account/me')).status, 200)
})

test('V-ACC6: every session POST needs the CSRF header; every POST needs an allowed Origin and JSON', async (t) => {
  const s = await boot()
  t.after(s.close)
  const c = s.client()
  await keyLogin(c)
  for (const path of SESSION_POSTS) {
    const none = await c.post(path, {}, { csrf: null })
    assert.equal(none.status, 403, `${path} without CSRF header`)
    assert.match(none.json.error, /csrf/i)
    const wrong = await c.post(path, {}, { csrf: 'A'.repeat(43) })
    assert.equal(wrong.status, 403, `${path} with a wrong CSRF header`)
  }
  for (const path of ALL_POSTS) {
    for (const origin of ['https://evil.example', 'null', 'https://xmrpad.test.evil.example', 'http://xmrpad.test']) {
      const r = await c.post(path, {}, { origin })
      assert.equal(r.status, 403, `${path} from ${origin}`)
    }
    assert.equal((await c.post(path, {}, { origin: null })).status, 403, `${path} with no Origin`)
    assert.equal((await c.post(path, 'a=1', { contentType: 'application/x-www-form-urlencoded' })).status, 415, `${path} as a form post`)
    assert.equal((await c.post(path, '{}', { contentType: 'text/plain' })).status, 415, `${path} as text/plain`)
  }
  // Reads from a foreign origin are refused too (no CORS, but no data either).
  assert.equal((await c.get('/api/account/me', { origin: 'https://evil.example' })).status, 403)
  // The session still works with everything right.
  assert.equal((await c.post('/api/account/alerts/read', {})).status, 200)
})

test('V-ACC7: the account API answers JSON only: success, errors, 404s, malformed input', async (t) => {
  const s = await boot()
  t.after(s.close)
  const c = s.client()
  const responses = []
  responses.push(await c.get('/api/account/me'))
  responses.push(await c.get('/api/account/nope'))
  responses.push(await c.post('/api/account/key/login', '{not json'))
  responses.push(await c.post('/api/account/key/login', '[1,2]'))
  responses.push(await c.post('/api/account/login/params', { email: '<script>alert(1)</script>@x.org' }))
  responses.push(await c.post('/api/account/key/challenge', { purpose: '<img src=x onerror=alert(1)>' }))
  responses.push(await c.post('/api/account/key/login', 'x'.repeat(70_000)))
  await keyLogin(c)
  for (const [k] of Object.entries(A.ROUTES)) {
    const [method, path] = k.split(' ')
    responses.push(await c.request(method, path, { body: method === 'POST' ? { label: '<b>x</b>', code: '<svg/onload=1>' } : undefined }))
  }
  for (const r of responses) {
    assert.match(String(r.headers['content-type']), /^application\/json; charset=utf-8$/)
    assert.equal(r.headers['cache-control'], 'no-store')
    assert.equal(r.headers['x-content-type-options'], 'nosniff')
    assert.ok(r.json && typeof r.json.success === 'boolean', r.text.slice(0, 80))
    assert.ok(!/<script|<img|<svg|<b>/i.test(r.text), `echoed markup: ${r.text.slice(0, 120)}`)
    assert.ok(!/^\s*</.test(r.text))
  }
})
