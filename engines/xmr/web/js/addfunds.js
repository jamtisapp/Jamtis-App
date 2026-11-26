// "Add funds with SOL": the coin slot is the wallet the person already has.
//
// One sheet, four stages: (1) make sure this device has an xmrpad account the
// balance belongs to (passkey first, recovery key otherwise), (2) connect a
// Solana wallet, (3) pick an amount and see roughly what XMR it buys, (4) one
// signature, then a status bar that runs by itself until the XMR is in the
// balance. The Solana wallet only ever pays: it is never a login here, and its
// address is only sent as the refund address for a swap that fails.
//
// The swap itself is done by a third-party exchange, server-side; this page
// asks our book for a quote and a deposit, builds the one transfer itself
// (solana-tx.js) and hands the bytes to the wallet. docs/solana-wallet-pay.md

import { el, setStatus, store, walletId, seedHex, xmr, copy } from './core.js'
import { STEPS, PRESETS, swapView, errorWords, quoteLine } from './addfunds-words.js'

const QUOTE_WAIT = 350
const PENDING_KEY = () => `xmrpad.addfunds.v1.${walletId()}`
const READY_KEY = () => `xmrpad.addfunds.account.${walletId()}`
const COIN_LABEL = { SOL: 'SOL', 'USDC-SOL': 'USDC' }

// ------------------------------------------------------------------ css, once

function ensureCss() {
  if (document.querySelector('link[data-addfunds]')) return
  document.head.append(el('link', { rel: 'stylesheet', href: '/addfunds.css', 'data-addfunds': '' }))
}

// ------------------------------------------------------------------ transport

async function call(method, path, body) {
  let res
  try {
    res = await fetch(path, method === 'GET' ? { headers: { accept: 'application/json' } } : { method, headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) })
  } catch (err) {
    throw Object.assign(new Error(`jamtis is unreachable (${err.message})`), { network: true })
  }
  const j = await res.json().catch(() => null)
  if (!res.ok || !j || j.success === false) throw Object.assign(new Error(j?.error ?? `HTTP ${res.status}`), { status: res.status })
  return typeof j === 'object' && 'success' in j && 'data' in j ? j.data : j
}

const swapApi = {
  quote: (b) => call('POST', '/api/swap/quote', b),
  create: (quoteId) => call('POST', '/api/swap/create', { quoteId }),
  status: (id) => call('GET', `/api/swap/${encodeURIComponent(id)}`),
  blockhash: () => call('GET', '/api/solana/blockhash'),
  tokenAccount: (owner, mint) => call('GET', `/api/solana/token-account?owner=${encodeURIComponent(owner)}&mint=${encodeURIComponent(mint)}`),
}

const when = (t) => (t == null ? Infinity : typeof t === 'number' ? (t < 1e12 ? t * 1000 : t) : Date.parse(t))

// ------------------------------------------------------------------ pending swap (survives a reload)

const loadPending = () => {
  try {
    return JSON.parse(store.get(PENDING_KEY()) ?? 'null')
  } catch {
    return null
  }
}
const savePending = (p) => (p ? store.set(PENDING_KEY(), JSON.stringify(p)) : store.remove(PENDING_KEY()))

// ------------------------------------------------------------------ state

const S = {
  dlg: null,
  body: null,
  status: null,
  coin: 'SOL',
  wallet: null,
  quote: null,
  quoteSeq: 0,
  quoteTimer: null,
  created: null,
  target: null,
  poll: null,
  lastView: null,
  pill: null,
}

const W = () => import('./solana-wallet.js')
const TX = () => import('./solana-tx.js')

// ------------------------------------------------------------------ the sheet

