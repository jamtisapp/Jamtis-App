// Browser side: keys, op signing, API calls, formatting.
// The byte layout comes from /shared/ops-codec.js, the same file the server
// loads, so the two cannot drift.

import {
  OPCODE,
  encodeCreatorClaimBody,
  encodeCreatorTransferBody,
  encodeExitBody,
  encodeLinksUpdateBody,
  encodeLpAddBody,
  encodeLpRemoveBody,
  encodeOrderBody,
  encodeReferralBindBody,
  encodeReferralClaimBody,
  hex,
  unhex,
  setNetworkByte,
  SIG_DOMAIN,
  SPEND_DOMAIN,
  HEADER_LEN,
  concat,
} from '/shared/ops-codec.js'
import {
  SLIPPAGE,
  buyLimitSentence,
  loadSlippage,
  maxPriceFromQuote,
  minOutFromQuote,
  saveSlippage,
  sellFloorSentence,
  slippageLabel,
  slippageWarning,
  walletIdFromSeed,
} from '/shared/slippage.js'
import { countdownText, noticeSummary, plainRuleLabel, plainRuleValue, rulesChangeSummary } from './notices.js'

export { hex, unhex, OPCODE }
export { plainRuleLabel, plainRuleValue }
export { SLIPPAGE, buyLimitSentence, maxPriceFromQuote, minOutFromQuote, sellFloorSentence, slippageLabel, slippageWarning }

const SEED_KEY = 'xmrpad.seed.v1'
const NOTES_KEY = 'xmrpad.notes.v1'
const PKCS8_PREFIX = unhex('302e020100300506032b657004220420')

export class Unsupported extends Error {}

// ---------- storage ----------

/**
 * localStorage, with an in-memory stand-in when the browser refuses it.
 *
 * Hardened and private browsers (cookies and site data blocked, some private
 * modes) throw a SecurityError on the first touch of localStorage. Reading it
 * bare at module load would take every page down with it. Here a refusal only
 * means nothing outlives the tab, and `store.persistent` lets the banner say so
 * before anyone pays with a key that would vanish on reload.
 */
export const store = (() => {
  const mem = new Map()
  let ls = null
  try {
    const probe = 'xmrpad.probe'
    globalThis.localStorage.setItem(probe, '1')
    globalThis.localStorage.removeItem(probe)
    ls = globalThis.localStorage
  } catch {
    ls = null
  }
  return {
    get persistent() {
      return ls !== null
    },
    get(k) {
      if (ls) {
        try {
          return ls.getItem(k)
        } catch {
          /* fall through to the copy kept in memory */
        }
      }
      return mem.has(k) ? mem.get(k) : null
    },
    set(k, v) {
      mem.set(k, String(v))
      if (ls) {
        try {
          ls.setItem(k, String(v))
        } catch {
          /* full or revoked: the in-memory copy still serves this tab */
        }
      }
    },
    remove(k) {
      mem.delete(k)
      if (ls) {
        try {
          ls.removeItem(k)
        } catch {
          /* nothing to remove */
        }
      }
    },
  }
})()

// ---------- formatting ----------

export const ATOMIC = 1_000_000_000_000n

export function xmr(atomic, { digits = 6 } = {}) {
  const v = BigInt(atomic ?? 0)
  const neg = v < 0n
  const abs = neg ? -v : v
  const whole = abs / ATOMIC
  const frac = (abs % ATOMIC).toString().padStart(12, '0').slice(0, digits).replace(/0+$/, '')
  const out = `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`
  // A real debt of a few hundred piconero must never be displayed as a flat 0,
  // so fall back to full 12-decimal precision rather than rounding it away.
  if (out === '0' && abs > 0n) {
    const full = (abs % ATOMIC).toString().padStart(12, '0').replace(/0+$/, '')
    return `${neg ? '-' : ''}0.${full}`
  }
  return out
}

export const tokens = (units, tokensPerUnit) =>
  (BigInt(units ?? 0) * BigInt(tokensPerUnit ?? 1n)).toLocaleString('en-US')

export const pct = (bps) => `${(Number(bps ?? 0) / 100).toFixed(1)}%`

// ---------- api ----------

export class ApiError extends Error {}

/**
 * The simulator controls mint money, so the server gates them behind the
 * operator token even in sim mode. Asked for once and kept in
 * this browser only.
 */
const OPERATOR_TOKEN_KEY = 'xpad-operator-token'
function operatorHeaders() {
  let token = store.get(OPERATOR_TOKEN_KEY)
  if (!token) {
    token = (globalThis.prompt?.('The simulator needs the operator token:') ?? '').trim()
    if (token) store.set(OPERATOR_TOKEN_KEY, token)
  }
  return token ? { 'x-operator-token': token } : {}
}

