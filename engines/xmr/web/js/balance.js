// The in-app XMR balance as the default way to trade (docs/balances.md):
// deposit XMR once, then buy and sell
// instantly. Pay-per-order stays available as "max privacy mode", per wallet.
//
// Everything here signs in this page with keys derived from the recovery key
// (web/js/wallets.js, wallet 0 = this browser's seed, so a note bought from
// the balance is an ordinary note of this device and sells like any other).
// A book with balances off answers 404 on /api/balance*: then nothing here
// shows and every page keeps its pay-per-order flow unchanged.

import { ApiError, ATOMIC, api, autoBindReferral, copy, el, hex, loadNotes, loadPositions, maxPriceFromQuote, minOutFromQuote, rememberNote, saveNotes, seedHex, setStatus, slippageFor, slippageLabel, store, tokens, unhex, walletId, xmr } from './core.js'
import { buildBalanceBuy, buildBalanceDeposit, buildBalanceLaunch, buildBalanceSell, buildBalanceWithdraw, buildTerminalOrder, buildTerminalCancel, roleKey } from './wallets.js'
import { drawQr } from './qr.js'

const BLOCK_MINUTES = 2
const PREFS = 'xmrpad.balance.v1'
const listeners = new Set()

// ---------------------------------------------------------------- prefs (per wallet)

function prefs() {
  try {
    return JSON.parse(store.get(`${PREFS}.${walletId()}`) ?? '{}') ?? {}
  } catch {
    return {}
  }
}
function setPrefs(patch) {
  store.set(`${PREFS}.${walletId()}`, JSON.stringify({ ...prefs(), ...patch }))
}

/** Max privacy mode: pay per order, nothing kept on the platform. Off by default; remembered per wallet. */
export const privacyMode = () => prefs().privacy === true
export function setPrivacyMode(on) {
  setPrefs({ privacy: Boolean(on) })
  emit()
}

// ---------------------------------------------------------------- transport

async function get(path) {
  let res
  try {
    res = await fetch(path)
  } catch (err) {
    throw new ApiError(`the book is unreachable (${err.message})`)
  }
  const body = await res.json().catch(() => null)
  if (!res.ok || !body || body.success === false) {
    const e = new ApiError(body?.error ?? `${path} failed with HTTP ${res.status}`)
    e.status = res.status
    throw e
  }
  return body.data
}

async function post(path, op, headers = {}, retried = false) {
  let res
  try {
    res = await fetch(path, { method: 'POST', headers: { 'content-type': 'text/plain', ...headers }, body: hex(op) })
  } catch (err) {
    throw new ApiError(`the book is unreachable (${err.message})`)
  }
  const body = await res.json().catch(() => null)
  if (!res.ok || !body || body.success === false) {
    const message = body?.error ?? `${path} failed with HTTP ${res.status}`
    // Account protections: ask for the second factor and send again, as core.js does.
    if (res.status === 403 && !retried && /second factor|account is frozen|allowlist|daily withdrawal limit/.test(message)) {
      const sf = await import('./second-factor.js')
      return sf.retryOp(message, (proof) => post(path, op, { ...headers, [sf.HEADER]: proof }, true), ApiError)
    }
    const e = new ApiError(message)
    e.status = res.status
    throw e
  }
  return body.data
}

/** The chain height now (not the cached health), for an op's expiry. */
async function expiry(blocks = 600) {
  const h = await get('/api/health')
  return BigInt(Number(h.wallet?.height ?? 0) + blocks)
}

// ---------------------------------------------------------------- keys

const root = () => unhex(seedHex())
let keyCache = null
export async function balanceKey() {
  const seed = seedHex()
  if (keyCache?.seed !== seed) keyCache = { seed, key: await roleKey(root(), 'balance') }
  return keyCache.key
}

/** The next free note index, shared with notes and positions (core.js nextIndex). */
const nextIndex = () => [...loadNotes(), ...loadPositions()].reduce((m, n) => Math.max(m, n.index ?? 0), 0) + 1

/** While protections are on in this browser: the balance key goes under the account, and a new note key is linked from birth. */
async function protectedHeaders(noteIndex) {
  const link = await import('./account-link.js')
  if (!(await link.protectionsOn())) return {}
  const bal = await balanceKey()
  if (prefs().balanceLinked !== bal.publicKeyHex) {
    const statement = await link.birthLinkFor(bal)
    const r = await fetch('/api/security/link', { method: 'POST', headers: { 'content-type': 'application/json' }, body: statement })
    if (!r.ok) throw new ApiError(`could not put this balance under your account: ${(await r.json().catch(() => null))?.error ?? r.status}`)
    setPrefs({ balanceLinked: bal.publicKeyHex })
  }
  if (noteIndex == null) return {}
  const note = await roleKey(root(), 'note', noteIndex)
  const statement = await link.birthLinkFor(note)
  return statement ? { [link.LINK_HEADER]: statement } : {}
}

