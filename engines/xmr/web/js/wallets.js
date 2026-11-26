// Several wallets from one recovery seed, in the browser. No UI here.
//
// Derivation (docs/balances.md section 1):
//
//   wallet 0 root = the recovery seed itself            (exactly today's keys)
//   wallet i root = sha256("XPAD-WALLET-V1" || seed || "i")   for i >= 1
//
// and under any root, the same per-domain keys the site already uses:
//
//   note / position key i   sha256("XPAD-NOTE-V1" || root || "i")
//   creator key             sha256("XPAD-CREATOR-V1" || root)
//   referrer key            sha256("XPAD-REFERRER-V1" || root)
//   NFT key                 sha256("XPAD-NFT-V1" || root)
//   balance key             sha256("XPAD-BALANCE-V1" || root)      (new)
//
// So wallet 0 is byte-for-byte the wallet every existing user already has,
// and one seed restores every derived wallet. The server never learns a
// wallet index or that two wallets share a seed; it sees only public keys.
//
// What the seed does NOT restore: names, colours, order and hidden flags
// (kept in this browser only; the account backup wraps the seed and nothing
// else), and imported accounts (a separate seed each; back each one up on
// its own). restoreWallets() finds derived wallets again by asking the book
// whether their keys hold anything.

import {
  COSIGN_ROLE,
  HEADER_LEN,
  OPCODE,
  SIG_DOMAIN,
  SPEND_DOMAIN,
  TRANSFER_KIND,
  ORDER_NETWORK,
  concat,
  decodeOp,
  encodeBalanceBuyBody,
  encodeBalanceDepositBody,
  encodeBalanceLaunchBody,
  encodeBalanceSellBody,
  encodeBalanceWithdrawBody,
  encodeTransferBody,
  encodeTerminalOrderBody,
  encodeTerminalCancelBody,
  hex,
  setTransferCosig,
  transferCosignPayload,
  unhex,
} from '../../shared/ops-codec.js'

export { OPCODE, TRANSFER_KIND }

export const WALLET_DOMAIN = 'XPAD-WALLET-V1'
export const BALANCE_DOMAIN = 'XPAD-BALANCE-V1'
export const SEED_KEY = 'xmrpad.seed.v1'
export const WALLETS_KEY = 'xmrpad.wallets.v1'
export const MAX_WALLETS = 50
export const COLOURS = ['#f26822', '#3d8bfd', '#20c997', '#d63384', '#ffc107', '#6f42c1', '#adb5bd']

const subtle = globalThis.crypto?.subtle
const PKCS8_PREFIX = unhex('302e020100300506032b657004220420')
const utf8 = (s) => new TextEncoder().encode(s)
const sha256 = async (...parts) => new Uint8Array(await subtle.digest('SHA-256', concat(...parts)))

function seedBytes(seed) {
  const b = typeof seed === 'string' ? unhex(seed) : seed
  if (!(b instanceof Uint8Array) || b.length !== 32) throw new Error('a recovery seed is 32 bytes (64 hex characters)')
  return b
}

const b64urlToBytes = (s) => {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '='))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

/** An Ed25519 key pair from 32 bytes of key material, as core.js makes them. */
export async function keyFromSeed(seed32) {
  const key = await subtle.importKey('pkcs8', concat(PKCS8_PREFIX, seed32), { name: 'Ed25519' }, true, ['sign'])
  const jwk = await subtle.exportKey('jwk', key)
  const publicKey = b64urlToBytes(jwk.x)
  return { key, publicKey, publicKeyHex: hex(publicKey) }
}

// ---------------------------------------------------------------- derivation

/** The root a wallet's keys derive from. Wallet 0's root is the seed itself. */
export async function walletRoot(seed, index) {
  const s = seedBytes(seed)
  if (!Number.isInteger(index) || index < 0) throw new Error('a wallet index is a whole number from 0')
  if (index === 0) return s
  return sha256(utf8(WALLET_DOMAIN), s, utf8(String(index)))
}