function sheet() {
  if (S.dlg) return S.dlg
  ensureCss()
  const close = el('button', { type: 'button', class: 'af-x', 'aria-label': 'Close' }, '×')
  S.body = el('div', { class: 'af-body' })
  S.status = el('p', { class: 'status', role: 'alert', hidden: true })
  S.dlg = el('dialog', { class: 'xp-sheet af-sheet', 'aria-labelledby': 'af-title' }, el('div', { class: 'xp-sheet-head' }, el('h2', { id: 'af-title', text: 'Add funds' }), close), S.body, S.status)
  close.addEventListener('click', () => S.dlg.close())
  S.dlg.addEventListener('click', (e) => {
    if (e.target === S.dlg) S.dlg.close()
  })
  S.dlg.addEventListener('close', () => {
    clearTimeout(S.quoteTimer)
    paintPill()
  })
  document.body.append(S.dlg)
  return S.dlg
}

const say = (kind, text) => setStatus(S.status, kind, text)
const put = (...kids) => {
  say('info', null)
  S.body.replaceChildren(...kids.flat().filter(Boolean))
  if (!S.status.isConnected) S.dlg.append(S.status)
}
const title = (t) => (document.getElementById('af-title').textContent = t)

/** Opens the sheet. `target` defaults to this device's balance. */
export async function openAddFunds({ target = null, coin = null } = {}) {
  const d = sheet()
  S.target = target
  if (coin && PRESETS[coin]) S.coin = coin
  if (!d.open) d.showModal()
  S.pill?.remove()
  S.pill = null
  const p = loadPending()
  if (p && !p.done) return showStatus(p)
  if (!(await accountReady())) return stageAccount()
  return stageConnect({ silentFirst: true })
}

// ------------------------------------------------------------------ 1. the account

async function accountReady() {
  if (store.get(READY_KEY())) return true
  try {
    const { me } = await import('./account-api.js')
    if (await me()) {
      store.set(READY_KEY(), 'signed-in')
      return true
    }
  } catch {
    /* sign-in off on this book: the recovery key is the account */
  }
  return false
}

async function passkeyHere() {
  try {
    const [{ accountsEnabled }, { passkeysWork }] = await Promise.all([import('./account-api.js'), import('./passkey-create.js')])
    if (!passkeysWork() || !(await accountsEnabled())) return false
    // Only authenticators that unlock the key themselves (PRF): a PIN needs the Account page.
    const caps = await globalThis.PublicKeyCredential?.getClientCapabilities?.()
    return caps?.['extension:prf'] === true
  } catch {
    return false
  }
}

async function stageAccount(note = '') {
  title('Add funds')
  const lead = [
    el('h3', { class: 'af-h', text: 'First, your jamtis account' }),
    el('p', { class: 'af-lead', text: 'Your XMR balance belongs to this account. Your Solana wallet only pays: it never signs you in here.' }),
  ]
  const usePasskey = await passkeyHere()
  if (!usePasskey) return stageSeed(note || '', lead)
  const make = el('button', { type: 'button', class: 'primary af-big', text: 'Create account with passkey' })
  const other = el('button', { type: 'button', class: 'af-ghost', text: 'Use a recovery key instead' })
  put(lead, el('p', { class: 'af-small', text: 'Your face, fingerprint or screen lock opens it, on any device with the passkey.' }), make, other)
  if (note) say('warn', note)
  other.addEventListener('click', () => stageSeed('', lead))
  make.addEventListener('click', async () => {
    make.disabled = other.disabled = true
    make.textContent = 'Follow your device…'
    try {
      const P = await import('./passkey-create.js')
      const A = await import('./account-api.js')
      const account = await P.accountKey()
      await P.keyLogin(account)
      const m = await A.me()
      const r = await P.registerPasskey(account, m, S.status, { allowPin: false })
      store.set(READY_KEY(), 'passkey')
      if (r?.recoveryCodes?.length) return stageCodes(r.recoveryCodes)
      return stageConnect({ silentFirst: true })
    } catch (err) {
      const P = await import('./passkey-create.js')
      if (err?.needsPin) return stageSeed(err.message, lead)
      say('bad', err?.cancelled ? 'Nothing changed.' : P.passkeyError(err))
      make.disabled = other.disabled = false
      make.textContent = 'Create account with passkey'
    }
  })
}