// ---------------------------------------------------------------- state

let policyPromise = null
/** The book's balance policy, or null when balances are off on this book. */
export function balancePolicy() {
  policyPromise ??= get('/api/balance/policy').catch((err) => {
    if (err.status === 404) return null
    policyPromise = null
    throw err
  })
  return policyPromise
}

let last = null
/** This wallet's balance, read live. */
export async function readBalance() {
  const k = await balanceKey()
  last = await get(`/api/balance?pk=${k.publicKeyHex}`)
  return last
}
export const lastBalance = () => last

function emit() {
  for (const fn of listeners) {
    try {
      fn(last)
    } catch {
      /* a listener's problem stays its own */
    }
  }
}
export function onBalance(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

let pollTimer = null
/** Keep the balance fresh while the page is open: every 15 s, or now. */
export async function refresh() {
  try {
    await readBalance()
  } finally {
    emit()
  }
  clearTimeout(pollTimer)
  pollTimer = setTimeout(() => refresh().catch(() => {}), 15_000)
  return last
}

/** Balances on, privacy mode off: the balance is the way to trade. */
export async function balanceIsDefault() {
  return Boolean(await balancePolicy().catch(() => null)) && !privacyMode()
}

/**
 * Whether a market can be bought from a balance, and in plain words why not.
 * Sealed-bid windows clear every bid at one price at the close, and an
 * undecided escrow refunds through its orders: both are paid per order.
 */
export function instantReason(market) {
  if (!market) return ''
  if (market.fillMode === 'sealed') {
    return 'This launch takes sealed bids: every bid in the round clears at one price when it ends. That only works with a separate payment per bid, so here you pay per order. Your balance is not used and stays where it is.'
  }
  if (market.settlementMode === 'escrow' && market.outcome === '') {
    return 'This launch refunds everyone if it misses its goal, and refunds go back the way each payment came in. So here you pay per order. Your balance is not used and stays where it is.'
  }
  return ''
}

/** Blocks until every deposit that is not final yet is final (0 when none). */
export function blocksUntilFinal(view = last, only = null) {
  if (!view) return 0
  const need = Number(view.confirmations?.withdraw ?? 15)
  let worst = 0
  for (const d of view.deposits ?? []) {
    for (const c of d.credits ?? []) {
      if (c.final || c.voided) continue
      if (only && !only.includes(c.txid)) continue
      const have = Number(c.confirmations ?? 0)
      worst = Math.max(worst, Math.max(1, need - have))
    }
  }
  return worst
}

const unfinalTxids = (view) => (view?.deposits ?? []).flatMap((d) => (d.credits ?? []).filter((c) => !c.final && !c.voided).map((c) => c.txid))

/** "about 12 min" style, from blocks. */
export const minutesFor = (blocks) => `about ${Math.max(1, Math.round(blocks * BLOCK_MINUTES))} min`

/** Plain words for the book's refusals. */
export function plain(err) {
  const m = String(err?.message ?? err)
  if (/the balance holds \d+ atomic/.test(m)) return 'Your balance does not cover that. Add XMR to your balance, or pick a smaller amount.'
  if (/price moved to/.test(m)) return 'The price moved past your price protection while you were buying, so nothing was spent. Check the new price and try again.'
  if (/can leave this balance now/.test(m)) return 'Part of your balance is still settling on the Monero network. It can be withdrawn once it is final, in a few minutes.'
  if (/does not cover the network fee/.test(m)) return 'That amount is smaller than the Monero network fee, so nothing would arrive. Withdraw a bit more.'
  if (/sealed bids/.test(m)) return instantReason({ fillMode: 'sealed' })
  if (/still in escrow/.test(m)) return instantReason({ settlementMode: 'escrow', outcome: '' })
  if (/refund address rejected/.test(m)) return 'That does not look like a Monero address for this network. Paste your own Monero address.'
  if (/payout address rejected/.test(m)) return 'That does not look like a Monero address for this network. Paste the address you want the XMR sent to.'
  if (/new money is paused|halted|liabilities cap/i.test(m)) return `Deposits are paused on this book right now: ${m}`
  return m
}

// ---------------------------------------------------------------- actions

/** One deposit address per wallet, reused for every top-up. */
export async function depositAddress({ refundTo = null } = {}) {
  const view = last ?? (await readBalance())
  const known = view.deposits?.[view.deposits.length - 1]
  if (known) return known.payTo
  const to = String(refundTo ?? prefs().refundTo ?? '').trim()
  await autoBindReferral(await balanceKey())
  const op = await buildBalanceDeposit({ root: root(), refundTo: to, notAfterHeight: await expiry() })
  const r = await post('/api/balance/deposit', op)
  if (to) setPrefs({ refundTo: to })
  await refresh()
  return r.payTo
}

/** An instant buy from the balance, priced from `quote` plus this wallet's instant-trade protection. */
export async function instantBuy({ assetId, spendAtomic, quote, maxPricePerUnit = null, venue = 'pad' }) {
  if (!quote && !maxPricePerUnit) throw new ApiError('Type an amount first, so the price protection knows the price to protect.')
  const limit = maxPricePerUnit ?? maxPriceFromQuote(quote, slippageFor('instant'))
  const before = last ?? (await readBalance())
  const noteIndex = nextIndex()
  const headers = await protectedHeaders(noteIndex)
  await autoBindReferral(await balanceKey())
  await autoBindReferral(await roleKey(root(), 'note', noteIndex))
  const built = await buildBalanceBuy({ root: root(), noteIndex, assetId, spendAtomic: BigInt(spendAtomic), maxPricePerUnit: BigInt(limit), notAfterHeight: await expiry(), venue })
  // Remembered before sending, as core.js does for an order: the key is
  // derived from the index, so a lost reply never loses the note.
  rememberNote({ index: noteIndex, assetId, rho: built.rho, ownerPk: built.ownerPk, units: null, createdAt: Date.now(), fromBalance: true, waitsFor: unfinalTxids(before) })
  const r = await post('/api/balance/buy', built.op, headers)
  const notes = loadNotes()
  const entry = notes.find((n) => n.rho === built.rho)
  if (entry) {
    entry.units = String(r.unitsOut)
    if (r.sellableNow) entry.waitsFor = []
    saveNotes(notes)
  }
  await refresh()
  return r
}

/** Identifier of the note the unsold rest of a partial sell comes back as (server: sellChangeRho). */
export async function sellChangeRho(rhoHex) {
  const tag = new TextEncoder().encode('XPAD-SELL-CHANGE-V1')
  const rho = unhex(rhoHex)
  const buf = new Uint8Array(tag.length + rho.length)
  buf.set(tag)
  buf.set(rho, tag.length)
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)))
}

