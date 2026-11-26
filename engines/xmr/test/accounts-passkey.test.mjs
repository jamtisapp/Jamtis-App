// Spec items: passkeys without a CBOR library: registration, assertion,
// rpId/origin, single-use challenges, sign-counter regression (cloning), UV,
// several passkeys, PRF and PIN unwrapping, passkey as a bound second factor.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { A, SoftAuthenticator, boot, keyLogin, passkeyLogin, registerPasskey, wrapProof } from './accounts-helpers.mjs'

test('V-ACC20: register ES256 and EdDSA passkeys (several per account) and sign in with each; PRF login returns the blob', async (t) => {
  const s = await boot()
  t.after(s.close)
  const c = s.client()
  const { key } = await keyLogin(c)
  const es = new SoftAuthenticator({ alg: -7 })
  const ed = new SoftAuthenticator({ alg: -8 })
  const r1 = await registerPasskey(c, key, es)
  assert.equal(r1.res.status, 200, r1.res.text)
  assert.equal(r1.res.data.recoveryCodes.length, 10, 'first factor brings recovery codes')
  assert.deepEqual(r1.options.authenticatorSelection, { residentKey: 'required', requireResidentKey: true, userVerification: 'required' })
  assert.equal(r1.options.attestation, 'none')
  assert.equal(r1.options.rp.id, 'xmrpad.test')
  // The second passkey is a security change: it needs the first one.
  const noStep = await registerPasskey(c, key, ed)
  assert.equal(noStep.res.status, 403)
  const ch = (await c.post('/api/account/2fa/challenge', { action: 'passkey-add' })).data
  assert.equal(ch.digest, A.actionDigest('passkey-add', key.pk))
  const r2 = await registerPasskey(c, key, ed, { secondFactor: { passkeyAssertion: es.get(ch.challenge) } })
  assert.equal(r2.res.status, 200, r2.res.text)
  assert.equal(r2.res.data.recoveryCodes, undefined, 'not reissued')
  assert.equal((await c.get('/api/account/passkeys')).data.length, 2)
  for (const auth of [es, ed]) {
    const other = s.client()
    const r = await passkeyLogin(other, auth)
    assert.equal(r.status, 200, r.text)
    assert.equal(r.data.accountPk, key.pk)
    assert.equal(r.data.prf, true)
    assert.match(r.data.wrappedKey, /^v1\./)
    assert.equal((await other.get('/api/account/me')).data.session.method, 'passkey')
  }
})

test('V-ACC21: wrong rpId, wrong origin, wrong type, cross-origin and missing user verification are refused', async (t) => {
  const s = await boot()
  t.after(s.close)
  const c = s.client()
  const { key } = await keyLogin(c)
  const auth = new SoftAuthenticator()
  assert.equal((await registerPasskey(c, key, auth)).res.status, 200)
  const cases = [
    ['rpId', { rpId: 'evil.test' }],
    ['origin', { origin: 'https://xmrpad.test.evil.example' }],
    ['origin', { origin: 'http://xmrpad.test' }],
    ['clientData', { type: 'webauthn.create' }],
    ['flags', { uv: false }],
    ['flags', { up: false }],
  ]
  for (const [why, o] of cases) {
    const r = await passkeyLogin(s.client(), auth, o)
    assert.equal(r.status, 401, JSON.stringify(o))
    assert.equal(r.json.why, why === 'origin' ? 'clientData' : why, JSON.stringify(o))
  }
  // Registration side: wrong origin / rpId / UV, a swapped public key, a mismatched credential id.
  const other = new SoftAuthenticator()
  const reg = async (o, mutate) => (await registerPasskey(c, key, other, { mutate: (f, opts) => (mutate ? mutate(f, opts) : { ...f, ...other.create(opts.challenge, o) }), secondFactor: { passkeyAssertion: auth.get((await c.post('/api/account/2fa/challenge', { action: 'passkey-add' })).data.challenge) } })).res
  assert.equal((await reg({ origin: 'https://evil.example' })).json.why, 'clientData')
  assert.equal((await reg({ rpId: 'evil.test' })).json.why, 'rpId')
  assert.equal((await reg({ uv: false })).json.why, 'flags')
  const foreign = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'der', type: 'spki' })
  assert.equal((await reg(null, (f) => ({ ...f, publicKey: foreign.toString('base64url') }))).json.why, 'publicKey')
  assert.equal((await reg(null, (f) => ({ ...f, credentialId: crypto.randomBytes(32).toString('base64url') }))).json.why, 'credentialId')
  assert.equal((await reg(null, (f) => ({ ...f, publicKeyAlgorithm: -257 }))).status, 400)
  assert.equal((await c.get('/api/account/passkeys')).data.length, 1)
})

