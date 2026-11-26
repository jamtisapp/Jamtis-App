// Shared fixtures for test/accounts-*.test.mjs: a booted server with accounts
// on, a raw HTTP client that sets Origin and cookies exactly as given, and a
// software WebAuthn authenticator (ES256 / EdDSA) that builds authenticator
// data and signatures the way a real one does.

import crypto from 'node:crypto'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const keyDir = mkdtempSync(join(tmpdir(), 'xmrpad-accounts-'))
process.env.XMRPAD_OPERATOR_KEY ??= join(keyDir, 'operator.key')
process.on('exit', () => rmSync(keyDir, { recursive: true, force: true }))

const { openDb, openAccountsDb } = await import('../server/db.js')
const { Book } = await import('../server/book.js')
const { SimWallet } = await import('../server/wallet.js')
const { createServer } = await import('../server/index.js')
const { RateLimiter } = await import('../server/ratelimit.js')
const A = await import('../server/accounts.js')
export { A }

export const ORIGIN = 'https://xmrpad.test'
export const RP_ID = 'xmrpad.test'
export const SECRET = Buffer.alloc(32, 7)
export const FAST_HASH = { m: 1024, t: 1, p: 1 }
export const T0 = Date.parse('2026-10-18T12:00:00Z')

export function clock(start = T0) {
  const c = { t: start }
  c.now = () => c.t
  c.advance = (ms) => (c.t += ms)
  return c
}

/** A limiter with room for the tests' request bursts; loopback still keyed. */
export const roomyLimiter = () =>
  new RateLimiter({ limits: { expensive: { burst: 1e6, perMinute: 1e6 }, write: { burst: 1e6, perMinute: 1e6 }, read: { burst: 1e6, perMinute: 1e6 } }, trustProxy: false, loopbackExempt: false })

export async function boot({ accountsOn = true, c = clock(), serverHash = FAST_HASH, policies, options = {}, mailer } = {}) {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const adb = accountsOn ? openAccountsDb(':memory:') : null
  const accounts = accountsOn
    ? new A.Accounts({ db: adb, secret: SECRET, origin: ORIGIN, mailer: mailer ?? A.makeMailer({ mode: 'memory', now: c.now }), now: c.now, serverHash, policies, options })
    : null
  const server = createServer({ db, wallet, book, accounts, limiter: roomyLimiter() })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const close = () =>
    new Promise((r) => {
      server.closeAllConnections?.()
      server.close(r)
    })
  return { db, adb, book, accounts, server, port, c, close, client: (o) => new Client(port, o) }
}

/** Raw HTTP: Origin, cookie and CSRF header are sent exactly as configured. */
export class Client {
  constructor(port, { origin = ORIGIN } = {}) {
    this.port = port
    this.origin = origin
    this.cookie = null
    this.csrf = null
  }

  request(method, path, { body, headers = {}, origin = this.origin, cookie = this.cookie, csrf = this.csrf, contentType = 'application/json' } = {}) {
    const payload = body === undefined ? (method === 'POST' ? '{}' : null) : typeof body === 'string' ? body : JSON.stringify(body)
    const h = { ...headers }
    if (origin) h.origin = origin
    if (cookie) h.cookie = cookie
    if (csrf) h['x-xmrpad-csrf'] = csrf
    if (payload !== null) {
      if (contentType) h['content-type'] = contentType
      h['content-length'] = Buffer.byteLength(payload)
    }
    return new Promise((resolve, reject) => {
      const t0 = process.hrtime.bigint()
      const req = http.request({ host: '127.0.0.1', port: this.port, method, path, headers: h }, (res) => {
        const chunks = []
        res.on('data', (d) => chunks.push(d))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try {
            json = JSON.parse(text)
          } catch {}
          const setCookie = res.headers['set-cookie']?.[0] ?? null
          if (setCookie) {
            const pair = setCookie.split(';')[0]
            this.cookie = pair.endsWith('=') ? null : pair
          }
          if (json?.data?.csrf) this.csrf = json.data.csrf
          resolve({ status: res.statusCode, headers: res.headers, text, json, data: json?.data, setCookie, ms: Number(process.hrtime.bigint() - t0) / 1e6 })
        })
      })
      req.on('error', reject)
      if (payload !== null) req.end(payload)
      else req.end()
    })
  }
  get(path, o) {
    return this.request('GET', path, o)
  }
  post(path, body, o = {}) {
    return this.request('POST', path, { ...o, body })
  }
}

