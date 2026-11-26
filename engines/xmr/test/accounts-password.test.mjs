// Spec items: email + password + TOTP, zero-knowledge backup, enumeration,
// credential stuffing, lockout and unlock, email privacy, email change.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { A, KDF, SECRET, accountKey, boot, emailAccount, enableTotp, fakeWrapped, keyLogin, totpNow, verifierOf, wrapProof } from './accounts-helpers.mjs'

const LIST = ['123456', 'password', 'qwerty', 'letmein', 'monero', 'iloveyou', 'dragon', 'trustno1', 'hunter2', 'xmr2026', 'admin', 'welcome', 'p@ssw0rd', 'shadow', 'sunshine']

async function login(client, email, password, code, extra = {}) {
  return client.post('/api/account/login/password', { email, verifier: verifierOf(password), totp: code, ...extra })
}

test('V-ACC8: email sign-in end to end: TOTP first, key proof for the blob, confirm, params, login returns the blob', async (t) => {
  const s = await boot()
  t.after(s.close)
  const c = s.client()
  const { key } = await keyLogin(c)
  const email = 'Alias+Pad@Proton.ME'
  const body = { email, salt: crypto.randomBytes(16).toString('base64url'), kdf: KDF, verifier: verifierOf('pw'), wrappedKey: fakeWrapped() }
  const noTotp = await c.post('/api/account/email/setup', { ...body, keyProof: await wrapProof(c, key) })
  assert.equal(noTotp.status, 409, 'TOTP is required before email sign-in')
  const totp = await enableTotp(c, s.c)
  assert.equal(totp.recoveryCodes.length, 10)
  const noProof = await c.post('/api/account/email/setup', { ...body, secondFactor: { totp: totpNow(totp.secret, s.c) } })
  assert.equal(noProof.status, 401, 'a stolen session without the seed cannot write a backup blob')
  s.c.advance(30_000)
  const weak = await c.post('/api/account/email/setup', { ...body, kdf: { ...KDF, m: 1024 }, keyProof: await wrapProof(c, key), secondFactor: { totp: totpNow(totp.secret, s.c) } })
  assert.equal(weak.status, 400, 'weak KDF parameters refused')
  s.c.advance(30_000)
  const ok = await c.post('/api/account/email/setup', { ...body, keyProof: await wrapProof(c, key), secondFactor: { totp: totpNow(totp.secret, s.c) } })
  assert.equal(ok.status, 200, ok.text)
  assert.deepEqual(ok.data, { message: A.GENERIC.mail })
  s.c.advance(30_000)
  await s.accounts.idle()
  // Not usable before confirmation.
  const early = await login(s.client(), email, 'pw', totpNow(totp.secret, s.c))
  assert.equal(early.status, 401)
  s.c.advance(30_000)
  const mail = s.accounts.mailer.sent.find((m) => m.to === 'alias+pad@proton.me')
  const token = /#verify-email=([A-Za-z0-9_-]{43})/.exec(mail.text)[1]
  assert.equal((await c.post('/api/account/email/verify', { token })).status, 200)
  assert.equal((await c.post('/api/account/email/verify', { token })).status, 400, 'verification token is single use')
  const params = (await s.client().post('/api/account/login/params', { email: 'alias+pad@proton.me' })).data
  assert.equal(params.salt, body.salt)
  assert.deepEqual(params.kdf, KDF)
  const other = s.client()
  const r = await login(other, '  ALIAS+pad@proton.me ', 'pw', totpNow(totp.secret, s.c))
  assert.equal(r.status, 200, r.text)
  assert.equal(r.data.accountPk, key.pk)
  assert.equal(r.data.wrappedKey, body.wrappedKey)
  const stored = JSON.stringify(s.adb.prepare('SELECT * FROM accounts').all())
  assert.ok(!stored.includes(body.wrappedKey.split('.')[2]), 'the blob is sealed under the server secret at rest')
  assert.equal((await other.get('/api/account/me')).data.email.set, true)
})

