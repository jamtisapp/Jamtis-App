// Accounts: easy ways in on top of the recovery seed (docs/accounts.md).
//
// Behind XMRPAD_ACCOUNTS (off by default; off means every /api/account/* path
// is a 404 and nothing else changes). An account is keyed by the account
// public key, an Ed25519 key the browser derives from the recovery seed under
// its own domain (XPAD-ACCOUNT-V1). The seed is wrapped in the browser; this
// server stores only ciphertext, salts, KDF parameters and slow hashes of
// login verifiers. Nothing it holds decrypts the seed on its own: the password
// backup needs the password, a PRF passkey needs the authenticator, and the
// PIN fallback needs the PIN (which, being short, is guessable by whoever
// holds the blob — the documented weakness of that fallback).
//
// No dependencies: WebAuthn without a CBOR library (the browser hands us the
// SPKI public key and the authenticator data directly), TOTP from HMAC-SHA1,
// mail by spool file or a local sendmail spawned without a shell.

import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { NETWORK, PORT } from './config.js'
import { openAccountsDb } from './db.js'
import { publicKeyFromRaw } from './ops.js'

export const ACCOUNT_DOMAIN = 'XPAD-ACCOUNT-V1'
export const ACTION_DOMAIN = 'XPAD-ACCOUNT-ACTION-V1'

/** Browser-side password (and PIN) KDF. Measured: 145-162 ms in WASM on a
 *  2025 laptop core; docs/accounts.md has the guess-cost table. */
export const PASSWORD_KDF = Object.freeze({ alg: 'argon2id', v: 19, m: 65536, t: 3, p: 1 })
const KDF_BOUNDS = { mMin: 65536, mMax: 1048576, tMin: 3, tMax: 10, pMin: 1, pMax: 4 }

/** Server-side slow hash of a verifier. The input is already a 256-bit
 *  Argon2id output, so this is depth, not the main cost: OWASP's minimum
 *  Argon2id profile, ~21 ms measured. */
export const SERVER_HASH = Object.freeze({ m: 19456, t: 2, p: 1 })

export const DEFAULTS = Object.freeze({
  challengeTtlMs: 120_000,
  // Keep the account in this browser. Money-moving protections still require
  // their own second factor when enabled, and users can revoke sessions.
  sessionIdleMs: 365 * 24 * 60 * 60 * 1000,
  sessionAbsoluteMs: 400 * 24 * 60 * 60 * 1000,
  maxSessionsPerAccount: 20,
  emailTokenTtlMs: 24 * 60 * 60 * 1000,
  unlockTokenTtlMs: 60 * 60 * 1000,
  emailChangeDelayMs: 24 * 60 * 60 * 1000,
  pinMaxFailures: 5,
  recoveryCodes: 10,
  alertsKept: 200,
  throttleTtlMs: 6 * 60 * 60 * 1000,
})

/** Progressive delay and lockout, per bucket kind. delayAfter failures in,
 *  each further failure doubles the wait (1 s, 2 s, 4 s ...) up to maxDelaySec;
 *  lockAt failures lock the bucket for lockMs. */
export const POLICIES = Object.freeze({
  'login-acct': { delayAfter: 3, maxDelaySec: 60, lockAt: 10, lockMs: 60 * 60 * 1000 },
  'login-net': { delayAfter: 20, maxDelaySec: 30, lockAt: 100, lockMs: 60 * 60 * 1000 },
  '2fa': { delayAfter: 2, maxDelaySec: 30, lockAt: 5, lockMs: 15 * 60 * 1000 },
  'passkey-net': { delayAfter: 20, maxDelaySec: 30, lockAt: 200, lockMs: 15 * 60 * 1000 },
  'key-net': { delayAfter: 20, maxDelaySec: 30, lockAt: 200, lockMs: 15 * 60 * 1000 },
})

/** Outgoing mail quotas: [max, windowMs]. */
const MAIL_QUOTAS = {
  'mail-acct': [6, 60 * 60 * 1000],
  'mail-alert': [30, 60 * 60 * 1000],
  'mail-email': [3, 60 * 60 * 1000],
  'mail-net': [20, 60 * 60 * 1000],
}

/** Sign-in name checks (availability, setup) per network: [max, windowMs]. */
const NAME_QUOTA = [30, 10 * 60 * 1000]

export const GENERIC = {
  login: 'that email, password or code is not right',
  nameLogin: 'wrong sign-in name or password',
  nameTaken: 'That sign-in name is taken',
  locked: 'too many attempts; wait and try again, or use the unlock link sent to the email on the account',
  slow: 'too many attempts; wait and try again',
  mail: 'if that address can be used, a message is on its way to it',
  session: 'sign in first',
  passkey: 'that passkey could not be verified',
  secondFactor: 'a second factor (authenticator code, recovery code or passkey) is needed for this',
}

export class AccountError extends Error {
  constructor(status, message, extra = {}) {
    super(message)
    this.status = status
    this.extra = extra
  }
}

const bad = (message = 'invalid request') => new AccountError(400, message)

// ------------------------------------------------------------ small helpers

const b64u = (buf) => Buffer.from(buf).toString('base64url')
const B64U = /^[A-Za-z0-9_-]*$/
function fromB64u(s, what, { min = 1, max = 8192 } = {}) {
  if (typeof s !== 'string' || !B64U.test(s) || s.length > Math.ceil((max * 4) / 3) + 2) throw bad(`${what} is not valid`)
  const out = Buffer.from(s, 'base64url')
  if (out.length < min || out.length > max) throw bad(`${what} is not valid`)
  return out
}
const sha256 = (...parts) => {
  const h = crypto.createHash('sha256')
  for (const p of parts) h.update(typeof p === 'string' ? Buffer.from(p, 'utf8') : p)
  return h.digest()
}
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest()
function safeEqual(a, b) {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}
const isHex = (s, len) => typeof s === 'string' && s.length === len && /^[0-9a-f]+$/.test(s)

/** The digest an account key signs to prove possession (login, or before
 *  writing a wrapped-key blob). Mirrored in web/js/account-crypto.js. */
export const accountProofDigest = (purpose, challengeBytes) =>
  sha256(ACCOUNT_DOMAIN, Buffer.from([0]), purpose, Buffer.from([0]), challengeBytes)

/** The digest a second factor is bound to for an account security change. */
export const actionDigest = (action, accountPk) => sha256(ACTION_DOMAIN, Buffer.from([0]), action, Buffer.from([0]), accountPk).toString('hex')

/** The PRF extension's evaluation input; the same for every credential. */
export const PRF_SALT = sha256('xmrpad-prf-v1')

/**
 * A second factor as an object, or as the string a header carries: a 6-digit
 * TOTP code, a recovery code (xxxx-xxxx-xxxx), or the JSON of the object form
 * ({"passkeyAssertion":{...}}). Anything else is null (missing).
 */
export function parseFactor(f) {
  if (f && typeof f === 'object') return f
  const s = String(f ?? '').trim()
  if (/^\d{6}$/.test(s)) return { totp: s }
  if (/^[a-z2-7]{4}-?[a-z2-7]{4}-?[a-z2-7]{4}$/i.test(s)) return { recoveryCode: s }
  if (s.startsWith('{') && s.length <= 16384) {
    try {
      const o = JSON.parse(s)
      if (o && typeof o === 'object' && !Array.isArray(o)) return o
    } catch {}
  }
  return null
}

export function normaliseEmail(raw) {
  const e = String(raw ?? '').trim().toLowerCase()
  if (e.length < 6 || e.length > 254 || e.startsWith('-')) return null
  if (!/^[a-z0-9.!#$%&*+/=?^_{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(e)) return null
  return e
}

export const RESERVED_LOGIN_NAMES = Object.freeze(['admin', 'support', 'moonero', 'xmrpad', 'root', 'operator', 'help', 'mod', 'staff'])

/** A private sign-in name, lowercased; null when it breaks the rules. ASCII
 *  only, so no two accepted names can look alike except by case, and case is
 *  folded away. */
export function normaliseLoginName(raw) {
  const n = String(raw ?? '').trim().toLowerCase()
  if (!/^[a-z0-9][a-z0-9._-]{2,23}$/.test(n)) return null
  return n
}

function loginNameOrThrow(raw) {
  const n = normaliseLoginName(raw)
  if (!n) throw bad('a sign-in name is 3 to 24 letters, digits, dots, dashes or underscores, starting with a letter or digit')
  if (RESERVED_LOGIN_NAMES.includes(n)) throw bad('that sign-in name is reserved; pick another')
  return n
}

function checkKdf(k) {
  if (!k || typeof k !== 'object' || k.alg !== 'argon2id' || k.v !== 19) throw bad('kdf must be argon2id v19')
  const { m, t, p } = k
  for (const [v, lo, hi] of [[m, KDF_BOUNDS.mMin, KDF_BOUNDS.mMax], [t, KDF_BOUNDS.tMin, KDF_BOUNDS.tMax], [p, KDF_BOUNDS.pMin, KDF_BOUNDS.pMax]]) {
    if (!Number.isInteger(v) || v < lo || v > hi) throw bad(`kdf parameters must be at least m=${KDF_BOUNDS.mMin} t=${KDF_BOUNDS.tMin} p=1`)
  }
  return { alg: 'argon2id', v: 19, m, t, p }
}

const WRAPPED = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22,4000}$/
function checkWrapped(w) {
  if (typeof w !== 'string' || !WRAPPED.test(w)) throw bad('wrappedKey is not a v1 blob')
  return w
}
function checkVerifier(v) {
  if (!isHex(v, 64)) throw bad('verifier must be 64 hex characters')
  return Buffer.from(v, 'hex')
}
function checkSalt(s) {
  fromB64u(s, 'salt', { min: 16, max: 64 })
  return s
}
function cleanLabel(s, max = 40) {
  const v = String(s ?? '').trim()
  if (v.length > max || /[\u0000-\u001f\u007f<>]/.test(v)) throw bad(`label must be at most ${max} plain characters`)
  return v
}

// ------------------------------------------------------------ slow hashing

const hasArgon2 = typeof crypto.argon2 === 'function'

function argon2id(message, nonce, { m, t, p }) {
  return new Promise((resolve, reject) =>
    crypto.argon2('argon2id', { message, nonce, parallelism: p, tagLength: 32, memory: m, passes: t }, (err, key) => (err ? reject(err) : resolve(key))),
  )
}
const scrypt = (message, salt) =>
  new Promise((resolve, reject) =>
    crypto.scrypt(message, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? reject(e) : resolve(k))),
  )

export async function slowHash(secret, params = SERVER_HASH) {
  const salt = crypto.randomBytes(16)
  if (hasArgon2) return `a2id$${params.m}$${params.t}$${params.p}$${b64u(salt)}$${b64u(await argon2id(secret, salt, params))}`
  return `scrypt$15$8$1$${b64u(salt)}$${b64u(await scrypt(secret, salt))}`
}

export async function slowVerify(secret, stored) {
  const parts = String(stored ?? '').split('$')
  if (parts.length !== 6) return false
  const salt = Buffer.from(parts[4], 'base64url')
  const want = Buffer.from(parts[5], 'base64url')
  let got
  if (parts[0] === 'a2id' && hasArgon2) got = await argon2id(secret, salt, { m: Number(parts[1]), t: Number(parts[2]), p: Number(parts[3]) })
  else if (parts[0] === 'scrypt') got = await scrypt(secret, salt)
  else return false
  return safeEqual(got, want)
}