/** Key material for one role under a root (the same domains as core.js). */
export async function keyMaterial(root, role, index = 0) {
  const r = seedBytes(root)
  if (role === 'note') return sha256(utf8('XPAD-NOTE-V1'), r, utf8(String(index)))
  if (role === 'creator') return sha256(utf8('XPAD-CREATOR-V1'), r)
  if (role === 'referrer') return sha256(utf8('XPAD-REFERRER-V1'), r)
  if (role === 'nft') return sha256(utf8('XPAD-NFT-V1'), r)
  if (role === 'balance') return sha256(utf8(BALANCE_DOMAIN), r)
  throw new Error(`unknown key role ${role}`)
}

export const roleKey = async (root, role, index = 0) => keyFromSeed(await keyMaterial(root, role, index))

/** Known derived wallets only: imported accounts keep their separate identity. */
export async function protectionWalletKeys({ wallets, notes = [], positions = [] }) {
  const listed=wallets.list({includeHidden:true}),records=[...notes,...positions]
    .filter(n=>Number.isSafeInteger(n.index)&&n.index>=0)
  const indices=[...new Set(records.map(n=>n.index))].sort((a,b)=>a-b)
  const keys=[],matched=new Set(),seen=new Set()
  const add=(k,role,walletId,index=null)=>{
    if(seen.has(k.publicKeyHex))return
    seen.add(k.publicKeyHex);keys.push({...k,role,walletId,index})
  }
  for(const wallet of listed.filter(w=>w.kind==='derived')) {
    const root=await wallets.root(wallet.id)
    for(const role of ['balance','creator','referrer','nft'])add(await roleKey(root,role),role,wallet.id)
    for(const index of indices) {
      const k=await roleKey(root,'note',index)
      const matching=records.filter(n=>n.index===index&&(n.ownerPk?k.publicKeyHex===n.ownerPk:n.walletId?n.walletId===wallet.id:wallet.index===0))
      if(matching.length){add(k,'note',wallet.id,index);for(const n of matching)matched.add(n)}
    }
  }
  return {keys,unmatched:records.filter(n=>!matched.has(n)),excludedWallets:listed.filter(w=>w.kind==='imported').map(w=>w.id)}
}

// Browser-only, opt-in and blocking. Primitive role derivation stays pure for
// discovery/tests; official financial builders never return an unlinked key
// while this recovery seed's protections are enabled.
async function protectBeforeUse(root, keys) {
  if(typeof window==='undefined'||!globalThis.document)return
  const link=await import('./account-link.js')
  await link.ensureWalletProtection(seedBytes(root),keys)
}

/** The public keys of one wallet: balance, creator, referrer, NFT, and note keys 1..notes. */
export async function walletPublicKeys(root, { notes = 0 } = {}) {
  const out = {
    balance: (await roleKey(root, 'balance')).publicKeyHex,
    creator: (await roleKey(root, 'creator')).publicKeyHex,
    referrer: (await roleKey(root, 'referrer')).publicKeyHex,
    nft: (await roleKey(root, 'nft')).publicKeyHex,
    notes: [],
  }
  for (let i = 1; i <= notes; i++) out.notes.push((await roleKey(root, 'note', i)).publicKeyHex)
  return out
}

// ---------------------------------------------------------------- the local list

/** localStorage, or a Map when it is refused (private modes). Tests pass their own. */
function defaultStore() {
  try {
    const ls = globalThis.localStorage
    ls.setItem('xmrpad.probe', '1')
    ls.removeItem('xmrpad.probe')
    return { get: (k) => ls.getItem(k), set: (k, v) => ls.setItem(k, v), remove: (k) => ls.removeItem(k) }
  } catch {
    const m = new Map()
    return { get: (k) => (m.has(k) ? m.get(k) : null), set: (k, v) => m.set(k, String(v)), remove: (k) => m.delete(k) }
  }
}

const fresh = () => ({ version: 1, wallets: [], active: null })

/**
 * The wallets of this browser. Settings are local: they never leave the
 * browser and are not in the account backup (which wraps only the seed).
 * Imported accounts keep their own seed here, with the same protection as
 * the main seed in this browser.
 */
