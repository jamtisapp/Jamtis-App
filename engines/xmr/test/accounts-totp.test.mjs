// Spec items: TOTP (RFC 6238, a code works once), recovery codes (10, shown
// once, hashed, single use), the second-factor API part B calls, step-up.
import test from 'node:test'
import assert from 'node:assert/strict'
import { A, accountKey, boot, emailAccount, enableTotp, keyLogin, totpNow, verifierOf } from './accounts-helpers.mjs'

test('TOTP matches the RFC 6238 SHA1 test vectors (6-digit truncation)', () => {
  const secret = Buffer.from('12345678901234567890')
  // RFC 6238 appendix B: 94287082, 07081804, 14050471, 89005924 (8 digits).
  for (const [t, code8] of [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924']]) {
    assert.equal(A.totpAt(secret, A.totpStep(t * 1000), 8), code8)
    assert.equal(A.totpAt(secret, A.totpStep(t * 1000)), code8.slice(2))
  }
  assert.deepEqual(A.base32Decode(A.base32Encode(secret)), secret)
  assert.match(A.otpauthUri('JBSWY3DPEHPK3PXP', 'account ab'), /^otpauth:\/\/totp\/jamtis:account%20ab\?secret=JBSWY3DPEHPK3PXP&issuer=jamtis&algorithm=SHA1&digits=6&period=30$/)
})

test('V-ACC16: a TOTP code works once; the step before and after are accepted, older ones are not', async (t) => {
  const s = await boot()
  t.after(s.close)
  const acct = await emailAccount(s, { email: 'totp@example.org', password: 'pw' })
  const login = (code) => s.client().post('/api/account/login/password', { email: acct.email, verifier: verifierOf('pw'), totp: code })
  s.c.advance(30_000)
  const code = totpNow(acct.totp.secret, s.c)
  assert.equal((await login(code)).status, 200)
  const replay = await login(code)
  assert.equal(replay.status, 401, 'same code replayed in the same 30 s')
  // The previous step's code is now also spent (steps only move forward).
  assert.equal((await login(totpNow(acct.totp.secret, s.c, -1))).status, 401)
  // The next step (clock drift) is accepted once (after the 1 s delay two misses earned).
  s.c.advance(1000)
  assert.equal((await login(totpNow(acct.totp.secret, s.c, 1))).status, 200)
  s.c.advance(120_000)
  assert.equal((await login(totpNow(acct.totp.secret, s.c, -2))).status, 401, 'outside the ±1 window')
  // The same replay through the part B API.
  s.c.advance(30_000)
  const c2 = totpNow(acct.totp.secret, s.c)
  const d = 'ab'.repeat(32)
  assert.deepEqual(await A.verifySecondFactor(acct.key.pk, { totp: c2 }, d), { ok: true, method: 'totp' })
  assert.equal((await A.verifySecondFactor(acct.key.pk, { totp: c2 }, d)).ok, false)
})

test('V-ACC17: recovery codes: ten, shown once, stored hashed, each works exactly once', async (t) => {
  const s = await boot()
  t.after(s.close)
  const acct = await emailAccount(s, { email: 'rec@example.org', password: 'pw' })
  const codes = acct.totp.recoveryCodes
  assert.equal(codes.length, 10)
  assert.equal(new Set(codes).size, 10)
  for (const c of codes) assert.match(c, /^[a-z2-7]{4}-[a-z2-7]{4}-[a-z2-7]{4}$/)
  const me = (await acct.client.get('/api/account/me')).data
  assert.equal(me.recoveryCodesLeft, 10)
  assert.ok(!JSON.stringify(me).includes(codes[0]))
  const login = (rc) => s.client().post('/api/account/login/password', { email: acct.email, verifier: verifierOf('pw'), recoveryCode: rc })
  assert.equal((await login(codes[0].toUpperCase().replace(/-/g, ' '))).status, 200, 'case and separators do not matter')
  assert.equal((await login(codes[0])).status, 401, 'used code refused')
  assert.equal((await A.verifySecondFactor(acct.key.pk, { recoveryCode: codes[0] }, 'cd'.repeat(32))).ok, false)
  s.c.advance(2000)
  assert.equal((await A.verifySecondFactor(acct.key.pk, codes[1], 'cd'.repeat(32))).ok, true, 'header string form')
  assert.equal((await A.verifySecondFactor(acct.key.pk, codes[1], 'cd'.repeat(32))).ok, false)
  assert.equal((await acct.client.get('/api/account/me')).data.recoveryCodesLeft, 8)
  // Regenerating needs a second factor and replaces the whole set.
  assert.equal((await acct.client.post('/api/account/recovery-codes/regenerate', {})).status, 403)
  s.c.advance(2000)
  const regen = await acct.client.post('/api/account/recovery-codes/regenerate', { secondFactor: { recoveryCode: codes[2] } })
  assert.equal(regen.status, 200)
  assert.equal(regen.data.recoveryCodes.length, 10)
  assert.equal((await A.verifySecondFactor(acct.key.pk, codes[3], 'cd'.repeat(32))).ok, false, 'old set gone')
})

test('V-ACC18: second-factor guessing is bounded: delay after 2 misses, lock after 5, then even a right code waits', async (t) => {
  const s = await boot()
  t.after(s.close)
  const c = s.client()
  const { key } = await keyLogin(c)
  const totp = await enableTotp(c, s.c)
  const d = 'ef'.repeat(32)
  let counted = 0
  let refusedUnseen = 0
  for (let i = 0; counted < A.POLICIES['2fa'].lockAt; i++) {
    const r = await A.verifySecondFactor(key.pk, { totp: String(100000 + i) }, d)
    if (r.reason === 'wrong') counted++
    else {
      assert.equal(r.reason, 'locked')
      refusedUnseen++
      if (counted < A.POLICIES['2fa'].lockAt) s.c.advance(r.retryAfterSec * 1000)
    }
  }
  assert.ok(refusedUnseen >= 2, 'delays engaged before the lock')
  s.c.advance(31_000)
  const right = await A.verifySecondFactor(key.pk, { totp: totpNow(totp.secret, s.c) }, d)
  assert.equal(right.ok, false)
  assert.equal(right.reason, 'locked')
  assert.ok(right.retryAfterSec > 60)
  s.c.advance(right.retryAfterSec * 1000 + 30_000)
  assert.equal((await A.verifySecondFactor(key.pk, { totp: totpNow(totp.secret, s.c) }, d)).ok, true)
  // Shape: missing or unknown factor is not a guess.
  assert.deepEqual(await A.verifySecondFactor(key.pk, null, d), { ok: false, reason: 'missing' })
  assert.deepEqual(await A.verifySecondFactor(key.pk, { totp: '1' }, 'nothex'), { ok: false, reason: 'bad-digest' })
  assert.deepEqual(await A.verifySecondFactor(accountKey().pk, { totp: '123456' }, d), { ok: false, reason: 'no-account' })
})

test('V-ACC19: once a second factor exists, every security change needs it; without one, none is asked', async (t) => {
  const s = await boot()
  t.after(s.close)
  const c = s.client()
  await keyLogin(c)
  // No factor yet: setting the anti-phishing code is allowed.
  assert.equal((await c.post('/api/account/anti-phishing', { code: 'first word' })).status, 200)
  const totp = await enableTotp(c, s.c)
  for (const [path, body] of [
    ['/api/account/anti-phishing', { code: 'new word' }],
    ['/api/account/totp/disable', {}],
    ['/api/account/recovery-codes/regenerate', {}],
    ['/api/account/email/remove', {}],
  ]) {
    const r = await c.post(path, body)
    assert.equal(r.status, 403, path)
    assert.equal(r.json.secondFactorRequired, true, path)
    const wrong = await c.post(path, { ...body, secondFactor: { totp: '000000' } })
    assert.ok([403, 429].includes(wrong.status), path)
    s.c.advance(60_000)
  }
  s.c.advance(15 * 60_000)
  const off = await c.post('/api/account/totp/disable', { secondFactor: { totp: totpNow(totp.secret, s.c) } })
  assert.equal(off.status, 200, off.text)
  assert.equal((await c.get('/api/account/me')).data.recoveryCodesLeft, 0, 'codes go with the last factor')
})