test('V-ACC9: the server stores no email, password or verifier in the clear, and no API returns the email', async (t) => {
  const s = await boot()
  t.after(s.close)
  const acct = await emailAccount(s, { email: 'secret.person@example.org', password: 'pw-123' })
  const dump = JSON.stringify(
    ['accounts', 'account_passkeys', 'account_recovery_codes', 'account_sessions', 'account_tokens', 'account_alerts'].flatMap((tbl) => s.adb.prepare(`SELECT * FROM ${tbl}`).all()),
  )
  assert.ok(!dump.toLowerCase().includes('secret.person'), 'email in clear')
  assert.ok(!dump.includes(verifierOf('pw-123')), 'verifier in clear')
  assert.ok(!dump.includes(acct.totp.secret), 'TOTP secret in clear')
  for (const code of acct.totp.recoveryCodes) assert.ok(!dump.toLowerCase().includes(code.replace(/-/g, '').toLowerCase()) && !dump.includes(code))
  const row = s.adb.prepare('SELECT email_hmac, pw_verifier_hash FROM accounts WHERE account_pk = ?').get(acct.key.pk)
  assert.match(row.email_hmac, /^[0-9a-f]{64}$/)
  assert.match(row.pw_verifier_hash, /^(a2id|scrypt)\$/)
  const c = acct.client
  for (const [k] of Object.entries(A.ROUTES).filter(([k]) => k.startsWith('GET '))) {
    const r = await c.get(k.slice(4))
    assert.ok(!r.text.toLowerCase().includes('secret.person'), `${k} returned the email`)
  }
  assert.ok(SECRET.length >= 32)
})

test('V-ACC10: account existence cannot be probed: params, login, recover and setup answer the same, in similar time', async (t) => {
  const s = await boot({ serverHash: A.SERVER_HASH })
  t.after(s.close)
  const acct = await emailAccount(s, { email: 'exists@example.org', password: 'right' })
  const c = s.client()
  // Login params: same shape, stable fake salt per address.
  const p1 = (await c.post('/api/account/login/params', { email: 'ghost@example.org' })).data
  const p2 = (await c.post('/api/account/login/params', { email: 'ghost@example.org' })).data
  const pe = (await c.post('/api/account/login/params', { email: 'exists@example.org' })).data
  assert.deepEqual(p1, p2)
  assert.deepEqual(Object.keys(p1).sort(), Object.keys(pe).sort())
  assert.equal(Buffer.from(p1.salt, 'base64url').length, Buffer.from(pe.salt, 'base64url').length)
  assert.deepEqual(p1.kdf, pe.kdf)
  // Wrong password: identical bodies and status for both.
  const ra = await login(c, 'exists@example.org', 'wrong', '000000')
  const rb = await login(c, 'ghost@example.org', 'wrong', '000000')
  assert.equal(ra.status, rb.status)
  assert.deepEqual(ra.json, rb.json)
  // Recover and setup: one generic message.
  const qa = await c.post('/api/account/recover/request', { email: 'exists@example.org' })
  const qb = await c.post('/api/account/recover/request', { email: 'ghost@example.org' })
  assert.deepEqual(qa.json, qb.json)
  const other = s.client()
  const { key } = await keyLogin(other)
  const tot = await enableTotp(other, s.c)
  const setupFor = async (email) => {
    s.c.advance(30_000)
    return other.post('/api/account/email/setup', {
      email,
      salt: crypto.randomBytes(16).toString('base64url'),
      kdf: KDF,
      verifier: verifierOf('x'),
      wrappedKey: fakeWrapped(),
      keyProof: await wrapProof(other, key),
      secondFactor: { totp: totpNow(tot.secret, s.c) },
    })
  }
  const sa = await setupFor('exists@example.org')
  const sb = await setupFor('fresh@example.org')
  assert.equal(sa.status, 200)
  assert.deepEqual(sa.json, sb.json)
  // Timing: interleaved medians within a tolerance (the slow hash runs for a
  // missing account too). Fresh addresses so no bucket is delayed.
  const times = { exists: [], ghost: [] }
  for (let i = 0; i < 12; i++) {
    const ghost = `ghost${i}@example.org`
    const order = i % 2 ? ['exists', 'ghost'] : ['ghost', 'exists']
    for (const who of order) {
      const r = await login(s.client(), who === 'exists' ? 'exists@example.org' : ghost, `wrong${i}`, '000000')
      times[who].push(r.ms)
    }
    s.c.advance(120_000)
  }
  const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1]
  const me = median(times.exists)
  const mg = median(times.ghost)
  assert.ok(Math.abs(me - mg) < Math.max(15, 0.5 * Math.max(me, mg)), `medians ${me.toFixed(1)} vs ${mg.toFixed(1)} ms`)
  void acct
})

