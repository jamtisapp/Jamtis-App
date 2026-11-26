// Sign-in for profiles and chat (the universe social server, through the pad).
//
// The key: derived in this browser from the pad account's recovery seed under
// its own domain, the way the creator, referrer and NFT keys are:
//
//     profileSeed = SHA-256("XPAD-WORLD-V1" || seed)  ->  Ed25519 key pair
//
// It is the same key Monero World derives, so it is one profile on the pad
// and in the World. It is never a note key (those stay unlinkable on purpose)
// and never any key that can move money: it signs one sign-in challenge,
// nothing else. Seed, passkey and email users all end with the same seed in
// this browser, so all three get the same profile. The seed and the private
// key never leave this file; the private key is held non-extractable.
//
// The session is a bearer token (12 hours) kept in sessionStorage: closing the
// tab ends it, and it is dropped as soon as the seed on this device changes.

import { store, hex, unhex } from './core.js'

const DOMAIN = 'XPAD-WORLD-V1'
const SEED_KEY = 'xmrpad.seed.v1'
const SESSION_KEY = 'xmrpad.social.v1'
const PKCS8_PREFIX = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20])

export const NO_ACCOUNT = 'Chat uses your pad account. Make one or restore yours on the Wallet page first; chat never sees a balance.'

let session = null
let cached = null // { tag, key, pub }

const seed = () => {
  const s = store.get(SEED_KEY)
  return s && /^[0-9a-f]{64}$/.test(s) ? s : null
}
const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))
const b64urlToBytes = (s) => {
  const t = s.replace(/-/g, '+').replace(/_/g, '/')
  return Uint8Array.from(atob(t.padEnd(Math.ceil(t.length / 4) * 4, '=')), (c) => c.charCodeAt(0))
}

/** This device's profile key, or null when there is no pad account here. */
async function profileKey() {
  const s = seed()
  if (!s) return null
  const tag = s.slice(0, 8)
  if (cached?.tag === tag) return cached
  const subtle = globalThis.crypto?.subtle
  if (!subtle) throw new Error('This page needs a secure connection (https) to sign in.')
  const material = new Uint8Array(await subtle.digest('SHA-256', new Uint8Array([...new TextEncoder().encode(DOMAIN), ...unhex(s)])))
  const pkcs8 = new Uint8Array([...PKCS8_PREFIX, ...material])
  try {
    const exportable = await subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, true, ['sign'])
    const { x } = await subtle.exportKey('jwk', exportable)
    const key = await subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign'])
    cached = { tag, key, pub: hex(b64urlToBytes(x)) }
    return cached
  } catch {
    throw new Error('This browser cannot make the chat sign-in key (it has no Ed25519). Try a current Firefox, Chrome or Safari.')
  } finally {
    material.fill(0)
    pkcs8.fill(0)
  }
}

function save(s) {
  session = s
  try {
    if (s) sessionStorage.setItem(SESSION_KEY, JSON.stringify(s))
    else sessionStorage.removeItem(SESSION_KEY)
  } catch {
    /* private mode: the session lasts this page */
  }
}

/** The token's own expiry (it is { sub, exp } in base64url, then a MAC). */
function expiryOf(token) {
  try {
    const exp = JSON.parse(new TextDecoder().decode(b64urlToBytes(String(token).split('.')[0]))).exp
    return Number.isFinite(exp) ? exp : 0
  } catch {
    return 0
  }
}

/** Signs one challenge with the profile key and keeps the session for this tab. */
export async function signIn() {
  const k = await profileKey()
  if (!k) throw new Error(NO_ACCOUNT)
  const c = await fetch('/api/u/challenge', { headers: { accept: 'application/json' } })
  const cj = await c.json().catch(() => ({}))
  if (!c.ok) throw new Error(cj.error || 'Chat is not answering right now. Trading is not affected.')
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, k.key, new TextEncoder().encode(cj.message))
  const r = await fetch('/api/u/signin', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ message: cj.message, commit: cj.commit, signature: b64(sig), devicePub: k.pub }),
  })
  const rj = await r.json().catch(() => ({}))
  if (!r.ok || !/^[0-9a-f]{32}$/.test(String(rj.pid)) || typeof rj.token !== 'string') throw new Error(rj.error || 'Sign-in was not accepted.')
  save({ pid: rj.pid, token: rj.token, exp: expiryOf(rj.token), pub: k.pub })
  dispatchEvent(new CustomEvent('xmrpad-social-session'))
  return rj.pid
}

function forget() {
  save(null)
  dispatchEvent(new CustomEvent('xmrpad-social-session'))
}

/** Revokes this tab's token on the universe (not just here), then forgets it. */
export function signOut() {
  const token = session?.token
  if (token) fetch('/api/u/signout', { method: 'POST', headers: { accept: 'application/json', authorization: `Bearer ${token}` }, keepalive: true }).catch(() => {})
  forget()
}

export function isSignedIn() {
  if (session && !(session.exp > Date.now())) save(null)
  return !!session
}
/** The universe profile id (random, not a key, not a wallet). */
export const profileId = () => (isSignedIn() ? session.pid : null)
/** True when this browser can sign; the sign-in itself explains a missing account. */
export const canSign = () => !!globalThis.crypto?.subtle
export const hasAccount = () => !!seed()
export const authHeaders = () => (isSignedIn() ? { authorization: `Bearer ${session.token}` } : {})

/** JSON call to the social routes with this tab's session. */
export async function api(path, { method = 'GET', json = null } = {}) {
  const res = await fetch(path, {
    method,
    headers: { accept: 'application/json', ...(json ? { 'content-type': 'application/json' } : {}), ...authHeaders() },
    body: json ? JSON.stringify(json) : undefined,
  })
  const data = await res.json().catch(() => null)
  if (res.status === 401 && session) forget() // already refused there: nothing to revoke
  if (!res.ok) throw Object.assign(new Error(data?.error || `That did not work (${res.status}).`), { status: res.status })
  return data
}

// A session from earlier in this tab, kept only while it belongs to the seed
// on this device now (switching or forgetting the account ends it).
try {
  const s = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null')
  if (s && s.exp > Date.now() && /^[0-9a-f]{32}$/.test(String(s.pid))) {
    const k = await profileKey().catch(() => null)
    if (k && k.pub === s.pub) session = s
    else save(null)
  }
} catch {
  session = null
}
