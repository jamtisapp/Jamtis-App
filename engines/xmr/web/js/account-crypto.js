// Account key wrapping, in the browser. No UI here.
//
// What leaves the browser: ciphertext, salts, KDF parameters, a login (or PIN)
// verifier, and signatures by the account key. What never leaves: the
// recovery seed, the password, the PIN, and every key derived from them.
//
//   password -> Argon2id(salt, m=64 MiB, t=3, p=1) -> HKDF-SHA256 -> wrap key (AES-GCM)
//                                                               \-> login verifier
//   passkey PRF output                              -> HKDF-SHA256 -> wrap key
//   PIN -> Argon2id -> HKDF(with the server's pinShare)  -> wrap key + PIN verifier
//
// Argon2id is the vendored hash-wasm build (/vendor/hash-wasm-4.12.0-argon2.umd.min.js,
// MIT, Dani Biro), loaded with subresource integrity. Its WebAssembly needs
// 'wasm-unsafe-eval' in the page's script-src; only account pages carry it.

const subtle = globalThis.crypto.subtle
const enc = new TextEncoder()

export const ACCOUNT_DOMAIN = 'XPAD-ACCOUNT-V1'
export const KDF = Object.freeze({ alg: 'argon2id', v: 19, m: 65536, t: 3, p: 1 })
export const ARGON2_URL = '/vendor/hash-wasm-4.12.0-argon2.umd.min.js'
export const ARGON2_SRI = 'sha384-tP0Wy54CKmng7i9EoTlPySD0hBx6Octj0VS6MfwlnUu111MPa+JLm0CCbep6XJ1W'
export const CSRF_HEADER = 'x-xmrpad-csrf'

const PKCS8_ED25519 = new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20])

// ------------------------------------------------------------ bytes

export const utf8 = (s) => enc.encode(s)
export function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}
export function b64u(bytes) {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
export function fromB64u(s) {
  const bin = atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}
export const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
export function fromHex(h) {
  if (!/^(?:[0-9a-f]{2})*$/i.test(h)) throw new Error('not hex')
  return Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16))
}
export const randomBytes = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n))
export const newSalt = () => b64u(randomBytes(16))
const sha256 = async (...parts) => new Uint8Array(await subtle.digest('SHA-256', concat(...parts)))

// ------------------------------------------------------------ Argon2id

let argon2Impl = null

/** Replace the Argon2id implementation (tests, or another loader). fn(password: Uint8Array, salt: Uint8Array, kdf) -> Promise<Uint8Array(32)>. */
export function useArgon2(fn) {
  argon2Impl = fn
}

function loadScript(src, integrity) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = src
    s.integrity = integrity
    s.crossOrigin = 'anonymous'
    s.onload = resolve
    s.onerror = () => reject(new Error('the password hashing module could not be loaded'))
    document.head.append(s)
  })
}

async function argon2id(password, salt, kdf) {
  if (argon2Impl) return argon2Impl(password, salt, kdf)
  if (!globalThis.hashwasm?.argon2id) {
    if (typeof document === 'undefined') throw new Error('load the vendored hash-wasm argon2 build first, or call useArgon2()')
    await loadScript(ARGON2_URL, ARGON2_SRI)
  }
  return globalThis.hashwasm.argon2id({
    password,
    salt,
    parallelism: kdf.p,
    iterations: kdf.t,
    memorySize: kdf.m,
    hashLength: 32,
    outputType: 'binary',
  })
}

function checkKdf(kdf) {
  if (!kdf || kdf.alg !== 'argon2id' || kdf.v !== 19 || !(kdf.m >= KDF.m) || !(kdf.t >= KDF.t) || !(kdf.p >= 1)) {
    throw new Error('refusing weaker key-derivation parameters than m=64 MiB, t=3, p=1')
  }
  return kdf
}

async function hkdf(ikm, info, salt = utf8('xmrpad-account-v1')) {
  const base = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits'])
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8(info) }, base, 256))
}

const aesKey = (raw) => subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])

/**
 * Email + password: the wrap key (never leaves the browser) and the login
 * verifier (sent to the server, which keeps only a slow hash of it).
 * salt is the base64url string stored with the account (newSalt() at setup,
 * from POST /api/account/login/params at login).
 */
export async function deriveLoginKeys(password, salt, kdf = KDF) {
  const out = await argon2id(utf8(String(password).normalize('NFKC')), fromB64u(salt), checkKdf(kdf))
  return { wrapKey: await aesKey(await hkdf(out, 'password-wrap')), verifier: toHex(await hkdf(out, 'password-verifier')) }
}

/**
 * Passkey without PRF: the PIN is stretched like a password and mixed with
 * the server's pinShare (released only after a valid assertion and the right
 * PIN verifier). A short PIN stays guessable by whoever holds the blob and the
 * pinShare: that is the server, or a thief of its database and its secret.
 * The verifier does not depend on pinShare: it is sent before the share is
 * released.
 */
