// Sign-in name + password: no email, second factor only when the account
// has an authenticator app, same throttles and anti-enumeration as email.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { A, KDF, enableTotp, fakeWrapped, keyLogin, totpNow, verifierOf, wrapProof } from './accounts-helpers.mjs'
import { boot as bootBase } from './accounts-helpers.mjs'

const boot = (o = {}) => bootBase({ mailer: A.makeMailer({ mode: 'off' }), ...o })

async function setName(client, key, handle, password, extra = {}) {
  return client.post('/api/account/handle/setup', {
    handle,
    salt: crypto.randomBytes(16).toString('base64url'),
    kdf: KDF,
    verifier: verifierOf(password),
    wrappedKey: fakeWrapped(),
    keyProof: await wrapProof(client, key),
    ...extra,
  })
}

async function nameAccount(s, handle = `user${crypto.randomBytes(3).toString('hex')}`, password = 'correct horse battery') {
  const client = s.client()
  const { key } = await keyLogin(client)
  const r = await setName(client, key, handle, password)
  if (r.status !== 200) throw new Error(`handle setup failed: ${r.text}`)
  return { client, key, handle, password }
}

const login = (client, handle, password, extra = {}) => client.post('/api/account/login/password', { handle, verifier: verifierOf(password), ...extra })

test('sign-in name: create, then sign in on a new device with name + password only (email off, no TOTP)', async (t) => {
  const s = await boot()
  t.after(s.close)
  assert.equal(s.accounts.status().mailEnabled, false)
  const c = s.client()
  const { key } = await keyLogin(c)
  const salt = crypto.randomBytes(16).toString('base64url')
  const wrappedKey = fakeWrapped()
  const set = await c.post('/api/account/handle/setup', { handle: 'Moon.Walker_7', salt, kdf: KDF, verifier: verifierOf('pw-long-enough'), wrappedKey, keyProof: await wrapProof(c, key) })
  assert.equal(set.status, 200, set.text)
  assert.deepEqual(set.data, { set: true })
  const me = (await c.get('/api/account/me')).data
  assert.equal(me.hasHandle, true)
  assert.equal(me.handle, 'moon.walker_7', 'its own session may see the name')
  assert.equal(me.password, true)

  const other = s.client()
  const params = (await other.post('/api/account/login/params', { handle: 'MOON.walker_7' })).data
  assert.equal(params.salt, salt)
  assert.deepEqual(params.kdf, KDF)
  const r = await login(other, '  moon.WALKER_7 ', 'pw-long-enough')
  assert.equal(r.status, 200, r.text)
  assert.equal(r.data.accountPk, key.pk)
  assert.equal(r.data.wrappedKey, wrappedKey)
  assert.ok(r.data.csrf && r.data.session?.id)
  assert.equal((await other.get('/api/account/me')).data.session.method, 'name+password')
})

test('sign-in name: wrong password and unknown name answer identically; unknown names get a stable fake salt of the same shape', async (t) => {
  const s = await boot()
  t.after(s.close)
  const acct = await nameAccount(s, 'realuser', 'the real password')
  const c = s.client()
  const wrong = await login(c, 'realuser', 'nope')
  const ghost = await login(c, 'ghostuser', 'nope')
  assert.equal(wrong.status, 401)
  assert.equal(ghost.status, 401)
  assert.deepEqual(wrong.json, ghost.json)
  assert.equal(wrong.json.error, A.GENERIC.nameLogin)
  const p1 = (await c.post('/api/account/login/params', { handle: 'ghostuser' })).data
  const p2 = (await c.post('/api/account/login/params', { handle: 'GhostUser' })).data
  const pe = (await c.post('/api/account/login/params', { handle: 'realuser' })).data
  assert.deepEqual(p1, p2)
  assert.deepEqual(Object.keys(p1).sort(), Object.keys(pe).sort())
  assert.equal(Buffer.from(p1.salt, 'base64url').length, Buffer.from(pe.salt, 'base64url').length)
  assert.deepEqual(p1.kdf, pe.kdf)
  void acct
})

test('sign-in name: uniqueness ignores case; reserved and malformed names are refused', async (t) => {
  const s = await boot()
  t.after(s.close)
  await nameAccount(s, 'alice.b')
  const c = s.client()
  const { key } = await keyLogin(c)
  const taken = await setName(c, key, 'ALICE.B', 'another password')
  assert.equal(taken.status, 409)
  assert.equal(taken.json.error, 'That sign-in name is taken')
  for (const name of ['admin', 'Support', 'MOONERO', 'xmrpad', 'root', 'operator', 'help', 'mod', 'staff']) {
    const r = await setName(c, key, name, 'whatever pw')
    assert.equal(r.status, 400, `${name} must be reserved`)
  }
  for (const name of ['ab', 'a'.repeat(25), '_alice', '.alice', '-alice', 'al ice', 'alïce', 'al@ice', '']) {
    const r = await setName(c, key, name, 'whatever pw')
    assert.equal(r.status, 400, `${JSON.stringify(name)} must be refused`)
  }
  const ok = await setName(c, key, 'alice-b', 'whatever pw')
  assert.equal(ok.status, 200, ok.text)
  const row = s.adb.prepare('SELECT login_name_hmac FROM accounts WHERE account_pk = ?').get(key.pk)
  assert.match(row.login_name_hmac, /^[0-9a-f]{64}$/)
})

