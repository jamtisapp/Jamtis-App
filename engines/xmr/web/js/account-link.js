// Key linking for account protections (browser side).
//
// This browser signs with many keys from one recovery seed: a fresh note key
// per order, plus the creator, referrer and NFT keys. None of them is the
// account key, so on their own the book cannot tell they belong together,
// and protections set on the account would protect none of them. A link
// statement, signed by BOTH the key and the account key, puts a key under the
// account; from then on the book gates that key's payouts and spends by the
// account's settings (second factor, allowlist, limit, freeze).
//
// Privacy: linking tells the book which of your keys belong together. It is
// opt-in and happens only when protections are turned on here. Seed-only use
// links nothing.
//
// While protections are on, every new note key is linked from birth: core.js
// asks birthLinkFor() for a link and sends it beside the order in the
// x-xmrpad-account-link header. If the link cannot be made, the order is not
// sent, so a protected browser never creates an unprotected note.
//
// The byte formats mirror the book's (XPAD-LINK-V1 and XPAD-SECURITY-V1
// messages, sha256, Ed25519). Nothing in an op changes.

import { accountKeyFromSeed, fromHex, randomBytes, toHex, utf8 } from './account-crypto.js'

export const LINK_DOMAIN = 'XPAD-LINK-V1'
export const SECURITY_DOMAIN = 'XPAD-SECURITY-V1'
export const LINK_HEADER = 'x-xmrpad-account-link'
export const SECOND_FACTOR_HEADER = 'x-xmrpad-second-factor'
/** Present (JSON { accountPk, network }) while protections are on in this browser. */
export const PROTECT_KEY = 'xmrpad.protect.v1'

const core = () => import('./core.js')

const sha256 = async (bytes) => new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))
const signHex = async (privateKey, digest) =>
  toHex(new Uint8Array(await globalThis.crypto.subtle.sign({ name: 'Ed25519' }, privateKey, digest)))
const freshNonce = () => toHex(randomBytes(16))

/** The exact lines both keys sign (after sha256). Mirrors the book. */
export const linkMessage = ({ network, accountPk, key, nonce }) => [LINK_DOMAIN, String(network), accountPk, key, nonce].join('\n')

/**
 * A link statement for `sub` ({ key: CryptoKey, publicKey: Uint8Array }, as
 * core.js derives them) under `account` ({ privateKey, publicKeyHex }, from
 * accountKeyFromSeed). Pure: no storage, no network.
 */
export async function signLinkStatement({ network, account, sub, nonce = freshNonce() }) {
  const key = toHex(sub.publicKey)
  if (key === account.publicKeyHex) throw new Error('the account key is not linked to itself')
  const digest = await sha256(utf8(linkMessage({ network, accountPk: account.publicKeyHex, key, nonce })))
  return {
    accountPk: account.publicKeyHex,
    key,
    nonce,
    accountSignature: await signHex(account.privateKey, digest),
    keySignature: await signHex(sub.key, digest),
  }
}

/** The lines a security request signs (after sha256): params sorted by key. Mirrors the book. */
export function securityMessage({ network, accountPk, action, nonce, params = {} }) {
  const lines = [SECURITY_DOMAIN, String(network), accountPk, action, nonce]
  for (const k of Object.keys(params).sort()) lines.push(`${k}=${params[k]}`)
  return lines.join('\n')
}

/**
 * A signed security request ({ body, digest }). `digest` is what a second
 * factor must be bound to (a passkey challenge for it, or a TOTP code sent in
 * the x-xmrpad-second-factor header of the same request). Pure.
 */
export async function signSecurityRequest({ network, account, action, params = {}, nonce = freshNonce() }) {
  const accountPk = account.publicKeyHex
  const digest = await sha256(utf8(securityMessage({ network, accountPk, action, nonce, params })))
  return { body: { accountPk, action, nonce, params, signature: await signHex(account.privateKey, digest) }, digest: toHex(digest) }
}

// ------------------------------------------------------------ this browser

async function context() {
  const c = await core()
  const h = await c.health()
  const account = await accountKeyFromSeed(fromHex(c.seedHex()))
  return { c, network: h.network, account }
}

/** { accountPk, network } while protections are on in this browser, else null. */
export async function protectionsOn() {
  const { store } = await core()
  try {
    const v = JSON.parse(store.get(PROTECT_KEY) ?? 'null')
    return v && /^[0-9a-f]{64}$/.test(v.accountPk ?? '') ? v : null
  } catch {
    return null
  }
}

async function postJson(path, body, headers = {}) {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  let data = null
  try {
    data = await res.json()
  } catch {
    throw new Error(`${path} returned a response that was not JSON (HTTP ${res.status})`)
  }
  if (!res.ok || data?.success === false) throw new Error(data?.error ?? `${path} failed with HTTP ${res.status}`)
  return data.data
}

