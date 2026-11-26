// Liquid NFTs in the browser: reads, op signing, art, the deposit flow and
// receipts, shared by the NFT pages (nfts, collection, nft, nft-create, and
// the wallet's "Your NFTs" panel).
//
// Every op is signed here with this browser's NFT key (core.js) using the
// same byte layout the book checks (/shared/ops-codec.js).

import {
  CHAR_ART_KIND,
  encodeCharBuyBody,
  encodeCharCollectionBody,
  encodeCharCreatorClaimBody,
  encodeCharDelistBody,
  encodeCharListBody,
  encodeCharMintBody,
  encodeCharRewardClaimBody,
} from '/shared/ops-codec.js'
import { ATOMIC, api, copy, el, health, hex, nftPublicKey, setStatus, signNftOp, signingReady, store, unhex, xmr } from './core.js'
import { drawQr } from './qr.js'

export { nftPublicKey, signingReady, xmr, el, setStatus, copy, health }

// ---------------------------------------------------------------- api

export class NftError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

async function call(path, options = {}) {
  let res
  try {
    res = await fetch(path, options)
  } catch (err) {
    throw new NftError(`the book is unreachable (${err.message})`, 0)
  }
  let body = null
  try {
    body = await res.json()
  } catch {
    throw new NftError(`${path} answered HTTP ${res.status} without JSON`, res.status)
  }
  if (!res.ok || body.success === false) {
    const message = body?.error ?? `${path} failed with HTTP ${res.status}`
    // Account protections: second factor for claims and listings, plain words for refusals.
    if (res.status === 403 && options.method === 'POST' && !options.secondFactorSent && /second factor|account is frozen|allowlist|daily withdrawal limit/.test(message)) {
      const sf = await import('./second-factor.js')
      return sf.retryOp(message, (proof) => call(path, { ...options, secondFactorSent: true, headers: { ...options.headers, [sf.HEADER]: proof } }), NftError)
    }
    throw new NftError(message, res.status)
  }
  return body.data
}

const postOp = (path, op) => call(path, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: hex(op) })