export async function derivePinKeys(pin, salt, pinShare, kdf = KDF) {
  const out = await argon2id(utf8(String(pin).normalize('NFKC')), fromB64u(salt), checkKdf(kdf))
  const ikm = concat(out, fromB64u(pinShare))
  return { wrapKey: await aesKey(await hkdf(ikm, 'pin-wrap')), verifier: toHex(await hkdf(out, 'pin-verifier')) }
}

// ------------------------------------------------------------ passkey PRF

/** The PRF evaluation input (same as the server's prfSalt). */
export const prfSalt = () => sha256(utf8('xmrpad-prf-v1'))

/** The wrap key from a PRF output (getClientExtensionResults().prf.results.first). */
export async function prfWrapKey(prfOutput) {
  return aesKey(await hkdf(new Uint8Array(prfOutput), 'prf-wrap'))
}

/** Whether the credential just created can do PRF (results may need a get()). */
export const prfEnabled = (credential) => Boolean(credential?.getClientExtensionResults?.()?.prf?.enabled)

/** The JSON body fields for /api/account/passkey/register from a create() result. */
export function registrationFields(credential) {
  const r = credential.response
  return {
    credentialId: b64u(new Uint8Array(credential.rawId)),
    clientDataJSON: b64u(new Uint8Array(r.clientDataJSON)),
    authenticatorData: b64u(new Uint8Array(r.getAuthenticatorData())),
    publicKey: b64u(new Uint8Array(r.getPublicKey())),
    publicKeyAlgorithm: r.getPublicKeyAlgorithm(),
  }
}

/** The JSON body fields for /api/account/passkey/login (or a passkeyAssertion) from a get() result. */
export function assertionFields(credential) {
  const r = credential.response
  return {
    credentialId: b64u(new Uint8Array(credential.rawId)),
    clientDataJSON: b64u(new Uint8Array(r.clientDataJSON)),
    authenticatorData: b64u(new Uint8Array(r.authenticatorData)),
    signature: b64u(new Uint8Array(r.signature)),
    userHandle: r.userHandle ? b64u(new Uint8Array(r.userHandle)) : null,
  }
}

// ------------------------------------------------------------ wrapping

/** Bind a blob to its account and use, so one cannot stand in for another. */
export const wrapContext = {
  password: (accountPk) => `password|${accountPk}`,
  passkey: (accountPk, credentialId) => `passkey|${accountPk}|${credentialId}`,
}

/** AES-256-GCM: "v1.<iv>.<ciphertext+tag>", base64url. */
export async function wrapSecret(wrapKey, secret, context) {
  const iv = randomBytes(12)
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(`xmrpad-wrap-v1|${context}`) }, wrapKey, secret))
  return `v1.${b64u(iv)}.${b64u(ct)}`
}

/** Throws when the key or the context is wrong (or the blob was altered). */
export async function unwrapSecret(wrapKey, blob, context) {
  const [v, iv, ct] = String(blob).split('.')
  if (v !== 'v1' || !iv || !ct) throw new Error('not a v1 wrapped key')
  try {
    return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: fromB64u(iv), additionalData: utf8(`xmrpad-wrap-v1|${context}`) }, wrapKey, fromB64u(ct)))
  } catch {
    throw new Error('wrong password, PIN or passkey')
  }
}

// ------------------------------------------------------------ account key

/** The account key: Ed25519 from sha256("XPAD-ACCOUNT-V1" || seed), the same
 *  per-domain derivation as the creator, referrer and NFT keys. */
export async function accountKeyFromSeed(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) throw new Error('the recovery seed is 32 bytes')
  const priv = await sha256(utf8(ACCOUNT_DOMAIN), seed)
  const privateKey = await subtle.importKey('pkcs8', concat(PKCS8_ED25519, priv), { name: 'Ed25519' }, true, ['sign'])
  const jwk = await subtle.exportKey('jwk', privateKey)
  return { privateKey, publicKeyHex: toHex(fromB64u(jwk.x)) }
}

/** The digest an account proof signs (mirrors the server). */
export const accountProofDigest = async (purpose, challenge) =>
  sha256(utf8(ACCOUNT_DOMAIN), new Uint8Array([0]), utf8(purpose), new Uint8Array([0]), fromB64u(challenge))

/** { challenge, signature } for key/login ('login') or before writing a blob ('wrap'). */
export async function signAccountProof(privateKey, purpose, challenge) {
  const digest = await accountProofDigest(purpose, challenge)
  return { challenge, signature: toHex(new Uint8Array(await subtle.sign({ name: 'Ed25519' }, privateKey, digest))) }
}

// ------------------------------------------------------------ TOTP

/** An otpauth:// URI for authenticator apps (the server also returns one). */
export const totpUri = (secretBase32, label = 'jamtis account', issuer = 'jamtis') =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(label)}?secret=${String(secretBase32).toUpperCase()}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`