/**
 * Sell a note, or `units` of it, into the balance. `units` defaults to the
 * whole note; less than the note sells part of it and the rest comes back as
 * a change note under the same key, recorded here so it stays visible and
 * sellable. Throws an error with `.blocks` when it is not sellable yet.
 */
export async function sellToBalance({ note, units, assetId, quote, venue = 'pad' }) {
  const noteUnits = BigInt(note.units ?? units)
  const selling = BigInt(units ?? note.units)
  if (selling <= 0n || selling > noteUnits) throw new Error(`Sell between 1 and ${noteUnits} units of this note.`)
  // Internal credits pay trading fees only. An on-chain quote's payout also
  // subtracts withdrawal/network charges and would weaken this signed floor.
  const floor = minOutFromQuote(BigInt(quote.netAtomic ?? quote.payoutAtomic), slippageFor('instant'))
  await protectedHeaders(null)
  const op = await buildBalanceSell({ root: root(), noteIndex: note.index, note: { ...note, assetId, units: String(selling) }, minProceeds: floor > 0n ? floor : 1n, notAfterHeight: await expiry(), venue })
  try {
    const r = await post('/api/balance/sell', op)
    // Kept on this device only, so the chart can mark your own sells.
    const notes = loadNotes()
    const entry = notes.find((n) => n.rho === note.rho && n.assetId === assetId)
    const soldAt = Date.now()
    if (entry) {
      entry.soldAt = soldAt
      entry.soldUnits = String(selling)
      if (r?.creditedAtomic !== undefined) entry.soldAtomic = String(r.creditedAtomic)
    }
    if (selling < noteUnits) {
      const changeRho = await sellChangeRho(note.rho)
      if (!notes.some((n) => n.rho === changeRho && n.assetId === assetId)) {
        notes.push({
          index: note.index,
          assetId,
          rho: changeRho,
          ownerPk: note.ownerPk ?? entry?.ownerPk,
          units: String(noteUnits - selling),
          createdAt: soldAt,
          fromBalance: Boolean(note.fromBalance ?? entry?.fromBalance),
          waitsFor: note.waitsFor ?? entry?.waitsFor ?? [],
          changeOf: note.rho,
        })
      }
    }
    if (entry || selling < noteUnits) saveNotes(notes)
    await refresh()
    return r
  } catch (err) {
    const m = /about (\d+) more block/.exec(String(err.message))
    if (m) err.blocks = Number(m[1])
    throw err
  }
}

export async function withdraw({ amountAtomic, payoutTo, minPayout = null }) {
  const q = minPayout === null ? await get(`/api/withdrawal/quote?atomic=${BigInt(amountAtomic)}`) : null
  if (q && !q.payable) throw new Error('That amount does not cover the withdrawal and network fees.')
  const op = await buildBalanceWithdraw({ root: root(), amountAtomic: BigInt(amountAtomic), minPayout: BigInt(minPayout ?? q.payoutAtomic), payoutTo: String(payoutTo).trim(), notAfterHeight: await expiry() })
  await protectedHeaders(null)
  const r = await post('/api/balance/withdraw', op)
  await refresh()
  return r
}