test('sign-in name: an account with an authenticator app needs the code', async (t) => {
  const s = await boot()
  t.after(s.close)
  const acct = await nameAccount(s, 'withcode', 'pw with code')
  const totp = await enableTotp(acct.client, s.c)
  const c = s.client()
  const none = await login(c, 'withcode', 'pw with code')
  assert.equal(none.status, 401)
  assert.equal(none.json.secondFactorRequired, true)
  const bad = await login(c, 'withcode', 'pw with code', { totp: '000000' })
  assert.equal(bad.status, 401)
  assert.equal(bad.json.error, A.GENERIC.nameLogin)
  const wrongPwNoCode = await login(c, 'withcode', 'not it')
  assert.equal(wrongPwNoCode.status, 401)
  assert.equal(wrongPwNoCode.json.secondFactorRequired, undefined, 'the code prompt only follows the right password')
  s.c.advance(61_000)
  const ok = await login(c, 'withcode', 'pw with code', { totp: totpNow(totp.secret, s.c) })
  assert.equal(ok.status, 200, ok.text)
  s.c.advance(30_000)
  const rc = await login(s.client(), 'withcode', 'pw with code', { recoveryCode: totp.recoveryCodes[0] })
  assert.equal(rc.status, 200, rc.text)
})

test('sign-in name: repeated failures delay, then lock; the right password is refused while locked; unknown names lock the same way', async (t) => {
  const s = await boot()
  t.after(s.close)
  const acct = await nameAccount(s, 'target', 'the real one!')
  const atk = s.client()
  const run = async (name, srv = s, client = atk) => {
    const statuses = []
    for (let i = 0; i < 20; i++) {
      const r = await login(client, name, `guess${i}`)
      statuses.push(r.status)
      if (r.status === 429) {
        assert.ok(Number(r.headers['retry-after']) >= 1)
        assert.equal(r.json.error, A.GENERIC.slow)
        if (Number(r.headers['retry-after']) <= 60) srv.c.advance(Number(r.headers['retry-after']) * 1000)
      }
    }
    return statuses
  }
  // An unknown name on an identical fresh server (so the shared per-network
  // bucket starts from the same count) must answer with the same sequence.
  const s2 = await boot()
  t.after(s2.close)
  await nameAccount(s2, 'target', 'the real one!')
  const ghostStatuses = await run('nobodyhere', s2, s2.client())
  const statuses = await run('target')
  assert.ok(statuses.includes(429))
  assert.ok(statuses.filter((x) => x === 401).length < A.POLICIES['login-acct'].lockAt)
  assert.equal(s.accounts.throttle.check('login-acct', s.accounts.sealer.loginNameHmac('target')).locked, true)
  s.c.advance(61_000)
  const right = await login(atk, 'target', acct.password)
  const wrong = await login(atk, 'target', 'nope')
  assert.equal(right.status, 429)
  assert.deepEqual(right.json.error, wrong.json.error)
  assert.deepEqual(ghostStatuses, statuses)
  // The lock lifts after its hour.
  s.c.advance(A.POLICIES['login-acct'].lockMs + 60_000)
  assert.equal((await login(s.client(), 'target', acct.password)).status, 200)
})