async function req(path, options = {}) {
  let res
  try {
    res = await fetch(path, options)
  } catch (err) {
    throw new ApiError(`the book is unreachable (${err.message})`)
  }
  let body = null
  try {
    body = await res.json()
  } catch {
    throw new ApiError(`${path} returned a response that was not JSON (HTTP ${res.status})`)
  }
  if (!res.ok || body.success === false) {
    const message = body?.error ?? `${path} failed with HTTP ${res.status}`
    // Account protections (only on a server that has them): a payout from a
    // protected key asks for the second factor and is sent again with it in
    // the header; a frozen account, an address still waiting or a limit is
    // said in plain words.
    if (res.status === 403 && options.method === 'POST' && !options.secondFactorSent && /second factor|account is frozen|allowlist|daily withdrawal limit/.test(message)) {
      const sf = await import('./second-factor.js')
      return sf.retryOp(message, (proof) => req(path, { ...options, secondFactorSent: true, headers: { ...options.headers, [sf.HEADER]: proof } }), ApiError)
    }
    throw new ApiError(message)
  }
  return body.data
}

export const api = {
  health: () => req('/api/health'),
  tokens: () => req('/api/tokens'),
  token: (asset) => req(`/api/token?asset=${encodeURIComponent(asset)}`),
  holders: (asset, limit = 50, offset = 0) =>
    req(`/api/holders?asset=${encodeURIComponent(asset)}&limit=${limit}&offset=${offset}`),
  fills: (asset, limit = 60) => req(`/api/fills?asset=${encodeURIComponent(asset)}&limit=${limit}`),
  solvency: (asset) => req(`/api/solvency?asset=${encodeURIComponent(asset)}`),
  reserves: () => req('/api/reserves'),
  notes: (owner) => req(`/api/notes?owner=${encodeURIComponent(owner)}`),
  // venue 'terminal' quotes the pad fee plus the terminal fee (terminal.js only).
  quoteBuy: (asset, atomic, venue = 'pad') =>
    req(`/api/quote?side=buy&asset=${encodeURIComponent(asset)}&atomic=${atomic}${venue === 'terminal' ? '&venue=terminal' : ''}`),
  quoteSell: (asset, units, venue = 'pad') =>
    req(`/api/quote?side=sell&asset=${encodeURIComponent(asset)}&units=${units}${venue === 'terminal' ? '&venue=terminal' : ''}`),
  terminalPolicy: () => req('/api/terminal/orders/policy'),
  terminalOrders: (owner) => req(`/api/terminal/orders?owner=${encodeURIComponent(owner)}`),
  terminalPlace: (body, headers = {}) => req('/api/terminal/orders', {method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body)}),
  terminalCancel: (op) => req('/api/terminal/orders/cancel', {method:'POST',headers:{'content-type':'text/plain'},body:hex(op)}),
  order: (orderId) => req(`/api/order/${encodeURIComponent(orderId)}`),
  depth: (assetId) => req(`/api/depth?asset=${encodeURIComponent(assetId)}`),
  pressure: (assetId, window = '24h') => req(`/api/pressure?asset=${encodeURIComponent(assetId)}&window=${encodeURIComponent(window)}`),
  uploadArt: (body) =>
    req('/api/media', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  createMarket: (body) =>
    req('/api/market', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  submitOrder: (op) =>
    req('/api/order', {
      method: 'POST',
      headers: { 'content-type': 'text/plain', ...birthHeaders(op) },
      body: hex(op),
    }),
  submitExit: (op) =>
    req('/api/exit', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: hex(op),
    }),
  // A market creator's fee balance, and taking it.
  creator: (asset) => req(`/api/creator?asset=${encodeURIComponent(asset)}`),
  submitCreatorClaim: (op) =>
    req('/api/creator/claim', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) }),
  // Handing the creator role over: offer, accept, cancel, and the public history.
  creatorTransfers: (asset) => req(`/api/creator/transfers?asset=${encodeURIComponent(asset)}`),
  submitCreatorTransfer: (op) =>
    req('/api/creator/transfer', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) }),
  // A project's links after launch: the public record, and a signed change.
  tokenLinks: (asset) => req(`/api/token/links?asset=${encodeURIComponent(asset)}`),
  submitLinksUpdate: (op) =>
    req('/api/token/links', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) }),
  // Liquidity on a graduated market's pool.
  pool: (asset) => req(`/api/pool?asset=${encodeURIComponent(asset)}`),
  lpPositions: (owner) => req(`/api/lp/positions?owner=${encodeURIComponent(owner)}`),
  lpProof: (asset, owner, lpRho) =>
    req(`/api/lp/proof?asset=${encodeURIComponent(asset)}&owner=${encodeURIComponent(owner)}&lp=${encodeURIComponent(lpRho)}`),
  lpQuoteAdd: (asset, atomic, units = 0n) =>
    req(`/api/lp/quote?side=add&asset=${encodeURIComponent(asset)}&atomic=${atomic}&units=${units}`),
  lpQuoteRemove: (asset, shares, zapOut = false) =>
    req(`/api/lp/quote?side=remove&asset=${encodeURIComponent(asset)}&shares=${shares}&zap=${zapOut ? 1 : 0}`),
  submitLpAdd: (op) =>
    req('/api/lp/add', { method: 'POST', headers: { 'content-type': 'text/plain', ...birthHeaders(op) }, body: hex(op) }),
  submitLpRemove: (op) =>
    req('/api/lp/remove', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) }),
  // XMR referral payouts: a signed binding per key, a referrer's dashboard and claim.
  referralCode: (code) => req(`/api/referral/code?code=${encodeURIComponent(code)}`),
  referralDashboard: (referrer) => req(`/api/referral/dashboard?referrer=${encodeURIComponent(referrer)}`),
  referralAliasAvailability: (alias) => req(`/api/referral/alias/availability?alias=${encodeURIComponent(alias)}`),
  createReferralAlias: (body) => req('/api/referral/alias', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  withdrawalQuote: (atomic, claim = false) => req(`/api/withdrawal/quote?atomic=${atomic}&claim=${claim ? 1 : 0}`),
  submitReferralBind: (op) =>
    req('/api/referral/bind', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) }),
  submitReferralClaim: (op) =>
    req('/api/referral/claim', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) }),
  // Positions across every pool, and Claim all: one request, one second factor.
  positions: (keys) => req(`/api/positions?keys=${keys.map(encodeURIComponent).join(',')}`),
  claimBatch: (ops) =>
    req('/api/claims/batch', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ops: ops.map((op) => hex(op)) }) }),
  // The auto-compound slider of one pair position or Liquid NFT (docs/auto-compound.md).
  setAutocompound: (op) => req('/api/autocompound/set', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) }),
  // The on-ramp. None of these move an order's money; they record who was asked
  // to pay its subaddress, and how that swap is going.
  onramp: () => req('/api/onramp'),
  onrampQuote: (from, amount) =>
    req(`/api/onramp/quote?from=${encodeURIComponent(from)}&amount=${encodeURIComponent(amount)}`),
  createSwap: (body) =>
    req('/api/onramp/swap', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  swap: (id) => req(`/api/onramp/swap?id=${encodeURIComponent(id)}`),
  swapsForOrder: (orderId) => req(`/api/onramp/swap?order=${encodeURIComponent(orderId)}`),
  simSwap: (action, body) =>
    req(`/api/onramp/sim/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...operatorHeaders() },
      body: JSON.stringify(body),
    }),
  simPay: (addressIndex, atomic) =>
    req('/api/sim/pay', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...operatorHeaders() },
      body: JSON.stringify({ addressIndex, atomic: String(atomic) }),
    }),
}

let healthCache = null
export async function health() {
  if (!healthCache) {
    healthCache = await api.health()
    setNetworkByte(healthCache.networkByte)
  }
  return healthCache
}

// ---------- keys ----------

const subtle = globalThis.crypto?.subtle

function assertCrypto() {
  if (!subtle) {
    throw new Unsupported('this page needs WebCrypto, which needs a secure context (https or localhost)')
  }
}

export function seedHex() {
  let s = store.get(SEED_KEY)
  if (!s) {
    const bytes = new Uint8Array(32)
    crypto.getRandomValues(bytes)
    s = hex(bytes)
    store.set(SEED_KEY, s)
  }
  return s
}

export function importSeed(input) {
  const clean = String(input).trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error('a recovery key is 64 hexadecimal characters')
  }
  store.set(SEED_KEY, clean)
  store.remove(NOTES_KEY)
  return clean
}

export function forgetSeed() {
  store.remove(SEED_KEY)
  store.remove(NOTES_KEY)
}

const sha256 = async (...parts) =>
  new Uint8Array(await subtle.digest('SHA-256', concat(...parts)))

const utf8 = (s) => new TextEncoder().encode(s)

/** Deterministic per-note key material from the master seed. */
async function noteSeed(index) {
  assertCrypto()
  const material = await sha256(utf8('XPAD-NOTE-V1'), unhex(seedHex()), utf8(String(index)))
  return material
}

async function keyFromSeed(seed32) {
  const key = await subtle.importKey(
    'pkcs8',
    concat(PKCS8_PREFIX, seed32),
    { name: 'Ed25519' },
    true,
    ['sign'],
  )
  // Deriving the public key from a private Ed25519 key is not exposed, so the
  // public half is derived from the same seed via a second import as a JWK.
  const jwk = await subtle.exportKey('jwk', key)
  if (!jwk.x) throw new Unsupported('this browser cannot expose Ed25519 public keys')
  return { key, publicKey: b64urlToBytes(jwk.x) }
}

const b64urlToBytes = (s) => {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '='))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

/** Checks Ed25519 support up front so the UI can say so before taking money. */
export async function cryptoReady() {
  try {
    assertCrypto()
    await keyFromSeed(await noteSeed(0))
    return { ok: true }
  } catch (err) {
    return { ok: false, reason: err.message }
  }
}

let readyOnce = null
/** cryptoReady(), asked once per page. */
export const signingReady = () => (readyOnce ??= cryptoReady())

// ---------- local note store ----------

export const loadNotes = () => {
  try {
    return JSON.parse(store.get(NOTES_KEY) ?? '[]')
  } catch {
    return []
  }
}

export const saveNotes = (notes) => store.set(NOTES_KEY, JSON.stringify(notes))

export function rememberNote(entry) {
  const notes = loadNotes()
  if (!notes.some((n) => n.rho === entry.rho)) notes.push(entry)
  saveNotes(notes)
}

// Liquidity positions, kept beside the notes. A position's key comes from the
// same seed and index scheme, so the recovery key restores it too.
const LP_KEY = 'xmrpad.lp.v1'

export const loadPositions = () => {
  try {
    return JSON.parse(store.get(LP_KEY) ?? '[]')
  } catch {
    return []
  }
}

export const savePositions = (list) => store.set(LP_KEY, JSON.stringify(list))

export function rememberPosition(entry) {
  const list = loadPositions()
  if (!list.some((p) => p.lpRho === entry.lpRho)) list.push(entry)
  savePositions(list)
}

// Indices are shared between notes and positions, so neither can ever reuse
// the other's key.
const nextIndex = () => {
  const used = [...loadNotes(), ...loadPositions()]
  return used.reduce((max, n) => Math.max(max, n.index ?? 0), 0) + 1
}

// ---------- account links (protections) ----------
//
// While protections are on in this browser (/js/account-link.js), a new key
// is put under the account from birth: the link statement rides beside the
// op that creates its first note, in a header. The op bytes are unchanged.
// If the link cannot be signed the build throws, so no unprotected note is
// ever sent from a protected browser.

const PROTECT_KEY = 'xmrpad.protect.v1'
const LINK_HEADER = 'x-xmrpad-account-link'
const birthLinks = new WeakMap()

const birthHeaders = (op) => (birthLinks.has(op) ? { [LINK_HEADER]: birthLinks.get(op) } : {})

async function birthLink(keyPair) {
  if (!store.get(PROTECT_KEY)) return null
  const { birthLinkFor } = await import('./account-link.js')
  return birthLinkFor(keyPair)
}

/**
 * Every signing key this browser knows, for linking when protections are
 * turned on: one per note or position index, the creator, referrer and NFT
 * keys. `{ role, index?, key, publicKey }`. Stays in this page.
 */
export async function ownedKeys() {
  const indices = [...new Set([...loadNotes(), ...loadPositions()].map((n) => n.index).filter((i) => Number.isInteger(i)))]
  const out = []
  for (const index of indices.sort((a, b) => a - b)) out.push({ role: 'note', index, ...(await keyFromSeed(await noteSeed(index))) })
  out.push({ role: 'creator', ...(await creatorKey()) })
  out.push({ role: 'referrer', ...(await referrerKey()) })
  out.push({ role: 'nft', ...(await nftKey()) })
  // The in-app balance key (web/js/balance.js), so turning protections on covers the balance too.
  out.push({ role: 'balance', ...(await keyFromSeed(await sha256(utf8('XPAD-BALANCE-V1'), unhex(seedHex())))) })
  return out
}

/**
 * Sign an op with one of the keys ownedKeys() lists ({ role, index }):
 * `encode(publicKey)` builds it with an encoder from /shared/ops-codec.js.
 * For Claim all (web/js/positions.js), which claims for every key at once.
 */
export async function signAsKey({ role, index = null }, encode) {
  await health()
  const k =
    role === 'note' && Number.isInteger(index)
      ? await keyFromSeed(await noteSeed(index))
      : role === 'creator'
        ? await creatorKey()
        : role === 'referrer'
          ? await referrerKey()
          : role === 'nft'
            ? await nftKey()
            : null
  if (!k) throw new Error(`unknown key ${role}`)
  return signBody(encode(k.publicKey), k.key)
}

// ---------- ops ----------

async function signBody(encoded, key) {
  const payload = concat(utf8(SIG_DOMAIN), encoded.op.subarray(0, HEADER_LEN + encoded.bodyLen))
  const digest = new Uint8Array(await subtle.digest('SHA-256', payload))
  const sig = new Uint8Array(await subtle.sign({ name: 'Ed25519' }, key, digest))
  if (sig.length !== 64) throw new Error('unexpected signature length from this browser')
  encoded.op.set(sig, HEADER_LEN + encoded.bodyLen)
  return encoded.op
}

// ---------- slippage (docs/slippage.md) ----------

/**
 * The active wallet's id for its settings: a fingerprint of the recovery seed
 * (never the seed itself, shared/slippage.js), plus the active wallet of
 * web/js/wallets.js when it is not the main one ('w0'), read from its storage
 * key so the main wallet keeps the setting it had before multiple wallets.
 */
export const walletId = () => {
  const seedId = walletIdFromSeed(seedHex())
  let active = ''
  try {
    active = String(JSON.parse(store.get('xmrpad.wallets.v1') ?? 'null')?.active ?? '')
  } catch {
    active = ''
  }
  return active && active !== 'w0' ? `${seedId}.${active}` : seedId
}

/** This wallet's slippage for `kind` ('order' | 'instant' | 'lp'), in bps. */
export const slippageFor = (kind) => loadSlippage(store, walletId())[kind]

/** Store this wallet's slippage for `kind`; returns the value kept (clamped to 0.5-20%). */
export const setSlippageFor = (kind, bps) => saveSlippage(store, walletId(), kind, bps)

const positive = (v) => {
  try {
    return v !== null && v !== undefined && v !== '' && BigInt(v) > 0n
  } catch {
    return false
  }
}

/**
 * Build and sign a buy intent, and remember the note locally before sending.
 * Every buy carries a price limit: an explicit maxPricePerUnit, or one derived
 * from `quote` ({ spentAtomic, unitsOut }) plus this wallet's slippage for
 * pay-per-order buys. The book refuses an order without one.
 */
export async function buildOrder({ assetId, maxPricePerUnit = null, quote = null, slippageBps = null, refundTo = '', venue = 'pad' }) {
  if (!positive(maxPricePerUnit)) {
    if (!quote) throw new Error('a buy needs a price limit: get a quote for the amount first')
    maxPricePerUnit = maxPriceFromQuote(quote, slippageBps ?? slippageFor('order'))
  }
  maxPricePerUnit = BigInt(maxPricePerUnit)
  await health()
  const index = nextIndex()
  const seed = await noteSeed(index)
  const { key, publicKey } = await keyFromSeed(seed)
  // Protections on: the link is signed before anything is sent or remembered.
  const link = await birthLink({ key, publicKey })
  // A fresh key: bind it to the stored referrer before its first order.
  await autoBindReferral({ key, publicKey })
  const rho = new Uint8Array(32)
  crypto.getRandomValues(rho)
  const encoded = encodeOrderBody({
    assetId: unhex(assetId),
    buyerPk: publicKey,
    rho,
    maxPricePerUnit,
    refundTo,
    venue,
  })
  const op = await signBody(encoded, key)
  if (link) birthLinks.set(op, link)
  rememberNote({
    index,
    assetId,
    rho: hex(rho),
    ownerPk: hex(publicKey),
    units: null,
    createdAt: Date.now(),
  })
  return { op, ownerPk: hex(publicKey), rho: hex(rho), index, accountLink: link }
}

/**
 * Sign a sell. Every sell carries a floor: an explicit minProceeds, or one
 * derived from `quotedPayoutAtomic` less this wallet's instant-trade slippage
 * (a sell settles when it is sent). The book refuses a sell without one.
 */
export async function buildExit({ note, units, minProceeds = null, quotedPayoutAtomic = null, slippageBps = null, payoutTo, notAfterHeight = 0n, venue = 'pad' }) {
  if (!positive(minProceeds)) {
    if (!positive(quotedPayoutAtomic)) throw new Error('a sell needs a floor: get a quote for the note first')
    minProceeds = minOutFromQuote(quotedPayoutAtomic, slippageBps ?? slippageFor('instant'))
  }
  await health()
  const seed = await noteSeed(note.index)
  const { key, publicKey } = await keyFromSeed(seed)
  if (hex(publicKey) !== note.ownerPk) {
    throw new Error('this browser derived a different key for that note; restore the right recovery key')
  }
  const rho = unhex(note.rho)
  const spendMarker = await sha256(utf8(SPEND_DOMAIN), rho, publicKey)
  const encoded = encodeExitBody({
    assetId: unhex(note.assetId),
    value: BigInt(units),
    ownerPk: publicKey,
    rho,
    unitsToSell: BigInt(units),
    minProceeds: BigInt(minProceeds),
    spendMarker,
    notAfterHeight: BigInt(notAfterHeight),
    payoutTo,
    venue,
  })
  return signBody(encoded, key)
}

/**
 * This browser's creator key: one key per recovery seed, derived under its own
 * domain so it never collides with a note's. A market's creator fee is paid
 * only to the key published at launch, so the same seed is what claims it.
 */
async function creatorKey() {
  assertCrypto()
  return keyFromSeed(await sha256(utf8('XPAD-CREATOR-V1'), unhex(seedHex())))
}

export async function creatorPublicKey() {
  const k = await creatorKey()
  // A launch is a use of this key, so bind it first while it still can be.
  await autoBindReferral(k)
  return hex(k.publicKey)
}

// ---------- referrals ----------
//
// The book attributes a trade to the key that signed it, and this browser
// uses a new key per order. So while a referral code is set, every new key
// is bound to the referrer with its own signature BEFORE its first trade
// (REFERRAL_BIND). The book refuses a bind after a key's first trade and
// never changes one, so this runs before the op that uses the key is sent.

const REF_KEY = 'xmrpad.ref.v1'

/** The referral this browser carries: { code, referrerPk }, or null. */
export function storedReferral() {
  try {
    const r = JSON.parse(store.get(REF_KEY) ?? 'null')
    return r && /^[0-9a-f]{64}$/.test(r.referrerPk ?? '') ? r : null
  } catch {
    return null
  }
}

export function clearReferral() {
  store.remove(REF_KEY)
}

/** This browser's own referrer identity: one key per seed, its own domain. */
async function referrerKey() {
  assertCrypto()
  return keyFromSeed(await sha256(utf8('XPAD-REFERRER-V1'), unhex(seedHex())))
}

export async function referrerPublicKey() {
  return hex((await referrerKey()).publicKey)
}

/** One permanent alias, authorized only by this browser's referral-owner key. */
export async function buildReferralAlias(alias) {
  const { aliasMessage, canonicalReferralAlias } = await import('/shared/referral-alias.js')
  const h = await health(), { key, publicKey } = await referrerKey()
  const body = { network: h.network, ownerPk: hex(publicKey), alias: canonicalReferralAlias(alias), nonce: hex(crypto.getRandomValues(new Uint8Array(32))), notAfterHeight: String(BigInt(h.wallet.height) + 100n) }
  const digest = await sha256(utf8(aliasMessage(body)))
  return { ...body, signature: hex(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, digest))) }
}

/**
 * Resolve a referral code and keep it. Refused for this browser's own code:
 * its note keys come from the same seed, so that would be referring itself.
 */
export async function useReferralCode(code) {
  const clean = String(code ?? '').trim()
  if (!clean) throw new Error('enter a referral code')
  const { referrerPk } = await api.referralCode(clean)
  if (referrerPk === (await referrerPublicKey())) throw new Error('that is your own referral code')
  store.set(REF_KEY, JSON.stringify({ code: clean, referrerPk }))
  return { code: clean, referrerPk }
}

/** Pick up ?ref=CODE from the address bar, once, without blocking the page. */
export async function captureReferralFromUrl() {
  const code = new URLSearchParams(globalThis.location?.search ?? '').get('ref')
  if (!code || storedReferral()) return storedReferral()
  try {
    return await useReferralCode(code)
  } catch {
    return null
  }
}

/**
 * Bind a key to the stored referrer. Best effort: a key already bound, or
 * already used, is refused by the book and that is fine; a book that cannot
 * be reached must not stop a buy.
 */
export async function autoBindReferral({ key, publicKey }) {
  const ref = storedReferral()
  if (!ref || ref.referrerPk === hex(publicKey)) return null
  try {
    const h = await api.health()
    const nonce = new Uint8Array(32)
    crypto.getRandomValues(nonce)
    const op = await signBody(
      encodeReferralBindBody({
        referredPk: publicKey,
        referrerPk: unhex(ref.referrerPk),
        nonce,
        notAfterHeight: BigInt(h.wallet.height) + 100n,
      }),
      key,
    )
    return await api.submitReferralBind(op)
  } catch (err) {
    return { skipped: err.message }
  }
}

/** Sign a REFERRAL_CLAIM for this browser's referrer key. */
export async function buildReferralClaim({ payoutTo, notAfterHeight, minProceeds = 0n }) {
  await health()
  const { key, publicKey } = await referrerKey()
  const nonce = new Uint8Array(32)
  crypto.getRandomValues(nonce)
  return signBody(
    encodeReferralClaimBody({
      ownerPk: publicKey,
      nonce,
      minProceeds: BigInt(minProceeds),
      notAfterHeight: BigInt(notAfterHeight),
      payoutTo,
    }),
    key,
  )
}

/** Sign a CREATOR_CLAIM for this browser's creator key. */
export async function buildCreatorClaim({ assetId, payoutTo, notAfterHeight, minProceeds = 0n }) {
  await health()
  const { key, publicKey } = await creatorKey()
  const nonce = new Uint8Array(32)
  crypto.getRandomValues(nonce)
  const encoded = encodeCreatorClaimBody({
    assetId: unhex(assetId),
    ownerPk: publicKey,
    nonce,
    minProceeds: BigInt(minProceeds),
    notAfterHeight: BigInt(notAfterHeight),
    payoutTo,
  })
  return signBody(encoded, key)
}

/**
 * Sign a LINKS_UPDATE with this browser's creator key. `links` must already
 * be canonical (shared/links.js canonicalLinks); the whole set is replaced.
 */
export async function buildLinksUpdate({ assetId, links, notAfterHeight }) {
  await health()
  const { key, publicKey } = await creatorKey()
  const nonce = new Uint8Array(32)
  crypto.getRandomValues(nonce)
  const encoded = encodeLinksUpdateBody({
    assetId: unhex(assetId),
    ownerPk: publicKey,
    nonce,
    notAfterHeight: BigInt(notAfterHeight),
    links,
  })
  return signBody(encoded, key)
}

/**
 * Sign a creator-role handover op with this browser's creator key.
 * `kind` is 'offer' (subjectHex = the new creator's key), 'accept' or
 * 'cancel' (subjectHex = the offer's id).
 */
export async function buildCreatorTransfer({ kind, assetId, subjectHex, notAfterHeight }) {
  await health()
  const opcode = {
    offer: OPCODE.CREATOR_TRANSFER_OFFER,
    accept: OPCODE.CREATOR_TRANSFER_ACCEPT,
    cancel: OPCODE.CREATOR_TRANSFER_CANCEL,
  }[kind]
  if (!opcode) throw new Error(`unknown creator transfer step ${kind}`)
  const { key, publicKey } = await creatorKey()
  const nonce = new Uint8Array(32)
  crypto.getRandomValues(nonce)
  const encoded = encodeCreatorTransferBody(opcode, {
    assetId: unhex(assetId),
    ownerPk: publicKey,
    subject: unhex(subjectHex),
    nonce,
    notAfterHeight: BigInt(notAfterHeight),
  })
  return signBody(encoded, key)
}

// ---------- Liquid NFTs ----------
//
// One NFT key per recovery seed, under its own domain: it holds this
// browser's NFTs, signs its mints, buys, listings and claims, and is the
// creator key of the collections it opens. The recovery key restores it.

async function nftKey() {
  assertCrypto()
  return keyFromSeed(await sha256(utf8('XPAD-NFT-V1'), unhex(seedHex())))
}

export async function nftPublicKey() {
  return hex((await nftKey()).publicKey)
}

/** Sign a character op: `encode(publicKey)` builds it with an encoder from /shared/ops-codec.js. */
export async function signNftOp(encode) {
  await health()
  const { key, publicKey } = await nftKey()
  return signBody(encode(publicKey), key)
}

/** Identifier of the note a deposit's unused units come back as (server: lpChangeRho). */
export async function lpChangeRho(lpRhoHex) {
  assertCrypto()
  return hex(await sha256(utf8('XPAD-LP-CHANGE-V1'), unhex(lpRhoHex)))
}

/**
 * Sign a liquidity deposit. Two-sided when `note` is given: the position is
 * owned by the note's own key, because only that key can spend the note.
 * XMR-only otherwise, under a fresh key.
 */
export async function buildLpAdd({ assetId, note = null, minShares = null, quotedShares = null, slippageBps = null, notAfterHeight, refundTo = '' }) {
  // Every deposit carries a floor (docs/slippage.md); the book refuses 0.
  if (!positive(minShares)) {
    if (!positive(quotedShares)) throw new Error('a deposit needs a floor: get a quote first')
    minShares = minOutFromQuote(quotedShares, slippageBps ?? slippageFor('lp'))
  }
  await health()
  const index = note ? note.index : nextIndex()
  const { key, publicKey } = await keyFromSeed(await noteSeed(index))
  if (note && hex(publicKey) !== note.ownerPk) {
    throw new Error('this browser derived a different key for that note; restore the right recovery key')
  }
  // An XMR-only deposit uses a fresh key; a two-sided one a key already used
  // (linked when its note was born, or when protections were turned on).
  const link = note ? null : await birthLink({ key, publicKey })
  if (!note) await autoBindReferral({ key, publicKey })
  const lpRho = new Uint8Array(32)
  crypto.getRandomValues(lpRho)
  let noteRho = null
  let spendMarker = null
  if (note) {
    noteRho = unhex(note.rho)
    spendMarker = await sha256(utf8(SPEND_DOMAIN), noteRho, publicKey)
  }
  const encoded = encodeLpAddBody({
    assetId: unhex(assetId),
    ownerPk: publicKey,
    lpRho,
    noteRho,
    noteValue: note ? BigInt(note.units) : 0n,
    spendMarker,
    minShares: BigInt(minShares),
    notAfterHeight: BigInt(notAfterHeight),
    refundTo,
  })
  const op = await signBody(encoded, key)
  if (link) birthLinks.set(op, link)
  // Remembered before the op is sent, like a note: the key is what owns it,
  // and losing track of an index after paying would orphan the position.
  rememberPosition({ index, assetId, ownerPk: hex(publicKey), lpRho: hex(lpRho), createdAt: Date.now() })
  return { op, index, ownerPk: hex(publicKey), lpRho: hex(lpRho) }
}

/** Sign a withdrawal. The returned units, if any, become a note named `newRho`. */
export async function buildLpRemove({ position, shares, zapOut = false, minAtomic = 0n, minUnits = 0n, notAfterHeight, payoutTo }) {
  // Every withdrawal carries its floors (docs/slippage.md); the book refuses 0.
  if (!positive(minAtomic) || (!zapOut && !positive(minUnits))) {
    throw new Error('a withdrawal needs a floor for what comes back: get a quote first')
  }
  await health()
  const { key, publicKey } = await keyFromSeed(await noteSeed(position.index))
  if (hex(publicKey) !== position.ownerPk) {
    throw new Error('this browser derived a different key for that position; restore the right recovery key')
  }
  const newRho = new Uint8Array(32)
  crypto.getRandomValues(newRho)
  const encoded = encodeLpRemoveBody({
    assetId: unhex(position.assetId),
    ownerPk: publicKey,
    lpRho: unhex(position.lpRho),
    shares: BigInt(shares),
    newRho,
    minAtomic: BigInt(minAtomic),
    minUnits: BigInt(minUnits),
    zapOut,
    notAfterHeight: BigInt(notAfterHeight),
    payoutTo,
  })
  const op = await signBody(encoded, key)
  if (!zapOut) {
    rememberNote({
      index: position.index,
      assetId: position.assetId,
      rho: hex(newRho),
      ownerPk: position.ownerPk,
      units: null,
      createdAt: Date.now(),
    })
  }
  return { op, newRho: hex(newRho) }
}

// ---------- tiny DOM helpers ----------

export const $ = (sel, root = document) => root.querySelector(sel)
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)]

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined) continue
    if (k === 'class') node.className = v
    else if (k === 'text') node.textContent = v
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v)
    else node.setAttribute(k, v)
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue
    node.append(c instanceof Node ? c : document.createTextNode(String(c)))
  }
  return node
}

export function setStatus(node, kind, message) {
  if (!node) return
  node.className = `status status-${kind}`
  node.textContent = message ?? ''
  node.hidden = !message
}

export async function copy(text, button) {
  try {
    await navigator.clipboard.writeText(text)
    const old = button.textContent
    button.textContent = 'copied'
    setTimeout(() => (button.textContent = old), 1200)
  } catch {
    button.textContent = 'copy failed'
  }
}

/** Every page shows the same honest banner about what this thing is. */
export async function mountBanner() {
  const host = $('#banner')
  if (!host) return null
  let info
  try {
    info = await health()
  } catch (err) {
    host.append(
      el('div', { class: 'bar bar-bad' }, `The book is unreachable: ${err.message}`),
    )
    compactBanner(host)
    return null
  }
  const ready = await signingReady()
  // A ?ref= link on any page is remembered; never blocks the page.
  if (ready.ok) captureReferralFromUrl().catch(() => {})
  const testNetwork = info.network === 'stagenet' || info.network === 'testnet'
  if (info.simulated) {
    host.append(
      el(
        'div',
        { class: 'bar bar-sim' },
        el('strong', { text: 'Practice mode.' }),
        ' Fake money, so play around. Nothing here is real.',
      ),
    )
  } else if (testNetwork) {
    // A public beta on a test network has to say, loudly and first, that the
    // coins are worthless, and where to get some to try it with.
    host.append(
      el(
        'div',
        { class: 'bar bar-test', role: 'note' },
        el('strong', { text: 'Test money only.' }),
        ` Real XMR sent here is lost. `,
        el('a', { href: '/faucet.html', text: `Get free ${info.network} XMR` }),
      ),
    )
  } else {
    host.append(
      el(
        'div',
        { class: 'bar bar-net' },
        `Live on Monero ${info.network}. Coins are records in our book, not tokens on the Monero chain.`,
      ),
    )
    if (info.phase === 'test') {
      host.append(
        el(
          'div',
          { class: 'bar bar-test', role: 'note' },
          el('strong', { text: 'Public test phase.' }),
          ' Real XMR. Limits and rules can change at any time while we test, with no notice period. ',
          el('a', { href: '/rules.html', text: 'Current rules' }),
        ),
      )
    }
  }
  if (!ready.ok) {
    host.append(
      el(
        'div',
        { class: 'bar bar-bad bar-crypto', role: 'alert' },
        el('strong', { text: 'You can look around, but this browser cannot buy or sell yet.' }),
        ' Orders are signed inside your browser with Ed25519, which this browser does not offer. ' +
          'Brave and Chrome 137+, Firefox 130+ (Tor Browser and Mullvad Browser 15+) and Safari 17+ have it. ' +
          `(${ready.reason})`,
      ),
    )
  }
  if (!store.persistent) {
    // Without storage every page load starts a new key, so the key has to be
    // shown here, on the page the buyer is on, not on another page.
    const keyBox = el('code', { class: 'bar-key', hidden: true })
    const show = el('button', { type: 'button', class: 'small', text: 'Show my recovery key' })
    show.addEventListener('click', () => {
      keyBox.textContent = seedHex()
      keyBox.hidden = false
      show.hidden = true
    })
    host.append(
      el(
        'div',
        { class: 'bar bar-bad bar-storage', role: 'alert' },
        el('strong', { text: 'This browser is not letting jamtis save anything.' }),
        ' Your recovery key exists only on this page and is lost when you reload or leave it. ' +
          'Write it down before you buy, or allow site data for this site. ',
        show,
        keyBox,
      ),
    )
  }
  mountRulesNotice(host, info.rules?.pending)
  compactBanner(host)
  return info
}

/**
 * Put the notices in a list behind one summary button. Desktop and ordinary
 * pages show the list as before (the button is hidden by CSS); on the
 * terminal's fixed-height phone layout only the summary line shows until it
 * is tapped, so the notices cannot squeeze the chart out. Nothing is dropped.
 */
function compactBanner(host) {
  const bars = [...host.querySelectorAll(':scope > .bar')]
  const tone = (b) => ['bad', 'test', 'sim', 'net'].find((t) => b.classList.contains(`bar-${t}`)) ?? 'net'
  const headline = (b) => (b.querySelector(':scope > strong')?.textContent || b.textContent).trim()
  const s = noticeSummary(bars.map((b) => ({ tone: tone(b), headline: headline(b) })))
  if (!s) return
  const list = el('div', { class: 'bar-list', id: 'banner-list' }, bars)
  const toggle = el(
    'button',
    { type: 'button', class: `bar-toggle bar-toggle-${s.tone}`, 'aria-expanded': 'false', 'aria-controls': 'banner-list' },
    el('span', { class: 'bar-toggle-text', text: s.headline }),
    s.more ? el('span', { class: 'bar-toggle-more', text: `+${s.more} more` }) : null,
    el('span', { class: 'bar-toggle-chev', 'aria-hidden': 'true' }),
  )
  toggle.addEventListener('click', () => {
    const open = toggle.getAttribute('aria-expanded') !== 'true'
    toggle.setAttribute('aria-expanded', String(open))
    host.toggleAttribute('data-open', open)
  })
  host.prepend(toggle, list)
}

/**
 * A signed rules change that costs users more is announced on every page,
 * with what changes and a countdown, until it takes effect. Exits stay open
 * under the current rules until then. Details: /rules.
 */
function mountRulesNotice(host, pending) {
  if (!pending) return
  // A plain summary only; the field-by-field list (a dozen lines is normal)
  // is on /rules.html. Time is the viewer's own.
  const summary = rulesChangeSummary(pending)
  const effectiveAt = Number(pending.effectiveAt)
  const left = el('span')
  const tick = () => {
    left.textContent = countdownText(effectiveAt - Date.now())
  }
  tick()
  setInterval(tick, 30_000)
  host.append(
    el(
      'div',
      { class: 'bar bar-test', role: 'status' },
      el('strong', { text: 'Rules change coming. ' }),
      summary?.when ? el('strong', { text: `From ${summary.when}` }) : 'Soon',
      ' (',
      left,
      summary ? `): ${summary.text} ` : '). ',
      'Until then you can exit under the current rules. ',
      el('a', { href: '/rules.html', text: 'See all changes' }),
    ),
  )
}