test('V-ACC22: challenges are single use, expire, and cannot cross purposes', async (t) => {
  const s = await boot()
  t.after(s.close)
  const c = s.client()
  const { key } = await keyLogin(c)
  const auth = new SoftAuthenticator()
  await registerPasskey(c, key, auth)
  const opts = (await s.client().post('/api/account/passkey/login/options', {})).data
  const a1 = auth.get(opts.challenge)
  assert.equal((await s.client().post('/api/account/passkey/login', a1)).status, 200)
  const replay = await s.client().post('/api/account/passkey/login', auth.get(opts.challenge))
  assert.equal(replay.status, 401)
  assert.equal(replay.json.why, 'challenge')
  const late = (await s.client().post('/api/account/passkey/login/options', {})).data
  s.c.advance(A.DEFAULTS.challengeTtlMs + 1)
  assert.equal((await s.client().post('/api/account/passkey/login', auth.get(late.challenge))).json.why, 'challenge')
  // A key-login challenge is not a passkey challenge.
  const keyCh = (await s.client().post('/api/account/key/challenge', { purpose: 'login' })).data.challenge
  assert.equal((await s.client().post('/api/account/passkey/login', auth.get(keyCh))).json.why, 'challenge')
  // A second-factor challenge is bound to its account and digest.
  const fa = (await c.post('/api/account/2fa/challenge', { action: 'x' })).data
  assert.equal((await A.verifySecondFactor(key.pk, { passkeyAssertion: auth.get(fa.challenge) }, 'aa'.repeat(32))).ok, false, 'other digest')
  const fb = (await c.post('/api/account/2fa/challenge', { action: 'x' })).data
  s.c.advance(3000)
  assert.equal((await A.verifySecondFactor(key.pk, { passkeyAssertion: auth.get(fb.challenge) }, A.actionDigest('x', key.pk))).ok, true)
  s.c.advance(3000)
  assert.equal((await A.verifySecondFactor(key.pk, JSON.stringify({ passkeyAssertion: auth.get(fb.challenge) }), A.actionDigest('x', key.pk))).ok, false, 'replayed assertion')
})

test('V-ACC23: a sign counter that goes backwards (a cloned key) is refused and alerts; authenticators that always say 0 still work', async (t) => {
  const s = await boot()
  t.after(s.close)
  const c = s.client()
  const { key } = await keyLogin(c)
  const auth = new SoftAuthenticator()
  await registerPasskey(c, key, auth)
  assert.equal((await passkeyLogin(s.client(), auth)).status, 200)
  assert.equal((await passkeyLogin(s.client(), auth)).status, 200)
  const now = auth.count
  for (const count of [now, now - 1, 0]) {
    const r = await passkeyLogin(s.client(), auth, { count })
    assert.equal(r.status, 401, `count ${count}`)
    assert.equal(r.json.why, 'signCount')
  }
  const alerts = (await c.get('/api/account/alerts')).data.filter((a) => a.kind === 'passkey-clone-suspected')
  assert.equal(alerts.length, 3)
  assert.deepEqual(Object.keys(alerts[0].details).sort(), ['passkey', 'presentedCount', 'storedCount'])
  assert.equal((await passkeyLogin(s.client(), auth)).status, 200, 'the genuine authenticator, moving forward, still works')
  // A non-counting (synced) passkey: 0 at registration and every time after.
  const synced = new SoftAuthenticator({ alg: -8, counting: false })
  const ch = (await c.post('/api/account/2fa/challenge', { action: 'passkey-add' })).data
  assert.equal((await registerPasskey(c, key, synced, { secondFactor: { passkeyAssertion: auth.get(ch.challenge) } })).res.status, 200)
  for (let i = 0; i < 3; i++) assert.equal((await passkeyLogin(s.client(), synced)).status, 200)
})