export class Wallets {
  constructor({ store = defaultStore(), seed = null } = {}) {
    this.store = store
    this.seedOverride = seed
  }

  masterSeed() {
    const s = this.seedOverride ?? this.store.get(SEED_KEY)
    if (!s) throw new Error('this browser has no recovery seed yet')
    return String(s).toLowerCase()
  }

  #load() {
    try {
      const v = JSON.parse(this.store.get(WALLETS_KEY) ?? 'null')
      if (v && v.version === 1 && Array.isArray(v.wallets)) return v
    } catch {
      /* a damaged list is rebuilt from wallet 0 */
    }
    return fresh()
  }

  #save(state) {
    this.store.set(WALLETS_KEY, JSON.stringify(state))
  }

  /** Wallet 0 always exists: it is the wallet the seed always had. */
  #ensure(state) {
    if (!state.wallets.some((w) => w.kind === 'derived' && w.index === 0)) {
      state.wallets.unshift({ id: 'w0', kind: 'derived', index: 0, name: 'Main', colour: COLOURS[0], order: 0, hidden: false, createdAt: Date.now() })
    }
    if (!state.active || !state.wallets.some((w) => w.id === state.active)) state.active = 'w0'
    return state
  }

  list({ includeHidden = true } = {}) {
    const state = this.#ensure(this.#load())
    this.#save(state)
    return state.wallets
      .filter((w) => includeHidden || !w.hidden)
      .slice()
      .sort((a, b) => a.order - b.order)
      .map(({ seed, ...w }) => ({ ...w, active: w.id === state.active }))
  }

  get(id) {
    const w = this.#ensure(this.#load()).wallets.find((x) => x.id === id)
    if (!w) throw new Error('no such wallet')
    return w
  }

  /** The next derived wallet. */
  create({ name = '', colour = null } = {}) {
    const state = this.#ensure(this.#load())
    if (state.wallets.length >= MAX_WALLETS) throw new Error(`at most ${MAX_WALLETS} wallets`)
    const used = state.wallets.filter((w) => w.kind === 'derived').map((w) => w.index)
    const index = Math.max(...used) + 1
    const w = {
      id: `w${index}`,
      kind: 'derived',
      index,
      name: String(name || `Wallet ${index + 1}`).slice(0, 40),
      colour: colour ?? COLOURS[index % COLOURS.length],
      order: Math.max(...state.wallets.map((x) => x.order)) + 1,
      hidden: false,
      createdAt: Date.now(),
    }
    state.wallets.push(w)
    this.#save(state)
    return { ...w }
  }

  /** Another xmrpad account's seed, kept as an extra wallet with its own keys. */
  importAccount(seedHex, { name = '' } = {}) {
    const clean = String(seedHex).trim().toLowerCase()
    seedBytes(clean)
    if (clean === this.masterSeed()) throw new Error('that is this browser\'s own recovery seed')
    const state = this.#ensure(this.#load())
    if (state.wallets.some((w) => w.kind === 'imported' && w.seed === clean)) throw new Error('that account is already imported')
    if (state.wallets.length >= MAX_WALLETS) throw new Error(`at most ${MAX_WALLETS} wallets`)
    const n = state.wallets.filter((w) => w.kind === 'imported').length + 1
    const w = {
      id: `i${Date.now().toString(36)}${n}`,
      kind: 'imported',
      seed: clean,
      label: 'imported',
      name: String(name || `Imported ${n}`).slice(0, 40),
      colour: COLOURS[COLOURS.length - 1],
      order: Math.max(...state.wallets.map((x) => x.order)) + 1,
      hidden: false,
      createdAt: Date.now(),
    }
    state.wallets.push(w)
    this.#save(state)
    const { seed, ...pub } = w
    return pub
  }

  #edit(id, fn) {
    const state = this.#ensure(this.#load())
    const w = state.wallets.find((x) => x.id === id)
    if (!w) throw new Error('no such wallet')
    fn(w, state)
    this.#save(state)
    const { seed, ...pub } = w
    return pub
  }

  rename(id, name) {
    return this.#edit(id, (w) => (w.name = String(name).slice(0, 40)))
  }

  recolour(id, colour) {
    if (!/^#[0-9a-f]{6}$/i.test(String(colour))) throw new Error('a colour is #rrggbb')
    return this.#edit(id, (w) => (w.colour = colour))
  }

  /** Hiding never deletes: the keys still derive, the money is still there. */
  hide(id, hidden = true) {
    return this.#edit(id, (w, state) => {
      if (hidden && state.active === id) throw new Error('switch to another wallet before hiding this one')
      w.hidden = Boolean(hidden)
    })
  }

  /** `ids` in the new order; any not named keep their relative order after them. */
  reorder(ids) {
    const state = this.#ensure(this.#load())
    const rest = state.wallets.filter((w) => !ids.includes(w.id)).sort((a, b) => a.order - b.order)
    const named = ids.map((id) => state.wallets.find((w) => w.id === id)).filter(Boolean)
    ;[...named, ...rest].forEach((w, i) => (w.order = i))
    this.#save(state)
    return this.list()
  }

  setActive(id) {
    return this.#edit(id, (w, state) => {
      if (w.hidden) throw new Error('unhide the wallet first')
      state.active = id
    })
  }

  active() {
    const state = this.#ensure(this.#load())
    return this.get(state.active)
  }

  /** The root a wallet's keys derive from. Never leaves this page. */
  async root(id) {
    const w = this.get(id)
    if (w.kind === 'imported') return seedBytes(w.seed)
    return walletRoot(this.masterSeed(), w.index)
  }

  async keys(id, role, index = 0) {
    const root=await this.root(id),key=await roleKey(root,role,index)
    await protectBeforeUse(root,[key])
    return key
  }

  /**
   * After restoring a seed on a new device: find derived wallets again.
   * `probe(publicKeys)` answers whether a wallet's keys hold or held anything
   * (for example GET /api/balance?pk= and /api/notes?owner= for its first
   * note keys). Scans until `gap` wallets in a row are empty. Names come back
   * as defaults; imported accounts must be imported again from their own seed.
   */
  async restoreWallets({ probe, gap = 3, notesPerWallet = 5 } = {}) {
    const seed = this.masterSeed()
    const state = this.#ensure(this.#load())
    let empty = 0
    const found = []
    for (let i = 1; i <= MAX_WALLETS && empty < gap; i++) {
      const pub = await walletPublicKeys(await walletRoot(seed, i), { notes: notesPerWallet })
      if (await probe(pub, i)) {
        empty = 0
        found.push(i)
        if (!state.wallets.some((w) => w.kind === 'derived' && w.index === i)) {
          state.wallets.push({ id: `w${i}`, kind: 'derived', index: i, name: `Wallet ${i + 1}`, colour: COLOURS[i % COLOURS.length], order: Math.max(...state.wallets.map((x) => x.order)) + 1, hidden: false, createdAt: Date.now() })
        }
      } else empty++
    }
    this.#save(state)
    return { found, wallets: this.list() }
  }
}