test('sign-in name: never returned by public routes, never stored in the clear', async (t) => {
  const s = await boot()
  t.after(s.close)
  const acct = await nameAccount(s, 'hiddenname99', 'pw-hidden-name')
  const dump = JSON.stringify(['accounts', 'account_sessions', 'account_alerts', 'account_tokens'].flatMap((tbl) => s.adb.prepare(`SELECT * FROM ${tbl}`).all()))
  assert.ok(!dump.includes('hiddenname99'))
  assert.ok(!dump.includes(verifierOf('pw-hidden-name')))
  const stranger = s.client()
  await keyLogin(stranger)
  const anon = s.client()
  for (const [route, def] of Object.entries(A.ROUTES).filter(([k]) => k.startsWith('GET '))) {
    for (const c of [stranger, anon]) {
      const r = await c.get(route.slice(4))
      assert.ok(!r.text.includes('hiddenname99'), `${route} leaked the sign-in name`)
    }
    if (def.session && route !== 'GET /api/account/me') {
      const r = await acct.client.get(route.slice(4))
      assert.ok(!r.text.includes('hiddenname99'), `${route} leaked the sign-in name to its owner's other views`)
    }
  }
  for (const path of ['/api/health', '/api/tokens', '/api/rewards/leaderboard']) {
    const r = await anon.get(path)
    assert.ok(!r.text.includes('hiddenname99'), `${path} leaked the sign-in name`)
  }
  for (const body of [{ handle: 'hiddenname99' }]) {
    const r = await anon.post('/api/account/login/params', body)
    assert.ok(!r.text.includes('hiddenname99'))
  }
  const strangerMe = (await stranger.get('/api/account/me')).data
  assert.equal(strangerMe.hasHandle, false)
  assert.equal(strangerMe.handle, null)
})

test('sign-in name: changing it needs the session, the CSRF header, the current password and the seed proof', async (t) => {
  const s = await boot()
  t.after(s.close)
  const acct = await nameAccount(s, 'firstname', 'first password')
  const anon = s.client()
  const noSession = await anon.post('/api/account/handle/setup', { handle: 'takeover', salt: crypto.randomBytes(16).toString('base64url'), kdf: KDF, verifier: verifierOf('x'), wrappedKey: fakeWrapped() })
  assert.equal(noSession.status, 401)
  const noCsrf = await acct.client.post('/api/account/handle/setup', { handle: 'takeover' }, { csrf: '' })
  assert.equal(noCsrf.status, 403)
  const noCurrent = await setName(acct.client, acct.key, 'secondname', 'second password')
  assert.equal(noCurrent.status, 403)
  assert.equal(noCurrent.json.currentPasswordRequired, true)
  const wrongCurrent = await setName(acct.client, acct.key, 'secondname', 'second password', { currentVerifier: verifierOf('not it') })
  assert.equal(wrongCurrent.status, 403)
  const noProof = await acct.client.post('/api/account/handle/setup', {
    handle: 'secondname', salt: crypto.randomBytes(16).toString('base64url'), kdf: KDF, verifier: verifierOf('second password'), wrappedKey: fakeWrapped(), currentVerifier: verifierOf('first password'),
  })
  assert.equal(noProof.status, 401, 'a stolen session without the seed cannot replace the backup')
  const me = (await acct.client.get('/api/account/me')).data
  assert.ok(me.passwordParams?.salt, 'its own session gets the salt to prove the current password')
  const ok = await setName(acct.client, acct.key, 'SecondName', 'second password', { currentVerifier: verifierOf('first password') })
  assert.equal(ok.status, 200, ok.text)
  s.c.advance(120_000)
  assert.equal((await login(s.client(), 'firstname', 'first password')).status, 401)
  assert.equal((await login(s.client(), 'secondname', 'first password')).status, 401)
  assert.equal((await login(s.client(), 'secondname', 'second password')).status, 200)
  // The freed name can be taken by someone else.
  const other = await nameAccount(s, 'firstname', 'someone else')
  assert.equal(other.handle, 'firstname')
})

test('sign-in name: TOTP can be turned off when there is no email, and the name then signs in without a code', async (t) => {
  const s = await boot()
  t.after(s.close)
  const acct = await nameAccount(s, 'totpoff', 'pw totp off')
  const totp = await enableTotp(acct.client, s.c)
  const off = await acct.client.post('/api/account/totp/disable', { secondFactor: { totp: totpNow(totp.secret, s.c) } })
  assert.equal(off.status, 200, off.text)
  s.c.advance(30_000)
  assert.equal((await login(s.client(), 'totpoff', 'pw totp off')).status, 200)
})

test('sign-in name: availability check answers and is rate limited', async (t) => {
  const s = await boot()
  t.after(s.close)
  await nameAccount(s, 'takenname')
  const c = s.client()
  assert.deepEqual((await c.post('/api/account/handle/available', { handle: 'TakenName' })).data, { available: false })
  assert.deepEqual((await c.post('/api/account/handle/available', { handle: 'freename' })).data, { available: true })
  assert.deepEqual((await c.post('/api/account/handle/available', { handle: 'admin' })).data, { available: false })
  assert.deepEqual((await c.post('/api/account/handle/available', { handle: 'x' })).data, { available: false })
  let limited = null
  for (let i = 0; i < 40 && !limited; i++) {
    const r = await c.post('/api/account/handle/available', { handle: `probe${i}` })
    if (r.status === 429) limited = r
  }
  assert.ok(limited, 'availability checks are rate limited')
  assert.ok(Number(limited.headers['retry-after']) >= 1)
})
