// Finding the person's Solana wallet (Phantom, Solflare, Backpack…) without a
// wallet SDK, and asking it to sign and send one payment.
//
// Wallet Standard discovery (github.com/wallet-standard/wallet-standard): the
// page announces itself with a "wallet-standard:app-ready" event carrying
// { register }, and listens for "wallet-standard:register-wallet" events whose
// detail is a callback to call with the same { register }. Either side can go
// first. Older Phantom builds only inject window.phantom.solana; that is the one
// legacy fallback (its request() takes the base58 message). Nothing is fetched
// from anywhere: the wallet extension or the wallet's in-app browser injects
// itself into the page, so the page's self-only CSP needs no change.
//
// On a phone there is no extension: the link from deepLinks() reopens this page
// inside the wallet's own browser, where it injects itself the same way.

import { base58Encode } from './solana-tx.js'

export const CHAIN = 'solana:mainnet'
const CONNECT = 'standard:connect'
const DISCONNECT = 'standard:disconnect'
const SIGN_AND_SEND = 'solana:signAndSendTransaction'
const LAST = 'xmrpad.solwallet.last'

const found = new Map()
const listeners = new Set()
let started = false

const usable = (w) =>
  Boolean(w?.features?.[CONNECT] && w.features[SIGN_AND_SEND] && (w.chains ?? []).some((c) => String(c).startsWith('solana:')))

function add(w) {
  if (!usable(w) || found.has(w.name)) return
  found.set(w.name, standardWallet(w))
  for (const fn of listeners) fn(list())
}

/** Start listening for wallets (idempotent). */
export function startDiscovery() {
  if (started || typeof window === 'undefined') return
  started = true
  const api = Object.freeze({
    register: (...wallets) => {
      wallets.forEach(add)
      return () => {}
    },
  })
  window.addEventListener('wallet-standard:register-wallet', (event) => {
    try {
      event.detail?.(api)
    } catch {
      /* a broken wallet stays out of the list */
    }
  })
  try {
    window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: api }))
  } catch {
    /* no CustomEvent: nothing registers, the legacy check still runs */
  }
}

/** Wallets found so far, the last one used first; legacy Phantom only when no standard wallet showed up. */
export function list() {
  const out = [...found.values()]
  if (!out.length) {
    const legacy = legacyPhantom()
    if (legacy) out.push(legacy)
  }
  const last = globalThis.localStorage?.getItem(LAST)
  return out.sort((a, b) => (b.name === last) - (a.name === last))
}

export function onWallets(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** Waits up to `ms` for at least one wallet (extensions can register a moment after load). */
export async function waitForWallets(ms = 600) {
  startDiscovery()
  if (list().length) return list()
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      off()
      resolve(list())
    }, ms)
    const off = onWallets((l) => {
      clearTimeout(t)
      off()
      resolve(l)
    })
  })
}

function standardWallet(w) {
  let account = null
  const pick = (accounts) => accounts.find((a) => (a.chains ?? [CHAIN]).includes(CHAIN)) ?? accounts.find((a) => (a.chains ?? []).some((c) => c.startsWith('solana:'))) ?? null
  return {
    name: w.name,
    icon: typeof w.icon === 'string' && /^data:image\/(svg\+xml|png|webp|gif|jpeg);/.test(w.icon) ? w.icon : null,
    legacy: false,
    get address() {
      return account?.address ?? null
    },
    async connect({ silent = false } = {}) {
      const r = await w.features[CONNECT].connect(silent ? { silent: true } : undefined)
      account = pick(r?.accounts ?? w.accounts ?? [])
      if (!account) throw new Error(silent ? 'not connected' : `${w.name} has no Solana account to pay from`)
      globalThis.localStorage?.setItem(LAST, w.name)
      return account.address
    },
    async disconnect() {
      account = null
      await w.features[DISCONNECT]?.disconnect?.().catch?.(() => {})
    },
    /** Signs and sends the wire transaction; returns the signature in base58. */
    async pay({ transaction }) {
      if (!account) throw new Error('connect the wallet first')
      const [out] = await w.features[SIGN_AND_SEND].signAndSendTransaction({ account, chain: CHAIN, transaction, options: { preflightCommitment: 'confirmed' } })
      const sig = out?.signature
      if (!sig) throw new Error('the wallet did not return a signature')
      return typeof sig === 'string' ? sig : base58Encode(sig)
    },
  }
}

function legacyPhantom() {
  const p = globalThis.phantom?.solana
  if (!p?.isPhantom || typeof p.connect !== 'function' || typeof p.request !== 'function') return null
  let address = null
  return {
    name: 'Phantom',
    icon: null,
    legacy: true,
    get address() {
      return address
    },
    async connect({ silent = false } = {}) {
      const r = await p.connect(silent ? { onlyIfTrusted: true } : undefined)
      address = String(r?.publicKey ?? p.publicKey ?? '')
      if (!address) throw new Error('Phantom did not share an address')
      globalThis.localStorage?.setItem(LAST, 'Phantom')
      return address
    },
    async disconnect() {
      address = null
      await p.disconnect?.().catch?.(() => {})
    },
    async pay({ message }) {
      const r = await p.request({ method: 'signAndSendTransaction', params: { message: base58Encode(message) } })
      if (!r?.signature) throw new Error('Phantom did not return a signature')
      return String(r.signature)
    },
  }
}

export const isPhone = (ua = globalThis.navigator?.userAgent ?? '', touch = globalThis.navigator?.maxTouchPoints ?? 0) =>
  /Android|iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && touch > 1)

/** Links that reopen `url` inside a wallet's own browser (Phantom and Solflare universal links). */
export function deepLinks(url) {
  const u = new URL(url)
  const target = encodeURIComponent(u.href)
  const ref = encodeURIComponent(u.origin)
  return [
    { name: 'Phantom', href: `https://phantom.app/ul/browse/${target}?ref=${ref}` },
    { name: 'Solflare', href: `https://solflare.com/ul/v1/browse/${target}?ref=${ref}` },
  ]
}

/** Shortened address for "Paying from Phantom · Ab12…yZ89". */
export const shortAddress = (a) => (a && a.length > 12 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a ?? '')