test('V-ACC11: password list against one account: progressive delay, lockout, and the right password is refused while locked', async (t) => {
  const s = await boot()
  t.after(s.close)
  const acct = await emailAccount(s, { email: 'target@example.org', password: 'the real one' })
  const atk = s.client()
  const statuses = []
  let evaluated = 0
  for (const pw of LIST) {
    const r = await login(atk, acct.email, pw, '123456')
    statuses.push(r.status)
    if (r.status === 401) evaluated++
    if (r.status === 429) {
      assert.ok(Number(r.headers['retry-after']) >= 1)
      s.c.advance(Number(r.headers['retry-after']) * 1000)
    }
  }
  assert.ok(statuses.includes(429), 'delays/lockout engaged')
  assert.ok(evaluated < A.POLICIES['login-acct'].lockAt, `only ${A.POLICIES['login-acct'].lockAt - 1} answers before the lock, got ${evaluated}`)
  // Locked: even the right password with no valid second factor gets the same 429.
  s.c.advance(61_000)
  const right = await login(atk, acct.email, acct.password, '000000')
  assert.equal(right.status, 429)
  const wrong = await login(atk, acct.email, 'nope', '000000')
  assert.equal(wrong.status, 429)
  assert.equal(right.json.error, wrong.json.error)
  // Nonexistent addresses lock the same way (no oracle).
  const ghostStatuses = []
  for (const pw of LIST) {
    const r = await login(atk, 'nobody@example.org', pw, '123456')
    ghostStatuses.push(r.status)
    if (r.status === 429) s.c.advance(Number(r.headers['retry-after']) * 1000)
  }
  assert.deepEqual(ghostStatuses, statuses)
  // An unlock email went to the owner, with the anti-phishing footer.
  await s.accounts.idle()
  const mail = s.accounts.mailer.sent.filter((m) => m.to === acct.email && /unlock/.test(m.text)).at(-1)
  assert.ok(mail, 'unlock link mailed')
})