export const nftApi = {
  collections: () => call('/api/collections'),
  collection: (id) => call(`/api/collection/${id}`),
  character: (id) => call(`/api/character/${id}`),
  holdings: (pk) => call(`/api/characters?owner=${pk}`),
  receipts: (pk) => call(`/api/character/receipts?owner=${pk}`),
  order: (id) => call(`/api/character/order/${id}`),
  create: (body) =>
    call('/api/collection/create', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  mint: (op) => postOp('/api/character/mint', op),
  buy: (op) => postOp('/api/character/buy', op),
  list: (op) => postOp('/api/character/list', op),
  delist: (op) => postOp('/api/character/delist', op),
  claim: (op) => postOp('/api/character/claim', op),
  creatorClaim: (op) => postOp('/api/character/creator-claim', op),
}

const HEX64 = /^[0-9a-f]{64}$/
/** A 64-hex id from the address bar, or null. */
export function idParam(name = 'id') {
  const v = String(new URLSearchParams(location.search).get(name) ?? '').toLowerCase()
  return HEX64.test(v) ? v : null
}

/** The chain height now (never the cached health), for op expiries. */
export async function chainHeight() {
  const h = await api.health()
  return BigInt(h.wallet?.height ?? 0)
}
const expiry = async () => (await chainHeight()) + 100n
const nonce = () => crypto.getRandomValues(new Uint8Array(32))

// ---------------------------------------------------------------- closed / gate

/**
 * The collections read, or null after painting the closed state into `host`.
 * A book without Liquid NFTs answers 404 on every route.
 */
export async function openBook(host) {
  try {
    return await nftApi.collections()
  } catch (err) {
    if (err.status === 404) {
      host.replaceChildren(closedState())
      return null
    }
    throw err
  }
}

export function closedState() {
  return el(
    'section',
    { class: 'panel nft-closed' },
    el('h2', { text: 'Liquid NFTs are not open on this book' }),
    el('p', { text: 'This book does not offer Liquid NFTs. Nothing here can be created, minted or bought.' }),
    el('p', {}, el('a', { href: '/', text: 'Back to the home page' })),
  )
}

/** A plain notice when the flag is on but not in force, or switched off with NFTs still on the book. */
export function notOpenNotice(data) {
  if (data.enabled) return null
  return el(
    'p',
    { class: 'status status-warn', role: 'status' },
    'Liquid NFTs are not open for new collections, mints or sales on this book right now. ',
    'What is already here can still be viewed, delisted and claimed.',
  )
}

export function errorState(host, err) {
  host.replaceChildren(
    el('section', { class: 'panel' }, el('h2', { text: 'This page could not load' }), el('p', { class: 'status status-bad', text: err.message })),
  )
}

// ---------------------------------------------------------------- numbers

const BPS = 10000n

/** Where a mint price goes. Mirrors the book: floored, rounding to the platform. */
export function mintSplit(price, platformBps, backingBps) {
  const P = BigInt(price)
  const backing = (P * BigInt(backingBps)) / BPS
  const creator = (P * (BPS - BigInt(platformBps) - BigInt(backingBps))) / BPS
  return { backing, creator, platform: P - backing - creator }
}

/** Where a resale price goes, before the network fee on the seller's payout. */
export function saleSplit(price, platformBps, royaltyBps, collectorBps) {
  const S = BigInt(price)
  const T = BigInt(platformBps) + BigInt(royaltyBps) + BigInt(collectorBps)
  const royalty = (S * BigInt(royaltyBps)) / BPS
  const collector = (S * BigInt(collectorBps)) / BPS
  const fee = (S * T) / BPS
  return { royalty, collector, platform: fee - royalty - collector, fee, seller: S - fee }
}

/** "2.5%" from basis points. */
export const pct = (bps) => `${Number(BigInt(bps)) / 100}%`

/** XMR text to atomic units. Empty is null; anything else must be a plain decimal. */
export function toAtomic(input, what = 'amount') {
  const raw = String(input ?? '').trim()
  if (!raw) return null
  const m = /^(\d*)(?:\.(\d{0,12}))?$/.exec(raw)
  if (!m || (!m[1] && !m[2])) throw new Error(`${what} must be a number with at most 12 decimals`)
  return BigInt(m[1] || '0') * ATOMIC + BigInt((m[2] ?? '').padEnd(12, '0'))
}

/** Percent text ("2.5") to basis points. */
export function toBps(input, what) {
  const raw = String(input ?? '').trim()
  if (!raw) return 0n
  const m = /^(\d{1,3})(?:\.(\d{0,2}))?$/.exec(raw)
  if (!m) throw new Error(`${what} must be a percentage with at most 2 decimals`)
  return BigInt(m[1]) * 100n + BigInt((m[2] ?? '').padEnd(2, '0'))
}

export const short = (h) => (h ? `${h.slice(0, 6)}…${h.slice(-4)}` : '')

// ---------------------------------------------------------------- addresses kept in this browser

const ADDR_KEY = 'xmrpad.nft.address.v1'
export const savedAddress = () => store.get(ADDR_KEY) ?? ''
export const saveAddress = (a) => {
  if (a) store.set(ADDR_KEY, a)
}

/** A labelled Monero address input, prefilled with the last one used here. */
export function addressField(id, label, hint) {
  const input = el('input', { id, autocomplete: 'off', spellcheck: 'false', placeholder: 'your Monero address', value: savedAddress() })
  return {
    input,
    node: el('div', { class: 'nft-field' }, el('label', { for: id, text: label }), input, hint ? el('p', { class: 'nft-hint', text: hint }) : null),
    value() {
      const v = input.value.trim()
      if (!v) {
        input.setAttribute('aria-invalid', 'true')
        input.focus()
        throw new Error('Enter a Monero address first.')
      }
      input.removeAttribute('aria-invalid')
      saveAddress(v)
      return v
    },
  }
}

// ---------------------------------------------------------------- signing

export async function signMint({ collectionId, maxPrice, refundTo }) {
  const notAfterHeight = await expiry()
  return signNftOp((buyerPk) => encodeCharMintBody({ buyerPk, collectionId: unhex(collectionId), nonce: nonce(), maxPrice: BigInt(maxPrice), notAfterHeight, refundTo }))
}

export async function signBuy({ listingId, maxPrice, refundTo }) {
  const notAfterHeight = await expiry()
  return signNftOp((buyerPk) => encodeCharBuyBody({ buyerPk, listingId: unhex(listingId), nonce: nonce(), maxPrice: BigInt(maxPrice), notAfterHeight, refundTo }))
}

export async function signList({ characterId, price, payoutTo, minPayout }) {
  const notAfterHeight = await expiry()
  return signNftOp((ownerPk) => encodeCharListBody({ ownerPk, characterId: unhex(characterId), nonce: nonce(), price: BigInt(price), expiresHeight: 0n, notAfterHeight, payoutTo, minPayout }))
}

export async function signDelist({ listingId }) {
  const notAfterHeight = await expiry()
  return signNftOp((ownerPk) => encodeCharDelistBody({ ownerPk, listingId: unhex(listingId), nonce: nonce(), notAfterHeight }))
}

export async function signClaim({ kind, collectionId, payoutTo, minProceeds = 1n }) {
  const notAfterHeight = await expiry()
  const encode = kind === 'creator' ? encodeCharCreatorClaimBody : encodeCharRewardClaimBody
  return signNftOp((ownerPk) => encode({ ownerPk, collectionId: unhex(collectionId), nonce: nonce(), minProceeds: BigInt(minProceeds), notAfterHeight, payoutTo }))
}

export async function signCollection({ name, art, terms, refundTo }) {
  const notAfterHeight = await expiry()
  const artHash = unhex(await sha256Hex(new TextEncoder().encode(canonicalJson(art.descriptor))))
  return signNftOp((creatorPk) =>
    encodeCharCollectionBody({
      creatorPk,
      nonce: nonce(),
      artHash,
      mintPrice: terms.mintPrice,
      supply: terms.supply,
      royaltyBps: terms.royaltyBps,
      collectorBps: terms.collectorBps,
      backingBps: terms.backingBps,
      notAfterHeight,
      artKind: art.descriptor.kind === 'upload' ? CHAR_ART_KIND.UPLOAD : CHAR_ART_KIND.SHARED,
      name,
      refundTo,
    }),
  )
}

/** JSON with every object's keys sorted: the bytes the book hashes for art. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`
  return JSON.stringify(v)
}

export async function sha256Hex(bytes) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
}

/** Why this browser cannot sign, or null. */
export async function cannotSign() {
  const r = await signingReady()
  return r.ok ? null : `This browser cannot sign orders (${r.reason}).`
}

// ---------------------------------------------------------------- art

const SVG_NS = 'http://www.w3.org/2000/svg'
const ICONS = {
  lock: 'M6 11h12v9H6z M8.5 11V8a3.5 3.5 0 0 1 7 0v3 M12 14.5v2.5',
  frame: 'M4 4h16v16H4z M4 16l5-5 4 4 3-3 4 4 M15 9h.01',
  clock: 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18 M12 7v5l3 2',
}
export function svgIcon(name, cls = 'nft-ico') {
  const svg = document.createElementNS(SVG_NS, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false', class: cls })) {
    svg.setAttribute(k, v)
  }
  const path = document.createElementNS(SVG_NS, 'path')
  path.setAttribute('d', ICONS[name])
  svg.append(path)
  return svg
}

/** The art of a collection as a stage: an approved upload, or why there is none. */
export function artStage(art, { name = '', size = 'md' } = {}) {
  const stage = el('div', { class: `nft-stage nft-stage-${size}` })
  if (art?.kind === 'moneritar') {
    stage.append(artPlaceholder('This collection uses shared character art, which this site does not draw.'))
  } else if (art?.url) {
    stage.append(el('img', { class: 'nft-art nft-art-upload', src: art.url, alt: `${name || 'NFT'} art`, loading: 'lazy', decoding: 'async' }))
  } else if (art?.status === 'rejected') {
    stage.append(artPlaceholder(`Art rejected${art.reason ? `: ${art.reason}` : ''}. Nothing can be minted.`, true))
  } else {
    stage.append(artPlaceholder('Art waiting for approval. A person checks uploaded art before it is shown or minted.'))
  }
  return stage
}

function artPlaceholder(text, bad = false) {
  return el('div', { class: `nft-art-wait${bad ? ' is-bad' : ''}` }, svgIcon(bad ? 'frame' : 'clock'), el('span', { text }))
}

/** The signature plate: a fixed amount of XMR locked to the NFT forever. */
export function backingPlate(atomic, { label = 'Backing', compact = false } = {}) {
  return el(
    'div',
    { class: `nft-plate${compact ? ' nft-plate-compact' : ''}` },
    svgIcon('lock', 'nft-plate-ico'),
    el('span', { class: 'nft-plate-k', text: label }),
    el('b', { class: 'nft-plate-v', text: `${xmr(atomic)} XMR` }),
    el('span', { class: 'nft-plate-chip', text: 'locked forever' }),
  )
}

/** Status words for a collection, most important first. */
export function collectionState(c) {
  if (c.frozen) return { cls: 'xp-badge-bad', text: 'Frozen', why: `Frozen by the operator${c.frozenReason ? `: ${c.frozenReason}` : ''}. Minting, listing and buying are paused; delists and claims still work.` }
  if (c.status === 'awaiting_fee') return { cls: 'xp-badge-wait', text: 'Not open yet', why: 'This collection opens once its create fee confirms.' }
  if (c.status === 'expired') return { cls: 'xp-badge-wait', text: 'Never opened', why: 'The create fee did not arrive in time, so this collection never opened.' }
  if (c.status !== 'active') return { cls: 'xp-badge-wait', text: String(c.status).replace(/_/g, ' '), why: `This collection is ${String(c.status).replace(/_/g, ' ')}.` }
  if (c.art?.status === 'pending') return { cls: 'xp-badge-wait', text: 'Art in review', why: 'Minting opens once a person approves the uploaded art.' }
  if (c.art?.status === 'rejected') return { cls: 'xp-badge-bad', text: 'Art rejected', why: `The art was rejected${c.art.reason ? `: ${c.art.reason}` : ''}. Nothing can be minted.` }
  if (Number(c.remaining) <= 0) return { cls: 'xp-badge-pool', text: 'Sold out', why: 'Every NFT in this collection has been minted. Buy one from a holder below.' }
  return { cls: 'xp-badge-curve', text: 'Minting', why: null }
}

// ---------------------------------------------------------------- fee meter

/** Platform + royalty + collector rewards against the ceiling, as one bar. */
export function feeMeter({ platformBps, royaltyBps, collectorBps, ceilingBps }) {
  const cap = Number(BigInt(ceilingBps))
  const seg = (bps, cls, label) =>
    el('i', { class: `nft-meter-seg ${cls}`, style: `width:${(Number(BigInt(bps)) / cap) * 100}%`, title: `${label} ${pct(bps)}` })
  const total = BigInt(platformBps) + BigInt(royaltyBps) + BigInt(collectorBps)
  return el(
    'div',
    { class: 'nft-meter' },
    el(
      'div',
      { class: 'nft-meter-bar', role: 'img', 'aria-label': `Resale fee ${pct(total)} of a ${pct(ceilingBps)} ceiling: platform ${pct(platformBps)}, creator royalty ${pct(royaltyBps)}, collector rewards ${pct(collectorBps)}` },
      seg(platformBps, 'is-platform', 'Platform'),
      seg(royaltyBps, 'is-royalty', 'Creator royalty'),
      seg(collectorBps, 'is-collector', 'Collector rewards'),
    ),
    el(
      'div',
      { class: 'nft-meter-legend' },
      el('span', {}, el('i', { class: 'nft-dot is-platform' }), `Platform ${pct(platformBps)}`),
      el('span', {}, el('i', { class: 'nft-dot is-royalty' }), `Creator royalty ${pct(royaltyBps)}`),
      el('span', {}, el('i', { class: 'nft-dot is-collector' }), `Collector rewards ${pct(collectorBps)}`),
      el('span', { class: 'nft-meter-total' }, `${pct(total)} of the ${pct(ceilingBps)} ceiling`),
    ),
  )
}

export function kv(rows) {
  const dl = el('dl', { class: 'kv nft-kv' })
  for (const [k, v] of rows) {
    if (v === null || v === undefined) continue
    dl.append(el('dt', { text: k }), v instanceof Node ? el('dd', {}, v) : el('dd', { text: String(v) }))
  }
  return dl
}

// ---------------------------------------------------------------- orders kept in this browser

const ORDERS_KEY = 'xmrpad.nft.orders.v1'
export function loadOrders() {
  try {
    const list = JSON.parse(store.get(ORDERS_KEY) ?? '[]')
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}
function rememberOrder(entry) {
  const list = loadOrders().filter((o) => o.orderId !== entry.orderId)
  list.push(entry)
  store.set(ORDERS_KEY, JSON.stringify(list.slice(-40)))
}

const ORDER_WORDS = {
  awaiting_payment: 'Waiting for payment',
  filled: 'Done',
  refunding: 'Sending your XMR back',
  refunded: 'Refunded',
  refund_blocked: 'Refund owed',
  expired: 'Expired, nothing paid',
}
export const orderWord = (s) => ORDER_WORDS[s] ?? String(s).replace(/_/g, ' ')

// ---------------------------------------------------------------- the deposit flow

/**
 * Show a placed mint or buy order: the exact amount, the address, a QR code,
 * then follow it to filled (with its receipt) or to a refund (with the reason).
 * `placed` is the book's answer to the order op. Resolves nothing; calls
 * `onFilled(order)` once.
 */
export function paymentPanel(host, placed, { title, onFilled } = {}) {
  rememberOrder({
    orderId: placed.orderId,
    kind: placed.kind,
    collectionId: placed.collectionId,
    listingId: placed.listingId ?? null,
    payTo: placed.payTo,
    uri: placed.uri,
    priceAtomic: String(placed.priceAtomic),
    confirmationsRequired: placed.confirmationsRequired,
    expiresHeight: placed.expiresHeight,
    note: placed.note,
    createdAt: Date.now(),
  })
  const amount = BigInt(placed.priceAtomic)
  const need = Number(placed.confirmationsRequired ?? 0)
  const qr = el('div', { class: 'nft-qr' })
  try {
    drawQr(qr, placed.uri || `monero:${placed.payTo}?tx_amount=${xmr(amount, { digits: 12 })}`)
  } catch {
    qr.hidden = true
  }
  const copyAmount = el('button', { type: 'button', class: 'small', text: 'copy amount' })
  copyAmount.addEventListener('click', (e) => copy(xmr(amount, { digits: 12 }), e.currentTarget))
  const copyAddr = el('button', { type: 'button', class: 'small', text: 'copy address' })
  copyAddr.addEventListener('click', (e) => copy(placed.payTo, e.currentTarget))
  const steps = el(
    'ol',
    { class: 'nft-steps', 'aria-label': 'Order progress' },
    el('li', { 'data-step': 'pay', class: 'is-now', text: 'Send the payment' }),
    el('li', { 'data-step': 'confirm', text: `${need} confirmations` }),
    el('li', { 'data-step': 'done', text: placed.kind === 'buy' ? 'NFT is yours' : 'NFT minted' }),
  )
  const status = el('p', { class: 'status status-info', role: 'status', text: `Waiting for your payment. It counts once it has ${need} confirmations, about ${need * 2} minutes.` })
  const result = el('div', { class: 'nft-result' })
  const simBox = el('div', { class: 'nft-sim', hidden: true })
  const panel = el(
    'section',
    { class: 'panel nft-pay', 'aria-labelledby': `pay-${placed.orderId}` },
    el('h2', { id: `pay-${placed.orderId}`, text: title ?? 'Send the payment' }),
    el(
      'div',
      { class: 'nft-pay-grid' },
      el(
        'div',
        { class: 'nft-pay-main' },
        el('p', { class: 'nft-pay-k', text: 'Send exactly' }),
        el('p', { class: 'nft-pay-amount' }, el('b', { text: xmr(amount, { digits: 12 }) }), ' XMR ', copyAmount),
        el('p', { class: 'nft-pay-k', text: 'To this address' }),
        el('div', { class: 'addr' }, el('code', { text: placed.payTo }), copyAddr),
        el('p', { class: 'buttons' }, el('a', { class: 'xp-btn xp-btn-soft', href: placed.uri || `monero:${placed.payTo}`, text: 'Open in a Monero wallet' })),
      ),
      qr,
    ),
    steps,
    status,
    simBox,
    el('p', { class: 'nft-hint nft-pay-note', text: placed.note ?? '' }),
    kv([
      ['Order', el('code', { text: placed.orderId })],
      ['Order expires at height', `${placed.expiresHeight}${placed.currentHeight ? ` (now ${placed.currentHeight})` : ''}`],
    ]),
    result,
  )
  host.replaceChildren(panel)
  panel.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })

  health()
    .then((info) => {
      if (!info.simulated) return
      // Practice mode only: the simulator pays the order's own address.
      const btn = el('button', { type: 'button', text: `Simulate paying ${xmr(amount)} XMR` })
      btn.addEventListener('click', async () => {
        btn.disabled = true
        try {
          const order = await nftApi.order(placed.orderId)
          await api.simPay(order.addressIndex, amount)
          setStatus(status, 'info', 'Simulated payment sent and confirmed. Waiting for the book to settle it…')
        } catch (err) {
          setStatus(status, 'bad', err.message)
        } finally {
          btn.disabled = false
        }
      })
      simBox.replaceChildren(el('p', { class: 'nft-hint', text: 'Practice mode: no real XMR moves.' }), btn)
      simBox.hidden = false
    })
    .catch(() => {})

  const mark = (step) => {
    const order = ['pay', 'confirm', 'done']
    for (const li of steps.children) {
      const i = order.indexOf(li.dataset.step)
      li.className = i < order.indexOf(step) ? 'is-done' : i === order.indexOf(step) ? 'is-now' : ''
    }
  }
  let finished = false
  const poll = setInterval(async () => {
    if (finished) return
    let order
    try {
      order = await nftApi.order(placed.orderId)
    } catch (err) {
      setStatus(status, 'bad', err.message)
      return
    }
    if (order.status === 'awaiting_payment') return
    if (order.status === 'filled') {
      finished = true
      clearInterval(poll)
      panel.classList.add('is-final')
      mark('done')
      steps.lastElementChild.className = 'is-done'
      simBox.hidden = true
      const change = BigInt(order.changeAtomic ?? 0)
      setStatus(status, 'good', `Done. ${placed.kind === 'buy' ? 'You bought this NFT.' : 'Your NFT is minted.'}${change > 0n ? ` ${xmr(change)} XMR above the price comes back to your refund address.` : ''}`)
      const link = order.characterId ? el('a', { class: 'xp-btn xp-btn-primary', href: `/nft.html?id=${order.characterId}`, text: 'Open your NFT' }) : null
      result.replaceChildren(link ? el('p', { class: 'buttons' }, link) : '')
      try {
        const pk = await nftPublicKey()
        const receipts = await nftApi.receipts(pk)
        const want = placed.kind === 'buy' ? 'character-sale' : 'character-mint'
        const r = receipts.filter((x) => x.kind === want && (!order.characterId || x.characterId === order.characterId)).at(-1)
        if (r) result.append(receiptBlock(r))
      } catch {
        /* the receipt is also on the NFT page */
      }
      onFilled?.(order)
      return
    }
    if (order.status === 'refunding') {
      mark('confirm')
      setStatus(status, 'warn', `Nothing was bought, and your XMR is on its way back to your refund address, less only the network fee.${order.reason ? ` Why: ${order.reason}.` : ''}`)
      return
    }
    finished = true
    clearInterval(poll)
    simBox.hidden = true
    panel.classList.add('is-final')
    const words = {
      refunded: `Nothing was bought. Your XMR was sent back to your refund address, less only the network fee.${order.reason ? ` Why: ${order.reason}.` : ''}`,
      refund_blocked: `Nothing was bought. The amount was too small to send back on chain, so the book lists it as owed to you.${order.reason ? ` Why: ${order.reason}.` : ''}`,
      expired: 'No payment arrived before this order expired. Nothing was taken. Start a new order to try again; do not pay this address now.',
    }
    setStatus(status, order.status === 'expired' ? 'warn' : 'warn', words[order.status] ?? `Order ${orderWord(order.status)}${order.reason ? `: ${order.reason}` : ''}`)
  }, 3000)
  return { stop: () => clearInterval(poll) }
}