// ------------------------------------------------------------ TOTP (RFC 6238)

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
export function base32Encode(buf) {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of buf) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31]
  return out
}
export function base32Decode(str) {
  const s = String(str).toUpperCase().replace(/[\s=-]/g, '')
  let bits = 0
  let value = 0
  const out = []
  for (const c of s) {
    const i = B32.indexOf(c)
    if (i < 0) throw new Error('not base32')
    value = (value << 5) | i
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

export const TOTP = Object.freeze({ periodSec: 30, digits: 6, window: 1, algorithm: 'SHA1' })
export const totpStep = (nowMs) => Math.floor(nowMs / 1000 / TOTP.periodSec)

export function totpAt(secret, step, digits = TOTP.digits) {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const mac = crypto.createHmac('sha1', secret).update(counter).digest()
  const off = mac[mac.length - 1] & 15
  const bin = ((mac[off] & 0x7f) << 24) | (mac[off + 1] << 16) | (mac[off + 2] << 8) | mac[off + 3]
  return String(bin % 10 ** digits).padStart(digits, '0')
}

export const otpauthUri = (secretB32, label = 'jamtis account', issuer = 'jamtis') =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(label)}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`

// ------------------------------------------------------------ WebAuthn

export const COSE = Object.freeze({ ES256: -7, EdDSA: -8, RS256: -257 })

/** authenticatorData: rpIdHash(32) flags(1) signCount(4) [attested credential data] [extensions]. */
export function parseAuthData(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 37) throw new Error('authenticatorData is too short')
  const flags = buf[32]
  const out = {
    rpIdHash: buf.subarray(0, 32),
    flags,
    up: Boolean(flags & 0x01),
    uv: Boolean(flags & 0x04),
    at: Boolean(flags & 0x40),
    ed: Boolean(flags & 0x80),
    signCount: buf.readUInt32BE(33),
  }
  if (out.at) {
    if (buf.length < 55) throw new Error('attested credential data is truncated')
    const len = buf.readUInt16BE(53)
    if (buf.length < 55 + len) throw new Error('credential id is truncated')
    out.credentialId = buf.subarray(55, 55 + len)
    out.coseKey = buf.subarray(55 + len)
  }
  return out
}

export function importCredentialKey(spki, alg) {
  let key
  try {
    key = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' })
  } catch {
    throw bad('publicKey is not an SPKI public key')
  }
  const d = key.asymmetricKeyDetails ?? {}
  if (alg === COSE.ES256 && key.asymmetricKeyType === 'ec' && d.namedCurve === 'prime256v1') return key
  if (alg === COSE.EdDSA && key.asymmetricKeyType === 'ed25519') return key
  if (alg === COSE.RS256 && key.asymmetricKeyType === 'rsa' && d.modulusLength >= 2048) return key
  throw bad('publicKeyAlgorithm must be -7 (ES256), -8 (EdDSA) or -257 (RS256) and match the key')
}

/** Ties the SPKI key the browser reported to the COSE key inside the signed
 *  authenticator data, without a CBOR parser: the coordinates appear in the
 *  COSE map as byte strings under fixed labels (-2 x, -3 y; -1 n for RSA). */
export function coseMatchesKey(cose, key, alg) {
  const jwk = key.export({ format: 'jwk' })
  const has = (prefix, b64) => cose.indexOf(Buffer.concat([Buffer.from(prefix), Buffer.from(b64, 'base64url')])) !== -1
  if (alg === COSE.ES256) return has([0x21, 0x58, 0x20], jwk.x) && has([0x22, 0x58, 0x20], jwk.y)
  if (alg === COSE.EdDSA) return has([0x21, 0x58, 0x20], jwk.x)
  if (alg === COSE.RS256) return cose.indexOf(Buffer.from(jwk.n, 'base64url')) !== -1
  return false
}

export function verifyAssertionSignature(key, alg, authData, clientDataJSON, signature) {
  const data = Buffer.concat([authData, sha256(clientDataJSON)])
  try {
    if (alg === COSE.EdDSA) return crypto.verify(null, data, key, signature)
    if (alg === COSE.ES256) return crypto.verify('sha256', data, { key, dsaEncoding: 'der' }, signature)
    if (alg === COSE.RS256) return crypto.verify('sha256', data, key, signature)
  } catch {
    return false
  }
  return false
}

// ------------------------------------------------------------ throttle

/**
 * Failure counters for logins and second factors. Keys are HMACs under a
 * per-process key that never leaves memory, of an account pseudonym or of the
 * rate limiter's own per-boot client pseudonym: never an address, never an
 * email. Entries expire within hours (throttleTtlMs) and are never written to
 * disk or logs; a restart forgets them all.
 */
export class Throttle {
  constructor({ now = Date.now, ttlMs = DEFAULTS.throttleTtlMs, policies = POLICIES } = {}) {
    this.now = now
    this.ttlMs = ttlMs
    this.policies = policies
    this.key = crypto.randomBytes(32)
    this.map = new Map()
  }

  #id(kind, id) {
    return `${kind}:${hmac(this.key, String(id)).toString('base64url')}`
  }

  #sweep(t) {
    if (this.map.size < 1000 && (this.lastSweep ?? 0) + 60_000 > t) return
    this.lastSweep = t
    for (const [k, e] of this.map) if (e.touched + this.ttlMs < t && !(e.lockedUntil > t)) this.map.delete(k)
  }

  /** { delayed, locked, retryAfterSec }. A null id (no client to key on) is never limited. */
  check(kind, id) {
    const t = this.now()
    this.#sweep(t)
    if (id == null) return { delayed: false, locked: false, retryAfterSec: 0 }
    const e = this.map.get(this.#id(kind, id))
    if (!e || e.touched + this.ttlMs < t) return { delayed: false, locked: false, retryAfterSec: 0 }
    const locked = e.lockedUntil > t
    const delayed = e.nextAt > t
    const until = Math.max(delayed ? e.nextAt : 0, locked ? e.lockedUntil : 0)
    return { delayed, locked, retryAfterSec: until > t ? Math.ceil((until - t) / 1000) : 0 }
  }

  /** Count one failure; true when this failure locked the bucket. */
  fail(kind, id) {
    if (id == null) return false
    const policy = this.policies[kind]
    const t = this.now()
    const k = this.#id(kind, id)
    const e = this.map.get(k) ?? { fails: 0, nextAt: 0, lockedUntil: 0, touched: t }
    if (e.touched + this.ttlMs < t) Object.assign(e, { fails: 0, nextAt: 0, lockedUntil: 0 })
    e.fails += 1
    e.touched = t
    if (e.fails >= policy.delayAfter) e.nextAt = t + Math.min(2 ** (e.fails - policy.delayAfter), policy.maxDelaySec) * 1000
    let lockedNow = false
    if (e.fails >= policy.lockAt && !(e.lockedUntil > t)) {
      e.lockedUntil = t + policy.lockMs
      lockedNow = true
    }
    this.map.set(k, e)
    return lockedNow
  }

  clear(kind, id) {
    if (id != null) this.map.delete(this.#id(kind, id))
  }

  /** Sliding-window quota (outgoing mail). False when over. */
  quota(kind, id, max, windowMs) {
    if (id == null) return true
    const t = this.now()
    const k = this.#id(kind, id)
    const e = this.map.get(k) ?? { hits: [], touched: t, lockedUntil: 0 }
    e.hits = e.hits.filter((h) => h + windowMs > t)
    e.touched = t
    this.map.set(k, e)
    if (e.hits.length >= max) return false
    e.hits.push(t)
    return true
  }
}

// ------------------------------------------------------------ mail

const MAIL_SAFE = (s) => String(s).replace(/[\r\n\u0000]+/g, ' ')

export function composeEml({ from, to, subject, text, now = Date.now() }) {
  const domain = (String(from).match(/@([A-Za-z0-9.-]+)/) ?? [])[1] ?? 'localhost'
  return [
    `From: ${MAIL_SAFE(from)}`,
    `To: <${MAIL_SAFE(to)}>`,
    `Subject: ${MAIL_SAFE(subject)}`,
    `Date: ${new Date(now).toUTCString()}`,
    `Message-ID: <${crypto.randomBytes(12).toString('hex')}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    'Auto-Submitted: auto-generated',
    '',
    String(text).replace(/\r?\n/g, '\r\n'),
    '',
  ].join('\r\n')
}

/**
 * mode 'spool': one .eml file per message in spoolDir (stagenet default).
 * mode 'sendmail': spawn the configured binary with an argument array, never a
 *   shell; the recipient is the last argument and has already passed
 *   normaliseEmail (no whitespace, no leading '-').
 * mode 'off': nothing is sent; email logins are refused.
 * mode 'memory': kept in `sent` (tests).
 */
export function makeMailer({ mode = 'off', spoolDir = 'data/mail-spool', sendmail = '', sendmailArgs = ['-i'], from = 'jamtis <no-reply@localhost>', now = Date.now } = {}) {
  const sent = []
  return {
    mode,
    sent,
    async send({ to, subject, text }) {
      if (!normaliseEmail(to)) throw new Error('refusing to mail an invalid address')
      const eml = composeEml({ from, to, subject, text, now: now() })
      if (mode === 'memory') {
        sent.push({ to, subject, text, eml })
        return true
      }
      if (mode === 'spool') {
        mkdirSync(spoolDir, { recursive: true })
        const name = `${now()}-${crypto.randomBytes(6).toString('hex')}.eml`
        writeFileSync(join(spoolDir, name), eml, { mode: 0o600 })
        return true
      }
      if (mode === 'sendmail') {
        return await new Promise((resolve, reject) => {
          const child = spawn(sendmail, [...sendmailArgs, to], { shell: false, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
          const timer = setTimeout(() => child.kill(), 30_000)
          child.on('error', (e) => {
            clearTimeout(timer)
            reject(new Error(`sendmail could not start (${e.code ?? 'error'})`))
          })
          child.on('close', (code) => {
            clearTimeout(timer)
            code === 0 ? resolve(true) : reject(new Error(`sendmail exited with ${code}`))
          })
          child.stdin.end(eml)
        })
      }
      return false
    },
  }
}

// ------------------------------------------------------------ at-rest sealing

class Sealer {
  constructor(secret) {
    const k = (info) => Buffer.from(crypto.hkdfSync('sha256', secret, 'xmrpad-accounts-v1', info, 32))
    this.enc = k('seal')
    this.lookup = k('email-lookup')
    this.csrf = k('csrf')
    this.recovery = k('recovery-codes')
    this.fakeSalt = k('fake-salt')
    this.handle = k('user-handle')
    this.pepper = k('verifier-pepper')
    this.loginName = k('login-name-lookup')
  }
  seal(plain, aad) {
    const iv = crypto.randomBytes(12)
    const c = crypto.createCipheriv('aes-256-gcm', this.enc, iv)
    c.setAAD(Buffer.from(aad))
    const ct = Buffer.concat([c.update(Buffer.from(plain)), c.final(), c.getAuthTag()])
    return `v1.${b64u(iv)}.${b64u(ct)}`
  }
  open(blob, aad) {
    const [v, iv, ct] = String(blob).split('.')
    if (v !== 'v1') throw new Error('unknown seal version')
    const raw = Buffer.from(ct, 'base64url')
    const d = crypto.createDecipheriv('aes-256-gcm', this.enc, Buffer.from(iv, 'base64url'))
    d.setAAD(Buffer.from(aad))
    d.setAuthTag(raw.subarray(raw.length - 16))
    return Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()])
  }
  emailHmac(email) {
    return hmac(this.lookup, email).toString('hex')
  }
  loginNameHmac(name) {
    return hmac(this.loginName, name).toString('hex')
  }
}

export function parseSecret(raw) {
  const s = String(raw ?? '').trim()
  let b = null
  if (/^[0-9a-fA-F]{64,}$/.test(s)) b = Buffer.from(s, 'hex')
  else if (/^[A-Za-z0-9+/_=-]{43,}$/.test(s)) b = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  if (!b || b.length < 32) throw new Error('XMRPAD_ACCOUNT_SECRET must be at least 32 random bytes, as hex or base64')
  return b
}

// ------------------------------------------------------------ the service

let active = null