function stageSeed(note, lead) {
  const key = seedHex()
  const code = el('code', { class: 'af-seed', text: key.match(/.{1,4}/g).join(' ') })
  const copyBtn = el('button', { type: 'button', class: 'af-ghost', text: 'Copy' })
  copyBtn.addEventListener('click', (e) => copy(key, e.currentTarget))
  const check = el('input', { type: 'checkbox', id: 'af-wrote' })
  const go = el('button', { type: 'button', class: 'primary af-big', text: 'Continue', disabled: true })
  check.addEventListener('change', () => (go.disabled = !check.checked))
  go.addEventListener('click', () => {
    store.set(READY_KEY(), 'seed')
    stageConnect({ silentFirst: true })
  })
  put(
    lead,
    el('p', { class: 'af-lead' }, 'This browser already made your account. Its ', el('b', { text: 'recovery key' }), ' is the only way back into your balance if this browser is cleared. Write it on paper.'),
    el('div', { class: 'af-seedbox' }, code, copyBtn),
    el('label', { class: 'af-check', for: 'af-wrote' }, check, ' I wrote it down'),
    go,
  )
  if (note) say('warn', note)
}

function stageCodes(codes) {
  const go = el('button', { type: 'button', class: 'primary af-big', text: 'I saved them, continue' })
  go.addEventListener('click', () => stageConnect({ silentFirst: true }))
  put(
    el('h3', { class: 'af-h', text: 'Account made. Save these codes' }),
    el('p', { class: 'af-lead', text: 'Each code gets you in once if you lose your passkey. They are shown only now.' }),
    el('ul', { class: 'af-codes' }, codes.map((c) => el('li', {}, el('code', { text: c })))),
    go,
  )
}

// ------------------------------------------------------------------ 2. the wallet

async function stageConnect({ silentFirst = false } = {}) {
  title('Add funds')
  const w = await W()
  put(el('p', { class: 'af-lead', text: 'Looking for your Solana wallet…' }))
  const wallets = await w.waitForWallets()
  if (silentFirst && S.wallet?.address) return stageAmount()
  if (silentFirst && wallets[0]) {
    try {
      await wallets[0].connect({ silent: true })
      S.wallet = wallets[0]
      return stageAmount()
    } catch {
      /* not trusted yet: ask */
    }
  }
  if (!wallets.length) return stageNoWallet(w)
  const buttons = wallets.map((wl) => {
    const b = el('button', { type: 'button', class: 'af-wallet' }, wl.icon ? el('img', { src: wl.icon, alt: '', width: '28', height: '28' }) : el('span', { class: 'af-cta-mark', 'aria-hidden': 'true', text: '◎' }), el('span', { text: `Connect ${wl.name}` }))
    b.addEventListener('click', async () => {
      buttons.forEach((x) => (x.disabled = true))
      say('info', `Approve in ${wl.name}…`)
      try {
        await wl.connect()
        S.wallet = wl
        await stageAmount()
      } catch (err) {
        say('bad', errorWords(err).kind === 'rejected' ? `You closed ${wl.name}. Tap to try again.` : errorWords(err).text)
        buttons.forEach((x) => (x.disabled = false))
      }
    })
    return b
  })
  put(el('h3', { class: 'af-h', text: 'Pay from your Solana wallet' }), el('p', { class: 'af-lead', text: 'No copying addresses: your wallet opens, you approve once, done.' }), el('div', { class: 'af-wallets' }, buttons))
}