// ---------------------------------------------------------------- ops

async function sign(encoded, key) {
  const payload = concat(utf8(SIG_DOMAIN), encoded.op.subarray(0, HEADER_LEN + encoded.bodyLen))
  const digest = new Uint8Array(await subtle.digest('SHA-256', payload))
  const sig = new Uint8Array(await subtle.sign({ name: 'Ed25519' }, key, digest))
  encoded.op.set(sig, HEADER_LEN + encoded.bodyLen)
  return encoded.op
}

const nonce32 = () => globalThis.crypto.getRandomValues(new Uint8Array(32))

const terminalOwner = async (root, role, noteIndex) => {
  if (role !== 'balance' && role !== 'note') throw new Error('a terminal authorization is signed by a balance or note key')
  return roleKey(root, role, noteIndex)
}

export async function buildTerminalOrder({ root, role = 'balance', noteIndex = 0, executionOp, triggerKind, triggerPriceAtomic, notAfterHeight }) {
  const owner = await terminalOwner(root,role,noteIndex), execution = decodeOp(executionOp,ORDER_NETWORK.value)
  if (![OPCODE.BALANCE_BUY,OPCODE.BALANCE_SELL].includes(execution.opcode) || execution.fields.venue !== 'terminal') throw new Error('a resting execution must be a signed terminal balance buy or sell')
  if (hex(execution.signerPk) !== owner.publicKeyHex) throw new Error('the terminal authorization derives a different execution owner')
  if (execution.fields.notAfterHeight !== BigInt(notAfterHeight)) throw new Error('terminal authorization and execution expiry must match')
  const encoded = encodeTerminalOrderBody({ownerPk:owner.publicKey,nonce:nonce32(),triggerKind,triggerPriceAtomic:BigInt(triggerPriceAtomic),notAfterHeight:BigInt(notAfterHeight),executionHash:await sha256(executionOp)})
  const orderId = hex(await sha256(utf8(SIG_DOMAIN),encoded.op.subarray(0,HEADER_LEN+encoded.bodyLen)))
  return {op:await sign(encoded,owner.key),ownerPk:owner.publicKeyHex,orderId}
}