// ------------------------------------------------------------ account keys

export function accountKey(seed = crypto.randomBytes(32)) {
  const priv = crypto.createHash('sha256').update(Buffer.concat([Buffer.from('XPAD-ACCOUNT-V1'), seed])).digest()
  const privateKey = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), priv]), format: 'der', type: 'pkcs8' })
  const pk = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(12).toString('hex')
  return { seed, privateKey, pk }
}

export function signProof(key, purpose, challenge) {
  const digest = A.accountProofDigest(purpose, Buffer.from(challenge, 'base64url'))
  return { challenge, signature: crypto.sign(null, digest, key.privateKey).toString('hex') }
}

/** Key login over HTTP: creates the account on first use. */
export async function keyLogin(client, key = accountKey()) {
  const ch = await client.post('/api/account/key/challenge', { purpose: 'login' })
  const r = await client.post('/api/account/key/login', { accountPk: key.pk, ...signProof(key, 'login', ch.data.challenge) })
  if (r.status !== 200) throw new Error(`key login failed: ${r.text}`)
  return { key, res: r }
}

export async function wrapProof(client, key) {
  const ch = await client.post('/api/account/key/challenge', { purpose: 'wrap' })
  return signProof(key, 'wrap', ch.data.challenge)
}

// ------------------------------------------------------------ TOTP

export const totpNow = (secretB32, c, offsetSteps = 0) => A.totpAt(A.base32Decode(secretB32), A.totpStep(c.now()) + offsetSteps)

export async function enableTotp(client, c, secondFactor) {
  const s = await client.post('/api/account/totp/setup', {})
  const r = await client.post('/api/account/totp/enable', { code: totpNow(s.data.secret, c), ...(secondFactor ? { secondFactor } : {}) })
  if (r.status !== 200) throw new Error(`totp enable failed: ${r.text}`)
  c.advance(30_000) // the enabling code's step is spent
  return { secret: s.data.secret, recoveryCodes: r.data.recoveryCodes }
}

export const fakeWrapped = () => `v1.${crypto.randomBytes(12).toString('base64url')}.${crypto.randomBytes(48).toString('base64url')}`
export const verifierOf = (password) => crypto.createHash('sha256').update(`pw:${password}`).digest('hex')
export const KDF = { alg: 'argon2id', v: 19, m: 65536, t: 3, p: 1 }

/** A full email account: key login, TOTP on, email + password set and confirmed. */
export async function emailAccount(boot, { email = `user${crypto.randomBytes(4).toString('hex')}@example.org`, password = 'correct horse battery staple' } = {}) {
  const client = boot.client()
  const { key } = await keyLogin(client)
  const totp = await enableTotp(client, boot.c)
  const salt = crypto.randomBytes(16).toString('base64url')
  const setup = await client.post('/api/account/email/setup', {
    email,
    salt,
    kdf: KDF,
    verifier: verifierOf(password),
    wrappedKey: fakeWrapped(),
    keyProof: await wrapProof(client, key),
    secondFactor: { totp: totpNow(totp.secret, boot.c) },
  })
  if (setup.status !== 200) throw new Error(`email setup failed: ${setup.text}`)
  boot.c.advance(30_000)
  await boot.accounts.idle()
  const mail = boot.accounts.mailer.sent.filter((m) => m.to === email).at(-1)
  const token = /#verify-email=([A-Za-z0-9_-]{43})/.exec(mail.text)[1]
  const v = await client.post('/api/account/email/verify', { token })
  if (v.status !== 200) throw new Error(`verify failed: ${v.text}`)
  return { client, key, totp, email, password, salt }
}

// ------------------------------------------------------------ software authenticator

const cborHead = (major, n) => (n < 24 ? Buffer.from([(major << 5) | n]) : Buffer.from([(major << 5) | 24, n]))