/**
 * The buy flow for one listing: what the price pays for, a refund address,
 * then a signed BUY whose price limit is the listed price, then the deposit.
 */
export function buyForm(form, { listing, serial, fees, backingAtomic, enabled, frozen, onFilled }) {
  if (!enabled || frozen) {
    form.append(el('p', { class: 'status status-warn', text: frozen ? 'Buying is paused while the collection is frozen.' : 'Buying is not open on this book right now.' }))
    return
  }
  const s = saleSplit(listing.priceAtomic, fees.resale.platformBps, fees.resale.creatorRoyaltyBps, fees.resale.collectorRewardsBps)
  const addr = addressField(`buy-refund-${listing.listingId.slice(0, 8)}`, 'Refund address', 'If the listing changes or sells first, your whole payment comes back here, less only the network fee.')
  const btn = el('button', { type: 'button', class: 'primary nft-cta', text: `Buy #${serial} for ${xmr(listing.priceAtomic)} XMR` })
  const status = el('p', { class: 'status', role: 'status', hidden: true })
  btn.addEventListener('click', async () => {
    let refundTo
    try {
      refundTo = addr.value()
    } catch (err) {
      setStatus(status, 'bad', err.message)
      return
    }
    const why = await cannotSign()
    if (why) {
      setStatus(status, 'bad', why)
      return
    }
    btn.disabled = true
    setStatus(status, 'info', 'Signing your order…')
    try {
      const op = await signBuy({ listingId: listing.listingId, maxPrice: listing.priceAtomic, refundTo })
      const placed = await nftApi.buy(op)
      paymentPanel(form, placed, { title: `Pay for #${serial}`, onFilled })
    } catch (err) {
      setStatus(status, 'bad', err.message)
      btn.disabled = false
    }
  })
  form.append(
    kv([
      ['Price, and your price limit', `${xmr(listing.priceAtomic)} XMR`],
      ['Backing that comes with it', `${xmr(backingAtomic)} XMR, locked forever`],
      ['Of the price: creator royalty', `${xmr(s.royalty)} XMR`],
      ['Collector rewards', `${xmr(s.collector)} XMR`],
      ['Platform', `${xmr(s.platform)} XMR`],
    ]),
    addr.node,
    el('p', { class: 'buttons' }, btn),
    status,
  )
}