export async function buildTerminalCancel({ root, role = 'balance', noteIndex = 0, orderId, notAfterHeight }) {
  const owner = await terminalOwner(root,role,noteIndex)
  return sign(encodeTerminalCancelBody({ownerPk:owner.publicKey,orderId:unhex(orderId),nonce:nonce32(),notAfterHeight:BigInt(notAfterHeight)}),owner.key)
}

/** Ask for a deposit address for this wallet's balance. */
export async function buildBalanceDeposit({ root, refundTo, notAfterHeight }) {
  const k = await roleKey(root, 'balance')
  await protectBeforeUse(root,[k])
  return sign(encodeBalanceDepositBody({ balancePk: k.publicKey, nonce: nonce32(), notAfterHeight: BigInt(notAfterHeight), refundTo }), k.key)
}

/** An instant buy from this wallet's balance into note key `noteIndex`. */
export async function buildBalanceBuy({ root, noteIndex, assetId, spendAtomic, maxPricePerUnit, notAfterHeight, venue = 'pad' }) {
  const k = await roleKey(root, 'balance')
  const note = await roleKey(root, 'note', noteIndex)
  await protectBeforeUse(root,[k,note])
  const rho = nonce32()
  const op = await sign(
    encodeBalanceBuyBody({ balancePk: k.publicKey, assetId: unhex(assetId), notePk: note.publicKey, rho, spendAtomic: BigInt(spendAtomic), maxPricePerUnit: BigInt(maxPricePerUnit), nonce: nonce32(), notAfterHeight: BigInt(notAfterHeight), venue }),
    k.key,
  )
  return { op, ownerPk: note.publicKeyHex, rho: hex(rho), index: noteIndex }
}

/**
 * Launch a waiting market from this wallet's balance: pay exactly `payAtomic`
 * (the create fee plus any seed, 0 when waived) and, when `spendAtomic` > 0,
 * the creator's first buy into note key `noteIndex`.
 */
export async function buildBalanceLaunch({ root, assetId, payAtomic, noteIndex = 0, spendAtomic = 0n, maxPricePerUnit = 0n, notAfterHeight }) {
  const k = await roleKey(root, 'balance')
  const note = await roleKey(root, 'note', noteIndex)
  await protectBeforeUse(root,BigInt(spendAtomic)>0n?[k,note]:[k])
  const rho = nonce32()
  const op = await sign(
    encodeBalanceLaunchBody({ balancePk: k.publicKey, assetId: unhex(assetId), payAtomic: BigInt(payAtomic), notePk: note.publicKey, rho, spendAtomic: BigInt(spendAtomic), maxPricePerUnit: BigInt(maxPricePerUnit), nonce: nonce32(), notAfterHeight: BigInt(notAfterHeight) }),
    k.key,
  )
  return { op, ownerPk: note.publicKeyHex, rho: hex(rho), index: noteIndex }
}