function stageNoWallet(w) {
  if (w.isPhone()) {
    const here = new URL(location.href)
    here.searchParams.set('addfunds', S.coin === 'SOL' ? 'sol' : 'usdc')
    put(
      el('h3', { class: 'af-h', text: 'Open jamtis in your wallet app' }),
      el('p', { class: 'af-lead', text: 'On a phone, your wallet pays from its own browser. This opens this page there; the payment continues from here.' }),
      el('div', { class: 'af-wallets' }, w.deepLinks(here.href).map((l) => el('a', { class: 'af-wallet', href: l.href, rel: 'noopener noreferrer' }, el('span', { class: 'af-cta-mark', 'aria-hidden': 'true', text: '◎' }), el('span', { text: `Open in ${l.name}` }), el('span', { class: 'af-go', 'aria-hidden': 'true', text: '↗' })))),
    )
    return
  }
  const again = el('button', { type: 'button', class: 'af-ghost', text: 'I installed it, look again' })
  again.addEventListener('click', () => location.reload())
  put(
    el('h3', { class: 'af-h', text: 'No Solana wallet in this browser' }),
    el('p', { class: 'af-lead', text: 'Add Phantom (or Solflare, or Backpack) to this browser, then come back. Nothing else to set up.' }),
    el('a', { class: 'xp-btn xp-btn-primary af-big', href: 'https://phantom.com/download', target: '_blank', rel: 'noopener noreferrer', text: 'Get Phantom' }),
    again,
  )
}

// ------------------------------------------------------------------ 3. the amount