export class Accounts {
  /**
   * @param {object} o
   * @param {import('node:sqlite').DatabaseSync} o.db  from openAccountsDb
   * @param {Buffer} o.secret  XMRPAD_ACCOUNT_SECRET (>= 32 bytes)
   * @param {string} o.origin  XMRPAD_PUBLIC_ORIGIN, e.g. https://xmrpad.example
   */
  constructor({ db, secret, origin, mailer = makeMailer(), now = Date.now, serverHash = SERVER_HASH, policies = POLICIES, options = {} }) {
    this.db = db
    this.sealer = new Sealer(secret)
    const u = new URL(origin)
    this.origin = u.origin
    this.rpId = u.hostname
    this.rpIdHash = sha256(this.rpId)
    this.secure = u.protocol === 'https:'
    this.cookieName = this.secure ? '__Host-xmrpad-session' : 'xmrpad-session'
    this.allowedOrigins = new Set([this.origin, ...(options.extraOrigins ?? [])])
    this.mailer = mailer
    this.now = now
    this.serverHash = serverHash
    this.opt = { ...DEFAULTS, ...options }
    this.throttle = new Throttle({ now, policies, ttlMs: this.opt.throttleTtlMs })
    this.challenges = new Map()
    this.pending = new Set()
    this.ready = slowHash(crypto.randomBytes(32), serverHash).then((h) => (this.dummyHash = h))
    active = this
  }

  /** Public account capabilities. Transport type and configuration stay private. */
  status() {
    return { enabled: true, mailEnabled: this.mailer.mode !== 'off' }
  }

  /** Resolves once queued mail has been handed to the transport (tests). */
  async idle() {
    while (this.pending.size) await Promise.allSettled([...this.pending])
  }

  // ---------------------------------------------------------------- HTTP

  /**
   * One request under /api/account/. Returns { status, headers, body }, always
   * JSON; authored refusals never throw. Unexpected errors propagate to the
   * server's generic 500 with a request id.
   */
  async handle(req, url, { limiter = null } = {}) {
    const method = req.method ?? 'GET'
    const route = ROUTES[`${method} ${url.pathname}`]
    const headers = {}
    if (!route) return { status: 404, headers, body: { success: false, error: `no route for ${method} ${url.pathname}` } }
    const ctx = { req, url, headers, net: limiter?.clientKey?.(req) ?? null, session: null }
    try {
      await this.ready
      const origin = req.headers.origin
      if (origin !== undefined && !this.allowedOrigins.has(origin)) throw new AccountError(403, 'cross-site request refused')
      let body = {}
      if (method === 'POST') {
        if (origin === undefined) throw new AccountError(403, 'cross-site request refused')
        if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) throw new AccountError(415, 'send application/json')
        body = await readJson(req)
      }
      if (route.session) {
        ctx.session = this.#session(req)
        if (!ctx.session) throw new AccountError(401, GENERIC.session)
        if (method === 'POST' && !safeEqual(String(req.headers['x-xmrpad-csrf'] ?? ''), this.#csrf(ctx.session.token))) {
          throw new AccountError(403, 'missing or wrong x-xmrpad-csrf header')
        }
      }
      const data = await route.fn.call(this, ctx, body)
      return { status: 200, headers, body: { success: true, data } }
    } catch (err) {
      if (!(err instanceof AccountError)) throw err
      if (err.extra?.retryAfterSec) headers['retry-after'] = String(err.extra.retryAfterSec)
      return { status: err.status, headers, body: { success: false, error: err.message, ...err.extra } }
    }
  }

  // ---------------------------------------------------------------- challenges