// ---------------------------------------------------------------- receipts

const RECEIPT_NAMES = {
  'character-mint': 'Mint receipt',
  'character-sale': 'Sale receipt',
  'character-list': 'Listing receipt',
  'character-delist': 'Delisting receipt',
  'character-collector-claim': 'Collector rewards claim receipt',
  'character-creator-claim': 'Creator balance claim receipt',
}
const RECEIPT_FIELDS = [
  ['role', 'Side'],
  ['priceAtomic', 'Price'],
  ['backingAtomic', 'Backing locked'],
  ['creatorAtomic', 'To the creator'],
  ['royaltyAtomic', 'Creator royalty'],
  ['collectorAtomic', 'Collector rewards'],
  ['platformAtomic', 'Platform'],
  ['sellerAtomic', 'To the seller'],
  ['amountAtomic', 'Amount'],
  ['height', 'Height'],
  ['termsHash', 'Terms hash'],
]

/** A signed receipt: the money lines, the raw JSON to keep, and how to check it. */
export function receiptBlock(r) {
  const rows = RECEIPT_FIELDS.filter(([k]) => r[k] !== undefined && r[k] !== '').map(([k, label]) => [
    label,
    /Atomic$/.test(k) ? `${xmr(r[k])} XMR` : k === 'termsHash' ? el('code', { text: r[k] }) : String(r[k]),
  ])
  const save = el('button', { type: 'button', class: 'small', text: 'Download receipt' })
  save.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' })
    const a = el('a', { href: URL.createObjectURL(blob), download: `${r.kind}-${String(r.characterId ?? r.claimId ?? r.listingId ?? 'receipt').slice(0, 12)}.json` })
    document.body.append(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  })
  return el(
    'details',
    { class: 'nft-receipt' },
    el('summary', {}, el('span', { text: RECEIPT_NAMES[r.kind] ?? r.kind }), el('small', { text: 'signed by the operator' })),
    kv(rows),
    el('p', { class: 'buttons' }, save),
    el('p', { class: 'nft-hint' }, 'Check it yourself: save ', el('a', { href: '/verify.mjs', text: 'verify.mjs' }), ' and run ', el('code', { text: 'node verify.mjs receipt <file>' }), '.'),
  )
}

