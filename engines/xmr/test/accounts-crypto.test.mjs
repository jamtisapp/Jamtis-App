// Spec item: the browser library (web/js/account-crypto.js) under Node's
// WebCrypto, the vendored Argon2id build, and the CSP rule for WASM.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { A, boot, keyLogin } from './accounts-helpers.mjs'

const VENDOR = new URL('../web/vendor/hash-wasm-4.12.0-argon2.umd.min.js', import.meta.url)
const VENDOR_SHA256 = 'dcec617a2e1b700fa132d1583a186cb70611113395e869f2dd6cc82b415d3094'

await import(VENDOR.href) // sets globalThis.hashwasm, as the <script> does in a page
const AC = await import('../web/js/account-crypto.js')

test('vendored hash-wasm 4.12.0 argon2 build is the registry file (sha256 pinned) and its SRI matches', () => {
  const bytes = readFileSync(VENDOR)
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), VENDOR_SHA256)
  assert.equal(`sha384-${crypto.createHash('sha384').update(bytes).digest('base64')}`, AC.ARGON2_SRI)
  assert.match(readFileSync(new URL('../web/vendor/hash-wasm.LICENSE', import.meta.url), 'utf8'), /MIT License[\s\S]*Dani Bir/)
  assert.equal(typeof globalThis.hashwasm?.argon2id, 'function')
})

test('V-ACC31: browser Argon2id equals native Argon2id for the same inputs (m=64 MiB, t=3, p=1)', async () => {
  const salt = crypto.randomBytes(16)
  const wasm = await globalThis.hashwasm.argon2id({ password: 'pässword', salt, parallelism: 1, iterations: 3, memorySize: 65536, hashLength: 32, outputType: 'hex' })
  const native = await new Promise((res, rej) =>
    crypto.argon2('argon2id', { message: Buffer.from('pässword'), nonce: salt, parallelism: 1, tagLength: 32, memory: 65536, passes: 3 }, (e, k) => (e ? rej(e) : res(k.toString('hex')))),
  )
  assert.equal(wasm, native)
})

test('V-ACC31: login keys: deterministic verifier, wrap/unwrap round trip, wrong password or context fails, weak KDF refused', async () => {
  const salt = AC.newSalt()
  const a = await AC.deriveLoginKeys('correct horse', salt)
  const b = await AC.deriveLoginKeys('correct horse', salt)
  const w = await AC.deriveLoginKeys('wrong horse', salt)
  assert.match(a.verifier, /^[0-9a-f]{64}$/)
  assert.equal(a.verifier, b.verifier)
  assert.notEqual(a.verifier, w.verifier)
  const seed = crypto.randomBytes(32)
  const blob = await AC.wrapSecret(a.wrapKey, seed, AC.wrapContext.password('ab'))
  assert.match(blob, /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{64}$/)
  assert.deepEqual(Buffer.from(await AC.unwrapSecret(b.wrapKey, blob, AC.wrapContext.password('ab'))), seed)
  await assert.rejects(AC.unwrapSecret(w.wrapKey, blob, AC.wrapContext.password('ab')), /wrong password/)
  await assert.rejects(AC.unwrapSecret(a.wrapKey, blob, AC.wrapContext.password('cd')), /wrong password/)
  await assert.rejects(AC.deriveLoginKeys('x', salt, { alg: 'argon2id', v: 19, m: 1024, t: 3, p: 1 }), /weaker/)
  // The verifier is not the wrap key: knowing it does not unwrap.
  const fromVerifier = await crypto.subtle.importKey('raw', Buffer.from(a.verifier, 'hex'), 'AES-GCM', false, ['decrypt'])
  await assert.rejects(AC.unwrapSecret(fromVerifier, blob, AC.wrapContext.password('ab')))
})