async function stageAmount() {
  const w = await W()
  const wl = S.wallet
  title('Add funds')
  S.quote = null
  S.created = null
  const tabs = el('div', { class: 'af-tabs', role: 'tablist', 'aria-label': 'Pay with' })
  const input = el('input', { id: 'af-amount', class: 'af-amount', inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', placeholder: '0' })
  const unit = el('span', { class: 'af-unit', 'aria-hidden': 'true' })
  const chips = el('div', { class: 'af-chips' })
  const quoteP = el('p', { class: 'af-quote', 'aria-live': 'polite' })
  const pay = el('button', { type: 'button', class: 'primary af-big af-pay', text: `Pay with ${wl.name}`, disabled: true })
  const fine = el('p', { class: 'af-small' })
  const change = el('button', { type: 'button', class: 'af-link', text: 'Change' })
  const cash = el('button', { type: 'button', class: 'af-link', text: `Cash out to ${wl.name}` })
  const label = el('label', { for: 'af-amount', class: 'af-label' })

  const paintCoin = () => {
    const sym = COIN_LABEL[S.coin]
    tabs.replaceChildren(
      ...Object.keys(PRESETS).map((c) => {
        const t = el('button', { type: 'button', role: 'tab', class: 'af-tab', 'aria-selected': String(c === S.coin), text: COIN_LABEL[c] })
        t.addEventListener('click', () => {
          if (S.coin === c) return
          S.coin = c
          input.value = ''
          paintCoin()
          requote()
        })
        return t
      }),
    )
    unit.textContent = sym
    label.textContent = `How much ${sym}?`
    chips.replaceChildren(
      ...PRESETS[S.coin].map((v) => {
        const b = el('button', { type: 'button', class: 'af-chip', 'aria-pressed': 'false', 'data-v': v, text: `${v} ${sym}` })
        b.addEventListener('click', () => {
          input.value = v
          requote(0)
        })
        return b
      }),
    )
    fine.textContent = `An exchange swaps your ${sym} for XMR. If the swap fails, it sends the ${sym} back to this wallet. You type nothing else.`
  }

  const requote = (wait = QUOTE_WAIT) => {
    clearTimeout(S.quoteTimer)
    S.quote = null
    S.created = null
    pay.disabled = true
    for (const c of chips.children) c.setAttribute('aria-pressed', String(c.dataset.v === input.value.trim()))
    S.quoteTimer = setTimeout(() => getQuote(input.value, quoteP, pay).catch(() => {}), wait)
  }
  input.addEventListener('input', () => requote())
  change.addEventListener('click', async () => {
    await S.wallet?.disconnect()
    S.wallet = null
    stageConnect()
  })
  cash.addEventListener('click', () => stageCashout())
  pay.addEventListener('click', () => payNow(input, quoteP, pay))

  paintCoin()
  quoteP.textContent = 'Pick an amount to see how much XMR you get.'
  put(
    el('p', { class: 'af-from' }, wl.icon ? el('img', { src: wl.icon, alt: '', width: '20', height: '20' }) : null, el('span', { text: `Paying from ${wl.name} · ${w.shortAddress(wl.address)}` }), change),
    tabs,
    label,
    el('div', { class: 'af-amountrow' }, input, unit),
    chips,
    quoteP,
    pay,
    fine,
    el('div', { class: 'af-foot' }, cash),
  )
  // Errors show right under the button that caused them, not below the fold.
  pay.after(S.status)
  input.focus({ preventScroll: true })
}

async function balanceTarget() {
  if (S.target) return S.target
  const { balanceKey } = await import('./balance.js')
  return { kind: 'balance', balancePk: (await balanceKey()).publicKeyHex }
}

async function getQuote(raw, quoteP, pay) {
  const seq = ++S.quoteSeq
  const { parseUnits, formatUnits, COINS } = await TX()
  const dec = COINS[S.coin].decimals
  let base
  try {
    base = parseUnits(raw, dec)
  } catch (err) {
    if (String(raw).trim() === '') quoteP.textContent = 'Pick an amount to see how much XMR you get.'
    else quoteP.textContent = err.message
    return null
  }
  if (base === 0n) {
    quoteP.textContent = 'Pick an amount to see how much XMR you get.'
    return null
  }
  quoteP.textContent = 'Getting a price…'
  quoteP.classList.add('af-busy')
  try {
    const q = await swapApi.quote({ from: S.coin, amount: formatUnits(base, dec), target: await balanceTarget(), refundAddress: S.wallet.address })
    if (seq !== S.quoteSeq) return null
    S.quote = { ...q, base }
    quoteP.textContent = quoteLine(q, xmr(BigInt(q.expectedXmrAtomic), { digits: 4 }))
    pay.disabled = false
    return S.quote
  } catch (err) {
    if (seq === S.quoteSeq) quoteP.textContent = err.status === 404 ? 'Adding funds with SOL is not switched on for this book yet.' : errorWords(err, S.coin).text
    return null
  } finally {
    if (seq === S.quoteSeq) quoteP.classList.remove('af-busy')
  }
}

// ------------------------------------------------------------------ 4. pay

async function payNow(input, quoteP, pay) {
  const wl = S.wallet
  const label = pay.textContent
  pay.disabled = true
  say('info', null)
  let pending = null
  try {
    // A price that ran out is renewed without asking: the amount typed is what gets paid.
    if (!S.quote || when(S.quote.expiresAt) - Date.now() < 5000) {
      pay.textContent = 'Getting a fresh price…'
      if (!(await getQuote(input.value, quoteP, pay))) throw new Error(quoteP.textContent)
    }
    pay.textContent = 'Preparing…'
    let deposit = S.created?.quoteId === S.quote.quoteId ? S.created : null
    if (!deposit) {
      try {
        deposit = { ...(await swapApi.create(S.quote.quoteId)), quoteId: S.quote.quoteId }
      } catch (err) {
        if (errorWords(err).kind !== 'expired' && err.status !== 410) throw err
        if (!(await getQuote(input.value, quoteP, pay))) throw new Error(quoteP.textContent)
        deposit = { ...(await swapApi.create(S.quote.quoteId)), quoteId: S.quote.quoteId }
      }
      S.created = deposit
    }
    if (when(deposit.expiresAt) <= Date.now()) {
      S.created = null
      throw new Error('quote expired')
    }
    const T = await TX()
    const coin = S.coin
    let destinationAtaExists = true
    if (coin !== 'SOL') {
      const mint = deposit.mint ?? T.USDC_MINT
      const mine = await swapApi.tokenAccount(wl.address, mint)
      if (!mine?.exists) throw new Error('insufficient: no USDC in this wallet')
      destinationAtaExists = Boolean((await swapApi.tokenAccount(deposit.depositAddress, mint))?.exists)
    }
    const { blockhash } = await swapApi.blockhash()
    const built = await T.buildPayment({ coin, payer: wl.address, deposit, recentBlockhash: blockhash, destinationAtaExists })
    pending = { swapId: deposit.swapId, coin, amount: deposit.depositAmount, at: Date.now(), signing: true }
    savePending(pending)
    pay.textContent = `Approve in ${wl.name}…`
    const signature = await wl.pay(built)
    pending = { ...pending, signing: false, signature }
    savePending(pending)
    S.created = null
    showStatus(pending)
  } catch (err) {
    if (pending?.signing) savePending(null)
    const w = errorWords(err, S.coin)
    if (w.kind === 'expired') {
      S.created = null
      S.quote = null
      say('warn', 'The price expired, so here is a fresh one. Tap pay again.')
      await getQuote(input.value, quoteP, pay)
    } else {
      say(w.kind === 'rejected' ? 'info' : 'bad', w.text)
    }
    pay.disabled = !S.quote
  } finally {
    pay.textContent = label
  }
}

// ------------------------------------------------------------------ status

function track(view) {
  return el(
    'ol',
    { class: 'af-track', 'data-tone': view.tone, 'aria-label': 'Progress' },
    STEPS.map((s, i) => {
      const state = view.tone === 'done' || i < view.step ? 'done' : i === view.step ? (view.tone === 'stop' ? 'stop' : 'now') : 'todo'
      return el('li', { class: 'af-step', 'data-state': state, 'aria-current': i === view.step ? 'step' : null }, el('i', { 'aria-hidden': 'true' }), el('span', { text: s }))
    }),
  )
}

function showStatus(p) {
  sheet()
  title('Adding funds')
  S.lastView ??= swapView({ state: 'waiting_payment' })
  paintStatus(p, S.lastView)
  startPolling()
}

function paintStatus(p, view) {
  if (!S.dlg?.open) return
  const done = el('button', { type: 'button', class: view.tone === 'done' ? 'primary af-big' : 'af-ghost', text: view.tone === 'done' ? 'Start trading' : view.final ? 'Close' : 'Hide, it keeps going' })
  done.addEventListener('click', () => {
    if (view.final) {
      savePending(null)
      S.lastView = null
    }
    S.dlg.close()
  })
  const more = view.final ? el('button', { type: 'button', class: 'af-ghost', text: view.tone === 'done' ? 'Add more' : 'Try again' }) : null
  more?.addEventListener('click', () => {
    savePending(null)
    S.lastView = null
    stageConnect({ silentFirst: true })
  })
  put(
    track(view),
    el('div', { class: 'af-state', 'data-tone': view.tone, role: 'status' }, el('strong', { class: 'af-state-t', text: view.title }), el('p', { text: view.detail })),
    p?.amount ? el('p', { class: 'af-small', text: `Paid ${p.amount} ${COIN_LABEL[p.coin] ?? ''} from your wallet.` }) : null,
    view.support ? el('a', { class: 'af-link', href: view.support, target: '_blank', rel: 'noopener noreferrer', text: 'Contact the exchange' }) : null,
    done,
    more,
  )
}

function startPolling() {
  clearTimeout(S.poll)
  const tick = async () => {
    const p = loadPending()
    if (!p || p.done || p.signing) return
    let next = 5000
    try {
      const swap = await swapApi.status(p.swapId)
      const view = swapView(swap)
      const was = S.lastView
      S.lastView = view
      if (view.final) savePending({ ...p, done: true, state: swap.state })
      if (view.final && !was?.final) {
        toast(view.tone === 'done' ? 'Funds arrived. Ready to trade.' : view.title)
        if (view.tone === 'done') import('./balance.js').then((b) => b.refresh()).catch(() => {})
      }
      if (S.dlg?.open && document.getElementById('af-title')?.textContent === 'Adding funds') paintStatus(p, view)
      paintPill()
      if (view.final) return
      if (swap.state === 'held') next = 30000
      else if (Date.now() - p.at > 20 * 60_000) next = 15000
    } catch {
      next = 15000
    }
    S.poll = setTimeout(tick, next)
  }
  tick()
}

// ------------------------------------------------------------------ toast + pill

export function toast(text) {
  ensureCss()
  const t = el('div', { class: 'af-toast', role: 'status' }, text)
  document.body.append(t)
  requestAnimationFrame(() => t.classList.add('af-in'))
  setTimeout(() => {
    t.classList.remove('af-in')
    setTimeout(() => t.remove(), 300)
  }, 5000)
}

function paintPill() {
  const p = loadPending()
  const v = S.lastView
  if (!p || p.done || p.signing || !v || S.dlg?.open) {
    S.pill?.remove()
    S.pill = null
    return
  }
  if (!S.pill) {
    S.pill = el('button', { type: 'button', class: 'af-pill' })
    S.pill.addEventListener('click', () => openAddFunds())
    document.body.append(S.pill)
  }
  S.pill.dataset.tone = v.tone
  S.pill.replaceChildren(el('i', { 'aria-hidden': 'true' }), el('span', { text: v.tone === 'done' ? 'Funds arrived' : `Adding funds · ${v.title}` }))
}

// ------------------------------------------------------------------ cash out (placeholder)

function stageCashout() {
  title('Cash out')
  const to = el('input', { id: 'af-cash-to', autocomplete: 'off', spellcheck: 'false', value: S.wallet?.address ?? '' })
  const amt = el('input', { id: 'af-cash-amt', inputmode: 'decimal', autocomplete: 'off', placeholder: '0.0' })
  const back = el('button', { type: 'button', class: 'af-ghost', text: 'Back' })
  back.addEventListener('click', () => stageAmount())
  put(
    el('h3', { class: 'af-h', text: `Cash out to ${S.wallet?.name ?? 'your wallet'}` }),
    el('label', { class: 'af-label', for: 'af-cash-amt', text: 'How much XMR' }),
    amt,
    el('label', { class: 'af-label', for: 'af-cash-to', text: 'Send SOL to (your wallet, filled in for you)' }),
    to,
    el('p', { class: 'af-soon', text: 'Cashing out to SOL is not switched on yet. When it is, your XMR is swapped and the SOL lands in this wallet. Until then, withdraw XMR from your balance.' }),
    el('button', { type: 'button', class: 'primary af-big', disabled: true, text: 'Cash out (coming soon)' }),
    back,
  )
}

// ------------------------------------------------------------------ entry points

/** The big button. Hidden when this book keeps no balances (nothing to add funds to). */
export async function mountAddFundsButton(host, { text = 'Add funds with SOL' } = {}) {
  if (!host) return
  ensureCss()
  const { balancePolicy } = await import('./balance.js')
  const policy = await balancePolicy().catch(() => null)
  if (!policy) {
    host.hidden = true
    return
  }
  // One SOL option at a time: without a swap provider the ChangeNOW card shows instead.
  const { oneTapEnabled } = await import('./sol-option.js')
  if (!(await oneTapEnabled())) {
    host.hidden = true
    return
  }
  const b = addFundsButton(text)
  host.replaceChildren(b, el('p', { class: 'af-under', text: 'From Phantom, Solflare or Backpack. One approval, about 20–40 minutes.' }))
  host.hidden = false
}

export function addFundsButton(text = 'Add funds with SOL') {
  ensureCss()
  const b = el('button', { type: 'button', class: 'af-cta' }, el('span', { class: 'af-cta-mark', 'aria-hidden': 'true', text: '◎' }), el('span', { text }))
  b.addEventListener('click', () => openAddFunds())
  return b
}

// A swap in flight keeps its status visible on every page that loads this.
if (typeof document !== 'undefined') {
  ensureCss()
  const p = loadPending()
  if (p?.signing) savePending(null)
  else if (p && !p.done) {
    S.lastView = swapView({ state: 'waiting_payment' })
    startPolling()
  }
  const ask = new URL(location.href).searchParams.get('addfunds')
  if (ask === 'sol' || ask === 'usdc') {
    const u = new URL(location.href)
    u.searchParams.delete('addfunds')
    history.replaceState(history.state, '', u.href)
    openAddFunds({ coin: ask === 'usdc' ? 'USDC-SOL' : 'SOL' })
  }
}