/** Sell a whole note (key `noteIndex` under `root`) into the balance of `balanceRoot` (default: the same wallet). */
export async function buildBalanceSell({ root, noteIndex, note, minProceeds, notAfterHeight, balanceRoot = null, venue = 'pad', resting = false }) {
  if (!(BigInt(minProceeds ?? 0n) > 0n)) throw new Error('a sell must carry a floor: minProceeds, the least XMR you will take')
  const owner = await roleKey(root, 'note', noteIndex)
  if (owner.publicKeyHex !== note.ownerPk) throw new Error('this wallet derives a different key for that note')
  const bal = await roleKey(balanceRoot ?? root, 'balance')
  await protectBeforeUse(root,[owner])
  await protectBeforeUse(balanceRoot??root,[bal])
  const rho = unhex(note.rho)
  const spendMarker = await sha256(utf8(SPEND_DOMAIN), rho, owner.publicKey)
  return sign(
    encodeBalanceSellBody({ ownerPk: owner.publicKey, assetId: unhex(note.assetId), rho, value: BigInt(note.units), minProceeds: BigInt(minProceeds), spendMarker, balancePk: bal.publicKey, notAfterHeight: BigInt(notAfterHeight), venue, ...(resting?{terminalNonce:nonce32()}: {}) }),
    owner.key,
  )
}

/** A withdrawal: amountAtomic leaves the balance, less the live network fee. */
export async function buildBalanceWithdraw({ root, amountAtomic, minPayout = 0n, payoutTo, notAfterHeight }) {
  const k = await roleKey(root, 'balance')
  await protectBeforeUse(root,[k])
  return sign(encodeBalanceWithdrawBody({ balancePk: k.publicKey, nonce: nonce32(), amountAtomic: BigInt(amountAtomic), minPayout: BigInt(minPayout), notAfterHeight: BigInt(notAfterHeight), payoutTo }), k.key)
}

/**
 * A transfer. `from` and `to` are { key, publicKey } pairs (roleKey), `payer`
 * the balance key paying a character royalty (or null). Every key signs here,
 * in this page: own-wallet transfers need nothing from anyone else. For a
 * transfer to another user, `to` is their cosignature step: pass
 * `toCosign(payloadBytes) -> signature` instead of a key.
 */
export async function buildTransfer({ kind, from, to, toCosign = null, payer = null, subject, ref, newRef, amount = 0n, notAfterHeight, toOther = false, recoveryTo = '' }) {
  const toPk = to?.publicKey ?? unhex(to.publicKeyHex)
  const encoded = encodeTransferBody({
    kind,
    toOther,
    fromPk: from.publicKey,
    toPk,
    subject: subject ? unhex(subject) : undefined,
    ref: ref ? unhex(ref) : undefined,
    newRef: newRef ? unhex(newRef) : undefined,
    amount: BigInt(amount),
    nonce: nonce32(),
    notAfterHeight: BigInt(notAfterHeight),
    payerPk: payer?.publicKey,
    recoveryTo,
  })
  const cosign = async (role, key) => {
    const digest = await sha256(transferCosignPayload(encoded.op, encoded.bodyLen, role))
    return new Uint8Array(await subtle.sign({ name: 'Ed25519' }, key, digest))
  }
  const toSig = toCosign ? await toCosign(transferCosignPayload(encoded.op, encoded.bodyLen, COSIGN_ROLE.TO)) : await cosign(COSIGN_ROLE.TO, to.key)
  setTransferCosig(encoded.op, encoded.bodyLen, COSIGN_ROLE.TO, toSig)
  if (payer) setTransferCosig(encoded.op, encoded.bodyLen, COSIGN_ROLE.PAYER, await cosign(COSIGN_ROLE.PAYER, payer.key))
  return sign(encoded, from.key)
}

/** Fresh 32 random bytes as hex, for a new note or position identifier. */
export const freshRef = () => hex(nonce32())