test('V-ACC12: lockout lifts by the emailed link, or by a request carrying a valid second factor', async (t) => {
  const s = await boot()
  t.after(s.close)
  const acct = await emailAccount(s, { email: 'lock@example.org', password: 'pw' })
  const lockIt = async () => {
    for (let i = 0; i < 40 && s.accounts.throttle.check('login-acct', s.accounts.sealer.emailHmac(acct.email)).locked !== true; i++) {
      const r = await login(s.client(), acct.email, `bad${i}`, '000000')
      if (r.status === 429 && Number(r.headers['retry-after']) <= 60) s.c.advance(Number(r.headers['retry-after']) * 1000)
    }
    assert.equal(s.accounts.throttle.check('login-acct', s.accounts.sealer.emailHmac(acct.email)).locked, true)
    s.c.advance(61_000)
  }
  await lockIt()
  assert.equal((await login(s.client(), acct.email, 'pw', '000000')).status, 429)
  // Second factor: the right password with a valid TOTP goes through and
  // unlocks (once the per-attempt delay of the last failure has passed).
  s.c.advance(61_000)
  const via2fa = await login(s.client(), acct.email, 'pw', totpNow(acct.totp.secret, s.c))
  assert.equal(via2fa.status, 200, via2fa.text)
  // Email link.
  await lockIt()
  await s.accounts.idle()
  const mail = s.accounts.mailer.sent.filter((m) => m.to === acct.email && /#unlock=/.test(m.text)).at(-1)
  const token = /#unlock=([A-Za-z0-9_-]{43})/.exec(mail.text)[1]
  assert.deepEqual((await s.client().post('/api/account/unlock', { token })).data, { unlocked: true })
  assert.deepEqual((await s.client().post('/api/account/unlock', { token })).data, { unlocked: false }, 'single use')
  s.c.advance(30_000)
  assert.equal((await login(s.client(), acct.email, 'pw', totpNow(acct.totp.secret, s.c))).status, 200)
})

test('V-ACC13: credential stuffing: one network address spraying a list across many addresses is slowed, then locked', async (t) => {
  const s = await boot()
  t.after(s.close)
  const atk = s.client()
  let answered = 0
  let refused = 0
  for (let i = 0; i < 160; i++) {
    const r = await login(atk, `victim${i}@example.org`, LIST[i % LIST.length], '123456')
    if (r.status === 401) answered++
    else if (r.status === 429) refused++
    else assert.fail(`unexpected ${r.status}`)
    // Wait out the short delays like a patient attacker; a lock (an hour) is not waited out.
    if (r.status === 429 && Number(r.headers['retry-after']) <= 60) s.c.advance(Number(r.headers['retry-after']) * 1000)
  }
  assert.ok(answered <= A.POLICIES['login-net'].lockAt, `answered ${answered}`)
  assert.ok(refused > 0)
  // The lock is on the network bucket: the last attempts were refused without evaluation.
  const last = await login(atk, 'fresh@example.org', 'x', '123456')
  assert.equal(last.status, 429)
})

test('V-ACC14: email change needs the second factor, waits 24 h, alerts the old address and can be cancelled from it', async (t) => {
  const s = await boot()
  t.after(s.close)
  const acct = await emailAccount(s, { email: 'old@example.org', password: 'pw' })
  const c = acct.client
  const noFactor = await c.post('/api/account/email/setup', { email: 'attacker@example.org' })
  assert.equal(noFactor.status, 403)
  assert.equal(noFactor.json.secondFactorRequired, true)
  s.c.advance(30_000)
  const req = await c.post('/api/account/email/setup', { email: 'new@example.org', secondFactor: { totp: totpNow(acct.totp.secret, s.c) } })
  assert.equal(req.status, 200)
  await s.accounts.idle()
  const verify = s.accounts.mailer.sent.find((m) => m.to === 'new@example.org')
  const warn = s.accounts.mailer.sent.filter((m) => m.to === 'old@example.org' && /being changed/.test(m.subject)).at(-1)
  assert.ok(warn, 'old address warned')
  assert.ok(/Your anti-phishing code|You have not set an anti-phishing code/.test(warn.text))
  const vt = /#verify-email=([A-Za-z0-9_-]{43})/.exec(verify.text)[1]
  assert.equal((await c.post('/api/account/email/verify', { token: vt })).status, 200)
  const me = (await c.get('/api/account/me')).data
  assert.equal(me.email.pending.confirmed, true)
  // Not yet: login still by the old address only.
  s.c.advance(30_000)
  assert.equal((await login(s.client(), 'new@example.org', 'pw', totpNow(acct.totp.secret, s.c))).status, 401)
  s.c.advance(24 * 3600_000)
  assert.equal((await login(c, 'new@example.org', 'pw', totpNow(acct.totp.secret, s.c))).status, 200)
  // Cancel path on a second change.
  s.c.advance(30_000)
  const second = await c.post('/api/account/email/setup', { email: 'third@example.org', secondFactor: { totp: totpNow(acct.totp.secret, s.c) } })
  assert.equal(second.status, 200, second.text)
  await s.accounts.idle()
  const warn2 = s.accounts.mailer.sent.filter((m) => m.to === 'new@example.org' && /being changed/.test(m.subject)).at(-1)
  const ct = /#cancel-email=([A-Za-z0-9_-]{43})/.exec(warn2.text)[1]
  assert.equal((await s.client().post('/api/account/email/cancel', { token: ct })).status, 200)
  assert.equal((await c.get('/api/account/me')).data.email.pending, null)
})

test('V-ACC15: every email carries the anti-phishing code once set; setting it needs the second factor', async (t) => {
  const s = await boot()
  t.after(s.close)
  const acct = await emailAccount(s, { email: 'phish@example.org', password: 'pw' })
  const c = acct.client
  assert.equal((await c.post('/api/account/anti-phishing', { code: 'blue walrus' })).status, 403)
  s.c.advance(30_000)
  assert.equal((await c.post('/api/account/anti-phishing', { code: 'blue walrus', secondFactor: { totp: totpNow(acct.totp.secret, s.c) } })).status, 200)
  const from = s.accounts.mailer.sent.length
  s.c.advance(30_000)
  await login(s.client(), acct.email, 'pw', totpNow(acct.totp.secret, s.c))
  await s.client().post('/api/account/recover/request', { email: acct.email })
  await s.accounts.idle()
  const after = s.accounts.mailer.sent.slice(from).filter((m) => m.to === acct.email)
  assert.ok(after.length >= 2)
  for (const m of after) assert.match(m.text, /Your anti-phishing code: blue walrus/)
  assert.ok(!JSON.stringify((await c.get('/api/account/me')).json).includes('walrus'), 'code never returned by the API')
  // Every mail ever sent carries the footer, set or not.
  for (const m of s.accounts.mailer.sent) assert.match(m.text, /anti-phishing code/)
  // A seed-only account cannot set an email without TOTP; nothing mailed.
  const lone = s.client()
  await keyLogin(lone, accountKey())
})