/**
 * Called by core.js for every new key while protections are on: the JSON of
 * a link statement to send beside the op. Throws (and so stops the op) when
 * the link cannot be signed; returns null when protections are off.
 */
export async function birthLinkFor(sub) {
  const on = await protectionsOn()
  if (!on) return null
  const { network, account } = await context()
  if (account.publicKeyHex !== on.accountPk || network !== on.network) {
    throw new Error('protections were turned on for another recovery key; turn them on again for this one before buying')
  }
  return JSON.stringify(await signLinkStatement({ network, account, sub }))
}

/** Link actual derived-wallet keys before returning a financial payload. */
export async function ensureWalletProtection(root, keys) {
  const on=await protectionsOn()
  if(!on)return
  const {c,network,account}=await context()
  if(account.publicKeyHex!==on.accountPk||network!==on.network)throw new Error('protections belong to another recovery key or network; enable them again for this book before using a wallet')
  const {Wallets}=await import('./wallets.js'),vault=new Wallets({store:c.store})
  const rootHex=toHex(root)
  let known=false
  for(const wallet of vault.list({includeHidden:true}).filter(w=>w.kind==='derived'))if(toHex(await vault.root(wallet.id))===rootHex){known=true;break}
  if(!known)throw new Error('this is a separate imported account; manage its protections under its own recovery-key context before using it')
  for(const sub of keys)await postJson('/api/security/link',await signLinkStatement({network,account,sub}))
}

/**
 * Turn protections on in this browser: from now on new keys are linked from
 * birth (the flag is set first, so an order built meanwhile is linked too),
 * then every key this browser already knows is linked: each note and
 * position index, the creator, referrer and NFT keys. Linking only adds
 * gates; it needs no second factor. Returns what was linked and what failed
 * (a key the book never saw links all the same; a failure is reported, never
 * hidden).
 */
export async function turnOnLinking() {
  const { c, network, account } = await context()
  c.store.set(PROTECT_KEY, JSON.stringify({ accountPk: account.publicKeyHex, network }))
  const linked = []
  const failed = []
  const {Wallets,protectionWalletKeys}=await import('./wallets.js')
  const coverage=await protectionWalletKeys({wallets:new Wallets({store:c.store}),notes:c.loadNotes(),positions:c.loadPositions()})
  for (const k of coverage.keys) {
    const label = `${k.walletId} ${k.role === 'note' ? `note #${k.index}` : k.role}`
    try {
      const r = await postJson('/api/security/link', await signLinkStatement({ network, account, sub: k }))
      linked.push({ walletId:k.walletId, role: k.role, index: k.index ?? null, key: toHex(k.publicKey), already: Boolean(r?.already) })
    } catch (err) {
      failed.push({ walletId:k.walletId, role: k.role, index: k.index ?? null, key: toHex(k.publicKey), label, error: err.message })
    }
  }
  for(const n of coverage.unmatched)failed.push({role:'note',index:n.index,key:n.ownerPk??'',label:`note #${n.index}`,error:'this known note/position key cannot be derived from the known wallets; restore its recovery context before claiming it is protected'})
  return { accountPk: account.publicKeyHex, linked, failed, excludedWallets:coverage.excludedWallets }
}

/**
 * Stop linking NEW keys in this browser. Keys already linked stay linked and
 * gated: taking one out is the `unlink` change (second factor and a 24 h
 * wait), see requestUnlink.
 */
export async function stopAutoLinking() {
  const { store } = await core()
  store.remove(PROTECT_KEY)
}

/** Sign a security request with this browser's account key: { body, digest }. */
export async function prepareSecurityRequest(action, params = {}) {
  const { network, account } = await context()
  return signSecurityRequest({ network, account, action, params })
}

export async function sendSecurityRequest(prepared, secondFactor = null) {
  const path = prepared.body.action === 'state' ? '/api/security/state' : '/api/security/change'
  return postJson(path, prepared.body, secondFactor ? { [SECOND_FACTOR_HEADER]: secondFactor } : {})
}

/**
 * Ask the book to unlink one key (pending 24 h, cancelable). `secondFactor` is
 * the header value: a TOTP code, a recovery code, or the JSON of a passkey
 * assertion bound to the request digest (sign with prepareSecurityRequest
 * first to learn the digest, then sendSecurityRequest).
 */
export async function requestUnlink(keyHex, secondFactor = null) {
  return sendSecurityRequest(await prepareSecurityRequest('unlink', { key: String(keyHex).toLowerCase() }), secondFactor)
}