/** Register a revocable, server-executed terminal buy; funds are not reserved. */
export async function placeRestingBuy({ assetId, spendAtomic, limitPriceAtomic, notAfterHeight }) {
  const before = last ?? await readBalance(), noteIndex = nextIndex()
  const headers = await protectedHeaders(noteIndex)
  await autoBindReferral(await balanceKey())
  await autoBindReferral(await roleKey(root(),'note',noteIndex))
  const built = await buildBalanceBuy({root:root(),noteIndex,assetId,spendAtomic:BigInt(spendAtomic),maxPricePerUnit:BigInt(limitPriceAtomic),notAfterHeight,venue:'terminal'})
  const authorization = await buildTerminalOrder({root:root(),executionOp:built.op,triggerKind:1,triggerPriceAtomic:BigInt(limitPriceAtomic),notAfterHeight})
  // Persist before HTTP. A lost reply or closed tab must not lose a future note
  // or make its derivation index reusable after cancellation/expiry.
  rememberNote({index:noteIndex,assetId,rho:built.rho,ownerPk:built.ownerPk,units:null,createdAt:Date.now(),fromBalance:true,waitsFor:unfinalTxids(before),restingOrderId:authorization.orderId})
  return api.terminalPlace({op:hex(authorization.op),executionOp:hex(built.op)},headers)
}

export async function placeRestingSell({ note, units, assetId, triggerKind, triggerPriceAtomic, minProceedsAtomic, notAfterHeight }) {
  const headers = await protectedHeaders(note.index)
  const execution = await buildBalanceSell({root:root(),noteIndex:note.index,note:{...note,assetId,units:String(units)},minProceeds:BigInt(minProceedsAtomic),notAfterHeight,venue:'terminal',resting:true})
  const authorization = await buildTerminalOrder({root:root(),role:'note',noteIndex:note.index,executionOp:execution,triggerKind,triggerPriceAtomic:BigInt(triggerPriceAtomic),notAfterHeight})
  return api.terminalPlace({op:hex(authorization.op),executionOp:hex(execution)},headers)
}

export async function restingOwners() {
  const owners = new Map()
  const balance = await balanceKey()
  owners.set(balance.publicKeyHex,{ownerPk:balance.publicKeyHex,role:'balance',noteIndex:0})
  for (const n of loadNotes()) if (n.ownerPk && Number.isSafeInteger(n.index) && n.index >= 0) owners.set(n.ownerPk,{ownerPk:n.ownerPk,role:'note',noteIndex:n.index})
  return [...owners.values()]
}

export async function cancelRestingOrder(orderId, ownerPk) {
  const who = (await restingOwners()).find(k => k.ownerPk === ownerPk)
  if (!who) throw new Error('This device cannot derive the order key. Restore its recovery key before cancelling.')
  const key = await roleKey(root(),who.role,who.noteIndex)
  if (key.publicKeyHex !== ownerPk) throw new Error('This recovery key derives a different order owner.')
  return api.terminalCancel(await buildTerminalCancel({root:root(),role:who.role,noteIndex:who.noteIndex,orderId,notAfterHeight:await expiry(100)}))
}

/** Pay a waiting project's create fee (and seed) from the balance, with an optional first buy. */
export async function launchFromBalance({ assetId, payAtomic, spendAtomic = 0n, quote = null }) {
  const spend = BigInt(spendAtomic)
  const before = last ?? (await readBalance())
  const noteIndex = spend > 0n ? nextIndex() : 0
  const headers = spend > 0n ? await protectedHeaders(noteIndex) : await protectedHeaders(null)
  const limit = spend > 0n ? (quote ? maxPriceFromQuote(quote, slippageFor('instant')) : 10n ** 15n) : 0n
  await autoBindReferral(await balanceKey())
  if (spend > 0n) await autoBindReferral(await roleKey(root(), 'note', noteIndex))
  const built = await buildBalanceLaunch({ root: root(), assetId, payAtomic: BigInt(payAtomic), noteIndex: spend > 0n ? noteIndex : 0, spendAtomic: spend, maxPricePerUnit: limit, notAfterHeight: await expiry() })
  if (spend > 0n) rememberNote({ index: noteIndex, assetId, rho: built.rho, ownerPk: built.ownerPk, units: null, createdAt: Date.now(), fromBalance: true, waitsFor: unfinalTxids(before) })
  const r = await post('/api/balance/launch', built.op, headers)
  if (r.firstBuy) {
    const notes = loadNotes()
    const entry = notes.find((n) => n.rho === built.rho)
    if (entry) {
      entry.units = String(r.firstBuy.unitsOut)
      if (r.firstBuy.sellableNow) entry.waitsFor = []
      saveNotes(notes)
    }
  }
  await refresh()
  return r
}