// ---------------------------------------------------------------- claims

/**
 * A claim box: what can be claimed, the floor (the live exit fee) and, when
 * below it, why the button is off.
 */
export function claimBox({ kind, collectionId, claimableAtomic, floorAtomic, onDone }) {
  const amount = BigInt(claimableAtomic ?? 0)
  const floor = BigInt(floorAtomic ?? 0)
  const id = `${kind}-pay-${collectionId.slice(0, 8)}`
  const addr = addressField(id, 'Pay it to this Monero address')
  const btn = el('button', { type: 'button', class: 'primary', text: `Claim ${xmr(amount)} XMR` })
  const status = el('p', { class: 'status', role: 'status', hidden: true })
  let why = null
  if (amount <= 0n) why = kind === 'creator' ? 'Nothing to claim yet. Mints and resales add to it.' : 'Nothing to claim yet. Each resale of another NFT in this collection adds to it.'
  else if (amount < floor) why = `Claimable once it reaches ${xmr(floor)} XMR, the network fee to send it. Below that a payout would cost more than it pays.`
  btn.disabled = Boolean(why)
  btn.addEventListener('click', async () => {
    let payoutTo
    try {
      payoutTo = addr.value()
    } catch (err) {
      setStatus(status, 'bad', err.message)
      return
    }
    btn.disabled = true
    setStatus(status, 'info', 'Signing and sending your claim…')
    try {
      const q = await api.withdrawalQuote(amount, true)
      if (!q.payable) throw new Error('This claim does not cover the withdrawal and network fees yet.')
      if (!confirm(`Claim to ${payoutTo}?\nGross: ${xmr(q.amountAtomic)} XMR\nWithdrawal fee: ${xmr(q.withdrawalFeeAtomic)} XMR\nNetwork charge: ${xmr(q.networkFeeAtomic)} XMR\nYou receive at least: ${xmr(q.payoutAtomic)} XMR`)) { btn.disabled = false; status.hidden = true; return }
      const op = await signClaim({ kind, collectionId, payoutTo, minProceeds: q.payoutAtomic })
      const r = await (kind === 'creator' ? nftApi.creatorClaim(op) : nftApi.claim(op))
      setStatus(status, 'good', r.status === 'paid' ? `Paid ${xmr(r.amountAtomic)} XMR${r.txid ? `, transaction ${r.txid}` : ''}.` : `${xmr(r.amountAtomic)} XMR is queued for payout. ${r.note ?? ''}`)
      if (r.receipt) status.after(receiptBlock(r.receipt))
      btn.hidden = true
      onDone?.(r)
    } catch (err) {
      setStatus(status, 'bad', err.message)
      btn.disabled = false
    }
  })
  return el(
    'div',
    { class: 'nft-claim' },
    el('p', { class: 'nft-claim-amount' }, el('b', { text: `${xmr(amount)} XMR` }), el('span', { text: kind === 'creator' ? ' creator balance' : ' collector rewards' })),
    why ? el('p', { class: 'nft-hint', text: why }) : addr.node,
    why ? null : el('p', { class: 'buttons' }, btn),
    status,
  )
}

/** The live exit fee: the floor under every claim. */
export async function claimFloor() {
  const h = await api.health()
  return BigInt(h.exitFee?.atomic ?? h.fees?.exitAtomic ?? 0)
}