export class SoftAuthenticator {
  constructor({ alg = -7, rpId = RP_ID, counting = true } = {}) {
    this.alg = alg
    this.rpId = rpId
    this.counting = counting
    this.count = 0
    const pair = alg === -7 ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('ed25519')
    this.privateKey = pair.privateKey
    this.publicKey = pair.publicKey
    this.credId = crypto.randomBytes(32)
  }
  get id() {
    return this.credId.toString('base64url')
  }
  cose() {
    const jwk = this.publicKey.export({ format: 'jwk' })
    const x = Buffer.from(jwk.x, 'base64url')
    if (this.alg === -7) {
      const y = Buffer.from(jwk.y, 'base64url')
      // {1: 2, 3: -7, -1: 1, -2: x, -3: y}
      return Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01]), Buffer.from([0x21]), cborHead(2, 32), x, Buffer.from([0x22]), cborHead(2, 32), y])
    }
    // {1: 1, 3: -8, -1: 6, -2: x}
    return Buffer.concat([Buffer.from([0xa4, 0x01, 0x01, 0x03, 0x27, 0x20, 0x06]), Buffer.from([0x21]), cborHead(2, 32), x])
  }
  authData({ rpId = this.rpId, up = true, uv = true, attested = false, count } = {}) {
    const flags = (up ? 0x01 : 0) | (uv ? 0x04 : 0) | (attested ? 0x40 : 0)
    const cnt = Buffer.alloc(4)
    cnt.writeUInt32BE(count ?? this.count)
    const parts = [crypto.createHash('sha256').update(rpId).digest(), Buffer.from([flags]), cnt]
    if (attested) {
      const len = Buffer.alloc(2)
      len.writeUInt16BE(this.credId.length)
      parts.push(Buffer.alloc(16), len, this.credId, this.cose())
    }
    return Buffer.concat(parts)
  }
  clientData(type, challenge, origin = ORIGIN, extra = {}) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...extra }))
  }
  /** Fields for passkey/register (attestation 'none'). */
  create(challenge, { origin, rpId, uv = true, spki } = {}) {
    if (this.counting) this.count += 1
    return {
      credentialId: this.id,
      clientDataJSON: this.clientData('webauthn.create', challenge, origin).toString('base64url'),
      authenticatorData: this.authData({ rpId, uv, attested: true }).toString('base64url'),
      publicKey: (spki ?? this.publicKey.export({ format: 'der', type: 'spki' })).toString('base64url'),
      publicKeyAlgorithm: this.alg,
    }
  }
  /** Fields for passkey/login or a passkeyAssertion. */
  get(challenge, { origin, rpId, uv = true, up = true, count, type = 'webauthn.get' } = {}) {
    if (this.counting && count === undefined) this.count += 1
    const ad = this.authData({ rpId, uv, up, count })
    const cd = this.clientData(type, challenge, origin)
    const data = Buffer.concat([ad, crypto.createHash('sha256').update(cd).digest()])
    const signature = this.alg === -7 ? crypto.sign('sha256', data, { key: this.privateKey, dsaEncoding: 'der' }) : crypto.sign(null, data, this.privateKey)
    return { credentialId: this.id, clientDataJSON: cd.toString('base64url'), authenticatorData: ad.toString('base64url'), signature: signature.toString('base64url') }
  }
}

/** Registers `auth` on the signed-in account. prf:true unless pin is given. */
export async function registerPasskey(client, key, auth, { pin = null, secondFactor, label = 'test key', mutate } = {}) {
  const opts = await client.post('/api/account/passkey/register/options', {})
  if (opts.status !== 200) throw new Error(opts.text)
  let fields = auth.create(opts.data.challenge)
  if (mutate) fields = mutate(fields, opts.data)
  const body = {
    ...fields,
    label,
    prf: !pin,
    wrappedKey: fakeWrapped(),
    keyProof: await wrapProof(client, key),
    ...(pin ? { pin: { salt: crypto.randomBytes(16).toString('base64url'), kdf: KDF, verifier: verifierOf(`pin:${pin}`) } } : {}),
    ...(secondFactor ? { secondFactor } : {}),
  }
  return { res: await client.post('/api/account/passkey/register', body), options: opts.data, body }
}

export async function passkeyLogin(client, auth, o = {}) {
  const opts = await client.post('/api/account/passkey/login/options', {})
  return client.post('/api/account/passkey/login', auth.get(opts.data.challenge, o))
}