/** Blocks until a note bought from the balance can be sold (0 = now, or not a balance note). */
export function noteWaitBlocks(note, view = last) {
  if (!note?.fromBalance || !note.waitsFor?.length) return 0
  return blocksUntilFinal(view, note.waitsFor)
}

// ---------------------------------------------------------------- UI pieces

/**
 * A live "ready in ~N min" countdown in `node` from `blocks`, re-read from
 * the balance every 30 s; `done()` when it reaches 0. Returns a stop function.
 */
export function countdown(node, blocks, { note = null, done = () => {}, prefix = 'Ready to sell' } = {}) {
  let end = Date.now() + blocks * BLOCK_MINUTES * 60_000
  let stopped = false
  const paint = () => {
    const left = Math.max(0, end - Date.now())
    const min = Math.floor(left / 60_000)
    const sec = Math.floor((left % 60_000) / 1000)
    node.textContent = left > 0 ? `${prefix} in ~${min}:${String(sec).padStart(2, '0')}. It waits until your deposit is final on Monero, which protects everyone from a reversed payment.` : `${prefix}: checking…`
  }
  paint()
  const tick = setInterval(paint, 1000)
  const reread = setInterval(async () => {
    try {
      const v = await readBalance()
      const b = note ? noteWaitBlocks(note, v) : blocksUntilFinal(v)
      if (b === 0) {
        stop()
        done()
      } else end = Date.now() + b * BLOCK_MINUTES * 60_000
    } catch {
      /* keep counting on the last estimate */
    }
  }, 30_000)
  function stop() {
    if (stopped) return
    stopped = true
    clearInterval(tick)
    clearInterval(reread)
  }
  return stop
}

export const atomicToInput = (a) => {
  const v = BigInt(a)
  const whole = v / ATOMIC
  const frac = (v % ATOMIC).toString().padStart(12, '0').replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : String(whole)
}

export function toAtomic(input, what = 'amount') {
  const raw = String(input ?? '').trim()
  if (!raw) return null
  const m = /^(\d*)(?:\.(\d{0,12}))?$/.exec(raw)
  if (!m || (!m[1] && !m[2])) throw new Error(`${what} must be a number with at most 12 decimals`)
  return BigInt(m[1] || '0') * ATOMIC + BigInt((m[2] ?? '').padEnd(12, '0'))
}

/** The privacy switch, with its explanation. */
function privacySwitch(onChange) {
  const id = `privacy-${Math.random().toString(36).slice(2, 8)}`
  const input = el('input', { type: 'checkbox', id, role: 'switch', class: 'xb-switch-input' })
  input.checked = privacyMode()
  const why = el('p', { class: 'muted xb-small' })
  const words = () => {
    why.textContent = input.checked
      ? 'On: every buy gets its own one-time Monero address and nothing waits on the platform between trades. Each trade waits for its own payment to confirm (about 20 minutes).'
      : 'Off: you trade from your balance, instantly. Turn this on to pay for each order separately instead, so nothing sits on the platform.'
  }
  words()
  input.addEventListener('change', () => {
    setPrivacyMode(input.checked)
    words()
    onChange?.(input.checked)
  })
  onBalance(() => {
    if (input.checked !== privacyMode()) {
      input.checked = privacyMode()
      words()
    }
  })
  return el('div', { class: 'xb-privacy' }, el('label', { class: 'xb-switch', for: id }, input, el('span', { class: 'xb-switch-track', 'aria-hidden': 'true' }), el('span', { text: 'Max privacy mode: pay per order (nothing sits on the platform)' })), why)
}

/** Deposit progress in plain words: seen, x/10, credited, final. */
function progressOf(view) {
  const need = Number(view.confirmations?.credit ?? 10)
  const pend = view.pending ?? []
  if (pend.length) {
    const p = pend.reduce((a, b) => (b.confirmations > a.confirmations ? b : a))
    const have = Math.min(need, Number(p.confirmations))
    return {
      pct: 6 + (94 * have) / need,
      text: have === 0 ? `Seen ${xmr(p.amountAtomic)} XMR on the network. Waiting for confirmations (0/${need})…` : `Waiting for confirmations (${have}/${need}) for ${xmr(p.amountAtomic)} XMR. About ${Math.max(2, (need - have) * BLOCK_MINUTES)} min to go.`,
      state: 'confirming',
    }
  }
  return null
}

/**
 * The balance card: amount, deposit (address, QR, copy, live progress),
 * withdraw, and the privacy switch. `host` is emptied and owned.
 * `compact`: one line plus a button that opens the full card.
 */