test('V-ACC24: PIN fallback: blob released only after a valid assertion AND the right PIN; five misses lock it; email/remove unlock', async (t) => {
  const s = await boot()
  t.after(s.close)
  const c = s.client()
  const { key } = await keyLogin(c)
  const auth = new SoftAuthenticator()
  const reg = await registerPasskey(c, key, auth, { pin: '4821' })
  assert.equal(reg.res.status, 200, reg.res.text)
  assert.equal(reg.res.data.prf, false)
  const pinShare = reg.options.pinShare
  const dump = JSON.stringify(s.adb.prepare('SELECT * FROM account_passkeys').all())
  assert.ok(!dump.includes(pinShare), 'pinShare sealed at rest')
  const pinVerifier = reg.body.pin.verifier
  const start = s.client()
  const first = await passkeyLogin(start, auth)
  assert.equal(first.status, 200)
  assert.equal(first.data.pinRequired, true)
  assert.equal(first.data.wrappedKey, undefined, 'no blob before the PIN')
  assert.equal(start.cookie, null, 'no session before the PIN')
  const ok = await start.post('/api/account/passkey/pin', { pinTicket: first.data.pinTicket, pinVerifier })
  assert.equal(ok.status, 200, ok.text)
  assert.equal(ok.data.pinShare, pinShare)
  assert.equal(ok.data.wrappedKey, reg.body.wrappedKey)
  assert.equal((await start.post('/api/account/passkey/pin', { pinTicket: first.data.pinTicket, pinVerifier })).status, 401, 'ticket single use')
  // Each guess needs a fresh assertion; five wrong PINs lock.
  for (let i = 1; i <= 5; i++) {
    const a = await passkeyLogin(s.client(), auth)
    const r = await s.client().post('/api/account/passkey/pin', { pinTicket: a.data.pinTicket, pinVerifier: crypto.randomBytes(32).toString('hex') })
    assert.equal(r.status, 401)
    assert.equal(r.json.attemptsLeft, 5 - i)
  }
  const locked = await passkeyLogin(s.client(), auth)
  assert.equal(locked.status, 429)
  assert.equal(locked.json.pinLocked, true)
  assert.equal((await c.get('/api/account/passkeys')).data[0].pinLocked, true)
  // Remove needs a second factor; the locked passkey can't give one... a recovery code can.
  const rm = await c.post('/api/account/passkey/remove', { id: auth.id, secondFactor: { recoveryCode: reg.res.data.recoveryCodes[0] } })
  assert.equal(rm.status, 200, rm.text)
  assert.equal((await passkeyLogin(s.client(), auth)).status, 401)
})

test('V-ACC25: a passkey of one account cannot sign in to, or be a second factor for, another', async (t) => {
  const s = await boot()
  t.after(s.close)
  const a = s.client()
  const b = s.client()
  const ka = (await keyLogin(a)).key
  const kb = (await keyLogin(b)).key
  const authA = new SoftAuthenticator()
  await registerPasskey(a, ka, authA)
  const authB = new SoftAuthenticator()
  await registerPasskey(b, kb, authB)
  const ch = (await b.post('/api/account/2fa/challenge', { action: 'anti-phishing' })).data
  const r = await b.post('/api/account/anti-phishing', { code: 'hello there', secondFactor: { passkeyAssertion: authA.get(ch.challenge) } })
  assert.equal(r.status, 403)
  // Registering account A's credential id on B is refused.
  const dup = await registerPasskey(b, kb, authA, { secondFactor: { passkeyAssertion: authB.get((await b.post('/api/account/2fa/challenge', { action: 'passkey-add' })).data.challenge) } })
  assert.equal(dup.res.status, 409)
  void wrapProof
})