test('V-ACC31: PIN keys need the server share to unwrap; PRF keys; otpauth URI', async () => {
  const salt = AC.newSalt()
  const share = AC.b64u(AC.randomBytes(32))
  const k = await AC.derivePinKeys('4821', salt, share)
  const seed = crypto.randomBytes(32)
  const blob = await AC.wrapSecret(k.wrapKey, seed, AC.wrapContext.passkey('ab', 'cred'))
  const noShare = await AC.derivePinKeys('4821', salt, AC.b64u(new Uint8Array(32)))
  assert.equal(noShare.verifier, k.verifier, 'the PIN verifier does not depend on the share')
  await assert.rejects(AC.unwrapSecret(noShare.wrapKey, blob, AC.wrapContext.passkey('ab', 'cred')))
  assert.deepEqual(Buffer.from(await AC.unwrapSecret((await AC.derivePinKeys('4821', salt, share)).wrapKey, blob, AC.wrapContext.passkey('ab', 'cred'))), seed)
  const prf = AC.randomBytes(32)
  const pk1 = await AC.prfWrapKey(prf)
  const pblob = await AC.wrapSecret(pk1, seed, 'x')
  assert.deepEqual(Buffer.from(await AC.unwrapSecret(await AC.prfWrapKey(prf), pblob, 'x')), seed)
  assert.equal(AC.b64u(await AC.prfSalt()), A.PRF_SALT.toString('base64url'), 'client and server agree on the PRF input')
  assert.equal(AC.totpUri('jbswy3dpehpk3pxp', 'account ab'), A.otpauthUri('JBSWY3DPEHPK3PXP', 'account ab'))
})

test('V-ACC31: the account key from the seed signs proofs the server accepts (key login through the client library)', async (t) => {
  const s = await boot()
  t.after(s.close)
  const seed = crypto.randomBytes(32)
  const { privateKey, publicKeyHex } = await AC.accountKeyFromSeed(new Uint8Array(seed))
  const expected = crypto.createPublicKey(
    crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), crypto.createHash('sha256').update(Buffer.concat([Buffer.from('XPAD-ACCOUNT-V1'), seed])).digest()]), format: 'der', type: 'pkcs8' }),
  ).export({ format: 'der', type: 'spki' }).subarray(12).toString('hex')
  assert.equal(publicKeyHex, expected)
  const c = s.client()
  const ch = (await c.post('/api/account/key/challenge', { purpose: 'login' })).data.challenge
  const proof = await AC.signAccountProof(privateKey, 'login', ch)
  const r = await c.post('/api/account/key/login', { accountPk: publicKeyHex, ...proof })
  assert.equal(r.status, 200, r.text)
  void keyLogin
})

test('V-ACC32: CSP: only pages that load account crypto may allow wasm-unsafe-eval, and those must', () => {
  const root = new URL('../web/', import.meta.url)
  for (const f of readdirSync(root).filter((x) => x.endsWith('.html'))) {
    const html = readFileSync(new URL(f, root), 'utf8')
    const csp = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1] ?? ''
    const scriptSrc = /script-src([^;]*)/.exec(csp)?.[1] ?? ''
    const loadsCrypto = /account-crypto\.js|hash-wasm/.test(html)
    if (loadsCrypto) {
      assert.match(scriptSrc, /'wasm-unsafe-eval'/, `${f} loads account crypto without 'wasm-unsafe-eval'`)
      assert.ok(!/'unsafe-eval'|'unsafe-inline'/.test(scriptSrc), `${f}: only wasm-unsafe-eval may be added`)
    } else {
      assert.ok(!/wasm-unsafe-eval|unsafe-eval/.test(scriptSrc), `${f} allows eval without needing it`)
    }
  }
  // The library itself stays clean for the served-code leak checks.
  const lib = readFileSync(new URL('js/account-crypto.js', root), 'utf8')
  assert.ok(!/XMRPAD_[A-Z_]+|server\/\w+\.js|tasks\/|audit\//.test(lib))
})