export async function mountBalanceCard(host, { compact = false, heading = 'Your XMR balance', onChange = null } = {}) {
  const policy = await balancePolicy().catch(() => null)
  if (!policy) {
    host.hidden = true
    return null
  }
  host.hidden = false
  host.classList.add('xb-card')
  const live = await api.health().catch(() => null)
  const fundingBlocked = live?.safety?.newMoneyIn !== 'open'
  const amount = el('p', { class: 'xb-amount', 'aria-live': 'polite' }, '…')
  const sub = el('p', { class: 'muted xb-small', 'aria-live': 'polite' })
  const status = el('p', { class: 'status', hidden: true, 'aria-live': 'polite' })
  const depositBtn = el('button', { type: 'button', class: 'primary xb-go', text: 'Deposit XMR' })
  const withdrawBtn = el('button', { type: 'button', class: 'xb-ghost', text: 'Withdraw' })
  const depositPane = el('div', { class: 'xb-pane', hidden: true })
  const withdrawPane = el('div', { class: 'xb-pane', hidden: true })

  // ---- deposit
  const getAddr = el('button', { type: 'button', class: 'primary xb-go', text: 'Show my deposit address' })
  const walletHelp = el(
    'div',
    { class: 'xb-wallet-help' },
    el('strong', { text: 'Need a Monero wallet?' }),
    el('p', { class: 'muted xb-small', text: 'Create one, save its recovery phrase offline, then return here to deposit or withdraw.' }),
    el(
      'div',
      { class: 'xb-wallet-links' },
      el('a', { class: 'xb-ghost xb-linkbtn', href: 'https://apps.apple.com/app/cake-wallet/id1334702542', target: '_blank', rel: 'noopener noreferrer', text: 'Cake Wallet for iPhone' }),
      el('a', { class: 'xb-ghost xb-linkbtn', href: 'https://play.google.com/store/apps/details?id=com.cakewallet.cake_wallet', target: '_blank', rel: 'noopener noreferrer', text: 'Cake Wallet for Android' }),
      el('a', { class: 'xb-ghost xb-linkbtn', href: 'https://www.getmonero.org/downloads/#mobilelight', target: '_blank', rel: 'noopener noreferrer', text: 'Other Monero wallets' }),
    ),
  )
  const ask = el('div', {}, el('p', { class: 'muted xb-small', text: 'jamtis creates your personal deposit address. Add a destination only when you choose to withdraw.' }), getAddr, walletHelp)
  const qr = el('div', { class: 'xp-qr xb-qr', role: 'img', 'aria-label': 'QR code of your deposit address' })
  const addr = el('code', { class: 'xp-payaddr xb-addr' })
  const copyBtn = el('button', { type: 'button', class: 'primary xb-go', text: 'Copy deposit address' })
  const openLink = el('a', { class: 'xb-ghost xb-linkbtn', href: '#', text: 'Open in a Monero wallet' })
  const bar = el('div', { class: 'xp-paybar xb-bar', hidden: true }, el('div', { class: 'xp-paybar-track', role: 'progressbar', 'aria-label': 'Deposit progress', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0' }, el('i')), el('p', { class: 'xp-paybar-text' }))
  const shown = el(
    'div',
    { hidden: true },
    el('p', { class: 'xb-lead', text: 'Your Pad deposit address' }),
    el('div', { class: 'xb-paybox' }, qr, el('div', { class: 'xb-paymain' }, addr, copyBtn, openLink)),
    el('p', { class: 'muted xb-small', text: `Send any amount from any Monero wallet. It is ready to trade after ${policy.confirmations.credit} confirmations (about ${policy.confirmations.credit * BLOCK_MINUTES} min) and can be withdrawn after ${policy.confirmations.withdraw}. This address stays yours: top up any time.` }),
    walletHelp.cloneNode(true),
    bar,
  )
  depositPane.append(el('p', { class: 'xb-lead', text: 'Deposit XMR once, then trade instantly.' }), ask, shown)
  if (fundingBlocked) {
    depositBtn.disabled = true
    depositBtn.textContent = 'Funding closed'
    getAddr.disabled = true
    setStatus(status, 'warn', 'Account funding is not open yet. No deposit address will be created until the Pad reports funding as open.')
  }

  const showAddress = (payTo) => {
    ask.hidden = true
    shown.hidden = false
    addr.textContent = payTo
    openLink.href = `monero:${payTo}`
    copyBtn.onclick = (e) => copy(payTo, e.currentTarget)
    try {
      drawQr(qr, `monero:${payTo}`)
    } catch {
      qr.hidden = true
    }
  }
  getAddr.addEventListener('click', async () => {
    getAddr.disabled = true
    setStatus(status, 'info', 'Getting your deposit address…')
    try {
      showAddress(await depositAddress())
      setStatus(status, 'info', null)
    } catch (err) {
      setStatus(status, 'bad', plain(err))
      getAddr.focus()
    } finally {
      getAddr.disabled = false
    }
  })

  // ---- withdraw
  const wAmtId = `wamt-${Math.random().toString(36).slice(2, 8)}`
  const wToId = `wto-${Math.random().toString(36).slice(2, 8)}`
  const wAmt = el('input', { id: wAmtId, inputmode: 'decimal', autocomplete: 'off', placeholder: '0.0' })
  const wMax = el('button', { type: 'button', class: 'xb-ghost xb-max', text: 'Max' })
  const wTo = el('input', { id: wToId, autocomplete: 'off', spellcheck: 'false', placeholder: 'Monero address to send to' })
  const wGo = el('button', { type: 'button', class: 'primary xb-go', text: 'Review withdrawal' })
  const wNote = el('p', { class: 'muted xb-small' })
  withdrawPane.append(
    el('label', { for: wAmtId, text: 'How much XMR to withdraw' }),
    el('div', { class: 'xb-row' }, wAmt, wMax),
    el('label', { for: wToId, text: 'Send it to' }),
    wTo,
    walletHelp.cloneNode(true),
    wNote,
    wGo,
  )
  wMax.addEventListener('click', () => {
    if (last) wAmt.value = atomicToInput(last.withdrawableAtomic)
  })
  wGo.addEventListener('click', async () => {
    let a
    try {
      a = toAtomic(wAmt.value, 'amount')
    } catch (err) {
      setStatus(status, 'bad', err.message)
      return
    }
    if (!a) {
      setStatus(status, 'bad', 'Type how much to withdraw.')
      wAmt.focus()
      return
    }
    if (!wTo.value.trim()) {
      setStatus(status, 'bad', 'Paste the Monero address to send it to.')
      wTo.focus()
      return
    }
    wGo.disabled = true
    setStatus(status, 'info', 'Checking withdrawal fees…')
    try {
      const payoutTo = wTo.value.trim()
      const q = await get(`/api/withdrawal/quote?atomic=${a}`)
      if (!q.payable) throw new Error('That amount does not cover the withdrawal and network fees.')
      wNote.textContent = `Gross ${xmr(q.amountAtomic)} XMR · withdrawal fee ${xmr(q.withdrawalFeeAtomic)} XMR · network ${xmr(q.networkFeeAtomic)} XMR · receive ${xmr(q.payoutAtomic)} XMR.`
      if (!confirm(`Withdraw to ${payoutTo}?\nAmount: ${xmr(q.amountAtomic)} XMR\nWithdrawal fee: ${xmr(q.withdrawalFeeAtomic)} XMR\nNetwork charge: ${xmr(q.networkFeeAtomic)} XMR\nYou receive at least: ${xmr(q.payoutAtomic)} XMR`)) { status.hidden = true; return }
      setStatus(status, 'info', 'Sending…')
      const r = await withdraw({ amountAtomic: a, payoutTo, minPayout: q.payoutAtomic })
      setStatus(status, r.status === 'paid' ? 'good' : 'warn', r.status === 'paid' ? `Sent ${xmr(r.payoutAtomic)} XMR (withdrawal fee ${xmr(r.withdrawalFeeAtomic ?? 0)} XMR; network ${xmr(r.exitFeeAtomic)} XMR). It shows in your wallet in a few minutes.` : `Recorded and queued: ${r.reason || 'the payout is being retried'}. Nothing is lost; it is still owed to you.`)
      wAmt.value = ''
    } catch (err) {
      setStatus(status, 'bad', plain(err))
    } finally {
      wGo.disabled = false
    }
  })

  depositBtn.addEventListener('click', async () => {
    depositPane.hidden = !depositPane.hidden
    withdrawPane.hidden = true
    depositBtn.setAttribute('aria-expanded', String(!depositPane.hidden))
    if (!depositPane.hidden) {
      const known = last?.deposits?.[last.deposits.length - 1]
      if (known) showAddress(known.payTo)
      ;(known ? copyBtn : getAddr).focus({ preventScroll: true })
    }
  })
  withdrawBtn.addEventListener('click', () => {
    withdrawPane.hidden = !withdrawPane.hidden
    depositPane.hidden = true
    withdrawBtn.setAttribute('aria-expanded', String(!withdrawPane.hidden))
    if (!withdrawPane.hidden) wAmt.focus({ preventScroll: true })
  })

  const privacy = privacySwitch(onChange)
  const head = el('div', { class: 'xb-head' }, el('h2', { class: 'xb-title', text: heading }), amount)
  // Paying from a Solana wallet (web/js/addfunds.js); loading it also resumes a swap in flight.
  const solHost = el('div', { class: 'xb-sol' })
  import('./addfunds.js').then((m) => solHost.replaceChildren(m.addFundsButton())).catch(() => {})
  const actions = el('div', { class: 'xb-actions' }, depositBtn, withdrawBtn)
  const full = el('div', { class: 'xb-full', hidden: compact }, actions, status, depositPane, withdrawPane, privacy)
  const more = el('button', { type: 'button', class: 'xb-ghost xb-more', text: 'Deposit, withdraw, privacy' })
  more.hidden = !compact
  more.addEventListener('click', () => {
    full.hidden = !full.hidden
    more.setAttribute('aria-expanded', String(!full.hidden))
  })
  host.replaceChildren(head, sub, solHost, more, full)

  const paint = (view) => {
    if (!view) return
    const bal = BigInt(view.balanceAtomic)
    // What was credited from deposits not final yet, but never more than is held now.
    const settling = BigInt(view.awaitingFinalityAtomic) < bal ? BigInt(view.awaitingFinalityAtomic) : bal
    amount.textContent = `${xmr(bal)} XMR`
    const p = progressOf(view)
    const parts = []
    if (view.underReview) parts.push('A deposit is under review by the operator; nothing can be spent or withdrawn until it is resolved.')
    else if (bal === 0n && !p) parts.push('Deposit XMR once, then trade instantly.')
    else if (bal > 0n) parts.push(settling > 0n ? `Ready to trade. ${xmr(settling)} XMR is still settling and can be withdrawn in ${minutesFor(blocksUntilFinal(view))}.` : 'Ready to trade. All of it can be withdrawn.')
    if (p) parts.push(p.text)
    sub.textContent = parts.join(' ')
    bar.hidden = !p
    if (p) {
      bar.querySelector('i').style.width = `${p.pct}%`
      bar.querySelector('.xp-paybar-track').setAttribute('aria-valuenow', String(Math.round(p.pct)))
      bar.querySelector('.xp-paybar-text').textContent = p.text
      bar.dataset.state = p.state
    }
    wNote.textContent = `${xmr(view.withdrawableAtomic)} XMR can be withdrawn now. Withdrawal fee ${Number(policy.withdrawalBps ?? 0) / 100}%${BigInt(policy.withdrawalBps ?? 0) > 0n ? ' (minimum the network fee)' : ''}, plus the network charge (about ${xmr(policy.exitFeeAtomic)} XMR). Review the exact net amount before signing.`
    withdrawBtn.disabled = BigInt(view.withdrawableAtomic) === 0n
  }
  onBalance(paint)
  try {
    await refresh()
  } catch (err) {
    sub.textContent = plain(err)
  }
  return { paint }
}

/**
 * The strip at the top of a buy box: which way this buy is paid, in plain
 * words, with the balance and the privacy switch. `getMarket()` returns the
 * market being traded. Returns { mode(market) -> 'balance' | 'order', reason }.
 */
export async function mountTradeStrip(host, { getMarket, onChange = () => {}, onUpdate = () => {} }) {
  const policy = await balancePolicy().catch(() => null)
  if (!policy) {
    host.hidden = true
    return { mode: () => 'order', policy: null }
  }
  host.hidden = false
  host.classList.add('xb-strip')
  const line = el('p', { class: 'xb-stripline', 'aria-live': 'polite' })
  const card = el('div', { class: 'xb-stripcard' })
  host.replaceChildren(line, card)
  await mountBalanceCard(card, { compact: true, heading: 'Your balance', onChange })
  const mode = (market = getMarket()) => (privacyMode() || instantReason(market) ? 'order' : 'balance')
  const paint = () => {
    const market = getMarket()
    const why = instantReason(market)
    host.dataset.mode = mode(market)
    if (privacyMode()) line.textContent = `Max privacy mode is on: this buy gets its own one-time address. Price protection ${slippageLabel(slippageFor('order'))}.`
    else if (why) line.textContent = why
    else line.textContent = `Instant buy from your balance. Price protection ${slippageLabel(slippageFor('instant'))}: if the price moves more, nothing is spent.`
    line.classList.toggle('xb-warn', Boolean(why) && !privacyMode())
  }
  onBalance(() => {
    paint()
    onUpdate()
  })
  paint()
  return { mode, policy, repaint: paint }
}

/** Open the deposit part of a mounted card or strip (idempotent). */
export function openDeposit(host) {
  const full = host.querySelector('.xb-full')
  if (full?.hidden) host.querySelector('.xb-more')?.click()
  const pane = host.querySelector('.xb-pane')
  if (pane?.hidden) host.querySelector('.xb-actions .xb-go')?.click()
  pane?.scrollIntoView({ block: 'nearest' })
}

/** The words a buy button carries in balance mode, given the amount typed. */
export function buyButtonWords(atomic) {
  const bal = last ? BigInt(last.balanceAtomic) : 0n
  if (!last) return 'Buy now'
  if (bal === 0n) return 'Deposit XMR to buy'
  if (atomic && atomic > bal) return 'Not enough in your balance'
  return 'Buy now'
}

export { tokens }