  #issue(purpose, data = {}) {
    const t = this.now()
    if (this.challenges.size > 1000) for (const [k, e] of this.challenges) if (e.expiresAt < t) this.challenges.delete(k)
    while (this.challenges.size >= 20_000) this.challenges.delete(this.challenges.keys().next().value)
    const challenge = b64u(crypto.randomBytes(32))
    const expiresAt = t + this.opt.challengeTtlMs
    this.challenges.set(challenge, { purpose, expiresAt, ...data })
    return { challenge, expiresAt }
  }

  /** Single use: removed on the first look, whatever the outcome. */
  #take(challenge, purpose) {
    if (typeof challenge !== 'string') return null
    const e = this.challenges.get(challenge)
    if (!e) return null
    this.challenges.delete(challenge)
    if (e.purpose !== purpose || e.expiresAt < this.now()) return null
    return e
  }

  // ---------------------------------------------------------------- sessions

  #csrf(token) {
    return hmac(this.sealer.csrf, token).toString('base64url')
  }

  #readCookie(req) {
    const raw = String(req.headers.cookie ?? '')
    for (const part of raw.split(';')) {
      const i = part.indexOf('=')
      if (i > 0 && part.slice(0, i).trim() === this.cookieName) {
        const v = part.slice(i + 1).trim()
        return /^[A-Za-z0-9_-]{43}$/.test(v) ? v : null
      }
    }
    return null
  }

  #session(req) {
    const token = this.#readCookie(req)
    if (!token) return null
    const hash = sha256(token).toString('hex')
    const row = this.db.prepare('SELECT * FROM account_sessions WHERE token_hash = ?').get(hash)
    const t = this.now()
    if (!row) return null
    if (row.expires_at <= t || row.last_seen_at + this.opt.sessionIdleMs <= t) {
      this.db.prepare('DELETE FROM account_sessions WHERE token_hash = ?').run(hash)
      return null
    }
    if (t - row.last_seen_at > 60_000) this.db.prepare('UPDATE account_sessions SET last_seen_at = ? WHERE token_hash = ?').run(t, hash)
    return { token, hash, id: row.public_id, accountPk: row.account_pk, method: row.method, createdAt: row.created_at, expiresAt: row.expires_at }
  }

  #cookie(token, maxAgeSec) {
    return `${this.cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${this.secure ? '; Secure' : ''}`
  }

  /** A fresh token at every login; any token the browser presented is revoked
   *  first, so a planted (fixated) cookie never becomes a signed-in session. */
  #startSession(ctx, accountPk, method) {
    const t = this.now()
    const presented = this.#readCookie(ctx.req)
    if (presented) this.db.prepare('DELETE FROM account_sessions WHERE token_hash = ?').run(sha256(presented).toString('hex'))
    this.db.prepare('DELETE FROM account_sessions WHERE account_pk = ? AND (expires_at <= ? OR last_seen_at <= ?)').run(accountPk, t, t - this.opt.sessionIdleMs)
    const token = b64u(crypto.randomBytes(32))
    const publicId = b64u(crypto.randomBytes(9))
    const expiresAt = t + this.opt.sessionAbsoluteMs
    this.db
      .prepare('INSERT INTO account_sessions (token_hash, public_id, account_pk, method, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(sha256(token).toString('hex'), publicId, accountPk, method, t, t, expiresAt)
    this.db
      .prepare(
        'DELETE FROM account_sessions WHERE account_pk = ? AND token_hash NOT IN (SELECT token_hash FROM account_sessions WHERE account_pk = ? ORDER BY created_at DESC LIMIT ?)',
      )
      .run(accountPk, accountPk, this.opt.maxSessionsPerAccount)
    ctx.headers['set-cookie'] = this.#cookie(token, Math.floor(this.opt.sessionAbsoluteMs / 1000))
    this.alert(accountPk, 'login', { method })
    return { accountPk, csrf: this.#csrf(token), session: { id: publicId, method, expiresAt } }
  }

  /** For other modules (Part B): the signed-in account of a request, or null.
   *  Does not check CSRF; state-changing callers must use requireSession. */
  sessionFromRequest(req) {
    const s = this.#session(req)
    return s ? { accountPk: s.accountPk, sessionId: s.id, method: s.method } : null
  }

  /** Cookie + CSRF header + allowed Origin, as every state-changing account
   *  endpoint requires. Throws AccountError (status 401/403). */
  requireSession(req) {
    const origin = req.headers.origin
    if (!origin || !this.allowedOrigins.has(origin)) throw new AccountError(403, 'cross-site request refused')
    const s = this.#session(req)
    if (!s) throw new AccountError(401, GENERIC.session)
    if (!safeEqual(String(req.headers['x-xmrpad-csrf'] ?? ''), this.#csrf(s.token))) throw new AccountError(403, 'missing or wrong x-xmrpad-csrf header')
    return { accountPk: s.accountPk, sessionId: s.id, method: s.method }
  }

  // ---------------------------------------------------------------- at-rest wrapping of client material

  /** Verifiers are peppered with a key derived from XMRPAD_ACCOUNT_SECRET
   *  before the slow hash, and wrapped-key blobs are sealed under it: a copy
   *  of the database alone gives nothing to test password or PIN guesses
   *  against. With the secret too, guessing costs what docs/accounts.md says. */
  #hashVerifier(v) {
    return slowHash(hmac(this.sealer.pepper, v), this.serverHash)
  }

  #checkVerifierHash(v, stored) {
    return slowVerify(hmac(this.sealer.pepper, v), stored)
  }

  #sealBlob(blob, context) {
    return this.sealer.seal(blob, `blob|${context}`)
  }

  #openBlob(stored, context) {
    return this.sealer.open(stored, `blob|${context}`).toString('utf8')
  }

  // ---------------------------------------------------------------- account rows

  #account(pk) {
    return isHex(pk, 64) ? this.db.prepare('SELECT * FROM accounts WHERE account_pk = ?').get(pk) : undefined
  }

  #ensureAccount(pk) {
    if (this.#account(pk)) return false
    const handle = hmac(this.sealer.handle, pk).subarray(0, 16)
    this.db.prepare('INSERT INTO accounts (account_pk, user_handle, created_at) VALUES (?, ?, ?)').run(pk, b64u(handle), this.now())
    return true
  }

  #passkeys(pk) {
    return this.db.prepare('SELECT * FROM account_passkeys WHERE account_pk = ? ORDER BY created_at').all(pk)
  }

  /** TOTP enabled, or at least one passkey. */
  hasSecondFactor(accountPk) {
    const row = this.#account(accountPk)
    if (!row) return false
    return Boolean(row.totp_enabled_at) || this.#passkeys(accountPk).length > 0
  }

  #emailOf(row) {
    if (!row?.email_enc || !row.email_verified_at) return null
    return this.sealer.open(row.email_enc, `email|${row.account_pk}`).toString('utf8')
  }

  #settleDueEmailChanges() {
    const t = this.now()
    const due = this.db
      .prepare('SELECT account_pk, pending_email_hmac, pending_email_enc FROM accounts WHERE pending_verified_at IS NOT NULL AND pending_effective_at <= ?')
      .all(t)
    for (const r of due) {
      const taken = this.db.prepare('SELECT 1 FROM accounts WHERE email_hmac = ? AND account_pk != ?').get(r.pending_email_hmac, r.account_pk)
      if (taken) {
        this.db.prepare('UPDATE accounts SET pending_email_hmac = NULL, pending_email_enc = NULL, pending_verified_at = NULL, pending_effective_at = NULL WHERE account_pk = ?').run(r.account_pk)
        continue
      }
      const plain = this.sealer.open(r.pending_email_enc, `pending|${r.account_pk}`)
      this.db
        .prepare(
          'UPDATE accounts SET email_hmac = ?, email_enc = ?, email_verified_at = ?, pending_email_hmac = NULL, pending_email_enc = NULL, pending_verified_at = NULL, pending_effective_at = NULL WHERE account_pk = ?',
        )
        .run(r.pending_email_hmac, this.sealer.seal(plain, `email|${r.account_pk}`), t, r.account_pk)
      this.alert(r.account_pk, 'security-change', { change: 'email changed' })
    }
  }

  // ---------------------------------------------------------------- mail + alerts

  #queue(promise) {
    const p = promise
      .catch((err) => console.error(`[xmrpad] account mail not delivered: ${String(err?.message ?? err).slice(0, 120)}`))
      .finally(() => this.pending.delete(p))
    this.pending.add(p)
  }

  /** kind: the per-account quota drawn from. perEmail: also the per-address
   *  quota, for mail a stranger can trigger (recover, address-taken notice). */
  #mail(row, to, subject, lines, { kind = 'mail-acct', perEmail = false } = {}) {
    if (!to || this.mailer.mode === 'off') return
    if (perEmail && !this.throttle.quota('mail-email', this.sealer.emailHmac(to), ...MAIL_QUOTAS['mail-email'])) return
    if (row && !this.throttle.quota(kind, row.account_pk, ...MAIL_QUOTAS[kind])) return
    let code = null
    try {
      code = row?.anti_phishing_enc ? this.sealer.open(row.anti_phishing_enc, `phish|${row.account_pk}`).toString('utf8') : null
    } catch {}
    const footer = code
      ? [``, `Your anti-phishing code: ${code}`, `A message claiming to be from jamtis without this exact code is not from us.`]
      : [``, `You have not set an anti-phishing code. Set one on your security page; every real jamtis email will then show it.`]
    const text = [...lines, ...footer, ``, `jamtis never asks for your recovery seed, password or codes by email.`].join('\n')
    this.#queue(Promise.resolve().then(() => this.mailer.send({ to, subject: `jamtis: ${subject}`, text })))
  }

  #link(kind, token) {
    return `${this.origin}/account.html#${kind}=${token}`
  }

  /**
   * Record an alert for an account: always in-app, and by email when a
   * verified address is set. kind is a short identifier ('login',
   * 'passkey-added', 'security-change', 'withdrawal-requested', ...); details
   * is a small plain object shown to the user. Never put addresses of the
   * user's network, emails or secrets in details. Returns the alert id, or
   * null for an unknown account.
   */
  alert(accountPk, kind, details = {}) {
    const row = this.#account(accountPk)
    if (!row) return null
    const k = String(kind).slice(0, 40).replace(/[^a-z0-9.-]/gi, '-')
    let d = JSON.stringify(details ?? {})
    if (d.length > 1000) d = JSON.stringify({ note: 'details too long to keep' })
    const t = this.now()
    const id = Number(this.db.prepare('INSERT INTO account_alerts (account_pk, kind, details, created_at) VALUES (?, ?, ?, ?)').run(accountPk, k, d, t).lastInsertRowid)
    this.db
      .prepare('DELETE FROM account_alerts WHERE account_pk = ? AND id NOT IN (SELECT id FROM account_alerts WHERE account_pk = ? ORDER BY id DESC LIMIT ?)')
      .run(accountPk, accountPk, this.opt.alertsKept)
    const lines = [`Security alert on your jamtis account: ${k}.`, `When: ${new Date(t).toISOString()}`]
    for (const [key, v] of Object.entries(details ?? {})) lines.push(`${key}: ${String(typeof v === 'object' ? JSON.stringify(v) : v).slice(0, 200)}`)
    lines.push('', 'If this was not you, sign in, revoke your other sessions and freeze withdrawals.')
    this.#mail(row, this.#emailOf(row), `alert: ${k}`, lines, { kind: 'mail-alert' })
    return id
  }

  // ---------------------------------------------------------------- tokens

  #token(accountPk, kind, ref, ttlMs) {
    const token = b64u(crypto.randomBytes(32))
    this.db
      .prepare('INSERT INTO account_tokens (token_hash, account_pk, kind, ref, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(sha256(token).toString('hex'), accountPk, kind, ref, this.now() + ttlMs)
    return token
  }

  #useToken(token, kind) {
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null
    const hash = sha256(token).toString('hex')
    const row = this.db.prepare('SELECT * FROM account_tokens WHERE token_hash = ?').get(hash)
    if (!row || row.kind !== kind || row.used_at || row.expires_at <= this.now()) return null
    const r = this.db.prepare('UPDATE account_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').run(this.now(), hash)
    return r.changes === 1 ? row : null
  }

  // ---------------------------------------------------------------- key proof

  #verifyKeyProof(accountPk, proof, purpose, boundPk = null) {
    if (!isHex(accountPk, 64)) throw bad('accountPk must be 64 hex characters')
    const entry = this.#take(proof?.challenge, `key:${purpose}`)
    if (!entry || (entry.accountPk && entry.accountPk !== (boundPk ?? accountPk))) throw new AccountError(401, 'that key proof is not valid')
    if (!isHex(proof?.signature, 128)) throw new AccountError(401, 'that key proof is not valid')
    let ok = false
    try {
      ok = crypto.verify(null, accountProofDigest(purpose, Buffer.from(proof.challenge, 'base64url')), publicKeyFromRaw(Buffer.from(accountPk, 'hex')), Buffer.from(proof.signature, 'hex'))
    } catch {
      ok = false
    }
    if (!ok) throw new AccountError(401, 'that key proof is not valid')
  }

  // ---------------------------------------------------------------- TOTP + recovery

  #checkTotp(row, code) {
    if (!row?.totp_enabled_at || !row.totp_secret_enc || !/^\d{6}$/.test(String(code ?? ''))) return false
    const secret = this.sealer.open(row.totp_secret_enc, `totp|${row.account_pk}`)
    const step = totpStep(this.now())
    for (let d = -TOTP.window; d <= TOTP.window; d++) {
      const s = step + d
      if (s <= row.totp_last_step) continue
      if (safeEqual(totpAt(secret, s), String(code))) {
        // A code works once: the step is recorded, and every step up to it is spent.
        const r = this.db.prepare('UPDATE accounts SET totp_last_step = ? WHERE account_pk = ? AND totp_last_step < ?').run(s, row.account_pk, s)
        return r.changes === 1
      }
    }
    return false
  }

  #recoveryHash(code) {
    const norm = String(code ?? '').toUpperCase().replace(/[\s-]/g, '')
    if (!/^[A-Z2-7]{12}$/.test(norm)) return null
    return hmac(this.sealer.recovery, norm).toString('hex')
  }

  #useRecoveryCode(accountPk, code) {
    const h = this.#recoveryHash(code)
    if (!h) return false
    const r = this.db.prepare('UPDATE account_recovery_codes SET used_at = ? WHERE code_hash = ? AND account_pk = ? AND used_at IS NULL').run(this.now(), h, accountPk)
    if (r.changes === 1) this.alert(accountPk, 'recovery-code-used', { left: this.#recoveryLeft(accountPk) })
    return r.changes === 1
  }

  #recoveryLeft(accountPk) {
    return this.db.prepare('SELECT COUNT(*) AS n FROM account_recovery_codes WHERE account_pk = ? AND used_at IS NULL').get(accountPk).n
  }

  #newRecoveryCodes(accountPk) {
    this.db.prepare('DELETE FROM account_recovery_codes WHERE account_pk = ?').run(accountPk)
    const codes = []
    for (let i = 0; i < this.opt.recoveryCodes; i++) {
      const c = base32Encode(crypto.randomBytes(8)).slice(0, 12)
      codes.push(`${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8)}`.toLowerCase())
      this.db.prepare('INSERT INTO account_recovery_codes (code_hash, account_pk, created_at) VALUES (?, ?, ?)').run(this.#recoveryHash(c), accountPk, this.now())
    }
    return codes
  }

  /** Recovery codes come with the first second factor, when none are left. */
  #codesIfFirst(accountPk) {
    return this.#recoveryLeft(accountPk) === 0 ? this.#newRecoveryCodes(accountPk) : undefined
  }

  // ---------------------------------------------------------------- second factor

  /**
   * A passkey challenge bound to (accountPk, boundDigestHex). The browser runs
   * navigator.credentials.get with it; the assertion then goes to
   * verifySecondFactor with the same digest.
   */
  secondFactorChallenge(accountPk, boundDigestHex) {
    if (!isHex(boundDigestHex, 64)) throw bad('digest must be 64 lowercase hex characters')
    const { challenge, expiresAt } = this.#issue('2fa', { accountPk, digest: boundDigestHex })
    return {
      challenge,
      expiresAt,
      rpId: this.rpId,
      timeout: this.opt.challengeTtlMs,
      userVerification: 'preferred',
      allowCredentials: this.#passkeys(accountPk).map((p) => ({ type: 'public-key', id: p.credential_id })),
      digest: boundDigestHex,
    }
  }

  /**
   * The second-factor check other modules call (docs/accounts.md, "For Part B").
   * factor: { totp: '123456' } | { recoveryCode: 'abcd-efgh-ijkl' } |
   *         { passkeyAssertion: { credentialId, clientDataJSON, authenticatorData, signature } }
   * A TOTP or recovery code works once. A passkey assertion must answer a
   * challenge from secondFactorChallenge(accountPk, boundDigestHex), so it is
   * bound to that exact operation; TOTP codes cannot carry a binding.
   * Resolves { ok: true, method } or { ok: false, reason, retryAfterSec? }.
   */
  async verifySecondFactor(accountPk, rawFactor, boundDigestHex) {
    await this.ready
    const factor = parseFactor(rawFactor)
    const row = this.#account(accountPk)
    if (!row) return { ok: false, reason: 'no-account' }
    if (!isHex(boundDigestHex, 64)) return { ok: false, reason: 'bad-digest' }
    const gate = this.throttle.check('2fa', accountPk)
    if (gate.delayed || gate.locked) return { ok: false, reason: 'locked', retryAfterSec: gate.retryAfterSec }
    let method = null
    let ok = false
    if (factor?.totp !== undefined) {
      method = 'totp'
      ok = this.#checkTotp(row, factor.totp)
    } else if (factor?.recoveryCode !== undefined) {
      method = 'recovery-code'
      ok = this.#useRecoveryCode(accountPk, factor.recoveryCode)
    } else if (factor?.passkeyAssertion !== undefined) {
      method = 'passkey'
      ok = this.#checkAssertion(factor.passkeyAssertion, { purpose: '2fa', accountPk, digest: boundDigestHex, requireUv: false }).ok
    } else {
      return { ok: false, reason: 'missing' }
    }
    if (!ok) {
      if (this.throttle.fail('2fa', accountPk)) this.alert(accountPk, 'second-factor-locked', { minutes: Math.round(POLICIES['2fa'].lockMs / 60000) })
      return { ok: false, reason: 'wrong' }
    }
    this.throttle.clear('2fa', accountPk)
    return { ok: true, method }
  }

  async #stepUp(accountPk, factor, action) {
    if (!this.hasSecondFactor(accountPk)) return null
    const r = await this.verifySecondFactor(accountPk, factor, actionDigest(action, accountPk))
    if (!r.ok) {
      throw new AccountError(r.reason === 'locked' ? 429 : 403, r.reason === 'locked' ? GENERIC.slow : GENERIC.secondFactor, {
        secondFactorRequired: true,
        action,
        ...(r.retryAfterSec ? { retryAfterSec: r.retryAfterSec } : {}),
      })
    }
    return r.method
  }

  // ---------------------------------------------------------------- WebAuthn checks

  #clientData(b64) {
    const bytes = fromB64u(b64, 'clientDataJSON', { max: 4096 })
    try {
      return { bytes, cd: JSON.parse(bytes.toString('utf8')) }
    } catch {
      throw bad('clientDataJSON is not JSON')
    }
  }

  #checkClientData(cd, type) {
    return cd && cd.type === type && cd.origin === this.origin && cd.crossOrigin !== true
  }

  /**
   * Verifies an assertion against a stored credential. Consumes the challenge
   * named in clientDataJSON whatever the outcome. A sign counter that does not
   * move forward (unless it is 0 now and was 0 before: authenticators that do
   * not count, such as synced platform passkeys) is refused and raises an
   * alert, because two authenticators answering for one credential is what a
   * cloned key looks like.
   */
  #checkAssertion(a, { purpose, accountPk = null, digest = null, requireUv }) {
    const fail = (why) => ({ ok: false, why })
    let parsed
    try {
      const { bytes, cd } = this.#clientData(a?.clientDataJSON)
      const entry = this.#take(cd?.challenge, purpose)
      if (!entry) return fail('challenge')
      if (purpose === '2fa' && (entry.accountPk !== accountPk || entry.digest !== digest)) return fail('binding')
      if (!this.#checkClientData(cd, 'webauthn.get')) return fail('clientData')
      const authData = fromB64u(a.authenticatorData, 'authenticatorData', { min: 37, max: 4096 })
      const signature = fromB64u(a.signature, 'signature', { min: 8, max: 1024 })
      const credentialId = String(a.credentialId ?? '')
      fromB64u(credentialId, 'credentialId', { max: 1023 })
      parsed = { bytes, authData, signature, credentialId }
    } catch (err) {
      if (err instanceof AccountError) return fail('shape')
      throw err
    }
    const row = this.db.prepare('SELECT * FROM account_passkeys WHERE credential_id = ?').get(parsed.credentialId)
    if (!row || (accountPk && row.account_pk !== accountPk)) return fail('credential')
    let ad
    try {
      ad = parseAuthData(parsed.authData)
    } catch {
      return fail('authData')
    }
    if (!safeEqual(ad.rpIdHash, this.rpIdHash)) return fail('rpId')
    if (!ad.up || (requireUv && !ad.uv)) return fail('flags')
    const key = importCredentialKey(Buffer.from(row.public_key, 'base64url'), row.alg)
    if (!verifyAssertionSignature(key, row.alg, parsed.authData, parsed.bytes, parsed.signature)) return fail('signature')
    if ((ad.signCount !== 0 || row.sign_count !== 0) && ad.signCount <= row.sign_count) {
      this.alert(row.account_pk, 'passkey-clone-suspected', { passkey: row.label || row.credential_id.slice(0, 8), storedCount: row.sign_count, presentedCount: ad.signCount })
      return fail('signCount')
    }
    this.db.prepare('UPDATE account_passkeys SET sign_count = ?, last_used_at = ? WHERE credential_id = ?').run(ad.signCount, this.now(), row.credential_id)
    return { ok: true, row }
  }

  // ================================================================ handlers

  // ---- key (seed) login: also how an account comes into existence

  keyChallenge(ctx, body) {
    const purpose = body.purpose ?? 'login'
    if (purpose === 'login') return this.#issue('key:login')
    if (purpose === 'wrap') {
      const s = this.#session(ctx.req)
      if (!s) throw new AccountError(401, GENERIC.session)
      return this.#issue('key:wrap', { accountPk: s.accountPk })
    }
    throw bad("purpose must be 'login' or 'wrap'")
  }

  keyLogin(ctx, body) {
    const gate = this.throttle.check('key-net', ctx.net)
    if (gate.delayed || gate.locked) throw new AccountError(429, GENERIC.slow, { retryAfterSec: gate.retryAfterSec })
    try {
      this.#verifyKeyProof(body.accountPk, { challenge: body.challenge, signature: body.signature }, 'login')
    } catch (err) {
      this.throttle.fail('key-net', ctx.net)
      throw err
    }
    const created = this.#ensureAccount(body.accountPk)
    return { ...this.#startSession(ctx, body.accountPk, 'key'), created }
  }

  // ---- email + password + TOTP

  loginParams(ctx, body) {
    if (body.handle !== undefined && body.email === undefined) {
      const name = normaliseLoginName(body.handle)
      if (!name) throw bad('that is not a sign-in name')
      const lh = this.sealer.loginNameHmac(name)
      const row = this.db.prepare('SELECT pw_salt, pw_kdf FROM accounts WHERE login_name_hmac = ?').get(lh)
      if (row?.pw_salt) return { salt: row.pw_salt, kdf: JSON.parse(row.pw_kdf) }
      return { salt: b64u(hmac(this.sealer.fakeSalt, `name|${lh}`).subarray(0, 16)), kdf: { ...PASSWORD_KDF } }
    }
    const email = normaliseEmail(body.email)
    if (!email) throw bad('that is not an email address')
    this.#settleDueEmailChanges()
    const eh = this.sealer.emailHmac(email)
    const row = this.db.prepare('SELECT pw_salt, pw_kdf FROM accounts WHERE email_hmac = ? AND email_verified_at IS NOT NULL').get(eh)
    if (row?.pw_salt) return { salt: row.pw_salt, kdf: JSON.parse(row.pw_kdf) }
    // No account: a salt that is stable per address and looks like any other.
    return { salt: b64u(hmac(this.sealer.fakeSalt, eh).subarray(0, 16)), kdf: { ...PASSWORD_KDF } }
  }

  async passwordLogin(ctx, body) {
    if (body.handle !== undefined && body.email === undefined) return this.#nameLogin(ctx, body)
    const email = normaliseEmail(body.email)
    if (!email) throw bad('that is not an email address')
    const verifier = checkVerifier(body.verifier)
    const factor = body.recoveryCode !== undefined ? { recoveryCode: body.recoveryCode } : { totp: body.totp }
    if (factor.recoveryCode === undefined && !/^\d{6}$/.test(String(factor.totp ?? ''))) throw bad('enter the 6-digit code from your authenticator app, or a recovery code')
    this.#settleDueEmailChanges()
    const eh = this.sealer.emailHmac(email)
    const net = this.throttle.check('login-net', ctx.net)
    if (net.delayed || net.locked) throw new AccountError(429, GENERIC.slow, { retryAfterSec: net.retryAfterSec })
    const acct = this.throttle.check('login-acct', eh)
    if (acct.delayed) throw new AccountError(429, acct.locked ? GENERIC.locked : GENERIC.slow, { retryAfterSec: acct.retryAfterSec })
    const row = this.db.prepare('SELECT * FROM accounts WHERE email_hmac = ? AND email_verified_at IS NOT NULL').get(eh)
    const failed = () => {
      this.throttle.fail('login-net', ctx.net)
      if (this.throttle.fail('login-acct', eh) && row) this.#sendUnlock(row, 'Too many sign-in attempts were made with your email address. Sign-in by password is paused for an hour.')
      const now = this.throttle.check('login-acct', eh)
      return now.locked ? new AccountError(429, GENERIC.locked, { retryAfterSec: now.retryAfterSec }) : new AccountError(401, GENERIC.login)
    }
    if (acct.locked) {
      // Locked: only a request whose second factor is right gets its password
      // looked at, and every failure reads the same.
      const second = row ? this.#factorOk(row, factor) : false
      const pw = second && (await this.#checkVerifierHash(verifier, row.pw_verifier_hash))
      if (!second || !pw) {
        this.throttle.fail('login-net', ctx.net)
        this.throttle.fail('login-acct', eh)
        throw new AccountError(429, GENERIC.locked, { retryAfterSec: this.throttle.check('login-acct', eh).retryAfterSec })
      }
    } else {
      const pw = await this.#checkVerifierHash(verifier, row?.pw_verifier_hash ?? this.dummyHash)
      if (!row || !row.pw_verifier_hash || !pw) throw failed()
      if (!this.#factorOk(row, factor)) throw failed()
    }
    this.throttle.clear('login-acct', eh)
    return { ...this.#startSession(ctx, row.account_pk, 'password'), wrappedKey: this.#openBlob(row.pw_wrapped, `password|${row.account_pk}`) }
  }

  /**
   * Sign-in name + password. Same throttles and lockout as email, keyed on
   * the name's HMAC; a code is needed only when the account has an
   * authenticator app on. Unknown names, wrong passwords and locked buckets
   * answer identically whether or not the name exists.
   */
  async #nameLogin(ctx, body) {
    const name = normaliseLoginName(body.handle)
    if (!name) throw new AccountError(401, GENERIC.nameLogin)
    const verifier = checkVerifier(body.verifier)
    let factor = null
    if (body.recoveryCode !== undefined && body.recoveryCode !== '') factor = { recoveryCode: body.recoveryCode }
    else if (body.totp !== undefined && body.totp !== '') {
      if (!/^\d{6}$/.test(String(body.totp))) throw bad('the code is the 6 digits from your authenticator app')
      factor = { totp: String(body.totp) }
    }
    const lh = this.sealer.loginNameHmac(name)
    const net = this.throttle.check('login-net', ctx.net)
    if (net.delayed || net.locked) throw new AccountError(429, GENERIC.slow, { retryAfterSec: net.retryAfterSec })
    const acct = this.throttle.check('login-acct', lh)
    if (acct.delayed) throw new AccountError(429, GENERIC.slow, { retryAfterSec: acct.retryAfterSec })
    const row = this.db.prepare('SELECT * FROM accounts WHERE login_name_hmac = ?').get(lh)
    const failed = () => {
      this.throttle.fail('login-net', ctx.net)
      if (this.throttle.fail('login-acct', lh) && row) this.alert(row.account_pk, 'security-change', { change: 'password sign-in paused after too many wrong tries' })
      const now = this.throttle.check('login-acct', lh)
      return now.locked ? new AccountError(429, GENERIC.slow, { retryAfterSec: now.retryAfterSec }) : new AccountError(401, GENERIC.nameLogin)
    }
    if (acct.locked) {
      // Locked: only an account with an authenticator app, and a right code,
      // gets its password looked at; there is no email to send an unlock to.
      const second = row?.totp_enabled_at && factor ? this.#factorOk(row, factor) : false
      const pw = second && (await this.#checkVerifierHash(verifier, row.pw_verifier_hash))
      if (!second || !pw) {
        this.throttle.fail('login-net', ctx.net)
        this.throttle.fail('login-acct', lh)
        throw new AccountError(429, GENERIC.slow, { retryAfterSec: this.throttle.check('login-acct', lh).retryAfterSec })
      }
    } else {
      const pw = await this.#checkVerifierHash(verifier, row?.pw_verifier_hash ?? this.dummyHash)
      if (!row || !row.pw_verifier_hash || !pw) throw failed()
      if (row.totp_enabled_at) {
        // Reached only with the right password, which the next try (with the code) proves anyway.
        if (!factor) throw new AccountError(401, 'enter the 6-digit code from your authenticator app', { secondFactorRequired: true })
        if (!this.#factorOk(row, factor)) throw failed()
      }
    }
    this.throttle.clear('login-acct', lh)
    return { ...this.#startSession(ctx, row.account_pk, 'name+password'), wrappedKey: this.#openBlob(row.pw_wrapped, `password|${row.account_pk}`) }
  }

  loginNameAvailable(ctx, body) {
    if (!this.throttle.quota('name-net', ctx.net, ...NAME_QUOTA)) throw new AccountError(429, GENERIC.slow, { retryAfterSec: Math.ceil(NAME_QUOTA[1] / 1000) })
    const name = normaliseLoginName(body.handle)
    if (!name || RESERVED_LOGIN_NAMES.includes(name)) return { available: false }
    const lh = this.sealer.loginNameHmac(name)
    const s = this.#session(ctx.req)
    const row = this.db.prepare('SELECT account_pk FROM accounts WHERE login_name_hmac = ?').get(lh)
    return { available: !row || row.account_pk === s?.accountPk }
  }

  /**
   * Set or replace the sign-in name and its password. The password is the
   * same one email sign-in uses (one pw_* set per account), so replacing it
   * here replaces it there too. An existing password must be proven first,
   * so a stolen session cookie cannot take over password sign-in.
   */
  async loginNameSetup(ctx, body) {
    const pk = ctx.session.accountPk
    const name = loginNameOrThrow(body.handle)
    if (!this.throttle.quota('name-net', ctx.net, ...NAME_QUOTA)) throw new AccountError(429, GENERIC.slow, { retryAfterSec: Math.ceil(NAME_QUOTA[1] / 1000) })
    const pw = { salt: checkSalt(body.salt), kdf: checkKdf(body.kdf), wrapped: checkWrapped(body.wrappedKey), verifier: checkVerifier(body.verifier) }
    const lh = this.sealer.loginNameHmac(name)
    const owner = this.db.prepare('SELECT account_pk FROM accounts WHERE login_name_hmac = ?').get(lh)
    if (owner && owner.account_pk !== pk) throw new AccountError(409, GENERIC.nameTaken)
    const row = this.#account(pk)
    if (row.pw_verifier_hash) {
      const gate = this.throttle.check('login-acct', `current|${pk}`)
      if (gate.delayed || gate.locked) throw new AccountError(429, GENERIC.slow, { retryAfterSec: gate.retryAfterSec })
      if (!isHex(body.currentVerifier, 64) || !(await this.#checkVerifierHash(Buffer.from(body.currentVerifier, 'hex'), row.pw_verifier_hash))) {
        this.throttle.fail('login-acct', `current|${pk}`)
        throw new AccountError(403, 'your current password is not right', { currentPasswordRequired: true })
      }
      this.throttle.clear('login-acct', `current|${pk}`)
    }
    await this.#stepUp(pk, body.secondFactor, 'login-name-set')
    this.#verifyKeyProof(pk, body.keyProof, 'wrap')
    const hash = await this.#hashVerifier(pw.verifier)
    try {
      this.db
        .prepare('UPDATE accounts SET login_name_hmac = ?, login_name_enc = ?, pw_salt = ?, pw_kdf = ?, pw_verifier_hash = ?, pw_wrapped = ?, pw_updated_at = ? WHERE account_pk = ?')
        .run(lh, this.sealer.seal(name, `login-name|${pk}`), pw.salt, JSON.stringify(pw.kdf), hash, this.#sealBlob(pw.wrapped, `password|${pk}`), this.now(), pk)
    } catch (err) {
      if (/UNIQUE/i.test(String(err?.message))) throw new AccountError(409, GENERIC.nameTaken)
      throw err
    }
    if (row.login_name_hmac && row.login_name_hmac !== lh) this.throttle.clear('login-acct', row.login_name_hmac)
    this.alert(pk, 'security-change', { change: row.login_name_hmac ? 'sign-in name or password changed' : 'sign-in name added' })
    return { set: true }
  }

  /** The second factor at password login, under the same '2fa' bucket as
   *  verifySecondFactor, so codes cannot be guessed faster here. */
  #factorOk(row, factor) {
    const gate = this.throttle.check('2fa', row.account_pk)
    if (gate.delayed || gate.locked) return false
    const ok = factor.recoveryCode !== undefined ? this.#useRecoveryCode(row.account_pk, factor.recoveryCode) : this.#checkTotp(row, factor.totp)
    if (ok) this.throttle.clear('2fa', row.account_pk)
    else this.throttle.fail('2fa', row.account_pk)
    return ok
  }

  #sendUnlock(row, why, perEmail = false) {
    const to = this.#emailOf(row)
    if (!to) return
    const token = this.#token(row.account_pk, 'unlock', '', this.opt.unlockTokenTtlMs)
    this.#mail(row, to, 'unlock your sign-in', [
      why,
      '',
      `To unlock now, open this link within an hour: ${this.#link('unlock', token)}`,
      '',
      'jamtis cannot reset your password: your key is encrypted with it in your browser and we never see either.',
      'If you forgot it, sign in with a passkey or your recovery seed and set a new password from the security page.',
    ], { perEmail })
  }

  recoverRequest(ctx, body) {
    if (this.mailer.mode === 'off') throw new AccountError(503, 'email is not available on this server')
    const email = normaliseEmail(body.email)
    if (!email) throw bad('that is not an email address')
    const eh = this.sealer.emailHmac(email)
    if (this.throttle.quota('mail-net', ctx.net, ...MAIL_QUOTAS['mail-net'])) {
      const row = this.db.prepare('SELECT * FROM accounts WHERE email_hmac = ? AND email_verified_at IS NOT NULL').get(eh)
      if (row) this.#sendUnlock(row, 'Someone (hopefully you) asked for help signing in to jamtis with this address.', true)
    }
    return { message: GENERIC.mail }
  }

  unlock(ctx, body) {
    const t = this.#useToken(body.token, 'unlock')
    if (!t) return { unlocked: false }
    const row = this.#account(t.account_pk)
    if (row?.email_hmac) this.throttle.clear('login-acct', row.email_hmac)
    if (row?.login_name_hmac) this.throttle.clear('login-acct', row.login_name_hmac)
    this.throttle.clear('2fa', t.account_pk)
    this.db.prepare('UPDATE account_passkeys SET pin_failures = 0 WHERE account_pk = ?').run(t.account_pk)
    this.alert(t.account_pk, 'security-change', { change: 'sign-in unlocked by email link' })
    return { unlocked: true }
  }

  async emailSetup(ctx, body) {
    const pk = ctx.session.accountPk
    const email = normaliseEmail(body.email)
    if (!email) throw bad('that is not an email address')
    if (this.mailer.mode === 'off') throw new AccountError(503, 'email is not available on this server')
    const row = this.#account(pk)
    if (!row.totp_enabled_at) throw new AccountError(409, 'turn on an authenticator app (TOTP) first: email sign-in always needs it')
    await this.#stepUp(pk, body.secondFactor, 'email-set')
    const firstPassword = !row.pw_verifier_hash
    let pw = null
    if (firstPassword) {
      this.#verifyKeyProof(pk, body.keyProof, 'wrap')
      pw = { salt: checkSalt(body.salt), kdf: checkKdf(body.kdf), wrapped: checkWrapped(body.wrappedKey), verifier: checkVerifier(body.verifier) }
    }
    // Hashed whether or not it is used, so a taken address costs the same time.
    const hash = await this.#hashVerifier(pw?.verifier ?? crypto.randomBytes(32))
    const eh = this.sealer.emailHmac(email)
    const owner = this.db.prepare('SELECT * FROM accounts WHERE email_hmac = ?').get(eh)
    if (owner && owner.account_pk !== pk) {
      this.#mail(owner, email, 'someone tried to use your address', [
        'Someone tried to add this email address to a different jamtis account. Nothing changed on yours.',
      ], { perEmail: true })
      return { message: GENERIC.mail }
    }
    if (owner && owner.account_pk === pk) return { message: GENERIC.mail }
    const t = this.now()
    const changing = Boolean(row.email_verified_at)
    if (pw) {
      this.db
        .prepare('UPDATE accounts SET pw_salt = ?, pw_kdf = ?, pw_verifier_hash = ?, pw_wrapped = ?, pw_updated_at = ? WHERE account_pk = ?')
        .run(pw.salt, JSON.stringify(pw.kdf), hash, this.#sealBlob(pw.wrapped, `password|${pk}`), t, pk)
    }
    this.db
      .prepare('UPDATE accounts SET pending_email_hmac = ?, pending_email_enc = ?, pending_verified_at = NULL, pending_effective_at = ? WHERE account_pk = ?')
      .run(eh, this.sealer.seal(email, `pending|${pk}`), changing ? t + this.opt.emailChangeDelayMs : t, pk)
    const token = this.#token(pk, 'verify-email', eh, this.opt.emailTokenTtlMs)
    const fresh = this.#account(pk)
    this.#mail(fresh, email, 'confirm your email', [
      'Confirm this address for your jamtis account by opening this link within 24 hours:',
      this.#link('verify-email', token),
      ...(changing ? ['', 'This replaces the address on the account. The change takes effect 24 hours after it was requested.'] : []),
    ])
    if (changing) {
      const cancel = this.#token(pk, 'cancel-email', eh, this.opt.emailChangeDelayMs)
      this.#mail(row, this.#emailOf(row), 'your email address is being changed', [
        `A change of the email address on your jamtis account was requested. It takes effect after ${new Date(t + this.opt.emailChangeDelayMs).toISOString()}.`,
        `If this was not you, cancel it: ${this.#link('cancel-email', cancel)}`,
      ])
      this.alert(pk, 'security-change', { change: 'email change requested', effectiveAt: new Date(t + this.opt.emailChangeDelayMs).toISOString() })
    } else if (pw) {
      this.alert(pk, 'security-change', { change: 'email sign-in added (pending confirmation)' })
    }
    return { message: GENERIC.mail }
  }

  emailVerify(ctx, body) {
    const tok = this.#useToken(body.token, 'verify-email')
    if (!tok) throw new AccountError(400, 'that link is not valid or has expired')
    const row = this.#account(tok.account_pk)
    if (!row || row.pending_email_hmac !== tok.ref) throw new AccountError(400, 'that link is not valid or has expired')
    this.db.prepare('UPDATE accounts SET pending_verified_at = ? WHERE account_pk = ?').run(this.now(), row.account_pk)
    this.#settleDueEmailChanges()
    return { verified: true, effectiveAt: row.pending_effective_at }
  }

  emailCancel(ctx, body) {
    const tok = this.#useToken(body.token, 'cancel-email')
    if (!tok) throw new AccountError(400, 'that link is not valid or has expired')
    const row = this.#account(tok.account_pk)
    if (row?.pending_email_hmac === tok.ref) {
      this.db.prepare('UPDATE accounts SET pending_email_hmac = NULL, pending_email_enc = NULL, pending_verified_at = NULL, pending_effective_at = NULL WHERE account_pk = ?').run(row.account_pk)
      this.alert(row.account_pk, 'security-change', { change: 'email change cancelled' })
    }
    return { cancelled: true }
  }

  emailCancelSession(ctx) {
    this.db.prepare('UPDATE accounts SET pending_email_hmac = NULL, pending_email_enc = NULL, pending_verified_at = NULL, pending_effective_at = NULL WHERE account_pk = ?').run(ctx.session.accountPk)
    return { cancelled: true }
  }

  async emailRemove(ctx, body) {
    const pk = ctx.session.accountPk
    await this.#stepUp(pk, body.secondFactor, 'email-remove')
    const row = this.#account(pk)
    const to = this.#emailOf(row)
    // The password stays when a sign-in name still uses it.
    const pwReset = row.login_name_hmac ? '' : ', pw_salt = NULL, pw_kdf = NULL, pw_verifier_hash = NULL, pw_wrapped = NULL'
    this.db
      .prepare(
        `UPDATE accounts SET email_hmac = NULL, email_enc = NULL, email_verified_at = NULL, pending_email_hmac = NULL, pending_email_enc = NULL, pending_verified_at = NULL, pending_effective_at = NULL${pwReset} WHERE account_pk = ?`,
      )
      .run(pk)
    this.#mail(row, to, 'email sign-in removed', ['Email and password sign-in was removed from your jamtis account. This address will get no further mail.'])
    this.alert(pk, 'security-change', { change: 'email sign-in removed' })
    return { removed: true }
  }

  async passwordChange(ctx, body) {
    const pk = ctx.session.accountPk
    const row = this.#account(pk)
    if (!row.pw_verifier_hash) throw new AccountError(409, 'there is no password on this account; add email sign-in instead')
    await this.#stepUp(pk, body.secondFactor, 'password-change')
    this.#verifyKeyProof(pk, body.keyProof, 'wrap')
    const salt = checkSalt(body.salt)
    const kdf = checkKdf(body.kdf)
    const wrapped = checkWrapped(body.wrappedKey)
    const hash = await this.#hashVerifier(checkVerifier(body.verifier))
    this.db
      .prepare('UPDATE accounts SET pw_salt = ?, pw_kdf = ?, pw_verifier_hash = ?, pw_wrapped = ?, pw_updated_at = ? WHERE account_pk = ?')
      .run(salt, JSON.stringify(kdf), hash, this.#sealBlob(wrapped, `password|${pk}`), this.now(), pk)
    this.alert(pk, 'security-change', { change: 'password changed' })
    return { changed: true }
  }

  // ---- TOTP

  totpSetup(ctx) {
    const pk = ctx.session.accountPk
    const row = this.#account(pk)
    if (row.totp_enabled_at) throw new AccountError(409, 'an authenticator app is already on; turn it off first to replace it')
    const secret = crypto.randomBytes(20)
    this.db.prepare('UPDATE accounts SET totp_pending_enc = ? WHERE account_pk = ?').run(this.sealer.seal(secret, `totp-pending|${pk}`), pk)
    const b32 = base32Encode(secret)
    return { secret: b32, otpauthUri: otpauthUri(b32, `account ${pk.slice(0, 8)}`), ...TOTP }
  }

  async totpEnable(ctx, body) {
    const pk = ctx.session.accountPk
    const row = this.#account(pk)
    if (row.totp_enabled_at) throw new AccountError(409, 'an authenticator app is already on')
    if (!row.totp_pending_enc) throw new AccountError(409, 'start with totp/setup')
    await this.#stepUp(pk, body.secondFactor, 'totp-enable')
    const secret = this.sealer.open(row.totp_pending_enc, `totp-pending|${pk}`)
    const step = totpStep(this.now())
    let matched = null
    for (let d = -TOTP.window; d <= TOTP.window; d++) if (safeEqual(totpAt(secret, step + d), String(body.code ?? ''))) matched = step + d
    if (matched === null) {
      this.throttle.fail('2fa', pk)
      throw new AccountError(400, 'that code does not match; check the time on your device and try the next code')
    }
    this.db
      .prepare('UPDATE accounts SET totp_secret_enc = ?, totp_pending_enc = NULL, totp_last_step = ?, totp_enabled_at = ? WHERE account_pk = ?')
      .run(this.sealer.seal(secret, `totp|${pk}`), matched, this.now(), pk)
    const recoveryCodes = this.#codesIfFirst(pk)
    this.alert(pk, 'security-change', { change: 'authenticator app turned on' })
    return { enabled: true, ...(recoveryCodes ? { recoveryCodes } : {}) }
  }

  async totpDisable(ctx, body) {
    const pk = ctx.session.accountPk
    const row = this.#account(pk)
    if (!row.totp_enabled_at) throw new AccountError(409, 'no authenticator app is on')
    if (row.pw_verifier_hash && (row.email_verified_at || row.pending_email_hmac)) throw new AccountError(409, 'email sign-in needs the authenticator app; remove email sign-in first')
    await this.#stepUp(pk, body.secondFactor, 'totp-disable')
    if (this.payoutFactorRequired?.(pk) && this.#passkeys(pk).length === 0) {
      throw new AccountError(409, 'keep a second factor while payouts require it; add a passkey or turn off payout 2FA and wait 24 hours first')
    }
    this.db.prepare('UPDATE accounts SET totp_secret_enc = NULL, totp_pending_enc = NULL, totp_enabled_at = NULL WHERE account_pk = ?').run(pk)
    if (!this.hasSecondFactor(pk)) this.db.prepare('DELETE FROM account_recovery_codes WHERE account_pk = ?').run(pk)
    this.alert(pk, 'security-change', { change: 'authenticator app turned off' })
    return { enabled: false }
  }

  async recoveryRegenerate(ctx, body) {
    const pk = ctx.session.accountPk
    if (!this.hasSecondFactor(pk)) throw new AccountError(409, 'recovery codes come with a second factor; add one first')
    await this.#stepUp(pk, body.secondFactor, 'recovery-codes')
    const recoveryCodes = this.#newRecoveryCodes(pk)
    this.alert(pk, 'security-change', { change: 'recovery codes replaced' })
    return { recoveryCodes }
  }

  // ---- passkeys

  passkeyRegisterOptions(ctx) {
    const pk = ctx.session.accountPk
    const row = this.#account(pk)
    const pinShare = crypto.randomBytes(32)
    const { challenge, expiresAt } = this.#issue('passkey-register', { accountPk: pk, pinShare })
    return {
      challenge,
      expiresAt,
      rp: { id: this.rpId, name: 'jamtis' },
      user: { id: row.user_handle, name: `jamtis-${pk.slice(0, 8)}`, displayName: 'jamtis account' },
      pubKeyCredParams: [COSE.EdDSA, COSE.ES256, COSE.RS256].map((alg) => ({ type: 'public-key', alg })),
      timeout: this.opt.challengeTtlMs,
      attestation: 'none',
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      excludeCredentials: this.#passkeys(pk).map((p) => ({ type: 'public-key', id: p.credential_id })),
      extensions: { prf: { eval: { first: b64u(PRF_SALT) } } },
      prfSalt: b64u(PRF_SALT),
      pinShare: b64u(pinShare),
      pinKdf: { ...PASSWORD_KDF },
    }
  }

  async passkeyRegister(ctx, body) {
    const pk = ctx.session.accountPk
    const label = cleanLabel(body.label)
    const prf = body.prf === true
    const wrapped = checkWrapped(body.wrappedKey)
    const alg = Number(body.publicKeyAlgorithm)
    const spki = fromB64u(body.publicKey, 'publicKey', { min: 32, max: 1024 })
    const credentialId = String(body.credentialId ?? '')
    const credBytes = fromB64u(credentialId, 'credentialId', { min: 16, max: 1023 })
    let pin = null
    if (!prf) {
      pin = { salt: checkSalt(body.pin?.salt), kdf: checkKdf(body.pin?.kdf), verifier: checkVerifier(body.pin?.verifier) }
    }
    const firstFactor = !this.hasSecondFactor(pk)
    await this.#stepUp(pk, body.secondFactor, 'passkey-add')
    this.#verifyKeyProof(pk, body.keyProof, 'wrap')
    const { cd } = this.#clientData(body.clientDataJSON)
    const entry = this.#take(cd?.challenge, 'passkey-register')
    if (!entry || entry.accountPk !== pk) throw new AccountError(400, GENERIC.passkey, { why: 'challenge' })
    if (!this.#checkClientData(cd, 'webauthn.create')) throw new AccountError(400, GENERIC.passkey, { why: 'clientData' })
    let ad
    try {
      ad = parseAuthData(fromB64u(body.authenticatorData, 'authenticatorData', { min: 37, max: 8192 }))
    } catch (err) {
      if (err instanceof AccountError) throw err
      throw new AccountError(400, GENERIC.passkey, { why: 'authData' })
    }
    if (!safeEqual(ad.rpIdHash, this.rpIdHash)) throw new AccountError(400, GENERIC.passkey, { why: 'rpId' })
    if (!ad.up || !ad.uv) throw new AccountError(400, GENERIC.passkey, { why: 'flags' })
    if (!ad.at || !safeEqual(ad.credentialId, credBytes)) throw new AccountError(400, GENERIC.passkey, { why: 'credentialId' })
    const key = importCredentialKey(spki, alg)
    if (!coseMatchesKey(ad.coseKey, key, alg)) throw new AccountError(400, GENERIC.passkey, { why: 'publicKey' })
    if (this.db.prepare('SELECT 1 FROM account_passkeys WHERE credential_id = ?').get(credentialId)) throw new AccountError(409, 'that passkey is already registered')
    const t = this.now()
    this.db
      .prepare(
        `INSERT INTO account_passkeys (credential_id, account_pk, public_key, alg, sign_count, prf, wrapped, pin_salt, pin_kdf, pin_verifier_hash, pin_share_enc, label, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        credentialId,
        pk,
        b64u(spki),
        alg,
        ad.signCount,
        prf ? 1 : 0,
        this.#sealBlob(wrapped, `passkey|${credentialId}`),
        pin?.salt ?? null,
        pin ? JSON.stringify(pin.kdf) : null,
        pin ? await this.#hashVerifier(pin.verifier) : null,
        pin ? this.sealer.seal(entry.pinShare, `pin-share|${credentialId}`) : null,
        label,
        t,
      )
    const recoveryCodes = firstFactor ? this.#codesIfFirst(pk) : undefined
    this.alert(pk, 'passkey-added', { passkey: label || credentialId.slice(0, 8), unlock: prf ? 'prf' : 'pin' })
    return { id: credentialId, prf, ...(recoveryCodes ? { recoveryCodes } : {}) }
  }

  passkeyLoginOptions(ctx) {
    const { challenge, expiresAt } = this.#issue('passkey-login')
    return {
      challenge,
      expiresAt,
      rpId: this.rpId,
      timeout: this.opt.challengeTtlMs,
      userVerification: 'required',
      allowCredentials: [],
      extensions: { prf: { eval: { first: b64u(PRF_SALT) } } },
      prfSalt: b64u(PRF_SALT),
    }
  }

  passkeyLogin(ctx, body) {
    const gate = this.throttle.check('passkey-net', ctx.net)
    if (gate.delayed || gate.locked) throw new AccountError(429, GENERIC.slow, { retryAfterSec: gate.retryAfterSec })
    const r = this.#checkAssertion(body, { purpose: 'passkey-login', requireUv: true })
    if (!r.ok) {
      this.throttle.fail('passkey-net', ctx.net)
      throw new AccountError(401, GENERIC.passkey, { why: r.why })
    }
    const row = r.row
    if (row.prf) return { ...this.#startSession(ctx, row.account_pk, 'passkey'), credentialId: row.credential_id, prf: true, wrappedKey: this.#openBlob(row.wrapped, `passkey|${row.credential_id}`) }
    if (row.pin_failures >= this.opt.pinMaxFailures) throw new AccountError(429, 'this passkey\'s PIN is locked; use the unlock link sent by email, or sign in another way and add the passkey again', { pinLocked: true })
    const { challenge: pinTicket, expiresAt } = this.#issue('pin', { credentialId: row.credential_id })
    return { pinRequired: true, pinTicket, expiresAt, credentialId: row.credential_id, pinSalt: row.pin_salt, pinKdf: JSON.parse(row.pin_kdf) }
  }

  async passkeyPin(ctx, body) {
    const entry = this.#take(body.pinTicket, 'pin')
    if (!entry) throw new AccountError(401, 'that PIN request has expired; use the passkey again')
    const verifier = checkVerifier(body.pinVerifier)
    const row = this.db.prepare('SELECT * FROM account_passkeys WHERE credential_id = ?').get(entry.credentialId)
    if (!row) throw new AccountError(401, GENERIC.passkey)
    if (row.pin_failures >= this.opt.pinMaxFailures) throw new AccountError(429, 'this passkey\'s PIN is locked', { pinLocked: true })
    if (!(await this.#checkVerifierHash(verifier, row.pin_verifier_hash))) {
      const failures = row.pin_failures + 1
      this.db.prepare('UPDATE account_passkeys SET pin_failures = ? WHERE credential_id = ?').run(failures, row.credential_id)
      if (failures >= this.opt.pinMaxFailures) {
        this.alert(row.account_pk, 'passkey-pin-locked', { passkey: row.label || row.credential_id.slice(0, 8) })
        const acct = this.#account(row.account_pk)
        this.#sendUnlock(acct, 'The PIN for one of your passkeys was entered wrongly too many times and is now locked.')
      }
      throw new AccountError(401, 'that PIN is not right', { attemptsLeft: Math.max(0, this.opt.pinMaxFailures - failures) })
    }
    this.db.prepare('UPDATE account_passkeys SET pin_failures = 0 WHERE credential_id = ?').run(row.credential_id)
    return {
      ...this.#startSession(ctx, row.account_pk, 'passkey+pin'),
      credentialId: row.credential_id,
      prf: false,
      wrappedKey: this.#openBlob(row.wrapped, `passkey|${row.credential_id}`),
      pinShare: b64u(this.sealer.open(row.pin_share_enc, `pin-share|${row.credential_id}`)),
    }
  }

  passkeyList(ctx) {
    return this.#passkeys(ctx.session.accountPk).map((p) => ({
      id: p.credential_id,
      label: p.label,
      unlock: p.prf ? 'prf' : 'pin',
      pinLocked: !p.prf && p.pin_failures >= this.opt.pinMaxFailures,
      createdAt: p.created_at,
      lastUsedAt: p.last_used_at,
    }))
  }

  async passkeyRemove(ctx, body) {
    const pk = ctx.session.accountPk
    const row = this.db.prepare('SELECT * FROM account_passkeys WHERE credential_id = ? AND account_pk = ?').get(String(body.id ?? ''), pk)
    if (!row) throw new AccountError(404, 'no such passkey on this account')
    await this.#stepUp(pk, body.secondFactor, 'passkey-remove')
    if (this.payoutFactorRequired?.(pk) && !this.#account(pk).totp_enabled_at && this.#passkeys(pk).length <= 1) {
      throw new AccountError(409, 'keep a second factor while payouts require it; add another factor or turn off payout 2FA and wait 24 hours first')
    }
    this.db.prepare('DELETE FROM account_passkeys WHERE credential_id = ?').run(row.credential_id)
    if (!this.hasSecondFactor(pk)) this.db.prepare('DELETE FROM account_recovery_codes WHERE account_pk = ?').run(pk)
    this.alert(pk, 'passkey-removed', { passkey: row.label || row.credential_id.slice(0, 8) })
    return { removed: true }
  }

  twoFactorChallenge(ctx, body) {
    const pk = ctx.session.accountPk
    const digest = body.action !== undefined ? actionDigest(String(body.action).slice(0, 64), pk) : body.digest
    return this.secondFactorChallenge(pk, digest)
  }

  // ---- account, sessions, alerts, anti-phishing

  me(ctx) {
    const pk = ctx.session.accountPk
    this.#settleDueEmailChanges()
    const row = this.#account(pk)
    return {
      accountPk: pk,
      csrf: this.#csrf(ctx.session.token),
      session: { id: ctx.session.id, method: ctx.session.method, expiresAt: ctx.session.expiresAt },
      createdAt: row.created_at,
      email: {
        set: Boolean(row.email_verified_at),
        pending: row.pending_email_hmac ? { confirmed: Boolean(row.pending_verified_at), effectiveAt: row.pending_effective_at } : null,
      },
      password: Boolean(row.pw_verifier_hash),
      ...(row.pw_salt ? { passwordParams: { salt: row.pw_salt, kdf: JSON.parse(row.pw_kdf) } } : {}),
      // The sign-in name goes to its own session only (this route needs one); no public route returns it.
      hasHandle: Boolean(row.login_name_hmac),
      handle: row.login_name_enc ? this.sealer.open(row.login_name_enc, `login-name|${pk}`).toString('utf8') : null,
      totp: Boolean(row.totp_enabled_at),
      passkeys: this.#passkeys(pk).length,
      secondFactor: this.hasSecondFactor(pk),
      recoveryCodesLeft: this.#recoveryLeft(pk),
      antiPhishingSet: Boolean(row.anti_phishing_enc),
      unreadAlerts: this.db.prepare('SELECT COUNT(*) AS n FROM account_alerts WHERE account_pk = ? AND read_at IS NULL').get(pk).n,
    }
  }

  sessions(ctx) {
    const t = this.now()
    return this.db
      .prepare('SELECT public_id, method, created_at, last_seen_at, expires_at FROM account_sessions WHERE account_pk = ? AND expires_at > ? AND last_seen_at > ? ORDER BY created_at DESC')
      .all(ctx.session.accountPk, t, t - this.opt.sessionIdleMs)
      .map((s) => ({ id: s.public_id, method: s.method, createdAt: s.created_at, lastSeenAt: s.last_seen_at, expiresAt: s.expires_at, current: s.public_id === ctx.session.id }))
  }

  revokeSession(ctx, body) {
    const r = this.db.prepare('DELETE FROM account_sessions WHERE public_id = ? AND account_pk = ?').run(String(body.id ?? ''), ctx.session.accountPk)
    if (String(body.id) === ctx.session.id) ctx.headers['set-cookie'] = this.#cookie('', 0)
    return { revoked: r.changes === 1 }
  }

  logout(ctx) {
    this.db.prepare('DELETE FROM account_sessions WHERE token_hash = ?').run(ctx.session.hash)
    ctx.headers['set-cookie'] = this.#cookie('', 0)
    return { loggedOut: true }
  }

  logoutAll(ctx) {
    const r = this.db.prepare('DELETE FROM account_sessions WHERE account_pk = ?').run(ctx.session.accountPk)
    ctx.headers['set-cookie'] = this.#cookie('', 0)
    this.alert(ctx.session.accountPk, 'security-change', { change: 'signed out everywhere' })
    return { revoked: Number(r.changes) }
  }

  async antiPhishing(ctx, body) {
    const pk = ctx.session.accountPk
    const code = String(body.code ?? '').trim()
    if (code.length < 3 || code.length > 32 || /[\u0000-\u001f\u007f<>]/.test(code)) throw bad('the anti-phishing code must be 3 to 32 plain characters')
    await this.#stepUp(pk, body.secondFactor, 'anti-phishing')
    this.db.prepare('UPDATE accounts SET anti_phishing_enc = ? WHERE account_pk = ?').run(this.sealer.seal(code, `phish|${pk}`), pk)
    this.alert(pk, 'security-change', { change: 'anti-phishing code set' })
    return { set: true }
  }

  alerts(ctx) {
    const limit = Math.min(200, Math.max(1, Number(ctx.url.searchParams.get('limit') ?? 50) || 50))
    return this.db
      .prepare('SELECT id, kind, details, created_at, read_at FROM account_alerts WHERE account_pk = ? ORDER BY id DESC LIMIT ?')
      .all(ctx.session.accountPk, limit)
      .map((a) => ({ id: a.id, kind: a.kind, details: JSON.parse(a.details), createdAt: a.created_at, read: Boolean(a.read_at) }))
  }

  alertsRead(ctx, body) {
    const upTo = Number.isInteger(body.upTo) ? body.upTo : Number.MAX_SAFE_INTEGER
    const r = this.db.prepare('UPDATE account_alerts SET read_at = ? WHERE account_pk = ? AND id <= ? AND read_at IS NULL').run(this.now(), ctx.session.accountPk, upTo)
    return { marked: Number(r.changes) }
  }
}

const P = Accounts.prototype
/** Every account endpoint. session: cookie required (and, for POST, the CSRF header). */
export const ROUTES = Object.freeze({
  'POST /api/account/key/challenge': { fn: P.keyChallenge },
  'POST /api/account/key/login': { fn: P.keyLogin },
  'POST /api/account/login/params': { fn: P.loginParams },
  'POST /api/account/login/password': { fn: P.passwordLogin },
  'POST /api/account/handle/available': { fn: P.loginNameAvailable },
  'POST /api/account/recover/request': { fn: P.recoverRequest },
  'POST /api/account/unlock': { fn: P.unlock },
  'POST /api/account/email/verify': { fn: P.emailVerify },
  'POST /api/account/email/cancel': { fn: P.emailCancel },
  'POST /api/account/passkey/login/options': { fn: P.passkeyLoginOptions },
  'POST /api/account/passkey/login': { fn: P.passkeyLogin },
  'POST /api/account/passkey/pin': { fn: P.passkeyPin },
  'GET /api/account/me': { fn: P.me, session: true },
  'GET /api/account/sessions': { fn: P.sessions, session: true },
  'GET /api/account/passkeys': { fn: P.passkeyList, session: true },
  'GET /api/account/alerts': { fn: P.alerts, session: true },
  'POST /api/account/logout': { fn: P.logout, session: true },
  'POST /api/account/logout-all': { fn: P.logoutAll, session: true },
  'POST /api/account/sessions/revoke': { fn: P.revokeSession, session: true },
  'POST /api/account/email/setup': { fn: P.emailSetup, session: true },
  'POST /api/account/email/cancel-pending': { fn: P.emailCancelSession, session: true },
  'POST /api/account/email/remove': { fn: P.emailRemove, session: true },
  'POST /api/account/password/change': { fn: P.passwordChange, session: true },
  'POST /api/account/handle/setup': { fn: P.loginNameSetup, session: true },
  'POST /api/account/totp/setup': { fn: P.totpSetup, session: true },
  'POST /api/account/totp/enable': { fn: P.totpEnable, session: true },
  'POST /api/account/totp/disable': { fn: P.totpDisable, session: true },
  'POST /api/account/recovery-codes/regenerate': { fn: P.recoveryRegenerate, session: true },
  'POST /api/account/passkey/register/options': { fn: P.passkeyRegisterOptions, session: true },
  'POST /api/account/passkey/register': { fn: P.passkeyRegister, session: true },
  'POST /api/account/passkey/remove': { fn: P.passkeyRemove, session: true },
  'POST /api/account/2fa/challenge': { fn: P.twoFactorChallenge, session: true },
  'POST /api/account/anti-phishing': { fn: P.antiPhishing, session: true },
  'POST /api/account/alerts/read': { fn: P.alertsRead, session: true },
})

async function readJson(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new AccountError(413, 'request body is too large')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw.trim()) return {}
  try {
    const v = JSON.parse(raw)
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object')
    return v
  } catch {
    throw new AccountError(400, 'request body is not a JSON object')
  }
}

// ------------------------------------------------------------ module-level API (Part B)

/** The second-factor check for other modules. Accounts off: never ok. */
export const verifySecondFactor = (accountPk, factor, boundDigestHex) =>
  active ? active.verifySecondFactor(accountPk, factor, boundDigestHex) : Promise.resolve({ ok: false, reason: 'accounts-disabled' })
/** A passkey challenge bound to an operation digest; null when accounts are off. */
export const secondFactorChallenge = (accountPk, boundDigestHex) => (active ? active.secondFactorChallenge(accountPk, boundDigestHex) : null)
/** Record an in-app (and email) alert; null when accounts are off or the account is unknown. */
export const alert = (accountPk, kind, details) => (active ? active.alert(accountPk, kind, details) : null)
export const hasSecondFactor = (accountPk) => (active ? active.hasSecondFactor(accountPk) : false)
export const sessionFromRequest = (req) => (active ? active.sessionFromRequest(req) : null)
export const requireSession = (req) => {
  if (!active) throw new AccountError(404, 'accounts are not enabled')
  return active.requireSession(req)
}

/**
 * The configured service, or null when XMRPAD_ACCOUNTS is not 'on'. Fails
 * closed (null, with the reason logged) when the flag is on but the secret or,
 * on mainnet, an https public origin is missing.
 */
export function accountsFromEnv(env = process.env, { network = NETWORK, port = PORT } = {}) {
  if (env.XMRPAD_ACCOUNTS !== 'on') return null
  let secret
  try {
    secret = parseSecret(env.XMRPAD_ACCOUNT_SECRET)
  } catch (err) {
    console.error(`[xmrpad] accounts stay off: ${err.message}`)
    return null
  }
  const origin = env.XMRPAD_PUBLIC_ORIGIN || `http://localhost:${port}`
  if (network === 'mainnet' && !/^https:\/\//.test(origin)) {
    console.error('[xmrpad] accounts stay off: mainnet needs XMRPAD_PUBLIC_ORIGIN set to the https origin users load')
    return null
  }
  let mode = env.XMRPAD_MAIL || (env.XMRPAD_SENDMAIL ? 'sendmail' : network === 'mainnet' ? 'off' : 'spool')
  if (!['spool', 'sendmail', 'off'].includes(mode) || (mode === 'sendmail' && !env.XMRPAD_SENDMAIL)) {
    console.error('[xmrpad] account mail is off: XMRPAD_MAIL must be spool, sendmail (with XMRPAD_SENDMAIL) or off')
    mode = 'off'
  }
  let sendmailArgs = ['-i']
  if (env.XMRPAD_SENDMAIL_ARGS) {
    try {
      const a = JSON.parse(env.XMRPAD_SENDMAIL_ARGS)
      if (Array.isArray(a) && a.every((x) => typeof x === 'string')) sendmailArgs = a
    } catch {}
  }
  const mailer = makeMailer({
    mode,
    spoolDir: env.XMRPAD_MAIL_SPOOL || 'data/mail-spool',
    sendmail: env.XMRPAD_SENDMAIL || '',
    sendmailArgs,
    from: env.XMRPAD_MAIL_FROM || `jamtis <no-reply@${new URL(origin).hostname}>`,
  })
  const db = openAccountsDb(env.XMRPAD_ACCOUNTS_DB || 'data/accounts.db')
  const extraOrigins = env.XMRPAD_PUBLIC_ORIGIN ? [] : [`http://127.0.0.1:${port}`]
  return new Accounts({ db, secret, origin, mailer, options: { extraOrigins } })
}
