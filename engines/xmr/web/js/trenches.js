// The terminal's trenches (terminal.html with no coin chosen): three columns of
// this book's coins, a one-press buy from the XMR balance, keyboard shortcuts,
// search and the privacy switch. The rules live in trenches-core.js (tested);
// this file only draws them and talks to the book.
//
// Every number is read from this server: /api/trenches (the coins),
// /api/health (reserve, limits), /api/balance (your balance), /api/ticker
// (prices it fetched). The page makes no request to anyone else.

import { $, api, el, loadNotes, slippageFor, slippageLabel, tokens, xmr } from './core.js'
import { drawQr } from './qr.js'
import { SOL_ORIGIN } from './sides.js'
import * as bal from './balance.js'
import { effectivePriceAtomic, reviewFeeRows, reviewTransaction } from './transaction-review.js'
import { DEFAULT_CONFIRM_ABOVE, FILTER_FIELDS, age, cleanFilter, columnAmount, columns, crashText, decodeFilter, encodeFilter, fireAlerts, fmtChange, fmtDate, fmtNum, fmtXmr, formatXmr, fundingStage, keyAction, launchChip, makePending, matches, moonPath, needsFunding, parseXmr, passesFilter, quickBuyCheck, readPending, requote, sanitizeIds, sanitizePresets } from './trenches-core.js'

const VENUE = 'terminal'
const POLL_MS = 5_000
const PREFS = 'moonero.trenches.v1'
const COLS = [
  ['fresh', 'New launches', 'Newest first'],
  ['close', 'Close to the pool', 'Half way or more to its pool, closest first'],
  ['graduated', 'Graduated', 'Reached its pool in the last 24 hours'],
]
const EMPTY = {
  fresh: ['wave', 'No coin has launched yet.', 'Be the first: a fair launch takes one Monero payment.', ['/create.html', 'Launch a coin']],
  close: ['thinking', 'No coin is half way to its pool yet.', 'Coins move here once their curve passes 50%.'],
  graduated: ['idle', 'No coin reached its pool in the last 24 hours.', 'At 10 XMR in its curve, a coin moves into its own trading pool.'],
}

const root = $('#trenches')
const S = {
  view: null, // last good /api/trenches
  at: 0, // when it arrived
  ms: 0, // how long it took
  error: '',
  failures: 0,
  query: '',
  mobileCol: 'fresh',
  col: 0,
  idx: 0,
  health: null,
  prefs: loadPrefs(),
  busy: new Set(),
}

function loadPrefs() {
  let p = {}
  try {
    p = JSON.parse(localStorage.getItem(PREFS) ?? '{}') ?? {}
  } catch {}
  const presets = sanitizePresets(p.presets)
  const sel = Number.isInteger(p.sel) && p.sel >= 0 && p.sel < 4 ? p.sel : 0
  let confirmAbove = DEFAULT_CONFIRM_ABOVE
  try {
    confirmAbove = formatXmr(parseXmr(p.confirmAbove ?? DEFAULT_CONFIRM_ABOVE), 12)
  } catch {}
  const colSel = {}
  for (const k of ['fresh', 'close', 'graduated']) if (Number.isInteger(p.colSel?.[k]) && p.colSel[k] >= 0 && p.colSel[k] < 4) colSel[k] = p.colSel[k]
  const alerts = (Array.isArray(p.alerts) ? p.alerts : []).filter((a) => sanitizeIds([a?.id]).length && ['close', 'graduated', 'above', 'below', 'crash'].includes(a.kind) && (!['above', 'below'].includes(a.kind) || (Number.isFinite(Number(a.level)) && Number(a.level) > 0))).slice(0, 100).map((a) => ({ id: a.id, kind: a.kind, ...(a.level ? { level: Number(a.level) } : {}) }))
  const saved = (Array.isArray(p.saved) ? p.saved : []).map(cleanFilter).filter((f) => f.name).slice(0, 12)
  return { presets, sel, confirmAbove, hideAmounts: p.hideAmounts === true, colSel, watch: sanitizeIds(p.watch), alerts, notify: p.notify === true, filter: cleanFilter(p.filter ?? {}), saved }
}
function savePrefs() {
  try {
    localStorage.setItem(PREFS, JSON.stringify(S.prefs))
  } catch {}
}

/* ------------------------------------------------------------------ helpers */

const NS = 'http://www.w3.org/2000/svg'
function svg(tag, attrs = {}, ...kids) {
  const n = document.createElementNS(NS, tag)
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v)
  n.append(...kids)
  return n
}
const ICON = {
  bolt: 'M13 2 4 14h7l-1 8 9-12h-7z',
  search: 'M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14 M20 20l-4-4',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6',
  help: 'M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.8.4-1 1-1 1.7v.5 M12 17h.01',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
  user: 'M12 12a4 4 0 1 0 0-8a4 4 0 1 0 0 8 M4 21c1-4 4-6 8-6s7 2 8 6',
  filter: 'M4 5h16l-6 8v5l-4 2v-7z',
  bell: 'M6 16V11a6 6 0 0 1 12 0v5l2 2H4z M10 20a2 2 0 0 0 4 0',
  star: 'm12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z',
  share: 'M8 12h8 M13 7l5 5-5 5 M4 4v16',
}
const icon = (k) => svg('svg', { viewBox: '0 0 24 24', class: 'tr-ic', 'aria-hidden': 'true', focusable: 'false' }, svg('path', { d: ICON[k] }))

/** The signature: curve progress as a waxing moon, full in the pool. */
function moon(progressBps, size = 30) {
  const p = Math.min(10_000, Number(progressBps)) / 10_000
  return svg(
    'svg',
    { viewBox: '-12 -12 24 24', width: String(size), height: String(size), class: 'tr-moon', 'aria-hidden': 'true' },
    svg('circle', { r: '10', class: 'tr-moon-dark' }),
    svg('path', { d: moonPath(p), class: 'tr-moon-lit' }),
    svg('circle', { r: '10', class: 'tr-moon-rim' }),
  )
}

const hue = (id) => [...String(id)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7)
const usd = (atomic) => {
  const r = S.ticker?.xmr?.usd
  if (!r) return ''
  const v = (Number(BigInt(atomic ?? 0) / 1_000_000n) / 1e6) * r
  if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`
  return `$${v.toFixed(v >= 10 ? 0 : 2)}`
}
const xmrShort = (atomic) => {
  const v = BigInt(atomic ?? 0)
  if (v === 0n) return '0'
  if (v < 1_000_000_000n) return '<0.001'
  return formatXmr(v, v >= 10n ** 13n ? 1 : 3)
}

function toast(kind, text, action = null) {
  const host = $('#tr-toasts')
  const t = el('div', { class: `tr-toast tr-toast-${kind}`, role: kind === 'bad' ? 'alert' : 'status' }, el('p', { text }), action)
  const close = el('button', { type: 'button', class: 'tr-toast-x', 'aria-label': 'Dismiss', text: '×', onclick: () => t.remove() })
  t.append(close)
  host.append(t)
  setTimeout(() => t.remove(), kind === 'bad' ? 12_000 : 6_000)
}

/* ------------------------------------------------------------------ shell */

function build() {
  const presetBtns = S.prefs.presets.map((v, i) =>
    el('button', { type: 'button', class: 'tr-preset', 'data-i': String(i), 'aria-pressed': String(i === S.prefs.sel), onclick: () => pickPreset(i) }, el('span', { class: 'tr-key', 'aria-hidden': 'true', text: String(i + 1) }), v),
  )
  // The shell adds a hidden page title when a page has none; this view has its own.
  for (const h of document.querySelectorAll('h1.sr-only')) h.remove()
  root.replaceChildren(
    el(
      'header',
      { class: 'tr-head' },
      el('div', { class: 'tr-title' }, el('h1', { id: 'tr-title', text: 'Terminal' }),
        el('p', { class: 'tr-chainnote' }, el('b', { text: 'Monero side' }), ' · real XMR on Monero mainnet. ', SOL_ORIGIN ? el('a', { href: `${SOL_ORIGIN}/terminal.html`, text: 'Solana side →' }) : null)),
      el('div', { class: 'tr-search' },
        icon('search'),
        el('label', { class: 'sr-only', for: 'tr-q', text: 'Search coins' }),
        el('input', { id: 'tr-q', type: 'search', autocomplete: 'off', spellcheck: 'false', placeholder: 'Search a coin, ticker or asset id', 'aria-keyshortcuts': '/' }),
        el('kbd', { 'aria-hidden': 'true', text: '/' })),
      el('div', { class: 'tr-tools' },
        el('a', { class: 'tr-reserve', id: 'tr-reserve', href: '/reserves.html', 'data-state': 'loading' }, icon('shield'), el('span', { text: 'Reserve…' })),
        el('button', { type: 'button', class: 'tr-iconbtn', id: 'tr-filterbtn', 'aria-pressed': String(Object.keys(S.prefs.filter).filter((k) => k !== 'name').length > 0), onclick: openFilters }, icon('filter'), el('span', { class: 'tr-iconlabel', text: 'Filters' })),
        el('button', { type: 'button', class: 'tr-iconbtn', id: 'tr-alertbtn', 'aria-pressed': String(S.prefs.alerts.length > 0), onclick: openAlerts }, icon('bell'), el('span', { class: 'tr-iconlabel', text: 'Alerts' })),
        el('button', { type: 'button', class: 'tr-iconbtn', id: 'tr-privacy', 'aria-pressed': 'false', 'aria-keyshortcuts': 'p', onclick: openPrivacy }, icon('eye'), el('span', { class: 'tr-iconlabel', text: 'Privacy' })),
        el('button', { type: 'button', class: 'tr-iconbtn', 'aria-label': 'Help and shortcuts', 'aria-keyshortcuts': '?', onclick: openHelp }, icon('help')),
        el('a', { class: 'tr-iconbtn tr-tradelink', href: '/terminal.html?view=trade', text: 'Chart view' })),
    ),
    el(
      'div',
      { class: 'tr-bar' },
      el('div', { class: 'tr-quick', role: 'group', 'aria-label': 'Quick buy amount, XMR' }, el('span', { class: 'tr-lab', text: 'Quick buy' }), ...presetBtns, el('span', { class: 'tr-unit', text: 'XMR' }),
        el('button', { type: 'button', class: 'tr-edit', text: 'Edit', onclick: editPresets })),
      el('p', { class: 'tr-rules', id: 'tr-rules' }),
      el('a', { class: 'tr-bal', id: 'tr-bal', href: '/wallet.html' }, el('span', { class: 'tr-lab', text: 'Balance' }), el('b', { class: 'tr-amt', text: '—' })),
      el('button', { type: 'button', class: 'tr-mine', id: 'tr-mine', onclick: openMine }, el('span', { class: 'tr-lab', text: 'My coins' }), el('b', { text: '—' })),
      el('p', { class: 'tr-live', id: 'tr-live', 'aria-live': 'off' }, el('i', { class: 'tr-dot', 'aria-hidden': 'true' }), el('span', { text: 'Loading…' })),
    ),
    el('div', { id: 'tr-pending', class: 'tr-pending', hidden: true, 'aria-live': 'polite' }),
    el('div', { class: 'tr-coltabs', role: 'tablist', 'aria-label': 'Columns' },
      COLS.map(([key, title]) => el('button', { type: 'button', role: 'tab', class: 'tr-coltab', 'data-col': key, 'aria-selected': String(key === S.mobileCol), 'aria-controls': `tr-col-${key}`, onclick: () => showCol(key) }, title, el('span', { class: 'tr-count', 'data-count': key, text: '' })))),
    el('div', { class: 'tr-cols', 'data-active': S.mobileCol },
      COLS.map(([key, title, sub], i) =>
        el('section', { class: 'tr-col', id: `tr-col-${key}`, 'data-col': key, role: 'region', 'aria-labelledby': `tr-h-${key}` },
          el('div', { class: 'tr-colhead' },
            el('h2', { id: `tr-h-${key}` }, title, el('span', { class: 'tr-count', 'data-count': key, text: '' })),
            el('p', { text: sub }),
            colAmounts(key),
            filigree()),
          el('ol', { class: 'tr-list', 'data-list': key, 'aria-busy': 'true', 'aria-label': title }, skeletons()),
        ))),
    el('footer', { class: 'tr-ticker', id: 'tr-ticker', 'aria-label': 'Prices' }, el('span', { class: 'tr-tk-wait', text: 'Prices loading…' })),
    el('div', { class: 'tr-toasts', id: 'tr-toasts', 'aria-live': 'polite' }),
  )
  $('#tr-q').addEventListener('input', (e) => {
    S.query = e.target.value
    render()
  })
  paintRules()
  paintPrivacy()
  paintColAmounts()
}

function filigree() {
  // Brass rule with a crescent at its head, fading out (art bible 6.1).
  return svg('svg', { class: 'tr-fil', viewBox: '0 0 12 10', 'aria-hidden': 'true' },
    svg('path', { d: 'M6 1.5a3.5 3.5 0 1 0 0 7a3 3 0 1 1 0-7z', class: 'tr-fil-moon' }))
}

function skeletons() {
  return [0, 1, 2].map(() => el('li', { class: 'tr-card tr-skel', 'aria-hidden': 'true' }, el('i'), el('i'), el('i')))
}

function showCol(key) {
  S.mobileCol = key
  root.querySelector('.tr-cols').dataset.active = key
  for (const t of root.querySelectorAll('.tr-coltab')) t.setAttribute('aria-selected', String(t.dataset.col === key))
  S.col = COLS.findIndex(([k]) => k === key)
}

/** The global amount: every column without its own choice uses it. */
function pickPreset(i) {
  S.prefs.sel = i
  savePrefs()
  for (const b of root.querySelectorAll('.tr-preset')) b.setAttribute('aria-pressed', String(Number(b.dataset.i) === i))
  paintColAmounts()
  render()
  paintRules()
}

/** Each column can buy its own amount (new coins small, graduated larger); "auto" follows the global one. */
function colAmounts(key) {
  return el('div', { class: 'tr-colamt', role: 'group', 'aria-label': `Quick-buy amount for this column, XMR`, 'data-colamt': key },
    el('button', { type: 'button', 'data-i': 'auto', onclick: () => setColAmount(key, null) }, 'Auto'),
    S.prefs.presets.map((v, i) => el('button', { type: 'button', 'data-i': String(i), onclick: () => setColAmount(key, i) }, v)))
}
function setColAmount(key, i) {
  if (i === null) delete S.prefs.colSel[key]
  else S.prefs.colSel[key] = i
  savePrefs()
  paintColAmounts()
  render()
}
function paintColAmounts() {
  for (const g of root.querySelectorAll('[data-colamt]')) {
    const own = S.prefs.colSel[g.dataset.colamt]
    for (const b of g.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.i === 'auto' ? own === undefined : Number(b.dataset.i) === own))
  }
}

function paintRules() {
  const n = $('#tr-rules')
  if (!n) return
  n.replaceChildren(
    el('span', {}, 'Price protection ', el('b', { text: slippageLabel(slippageFor('instant')) })),
    el('span', { 'aria-hidden': 'true', text: ' · ' }),
    el('span', {}, 'Review above ', el('b', { text: `${S.prefs.confirmAbove} XMR` })),
    el('span', { 'aria-hidden': 'true', text: ' · ' }),
    el('span', { class: 'tr-srcnote', title: 'Market cap, price, 24h change and liquidity are read from this book’s own fills and reserves, in XMR.' }, 'Prices in ', el('b', { text: 'XMR' }), ' from this book'),
  )
}

/* ------------------------------------------------------------------ data */

async function getJson(path) {
  const t0 = performance.now()
  let res
  try {
    res = await fetch(path, { cache: 'no-store' })
  } catch {
    throw new Error('The book cannot be reached. Check your connection; this page retries on its own.')
  }
  const body = await res.json().catch(() => null)
  if (!res.ok || !body || body.success === false) throw new Error(body?.error ?? `The book answered ${res.status}. This page retries on its own.`)
  return { data: body.data, ms: Math.round(performance.now() - t0) }
}

let timer = null
async function poll() {
  clearTimeout(timer)
  if (document.hidden) {
    timer = setTimeout(poll, POLL_MS)
    return
  }
  try {
    const { data, ms } = await getJson('/api/trenches')
    applyData(data, ms, 'poll')
  } catch (err) {
    S.error = err.message
    S.failures++
    render()
  }
  if (!S.live) timer = setTimeout(poll, S.failures ? Math.min(30_000, POLL_MS * 2 ** S.failures) : POLL_MS)
}

/** Every new view, whichever way it came: alerts, the pending buy, My coins, then the columns. */
function applyData(data, ms, via) {
  const prev = S.view ? new Map(S.view.markets.map((m) => [m.assetId, m])) : null
  S.view = data
  S.at = Date.now()
  S.ms = ms
  S.via = via
  S.error = ''
  S.failures = 0
  const next = new Map(data.markets.map((m) => [m.assetId, m]))
  if (prev) for (const a of fireAlerts(S.prefs.alerts, prev, next)) notify(a.text, a.id)
  render()
  paintPending()
  paintMine()
  paintTicker()
  openFromHash()
}

/* Live updates: the server pushes the view (server-sent events) when it
 * changes; if the stream cannot open or drops, the 5 s poll takes over. */
function startLive() {
  if (!('EventSource' in globalThis)) return poll()
  let es
  try {
    es = new EventSource('/api/trenches/stream')
  } catch {
    return poll()
  }
  es.onmessage = (e) => {
    try {
      const body = JSON.parse(e.data)
      if (!body?.success) return
      S.live = true
      clearTimeout(timer)
      applyData(body.data, Math.max(0, Date.now() - Number(body.data.generatedAt)), 'live')
    } catch {}
  }
  // Nothing changed for 15 s: the server says so, and the view is still current.
  es.addEventListener('ping', () => {
    if (!S.view) return
    S.at = Date.now()
    const live = $('#tr-live span')
    if (live) live.textContent = liveText()
  })
  es.onerror = () => {
    if (es.readyState === EventSource.CLOSED || !S.live) {
      S.live = false
      es.close()
      poll()
      setTimeout(startLive, 30_000)
    }
  }
  setTimeout(() => { if (!S.view) poll() }, 3_000)
}

async function pollSide() {
  try {
    S.health = await api.health()
    paintReserve()
  } catch {
    paintReserve(true)
  }
  try {
    S.ticker = (await getJson('/api/ticker')).data
  } catch {
    S.ticker = null
  }
  paintTicker()
  await paintBalance()
  setTimeout(pollSide, 30_000)
}

function paintReserve(failed = false) {
  const a = $('#tr-reserve')
  const s = S.health?.solvency
  const sim = S.health?.simulated === true
  if (failed || !s || s.heldAtomic == null || s.requiredAtomic == null) {
    a.dataset.state = 'unknown'
    a.replaceChildren(icon('shield'), el('span', { text: failed ? 'Reserve: book unreachable' : 'Reserve unknown' }))
    a.title = 'The reserve cannot be read right now. Open proof of reserves for details.'
    return
  }
  const held = BigInt(s.heldAtomic)
  const owed = BigInt(s.requiredAtomic)
  const ok = s.solvent === true && held >= owed
  a.dataset.state = ok ? 'good' : 'bad'
  a.replaceChildren(
    icon('shield'),
    sim ? el('em', { class: 'tr-sim', text: 'SIM' }) : '',
    el('span', { class: 'tr-k tr-k1', text: 'Reserve' }), el('b', { text: xmrShort(held) }),
    el('span', { class: 'tr-k', text: 'owed' }), el('b', { text: xmrShort(owed) }),
    el('strong', { class: 'tr-verdict', text: ok ? 'Covered' : `Short ${xmrShort(owed - held)}` }),
  )
  a.title = `${sim ? 'Simulated wallet. ' : ''}Live reserve ${xmr(held)} XMR against ${xmr(owed)} XMR owed to everyone. Open proof of reserves for the signed proof.`
}

function reserveLine() {
  const s = S.health?.solvency
  if (!s || s.heldAtomic == null || s.requiredAtomic == null) return 'unknown right now (see proof of reserves)'
  const held = BigInt(s.heldAtomic), owed = BigInt(s.requiredAtomic)
  return `${xmrShort(held)} XMR held, ${xmrShort(owed)} XMR owed: ${s.solvent === true && held >= owed ? 'covered' : 'SHORT'}${S.health?.simulated ? ' (simulated)' : ''}`
}

async function paintBalance() {
  const a = $('#tr-bal')
  const amt = a.querySelector('.tr-amt')
  a.classList.toggle('tr-hidden-amt', S.prefs.hideAmounts)
  if (!localStorage.getItem('xmrpad.seed.v1')) {
    amt.textContent = 'Add XMR'
    a.title = 'You have no balance on this device yet. Open your wallet to add XMR.'
    return
  }
  try {
    const policy = await bal.balancePolicy()
    if (!policy) {
      amt.textContent = 'pay per buy'
      a.title = 'This book has no in-app balance: every buy is paid with its own Monero payment.'
      return
    }
    const v = await bal.readBalance()
    amt.textContent = `${xmrShort(v.balanceAtomic)} XMR`
    a.title = 'Your XMR balance on this book. Open your wallet to add or withdraw.'
  } catch {
    amt.textContent = '—'
    a.title = 'Your balance cannot be read right now.'
  }
}

function paintTicker() {
  const host = $('#tr-ticker')
  const t = S.ticker
  const item = (label, q, digits) => {
    if (!q || q.usd == null) return el('span', { class: 'tr-tk' }, el('b', { text: label }), el('span', { class: 'tr-tk-na', text: 'unavailable' }))
    const v = q.usd >= 1 ? q.usd.toFixed(digits) : q.usd.toPrecision(3)
    return el('span', { class: 'tr-tk', title: `${label} in USD, from ${q.sources.join(', ')}, fetched by this server ${age(q.at)} ago` },
      el('b', { text: label }), el('span', { class: 'tr-tk-v', text: `$${v}` }), el('small', { text: q.sources.join(' + ') }))
  }
  // Watchlist first: the coins you starred, price and 24h, one tap opens them.
  const byId = new Map(S.view?.markets.map((m) => [m.assetId, m]) ?? [])
  const watched = S.prefs.watch.map((id) => byId.get(id)).filter(Boolean)
  const watchItems = watched.map((m) => el('button', { type: 'button', class: 'tr-tk tr-tk-watch', title: `Open $${m.symbol}`, onclick: () => openDrawer(m) },
    el('b', { text: `$${m.symbol}` }), el('span', { class: 'tr-tk-v', text: fmtXmr(m.spotAtomic) }),
    el('small', { class: m.changeBps > 0 ? 'tr-up' : m.changeBps < 0 ? 'tr-down' : '', text: fmtChange(m.changeBps) })))
  host.replaceChildren(
    el('div', { class: 'tr-tk-row' }, watchItems.length ? [...watchItems, el('span', { class: 'tr-tk-sep', 'aria-hidden': 'true', text: '|' })] : el('span', { class: 'tr-tk tr-tk-na', title: 'Star a coin to keep it here' }, '☆ watchlist empty'),
      item('XMR', t?.xmr, 2), item('SOL', t?.sol, 2)),
    el('p', { class: 'tr-keys', 'aria-hidden': 'true' }, ['/ search', 'j k move', 'h l column', '1–4 amount', 'b buy', 'o details', 'p privacy', '? help'].map((s) => el('span', { text: s }))),
  )
}

/* ------------------------------------------------------------------ render */

function render() {
  const live = $('#tr-live')
  if (S.view) {
    live.dataset.state = S.error ? 'stale' : 'live'
    live.replaceChildren(el('i', { class: 'tr-dot', 'aria-hidden': 'true' }), el('span', { text: S.error ? `Offline · showing data from ${age(S.at)} ago` : liveText() }))
  } else if (S.error) {
    live.dataset.state = 'down'
    live.replaceChildren(el('i', { class: 'tr-dot', 'aria-hidden': 'true' }), el('span', { text: 'Offline' }))
  }

  for (const [key] of COLS) {
    const list = root.querySelector(`[data-list="${key}"]`)
    if (!S.view) {
      if (S.error) {
        list.setAttribute('aria-busy', 'false')
        list.replaceChildren(errorState())
      }
      continue
    }
    const all = S.view.markets.filter((m) => matches(m, S.query))
    const shown = all.filter((m) => passesFilter(m, S.prefs.filter))
    const rows = columns(shown)[key]
    const hidden = columns(all)[key].length - rows.length
    for (const c of root.querySelectorAll(`[data-count="${key}"]`)) c.textContent = String(rows.length)
    list.setAttribute('aria-busy', 'false')
    list.replaceChildren(...(rows.length ? rows.map((m) => card(m, key)) : [S.query ? noMatch() : hidden ? el('li', { class: 'tr-empty tr-empty-sm' }, el('p', { text: `Your filters hide ${hidden} coin${hidden === 1 ? '' : 's'} here.` }), el('button', { type: 'button', class: 'tr-ghost', text: 'Show all', onclick: () => setFilter({}) })) : empty(key)]),
      ...(rows.length && hidden ? [el('li', { class: 'tr-sub', text: `${hidden} hidden by your filters` })] : []))
  }
  if (S.view && S.error && !root.querySelector('.tr-stale')) {
    root.querySelector('.tr-bar').after(el('p', { class: 'tr-stale', role: 'status', text: `${S.error} The coins below are from ${new Date(S.at).toLocaleTimeString()}.` }))
  } else if (!S.error) root.querySelector('.tr-stale')?.remove()
  restoreFocus()
}

function liveText() {
  const stale = Date.now() - S.at > 20_000
  if (stale) return `No update for ${age(S.at)} · reconnecting`
  return S.via === 'live' ? `Live · pushed ${age(S.at)} ago` : `Polling · ${age(S.at)} ago · ${S.ms} ms`
}

function errorState() {
  return el('li', { class: 'tr-empty tr-error' }, el('div', {},
    el('p', { class: 'tr-empty-h', text: 'The book cannot be reached right now.' }),
    el('p', { text: /cannot be reached/.test(S.error) ? 'Check your connection. This page tries again on its own every few seconds.' : S.error }),
    el('button', { type: 'button', class: 'tr-ghost', text: 'Try now', onclick: () => poll() })))
}
function empty(key) {
  const [pose, head, body, link] = EMPTY[key]
  return el('li', { class: 'tr-empty' }, el('div', {}, el('p', { class: 'tr-empty-h', text: head }), el('p', { text: body }), link ? el('a', { class: 'tr-ghost', href: link[0], text: link[1] }) : null))
}
function noMatch() {
  return el('li', { class: 'tr-empty tr-empty-sm' }, el('p', {}, 'No coin here matches ', el('b', { text: `“${S.query.trim()}”` }), '.'))
}

function card(m, key = 'fresh') {
  const sym = `$${m.symbol}`
  m.colKey = key
  const open = `/terminal.html?asset=${encodeURIComponent(m.assetId)}`
  const grad = m.graduated
  const progress = Number(m.progressBps)
  const top10 = m.top10Bps == null ? null : Number(m.top10Bps)
  const flags = []
  if (m.frozen) flags.push(el('span', { class: 'tr-flag tr-flag-bad', text: 'Paused' }))
  if (m.symbolClashCount > 0) flags.push(el('span', { class: 'tr-flag tr-flag-warn', title: `${m.symbolClashCount} other live coin(s) use the ticker ${m.symbol}. Check the asset id.`, text: `Same ticker ×${m.symbolClashCount + 1}` }))
  if (m.fillMode === 'sealed') flags.push(el('span', { class: 'tr-flag', text: 'Sealed bids' }))
  if (m.settlementMode === 'escrow' && !m.outcome) flags.push(el('span', { class: 'tr-flag', text: 'Crowdfund' }))
  if (m.venueMode === 'pool') flags.push(el('span', { class: 'tr-flag', text: 'Pool launch' }))
  if (m.reuse?.image) flags.push(el('span', { class: 'tr-flag tr-flag-warn', title: 'The same logo file is used by other coins on this book.' }, `Logo reused ×${m.reuse.image + 1}`))
  for (const l of m.reuse?.links ?? []) flags.push(el('span', { class: 'tr-flag tr-flag-warn', title: `This ${l.kind} link is also published by ${l.others} other coin${l.others === 1 ? '' : 's'}.` }, `${l.kind === 'x' ? 'X' : l.kind === 'telegram' ? 'Telegram' : 'Website'} link used by ${l.others} other${l.others === 1 ? '' : 's'}`))
  if (m.launch && m.launch.hourBoughtBps > 0) flags.push(el('span', { class: `tr-badge${m.launch.hourBoughtBps >= 2000 && m.launch.hourLeftBps >= 1000 ? ' tr-badge-warn' : ''}`, title: 'Share of supply bought in the first hour, and the part of those buys still held now (exact, from this book).' }, launchChip('First hour', m.launch.hourBoughtBps, m.launch.hourLeftBps)))

  const amount = columnAmount(S.prefs, key)
  const buy = el('button', {
    type: 'button',
    class: 'tr-buy',
    'aria-label': `Buy ${amount} XMR of ${sym}`,
    'aria-busy': S.busy.has(m.assetId) ? 'true' : 'false',
    onclick: (e) => {
      e.stopPropagation()
      quickBuy(m)
    },
  }, icon('bolt'), el('span', { class: 'tr-buyamt', text: amount }))

  const avatar = (size) => m.logo
    ? el('img', { class: 'tr-av', src: m.logo, alt: '', width: String(size), height: String(size), loading: 'lazy' })
    : el('span', { class: 'tr-av', style: `--h:${hue(m.assetId)}`, 'aria-hidden': 'true', text: m.symbol.slice(0, 1) })
  return el(
    'li',
    { class: `tr-card${grad ? ' is-grad' : ''}${m.crash ? ' is-crashed' : ''}`, tabindex: '-1', 'data-asset': m.assetId, 'aria-label': `${sym}, ${m.name}.${m.crash ? ` ${crashText(m.crash)}.` : ''} Press o for details.` },
    m.crash ? el('p', { class: `tr-crash tr-crash-${m.crash.level}`, role: 'note', title: 'Price now against its highest price in the last 15 minutes. Quick buy asks for a review while this shows.' }, el('b', { text: crashText(m.crash) }), ' · quick buy asks first') : null,
    avatar(44),
    el('div', { class: 'tr-main' },
      el('p', { class: 'tr-name' },
        el('a', { href: open, class: 'tr-sym', text: sym, onclick: (e) => { e.preventDefault(); openDrawer(m) } }),
        el('span', { class: 'tr-age', title: grad && m.graduatedAt ? `Reached its pool ${age(m.graduatedAt)} ago` : `Launched ${age(m.createdAt)} ago` }, grad && m.graduatedAt ? age(m.graduatedAt) : age(m.createdAt))),
      el('p', { class: 'tr-full', text: m.name }),
      el('p', { class: 'tr-stats' },
        el('span', { title: 'Holders, counted per key (one person can hold several keys)' }, icon('user'), String(m.holderKeys)),
        el('span', { title: 'Volume in the last 24 hours' }, el('i', { class: 'tr-k', text: 'Vol' }), fmtXmr(m.volumeAtomic)),
        el('span', { class: 'tr-bs', title: `${m.buys} buys and ${m.sells} sells in the last 24 hours` }, el('b', { class: 'tr-up', text: String(m.buys) }), el('i', { class: 'tr-k', text: 'buys' }), el('b', { class: 'tr-down', text: String(m.sells) }), el('i', { class: 'tr-k', text: 'sells' })))),
    el('div', { class: 'tr-side' },
      el('div', { class: 'tr-btns' }, starBtn(m), buy),
      el('button', { type: 'button', class: 'tr-setline', title: 'What is checked before this buy', onclick: (e) => { e.stopPropagation(); openHelp() } },
        `${slippageLabel(slippageFor('instant'))} protection · signed · ${fmtNum((Number(m.platformBps) + Number(m.creatorBps) + Number(S.health?.terminalBps ?? 0)) / 100)}% fees`)),
    marketGrid(m),
    el('p', { class: 'tr-creator', title: 'Coins launched under the same published creator key (exact, from this book).' }, creatorLine(m)),
    el('p', { class: 'tr-badges' },
      el('span', { class: 'tr-badge', title: `Creator share on every buy: ${(m.creatorBps / 100).toFixed(2)}%. Platform fee ${(m.platformBps / 100).toFixed(2)}%. ${m.feeSentence}` }, `Creator ${fmtChange(m.creatorBps).replace('+', '')}`),
      top10 === null ? null : el('span', { class: `tr-badge${top10 >= 5000 ? ' tr-badge-warn' : ''}`, title: 'Share of all held units in the 10 biggest keys. A floor: one person can hold several keys.' }, `Top 10 ${(top10 / 100).toFixed(0)}%`),
      ...flags),
    el('div', { class: 'tr-prog', title: grad ? 'In its trading pool' : `${(progress / 100).toFixed(1)}% of the way to its pool (10 XMR in the curve)` },
      moon(progress, 22),
      el('span', { class: 'tr-bar-track', 'aria-hidden': 'true' }, el('i', { style: `width:${Math.min(100, progress / 100)}%` })),
      el('span', { class: 'tr-pct', text: grad ? 'in pool' : `${fmtNum(progress / 100)}%` }),
      el('span', { class: 'sr-only', text: grad ? 'Graduated into its pool.' : `${(progress / 100).toFixed(1)} percent to its pool, ${fmtXmr(m.reserveAtomic)} in the curve.` })),
  )
}

function creatorLine(m) {
  const h = m.creatorHistory
  if (!h) return el('span', { class: 'tr-dim', text: 'Creator published no key: history unknown' })
  return [el('i', { class: 'tr-k', text: 'Creator' }), ` ${h.coins} coin${h.coins === 1 ? '' : 's'} · ${h.graduated} graduated · last launch ${age(h.lastAt)} ago`]
}

function starBtn(m) {
  const on = S.prefs.watch.includes(m.assetId)
  return el('button', { type: 'button', class: 'tr-star', 'aria-pressed': String(on), 'aria-label': on ? `Remove $${m.symbol} from your watchlist` : `Watch $${m.symbol}`, onclick: (e) => { e.stopPropagation(); toggleWatch(m.assetId) } }, icon('star'))
}
function toggleWatch(id) {
  const w = S.prefs.watch
  S.prefs.watch = w.includes(id) ? w.filter((x) => x !== id) : sanitizeIds([...w, id])
  savePrefs()
  render()
  paintTicker()
}

/** The four market figures, same order and same style on every card and in the drawer. */
function marketGrid(m, big = false) {
  const cell = (k, v, title, cls = '') => el('div', { class: `tr-cell ${cls}`, title }, el('dt', { text: k }), el('dd', { text: v }))
  const ch = m.changeBps == null ? null : Number(m.changeBps)
  return el('dl', { class: `tr-mkt${big ? ' tr-mkt-big' : ''}` },
    cell('Market cap', fmtXmr(m.marketCapAtomic), `Price × units in circulation. Source: this book's fills.${usd(m.marketCapAtomic) ? ` About ${usd(m.marketCapAtomic)} at the XMR price above.` : ''}`),
    cell('Price', fmtXmr(m.spotAtomic), 'XMR per unit, the curve or pool price now. Source: this book.'),
    cell('24h', fmtChange(ch), 'Price change since 24 hours ago; — when nothing traded.', ch == null ? '' : ch > 0 ? 'is-up' : ch < 0 ? 'is-down' : ''),
    cell('Liquidity', fmtXmr(m.liquidityAtomic), `XMR held in its ${m.liquidityVenue === 'pool' ? 'pool' : 'curve'} that sellers are paid from.`))
}

/* ------------------------------------------------------------------ details drawer */

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text)
    btn.textContent = 'Copied'
  } catch {
    btn.textContent = 'Select and copy'
  }
  setTimeout(() => { btn.textContent = 'Copy' }, 1800)
}

function openDrawer(m) {
  document.querySelector('dialog.tr-drawer[open]')?.close()
  const sym = `$${m.symbol}`
  const row = (k, ...v) => [el('dt', { text: k }), el('dd', {}, ...v)]
  const links = [['x', 'X'], ['telegram', 'Telegram'], ['website', 'Website']].filter(([k]) => m.links?.[k])
  const copyBtn = el('button', { type: 'button', class: 'tr-copy', text: 'Copy', onclick: (e) => copyText(m.assetId, e.currentTarget) })
  const avatar = m.logo
    ? el('img', { class: 'tr-av tr-av-big', src: m.logo, alt: '', width: '72', height: '72' })
    : el('span', { class: 'tr-av tr-av-big', style: `--h:${hue(m.assetId)}`, 'aria-hidden': 'true', text: m.symbol.slice(0, 1) })
  const amount = columnAmount(S.prefs, m.colKey)
  const buyBtn = el('button', { type: 'button', class: 'tr-primary', onclick: () => { d.close(); quickBuy(m) } }, `Buy ${amount} XMR of ${sym}`)
  const alertBox = (kind, label) => el('label', { class: 'tr-check' }, el('input', { type: 'checkbox', checked: hasAlert(m.assetId, kind), onchange: (e) => setAlert(m.assetId, kind, null, e.target.checked) }), label)
  const priceIn = el('input', { inputmode: 'decimal', placeholder: 'XMR per unit', autocomplete: 'off', 'aria-label': 'Price level in XMR per unit' })
  const tabs = [['over', 'Overview'], ['trades', 'Trades'], ['holders', 'Holders']]
  const panes = {}
  const tabBtns = tabs.map(([k, t]) => el('button', { type: 'button', role: 'tab', 'aria-selected': String(k === 'over'), onclick: () => showTab(k) }, t))
  function showTab(k) {
    tabBtns.forEach((b, i) => b.setAttribute('aria-selected', String(tabs[i][0] === k)))
    for (const [key, pane] of Object.entries(panes)) pane.hidden = key !== k
    if (k === 'trades' && !panes.trades.dataset.done) { panes.trades.dataset.done = '1'; paintTrades(m, panes.trades) }
    if (k === 'holders' && !panes.holders.dataset.done) { panes.holders.dataset.done = '1'; paintHolders(m, panes.holders) }
  }
  const l = m.launch
  panes.over = el('div', { role: 'tabpanel' },
    el('p', { class: 'tr-src', text: 'Market data: this book’s own fills, in XMR' }),
    marketGrid(m, true),
    el('h3', { text: 'About' }),
    el('p', { class: m.description ? 'tr-desc' : 'tr-dim', text: m.description || 'The creator wrote no description.' }),
    el('p', { class: 'tr-socials' }, links.length
      ? links.map(([k, label]) => el('a', { class: 'tr-ghost', href: m.links[k], target: '_blank', rel: 'noopener noreferrer nofollow' }, `${label} ↗`))
      : el('span', { class: 'tr-dim', text: 'No links published.' })),
    el('h3', { text: 'At launch → now' }),
    el('dl', { class: 'tr-rows' },
      row('First hour', l ? launchChip('bought', l.hourBoughtBps, l.hourLeftBps) + ' of supply' : 'no trades yet'),
      row('First 2 minutes', l ? launchChip('bought', l.blockBoughtBps, l.blockLeftBps) + ' of supply' : 'no trades yet'),
      row('Creator', 'not linked to holdings on this book, by design')),
    el('p', { class: 'tr-dim', text: 'Exact, from this book’s notes. A note sold in part counts as sold.' }),
    el('h3', { text: 'Details' }),
    el('dl', { class: 'tr-rows' },
      row('Creator', m.creatorLabel || 'Not named', m.creatorPk ? el('code', { class: 'tr-mono', text: m.creatorPk }) : null, el('span', { class: 'tr-dim' }, creatorLine(m))),
      row('Created', fmtDate(m.createdAt), el('span', { class: 'tr-dim', text: ` · ${age(m.createdAt)} ago` })),
      row('Asset id', el('code', { class: 'tr-mono', text: m.assetId }), copyBtn),
      row('Stage', m.graduated ? `In its pool${m.graduatedAt ? ` since ${fmtDate(m.graduatedAt)}` : ''}` : `${fmtNum(Number(m.progressBps) / 100)}% to its pool · ${fmtXmr(m.reserveAtomic)} in the curve`),
      row('Holders', `${m.holderKeys} keys`, m.top10Bps == null ? null : el('span', { class: 'tr-dim', text: ` · top 10 hold ${(m.top10Bps / 100).toFixed(0)}%` })),
      row('24h', `${fmtXmr(m.volumeAtomic)} traded · ${m.buys} buys · ${m.sells} sells`),
      row('Fees', `Creator ${(m.creatorBps / 100).toFixed(2)}% · platform ${(m.platformBps / 100).toFixed(2)}% · terminal ${fmtNum(Number(S.health?.terminalBps ?? 0) / 100)}%`),
      row('Reused', m.reuse ? [m.reuse.image ? `logo used by ${m.reuse.image} other coin(s)` : null, ...m.reuse.links.map((x) => `${x.kind} link used by ${x.others} other coin(s)`)].filter(Boolean).join(' · ') : 'no logo or link shared with another coin here'),
      row('Settles', 'Real XMR on Monero. Holdings are records in this book; the reserve badge shows it is covered.')),
    el('h3', { text: 'Tell me when' }),
    el('div', { class: 'tr-checks2' }, alertBox('close', 'it is 80% to its pool'), alertBox('graduated', 'it reaches its pool'), alertBox('crash', 'it crashes')),
    el('div', { class: 'tr-pricealert' }, priceIn,
      el('button', { type: 'button', class: 'tr-ghost', onclick: () => { const v = Number(priceIn.value); if (!(v > 0)) return toast('bad', 'Type a price in XMR per unit, like 0.0001.'); setAlert(m.assetId, Number(BigInt(m.spotAtomic ?? 0)) / 1e12 < v ? 'above' : 'below', v, true); toast('good', 'Price alert saved in this browser.') } }, 'Alert at this price')))
  panes.trades = el('div', { role: 'tabpanel', hidden: true })
  panes.holders = el('div', { role: 'tabpanel', hidden: true })
  const d = el('dialog', { class: 'tr-drawer', 'aria-labelledby': 'tr-dr-h' },
    el('div', { class: 'tr-dr-head' },
      avatar,
      el('div', {}, el('h2', { id: 'tr-dr-h', text: sym }), el('p', { class: 'tr-dr-name', text: m.name }), m.tagline ? el('p', { class: 'tr-dim', text: m.tagline }) : null),
      el('button', { type: 'button', class: 'tr-iconbtn tr-dr-x', 'aria-label': 'Close details', text: '×', onclick: () => d.close() })),
    el('p', { class: 'tr-dr-mc' }, el('span', { class: 'tr-k', text: 'MC ' }), el('b', { text: fmtXmr(m.marketCapAtomic) }), el('span', { class: 'tr-dim', text: ` · ${fmtXmr(m.spotAtomic)} · ${m.holderKeys} holders · ${age(m.createdAt)} old` })),
    m.crash ? el('p', { class: `tr-crash tr-crash-${m.crash.level}`, role: 'note' }, el('b', { text: crashText(m.crash) }), ' against its 15-minute high. Quick buy asks for a review; the trades tab shows who sold.') : null,
    el('div', { class: 'tr-dr-tools' }, starBtn(m),
      el('button', { type: 'button', class: 'tr-ghost', onclick: (e) => copyText(shareUrl(m), e.currentTarget) }, icon('share'), 'Copy link')),
    el('div', { class: 'tr-tabs', role: 'tablist', 'aria-label': 'Coin details' }, tabBtns),
    panes.over, panes.trades, panes.holders,
    el('div', { class: 'tr-actions' }, el('a', { class: 'tr-ghost', href: `/terminal.html?asset=${encodeURIComponent(m.assetId)}`, text: 'Open chart and trade' }), buyBtn))
  d.addEventListener('close', () => { d.remove(); if (location.hash.includes('coin=')) history.replaceState(null, '', location.pathname + location.search) })
  d.addEventListener('click', (e) => e.target === d && d.close())
  document.body.append(d)
  d.showModal()
  if (m.crash) showTab('trades')
}

/* ------------------------------------------------------------------ quick buy */

async function quickBuy(m) {
  if (S.busy.has(m.assetId)) return
  let amountAtomic
  try {
    amountAtomic = parseXmr(columnAmount(S.prefs, m.colKey))
  } catch (err) {
    toast('bad', err.message)
    return
  }
  const sym = `$${m.symbol}`
  S.busy.add(m.assetId)
  render()
  try {
    const hasSeed = Boolean(localStorage.getItem('xmrpad.seed.v1'))
    const policy = await bal.balancePolicy().catch(() => null)
    const view = hasSeed && policy ? bal.lastBalance() ?? (await bal.readBalance()) : null
    const check = quickBuyCheck({
      amountAtomic,
      balanceAtomic: view ? BigInt(view.balanceAtomic) : null,
      minBuyAtomic: BigInt(S.health?.minBuyAtomic ?? 0),
      confirmAboveAtomic: parseXmr(S.prefs.confirmAbove),
      market: m,
      balancesOn: Boolean(policy),
      privacy: bal.privacyMode(),
    })
    if (!check.ok && needsFunding(check) && policy && !bal.privacyMode()) {
      // At intent: one sheet to make a key, fund it, and come back to this exact buy.
      openFundSheet(m, amountAtomic)
      return
    }
    if (!check.ok) {
      const needsFunds = /Add XMR/.test(check.reason)
      toast('bad', check.reason, el('a', { class: 'tr-ghost', href: needsFunds ? '/wallet.html' : `/terminal.html?asset=${encodeURIComponent(m.assetId)}`, text: needsFunds ? 'Add XMR' : `Open ${sym}` }))
      return
    }
    const q = await api.quoteBuy(m.assetId, amountAtomic, VENUE)
    if (BigInt(q.unitsOut) <= 0n) throw new Error('At this price the amount buys no units. Pick a bigger amount.')
    const tpu = S.health?.tokensPerUnit ?? 1
    if (check.confirm) {
      const per = effectivePriceAtomic(q.spentAtomic, q.unitsOut)
      const ok = await reviewTransaction({
        project: `${m.name} (${sym})`,
        action: 'Quick buy from your XMR balance',
        rows: [
          ...(m.crash ? [['Warning', `${crashText(m.crash)}: the price fell this much against its 15-minute high. Check the trades before buying.`]] : []),
          ['You spend', `${formatXmr(amountAtomic, 12)} XMR`],
          ['You get about', `${tokens(q.unitsOut, tpu)} ${sym}`],
          ...(per === null ? [] : [['Average price', `${xmr(per)} XMR per unit`]]),
          ...reviewFeeRows(q, xmr),
          ['Price protection', `${slippageLabel(slippageFor('instant'))}: if the price moves more, nothing is spent`],
          ['Book reserve', reserveLine()],
        ],
        consequence: m.crash ? 'This coin just fell sharply, so every buy asks first. The fill uses the price when the book receives it, within your protection.' : `Buys above ${S.prefs.confirmAbove} XMR ask first. The fill uses the price when the book receives it, within your protection.`,
        confirmLabel: `Buy ${sym}`,
      })
      if (!ok) return
    }
    const r = await bal.instantBuy({ assetId: m.assetId, spendAtomic: amountAtomic, quote: { spentAtomic: BigInt(q.spentAtomic), unitsOut: BigInt(q.unitsOut) }, venue: VENUE })
    recordBuy(m.assetId, r)
    toast('good', `Bought ${tokens(r.unitsOut, tpu)} ${sym} for ${xmr(r.spentAtomic)} XMR.${r.sellableNow ? '' : ' Sellable once your deposit is final on Monero.'}`,
      el('a', { class: 'tr-ghost', href: `/terminal.html?asset=${encodeURIComponent(m.assetId)}`, text: 'Open' }))
    paintBalance()
    poll()
  } catch (err) {
    toast('bad', bal.plain(err))
  } finally {
    S.busy.delete(m.assetId)
    render()
  }
}

/* ------------------------------------------------------------------ fund to buy
 * Quick buy with no key or no balance opens this sheet instead of an error:
 * 1 a key in this browser (or a passkey account), 2 an XMR deposit with the
 * amount, a QR and live confirmations, 3 the buy you pressed, re-quoted, with
 * one Confirm button. The buy is saved as a pending order and only ever runs
 * from that button (confirmPending). Nothing sends it on a timer. */

const PENDING_KEY = 'moonero.trenches.pending.v1'
const loadPending = () => readPending(localStorage.getItem(PENDING_KEY))
const savePending = (p) => (p ? localStorage.setItem(PENDING_KEY, JSON.stringify(p)) : localStorage.removeItem(PENDING_KEY))
let fundSheet = null

async function openFundSheet(m, amountAtomic) {
  let quote = null
  try {
    quote = await api.quoteBuy(m.assetId, amountAtomic, VENUE)
  } catch {}
  savePending(makePending({ assetId: m.assetId, symbol: m.symbol, amountAtomic, quote }))
  showFundSheet()
}

function showFundSheet() {
  const p = loadPending()
  if (!p) return
  fundSheet?.close()
  const body = el('div', { class: 'tr-fund-body', 'aria-live': 'polite' }, el('p', { class: 'tr-dim', text: 'Checking…' }))
  const d = el('dialog', { class: 'tr-dialog tr-fund', 'aria-labelledby': 'tr-fund-h' },
    el('div', { class: 'tr-dhead' }, el('h2', { id: 'tr-fund-h', text: `Buy $${p.symbol} for ${fmtXmr(p.amountAtomic)}` }), el('button', { type: 'button', class: 'tr-iconbtn', 'aria-label': 'Close (the buy stays pending)', text: '×', onclick: () => d.close() })),
    el('ol', { class: 'tr-steps', id: 'tr-steps' }, ['Key', 'Add XMR', 'Confirm'].map((t, i) => el('li', { 'data-step': String(i) }, t))),
    body,
    el('p', { class: 'tr-dim tr-fund-foot', text: 'Your buy waits here as a pending order. It never runs on its own: when your XMR is ready you see a fresh price and tap Confirm.' }))
  d.addEventListener('close', () => { fundSheet = null; d.remove() })
  document.body.append(d)
  d.showModal()
  fundSheet = { d, body }
  paintFundSheet()
}

async function fundState(p) {
  const hasKey = Boolean(localStorage.getItem('xmrpad.seed.v1'))
  let view = null
  if (hasKey) {
    try {
      view = await bal.readBalance()
    } catch {}
  }
  return { hasKey, view, stage: fundingStage({ hasKey, view, amountAtomic: p.amountAtomic }) }
}

let lastStage = null
async function paintFundSheet() {
  const p = loadPending()
  if (!fundSheet || !p) return
  const { view, stage } = await fundState(p)
  const steps = { key: 0, deposit: 1, confirming: 1, ready: 2 }
  for (const li of fundSheet.d.querySelectorAll('#tr-steps li')) {
    const n = Number(li.dataset.step)
    li.className = n < steps[stage.stage] ? 'is-done' : n === steps[stage.stage] ? 'is-now' : ''
  }
  const b = fundSheet.body
  if (stage.stage === 'key') {
    const passkey = S.health?.accounts?.enabled === true
    b.replaceChildren(
      el('p', {}, 'Trading here uses an XMR balance on this book. First, a key that is yours: it is made in this browser in a second and never leaves it.'),
      el('div', { class: 'tr-actions tr-actions-start' },
        el('button', { type: 'button', class: 'tr-primary', onclick: async (e) => { e.currentTarget.disabled = true; try { await bal.depositAddress(); } catch (err) { toast('bad', bal.plain(err)) } paintFundSheet() } }, 'Make a browser key'),
        passkey ? el('a', { class: 'tr-ghost', href: '/account.html', text: 'Use a passkey account' }) : null),
      el('p', { class: 'tr-dim', text: 'Back it up afterwards from the Wallet page (recovery key). Lose the browser and the key without a backup, and the balance is gone.' }))
    return
  }
  const dep = view?.deposits?.[view.deposits.length - 1]
  if (!dep && stage.stage !== 'ready') {
    b.replaceChildren(el('p', { class: 'tr-dim', text: 'Making your deposit address…' }))
    try { await bal.depositAddress() } catch (err) { b.replaceChildren(el('p', { class: 'tr-formerr', text: bal.plain(err) })); return }
    return paintFundSheet()
  }
  if (stage.stage === 'deposit' || stage.stage === 'confirming') {
    const send = stage.stage === 'deposit' ? stage.shortAtomic : stage.shortAtomic > 0n ? stage.shortAtomic : BigInt(p.amountAtomic)
    const uri = `monero:${dep.payTo}?tx_amount=${formatXmr(send, 12)}`
    const qr = el('div', { class: 'tr-qr', role: 'img', 'aria-label': `QR code for ${dep.payTo}` })
    const copy = el('button', { type: 'button', class: 'tr-copy', text: 'Copy', onclick: (e) => copyText(dep.payTo, e.currentTarget) })
    const need = stage.need ?? Number(view?.confirmations?.credit ?? 0)
    const confs = stage.stage === 'confirming' ? stage.confs : 0
    b.replaceChildren(
      el('div', { class: 'tr-fund-grid' }, qr,
        el('div', {},
          el('p', {}, 'Send ', el('b', { text: stage.stage === 'confirming' && stage.shortAtomic === 0n ? 'nothing more' : `${fmtXmr(send)}` }), stage.stage === 'confirming' && stage.shortAtomic === 0n ? ': your payment is on its way.' : ' from any Monero wallet to:'),
          el('code', { class: 'tr-mono', text: dep.payTo }), copy,
          el('p', {}, el('a', { href: uri, text: 'Open in a Monero wallet' })))),
      el('div', { class: 'tr-progress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(need), 'aria-valuenow': String(confs), 'aria-label': 'Deposit confirmations' }, el('i', { style: `width:${need ? Math.round((confs / need) * 100) : 0}%` })),
      el('p', { class: 'tr-dim', text: stage.stage === 'deposit'
        ? `Waiting for your payment. After it arrives it needs ${need} Monero confirmations (about ${need * 2} minutes) before it can be spent.`
        : `Payment seen: ${confs} of ${need} confirmations (about ${Math.max(1, (need - confs) * 2)} min left).` }),
      el('p', { class: 'tr-dim' }, 'Your balance key lives in this browser. ', el('a', { href: '/wallet.html', target: '_blank', text: 'Back it up' }), ' (recovery key) so a lost browser does not lose the balance.'))
    drawQr(qr, uri)
    lastStage = stage.stage
    return
  }
  // ready: show the fresh price, one tap to buy
  if (lastStage && lastStage !== 'ready') notify(`Your XMR is ready: confirm your buy of $${p.symbol}.`, `pending-${p.assetId}`)
  lastStage = 'ready'
  let fresh = null
  try { fresh = await api.quoteBuy(p.assetId, BigInt(p.amountAtomic), VENUE) } catch (err) { b.replaceChildren(el('p', { class: 'tr-formerr', text: bal.plain(err) })); return }
  const rq = requote(p, fresh)
  fundSheet.shown = fresh
  const tpu = S.health?.tokensPerUnit ?? 1
  b.replaceChildren(
    el('p', {}, 'Your XMR is ready. This is the price now:'),
    el('dl', { class: 'tr-rows' },
      el('dt', { text: 'You spend' }), el('dd', { text: fmtXmr(p.amountAtomic) }),
      el('dt', { text: 'You get about' }), el('dd', { text: `${tokens(fresh.unitsOut, tpu)} $${p.symbol}` }),
      el('dt', { text: 'Since you pressed buy' }), el('dd', { class: rq.movedBps > 100 ? 'tr-warn' : '', text: rq.movedBps == null ? 'first quote' : rq.movedBps > 0 ? `${fmtNum(rq.movedBps / 100)}% dearer` : rq.movedBps < 0 ? `${fmtNum(-rq.movedBps / 100)}% cheaper` : 'unchanged' }),
      el('dt', { text: 'Price protection' }), el('dd', { text: `${slippageLabel(slippageFor('instant'))}, signed` })),
    el('div', { class: 'tr-actions tr-actions-start' },
      el('button', { type: 'button', class: 'tr-primary', id: 'tr-confirm-pending', onclick: (e) => confirmPending(e.currentTarget) }, `Confirm buy of $${p.symbol}`),
      el('button', { type: 'button', class: 'tr-ghost', onclick: () => { savePending(null); fundSheet?.d.close(); paintPending() } }, 'Cancel the buy')))
}

/** The one place a pending buy executes: a tap on Confirm, after a fresh quote no worse than the one shown. */
async function confirmPending(btn) {
  const p = loadPending()
  if (!p) return
  btn.disabled = true
  try {
    const fresh = await api.quoteBuy(p.assetId, BigInt(p.amountAtomic), VENUE)
    const shown = fundSheet?.shown
    const drift = shown ? requote({ quotedUnits: String(shown.unitsOut) }, fresh) : { ok: true, review: false }
    if (!drift.ok) throw new Error(drift.reason)
    if (drift.review) {
      toast('info', `The price moved ${fmtNum(drift.movedBps / 100)}% while you looked. Check the new price and tap Confirm again.`)
      return paintFundSheet()
    }
    const r = await bal.instantBuy({ assetId: p.assetId, spendAtomic: BigInt(p.amountAtomic), quote: { spentAtomic: BigInt(fresh.spentAtomic), unitsOut: BigInt(fresh.unitsOut) }, venue: VENUE })
    recordBuy(p.assetId, r)
    savePending(null)
    fundSheet?.d.close()
    toast('good', `Bought ${tokens(r.unitsOut, S.health?.tokensPerUnit ?? 1)} $${p.symbol} for ${xmr(r.spentAtomic)} XMR.`)
    paintBalance()
    paintPending()
  } catch (err) {
    toast('bad', bal.plain(err))
  } finally {
    btn.disabled = false
  }
}

/** The pending buy as a strip under the bar, so it is never forgotten (or silently run). */
async function paintPending() {
  const host = $('#tr-pending')
  if (!host) return
  const p = loadPending()
  if (!p) { host.hidden = true; return }
  const { stage } = await fundState(p)
  host.hidden = false
  const text = stage.stage === 'ready' ? `Ready: your ${fmtXmr(p.amountAtomic)} buy of $${p.symbol} needs one tap.` : stage.stage === 'confirming' ? `Pending: ${fmtXmr(p.amountAtomic)} of $${p.symbol} · deposit ${stage.confs} of ${stage.need} confirmations.` : stage.stage === 'key' ? `Pending: ${fmtXmr(p.amountAtomic)} of $${p.symbol} · make a key to continue.` : `Pending: ${fmtXmr(p.amountAtomic)} of $${p.symbol} · waiting for your deposit.`
  host.dataset.stage = stage.stage
  host.replaceChildren(el('p', { text }), el('button', { type: 'button', class: stage.stage === 'ready' ? 'tr-primary' : 'tr-ghost', onclick: showFundSheet }, stage.stage === 'ready' ? 'Review and confirm' : 'Open'),
    el('button', { type: 'button', class: 'tr-ghost', onclick: () => { savePending(null); paintPending() } }, 'Cancel'))
  if (fundSheet && stage.stage !== 'ready') paintFundSheet()
  else if (fundSheet && stage.stage === 'ready' && lastStage !== 'ready') paintFundSheet()
  if (!fundSheet && lastStage && lastStage !== 'ready' && stage.stage === 'ready') notify(`Your XMR is ready: confirm your buy of $${p.symbol}.`, `pending-${p.assetId}`)
  if (!fundSheet) lastStage = stage.stage
}

/* ------------------------------------------------------------------ my coins (this browser) */
const BUYS_KEY = 'moonero.trenches.buys.v1'
function recordBuy(assetId, r) {
  try {
    const all = JSON.parse(localStorage.getItem(BUYS_KEY) ?? '{}') ?? {}
    const prev = all[assetId] ?? { spent: '0', units: '0' }
    all[assetId] = { spent: String(BigInt(prev.spent) + BigInt(r.spentAtomic)), units: String(BigInt(prev.units) + BigInt(r.unitsOut)) }
    localStorage.setItem(BUYS_KEY, JSON.stringify(all))
  } catch {}
}
function myHoldings() {
  const byId = new Map(S.view?.markets.map((m) => [m.assetId, m]) ?? [])
  const held = new Map()
  for (const n of loadNotes()) {
    if (n.soldAt || !n.units || !byId.has(n.assetId)) continue
    held.set(n.assetId, (held.get(n.assetId) ?? 0n) + BigInt(n.units))
  }
  let buys = {}
  try { buys = JSON.parse(localStorage.getItem(BUYS_KEY) ?? '{}') ?? {} } catch {}
  return [...held].map(([id, units]) => {
    const m = byId.get(id)
    const value = units * BigInt(m.spotAtomic ?? 0)
    const b = buys[id]
    const cost = b && BigInt(b.units) > 0n ? (BigInt(b.spent) * (units < BigInt(b.units) ? units : BigInt(b.units))) / BigInt(b.units) : null
    return { m, units, value, cost }
  }).sort((a, b) => (a.value > b.value ? -1 : 1))
}
function paintMine() {
  const btn = $('#tr-mine')
  if (!btn) return
  const h = myHoldings()
  const value = h.reduce((s, x) => s + x.value, 0n)
  const withCost = h.filter((x) => x.cost !== null)
  const cost = withCost.reduce((s, x) => s + x.cost, 0n)
  const valued = withCost.reduce((s, x) => s + x.value, 0n)
  const pnl = cost > 0n ? Number(((valued - cost) * 10_000n) / cost) : null
  btn.querySelector('b').textContent = h.length ? `${h.length} · ${fmtXmr(value)}${pnl === null ? '' : ` · ${fmtChange(pnl)}`}` : 'none yet'
  btn.title = 'Coins this browser holds, valued at the price now. The change is since your buys made in this terminal.'
}
function openMine() {
  const h = myHoldings()
  dialog('tr-mine', 'My coins',
    el('p', { class: 'tr-dim', text: 'Held by keys in this browser, valued at the book price now (before sell fees and the price your own sale would move). Change since buy counts buys made in this terminal; on a curve your own buy raises the price, so a fresh buy can show a gain you could not fully sell for.' }),
    h.length ? el('ul', { class: 'tr-minelist' }, h.map((x) => el('li', {},
      el('button', { type: 'button', class: 'tr-linkbtn', onclick: () => { document.querySelector('dialog[open]')?.close(); openDrawer(x.m) } }, `$${x.m.symbol}`),
      el('span', { text: `${tokens(x.units, S.health?.tokensPerUnit ?? 1)} units` }),
      el('b', { text: fmtXmr(x.value) }),
      el('span', { class: x.cost === null ? 'tr-dim' : x.value >= x.cost ? 'tr-up' : 'tr-down', text: x.cost === null ? 'bought elsewhere' : fmtChange(x.cost > 0n ? Number(((x.value - x.cost) * 10_000n) / x.cost) : 0) })))) : el('p', { text: 'No coins in this browser yet.' }),
    el('p', {}, el('a', { href: '/positions.html', text: 'All positions and receipts →' })))
}

/* ------------------------------------------------------------------ filters */
function setFilter(f) {
  S.prefs.filter = cleanFilter(f)
  savePrefs()
  $('#tr-filterbtn')?.setAttribute('aria-pressed', String(Object.keys(S.prefs.filter).filter((k) => k !== 'name').length > 0))
  render()
}
function openFilters() {
  const f = S.prefs.filter
  const LABELS = { minLiqXmr: 'Min liquidity (XMR)', maxTop10: 'Max top 10 (%)', maxCreatorPct: 'Max creator fee (%)', maxAgeMin: 'Max age (minutes)', minHolders: 'Min holders' }
  const nums = Object.keys(FILTER_FIELDS).map((k) => el('label', {}, LABELS[k], el('input', { inputmode: 'decimal', name: k, value: f[k] ?? '', autocomplete: 'off' })))
  const checks = [['hasSocials', 'Has at least one link'], ['hideLookalikes', 'Hide same-ticker lookalikes'], ['hideCrashed', 'Hide crashed coins'], ['hideReused', 'Hide reused logo or links']]
    .map(([k, t]) => el('label', { class: 'tr-check' }, el('input', { type: 'checkbox', name: k, checked: f[k] === true }), t))
  const name = el('input', { name: 'name', placeholder: 'Name to save as', value: f.name ?? '', autocomplete: 'off' })
  const read = () => {
    const out = {}
    for (const i of d.querySelectorAll('input')) out[i.name] = i.type === 'checkbox' ? i.checked : i.value
    return cleanFilter(out)
  }
  const saved = el('p', { class: 'tr-saved' }, S.prefs.saved.map((s) => el('button', { type: 'button', class: 'tr-chip', onclick: () => { setFilter(s); d.close() } }, s.name)))
  const d = dialog('tr-filt', 'Filters',
    el('p', { class: 'tr-dim', text: 'Applied to all three columns. Saved here in this browser.' }),
    el('div', { class: 'tr-grid2' }, nums), el('div', { class: 'tr-checks2' }, checks),
    S.prefs.saved.length ? [el('h3', { text: 'Saved sets' }), saved] : null,
    el('label', {}, 'Save as', name),
    el('div', { class: 'tr-actions' },
      el('button', { type: 'button', class: 'tr-ghost', onclick: () => { setFilter({}); d.close() } }, 'Clear'),
      el('button', { type: 'button', class: 'tr-ghost', onclick: (e) => { const link = `${location.origin}/terminal.html#f=${encodeFilter(read())}`; copyText(link, e.currentTarget) } }, 'Copy link'),
      el('button', { type: 'button', class: 'tr-ghost', onclick: () => { const r = read(); if (r.name) { S.prefs.saved = [...S.prefs.saved.filter((x) => x.name !== r.name), r].slice(-12); savePrefs() } setFilter(r); d.close() } }, 'Save'),
      el('button', { type: 'button', class: 'tr-primary', onclick: () => { setFilter(read()); d.close() } }, 'Apply')))
}

/* ------------------------------------------------------------------ alerts (this browser only) */
function notify(text, tag) {
  toast('info', text)
  if (S.prefs.notify && 'Notification' in globalThis && Notification.permission === 'granted') {
    try { new Notification('jamtis Terminal', { body: text, tag, silent: true }) } catch {}
  }
}
function setAlert(id, kind, level, on) {
  S.prefs.alerts = S.prefs.alerts.filter((a) => !(a.id === id && a.kind === kind))
  if (on) S.prefs.alerts.push({ id, kind, ...(level ? { level } : {}) })
  savePrefs()
  $('#tr-alertbtn')?.setAttribute('aria-pressed', String(S.prefs.alerts.length > 0))
}
const hasAlert = (id, kind) => S.prefs.alerts.some((a) => a.id === id && a.kind === kind)
function openAlerts() {
  const byId = new Map(S.view?.markets.map((m) => [m.assetId, m]) ?? [])
  const NAMES = { close: 'reaches 80% to its pool', graduated: 'reaches its pool', crash: 'crashes', above: 'goes above', below: 'goes below' }
  const perm = 'Notification' in globalThis ? Notification.permission : 'unsupported'
  const sw = el('button', { type: 'button', class: 'tr-switch', 'aria-pressed': String(S.prefs.notify && perm === 'granted'), onclick: async () => {
    if (!('Notification' in globalThis)) return toast('bad', 'This browser has no notifications. Alerts still show here on the page.')
    if (!S.prefs.notify) {
      const r = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission()
      S.prefs.notify = r === 'granted'
      if (r !== 'granted') toast('info', 'Notifications are blocked for this site. Alerts still show here on the page.')
    } else S.prefs.notify = false
    savePrefs()
    sw.setAttribute('aria-pressed', String(S.prefs.notify))
    sw.querySelector('b').textContent = S.prefs.notify ? 'On' : 'Off'
  } }, el('i', { 'aria-hidden': 'true' }), 'Browser notifications ', el('b', { text: S.prefs.notify && perm === 'granted' ? 'On' : 'Off' }))
  dialog('tr-alerts', 'Alerts',
    el('p', { class: 'tr-dim', text: 'Alerts live in this browser only and fire while this page is open. Nothing is sent to us or anyone else; no sound.' }),
    el('div', { class: 'tr-switches' }, sw),
    el('h3', { text: 'Your alerts' }),
    S.prefs.alerts.length ? el('ul', { class: 'tr-minelist' }, S.prefs.alerts.map((a) => el('li', {},
      el('span', { text: `$${byId.get(a.id)?.symbol ?? a.id.slice(0, 8)} ${NAMES[a.kind]}${a.level ? ` ${fmtNum(a.level)} XMR` : ''}` }),
      el('button', { type: 'button', class: 'tr-ghost', onclick: (e) => { setAlert(a.id, a.kind, a.level, false); e.currentTarget.closest('li').remove() } }, 'Remove')))) : el('p', { class: 'tr-dim', text: 'None yet. Open a coin and choose what to be told about.' }),
    el('p', { class: 'tr-dim', text: 'A pending buy also tells you when your deposit is ready to spend.' }))
}

/* ------------------------------------------------------------------ share links (no rewards attached) */
const shareUrl = (m) => `${location.origin}/terminal.html#coin=${m.assetId}`
let hashDone = false
function openFromHash() {
  if (hashDone || !S.view) return
  hashDone = true
  const h = new URLSearchParams(location.hash.slice(1))
  const f = h.get('f')
  if (f) {
    const dec = decodeFilter(f)
    if (dec) { setFilter(dec); toast('info', 'Filters from the link are on. Clear them in Filters.') }
  }
  const id = h.get('coin')
  const m = id && S.view.markets.find((x) => x.assetId === id)
  if (m) openDrawer(m)
}

/* ------------------------------------------------------------------ drawer tabs: trades and holders */
async function paintTrades(m, host, filter = 'all') {
  host.replaceChildren(el('p', { class: 'tr-dim', text: 'Loading trades…' }))
  let fills = []
  try { fills = (await getJson(`/api/tape?asset=${encodeURIComponent(m.assetId)}&limit=60`)).data.fills } catch (err) { host.replaceChildren(el('p', { class: 'tr-formerr', text: err.message })); return }
  const mine = loadNotes().filter((n) => n.assetId === m.assetId && n.units).map((n) => ({ units: String(n.units), at: Number(n.createdAt) }))
  const isMine = (f) => mine.some((n) => n.units === String(f.units) && Math.abs(Number(f.at) - n.at) < 60_000)
  const tpu = S.health?.tokensPerUnit ?? 1
  const rows = fills.filter((f) => filter === 'all' || (filter === 'mine' && isMine(f)) || filter === f.kind)
  const seg = el('div', { class: 'tr-seg', role: 'group', 'aria-label': 'Show trades' }, [['all', 'All'], ['buy', 'Buys'], ['sell', 'Sells'], ['mine', 'Mine']].map(([k, t]) => el('button', { type: 'button', 'aria-pressed': String(k === filter), onclick: () => paintTrades(m, host, k) }, t)))
  host.replaceChildren(seg,
    rows.length ? el('table', { class: 'tr-table' }, el('thead', {}, el('tr', {}, ['When', 'Side', 'Units', 'XMR', 'Price'].map((h) => el('th', { text: h })))),
      el('tbody', {}, rows.map((f) => el('tr', { class: isMine(f) ? 'is-mine' : '' }, el('td', { text: `${age(f.at)} ago` }), el('td', { class: f.kind === 'buy' ? 'tr-up' : 'tr-down', text: f.kind }), el('td', { text: tokens(f.units, tpu) }), el('td', { text: fmtXmr(f.atomic) }), el('td', { text: fmtXmr(f.pricePerUnit) }))))) : el('p', { class: 'tr-dim', text: filter === 'mine' ? 'No trades from this browser on this coin.' : 'No trades yet.' }),
    el('p', { class: 'tr-dim', text: 'Creator trades cannot be singled out: creator keys are not linked to trades on this book, by design. "Mine" is matched from this browser’s own notes.' }))
}
async function paintHolders(m, host, top = false) {
  host.replaceChildren(el('p', { class: 'tr-dim', text: 'Loading holders…' }))
  let data
  try { data = await api.holders(m.assetId, top ? 10 : 50, 0) } catch (err) { host.replaceChildren(el('p', { class: 'tr-formerr', text: err.message })); return }
  const seg = el('div', { class: 'tr-seg', role: 'group', 'aria-label': 'Show holders' }, [[false, 'All'], [true, 'Top 10']].map(([k, t]) => el('button', { type: 'button', 'aria-pressed': String(k === top), onclick: () => paintHolders(m, host, k) }, t)))
  const tpu = S.health?.tokensPerUnit ?? 1
  host.replaceChildren(seg,
    (data.holders ?? []).length ? el('ul', { class: 'tr-holders' }, data.holders.map((h) => el('li', {},
      el('span', { text: h.label }), el('span', { text: tokens(h.units, tpu) }), el('b', { text: `${fmtNum(Number(h.supplyPercent))}%` }),
      el('span', { class: 'tr-hbar', 'aria-hidden': 'true' }, el('i', { style: `width:${Math.min(100, Number(h.supplyPercent))}%` }))))) : el('p', { class: 'tr-dim', text: 'No holders yet.' }),
    el('p', { class: 'tr-dim', text: 'Aliases are per coin and per key: they cannot be followed across coins. Shares are of total supply.' }))
}

function editPresets() {
  const fields = S.prefs.presets.map((v, i) => el('label', {}, `Amount ${i + 1}`, el('input', { inputmode: 'decimal', value: v, name: `p${i}`, autocomplete: 'off' })))
  const conf = el('label', {}, 'Ask for a review above (XMR)', el('input', { inputmode: 'decimal', value: S.prefs.confirmAbove, name: 'conf', autocomplete: 'off' }))
  const msg = el('p', { class: 'tr-formerr', role: 'alert' })
  const dlg = el('dialog', { class: 'tr-dialog', 'aria-labelledby': 'tr-ed-h' },
    el('form', { method: 'dialog' },
      el('h2', { id: 'tr-ed-h', text: 'Quick-buy amounts' }),
      el('p', { class: 'tr-dim', text: 'Four amounts in XMR, up to 5 XMR each. Keys 1–4 pick them.' }),
      el('div', { class: 'tr-grid4' }, fields), conf, msg,
      el('div', { class: 'tr-actions' }, el('button', { value: 'cancel', class: 'tr-ghost', text: 'Cancel' }), el('button', { value: 'save', class: 'tr-primary', text: 'Save' }))))
  dlg.querySelector('form').addEventListener('submit', (e) => {
    if (e.submitter?.value !== 'save') return
    const vals = fields.map((f) => f.querySelector('input').value)
    const clean = sanitizePresets(vals)
    if (clean.join() !== vals.map((v) => { try { return formatXmr(parseXmr(v), 12) } catch { return 'x' } }).join()) {
      e.preventDefault()
      msg.textContent = 'Each amount must be a number above 0 and at most 5 XMR, like 0.05.'
      return
    }
    try {
      S.prefs.confirmAbove = formatXmr(parseXmr(conf.querySelector('input').value), 12)
    } catch {
      e.preventDefault()
      msg.textContent = 'The review limit must be a number above 0, like 0.1.'
      return
    }
    S.prefs.presets = clean
    savePrefs()
    build()
    render()
    paintTicker()
    if (S.health) paintReserve()
    paintBalance()
  })
  dlg.addEventListener('close', () => dlg.remove())
  document.body.append(dlg)
  dlg.showModal()
}

/* ------------------------------------------------------------------ dialogs */

function dialog(id, title, ...body) {
  const dlg = el('dialog', { class: 'tr-dialog tr-dialog-wide', 'aria-labelledby': `${id}-h` },
    el('div', { class: 'tr-dhead' }, el('h2', { id: `${id}-h`, text: title }), el('button', { type: 'button', class: 'tr-iconbtn', 'aria-label': 'Close', text: '×', onclick: () => dlg.close() })),
    ...body)
  dlg.addEventListener('close', () => dlg.remove())
  dlg.addEventListener('click', (e) => e.target === dlg && dlg.close())
  document.body.append(dlg)
  dlg.showModal()
  return dlg
}

function openHelp() {
  const keys = [['/', 'Search'], ['j  k', 'Move down / up a column'], ['h  l', 'Move between columns'], ['1–4', 'Pick a quick-buy amount'], ['b', 'Buy the selected coin with that amount'], ['o', 'Details of the selected coin (or click it)'], ['p', 'Privacy'], ['Esc', 'Close or clear']]
  dialog('tr-help', 'How the terminal works',
    el('div', { class: 'tr-guide' }, el('p', { text: 'Coins on the Monero side live in this book and settle in real XMR on Monero mainnet. No bridge, no wrapped token. The reserve badge shows XMR held against XMR owed, live.' })),
    el('h3', { text: 'Checked before every quick buy' }),
    el('ul', { class: 'tr-checks' },
      el('li', { text: `Your balance covers the amount, and the amount is between the book's minimum and 5 XMR.` }),
      el('li', { text: `A fresh quote from the book. Your buy is signed with a maximum price ${slippageLabel(slippageFor('instant'))} above it: if the price moves more, nothing is spent.` }),
      el('li', { text: `Buys above ${S.prefs.confirmAbove} XMR show a review with the fees first.` }),
      el('li', { text: 'Coins that take sealed bids or refund on a missed goal are paid per order instead, and say so.' }),
      el('li', { text: 'A coin whose price fell 50% or more against its high of the last 15 minutes shows "Fell n% in m min", and every buy of it asks first.' }),
      el('li', { text: 'No key or not enough XMR yet? Quick buy opens a sheet: make a key, send XMR, and the buy waits as a pending order. When the XMR is spendable you get a fresh price and one Confirm button. It never runs on its own.' })),
    el('h3', { text: 'Keyboard' }),
    el('dl', { class: 'tr-keylist' }, keys.flatMap(([k, v]) => [el('dt', {}, el('kbd', { text: k })), el('dd', { text: v })])),
    el('h3', { text: 'What the numbers mean' }),
    el('ul', { class: 'tr-checks' },
      el('li', { text: 'Holders and Top 10 count keys, not people: every buy gets its own key, so one person can be several holders.' }),
      el('li', { text: 'There is no "dev holds" figure here: creator keys are not linked to holdings, by design.' }),
      el('li', { text: 'The moon fills as a coin\u2019s curve fills. Full moon: it reached 10 XMR and moved into its own pool.' })))
}

function openPrivacy() {
  const on = bal.privacyMode()
  const toggle = el('button', { type: 'button', class: 'tr-switch', 'aria-pressed': String(on), onclick: () => {
    bal.setPrivacyMode(!bal.privacyMode())
    toggle.setAttribute('aria-pressed', String(bal.privacyMode()))
    toggle.querySelector('b').textContent = bal.privacyMode() ? 'On' : 'Off'
    paintPrivacy()
  } }, el('i', { 'aria-hidden': 'true' }), 'Max privacy mode ', el('b', { text: on ? 'On' : 'Off' }))
  const hide = el('button', { type: 'button', class: 'tr-switch', 'aria-pressed': String(S.prefs.hideAmounts), onclick: () => {
    S.prefs.hideAmounts = !S.prefs.hideAmounts
    savePrefs()
    hide.setAttribute('aria-pressed', String(S.prefs.hideAmounts))
    hide.querySelector('b').textContent = S.prefs.hideAmounts ? 'On' : 'Off'
    paintBalance()
  } }, el('i', { 'aria-hidden': 'true' }), 'Hide my balance on screen ', el('b', { text: S.prefs.hideAmounts ? 'On' : 'Off' }))
  dialog('tr-priv', 'Privacy',
    el('p', { class: 'tr-dim', text: 'What this changes is what this site does. It cannot change what your internet provider sees.' }),
    el('h3', { text: 'Always on, on the Monero side' }),
    el('ul', { class: 'tr-checks' },
      el('li', { text: 'Nothing on this page loads from anyone else: fonts, prices and coin data come from this server. No analytics, no outside images.' }),
      el('li', { text: 'Deposits and withdrawals are real Monero transactions, where amounts and addresses are hidden by the chain. Trades and holdings are records in this book, not on a public ledger.' })),
    el('div', { class: 'tr-switches' }, toggle, el('p', { class: 'tr-dim', text: 'Each buy gets its own one-time Monero address and nothing is kept in a balance here. Quick buys are off while it is on: you pay per order from the coin page.' }), hide, el('p', { class: 'tr-dim', text: 'Blurs your balance, for streaming or screen sharing.' })),
    el('h3', { text: 'What it cannot hide' }),
    el('ul', { class: 'tr-checks' },
      el('li', { text: 'This server sees your IP address and what you trade here. Use Tor Browser to hide your IP; this site works there on the Standard and Safer levels.' }),
      el('li', { text: 'Balances are custodial: this book holds the XMR. The reserve badge shows it is covered, right now.' })))
}

function paintPrivacy() {
  const b = $('#tr-privacy')
  if (!b) return
  const on = bal.privacyMode()
  b.setAttribute('aria-pressed', String(on))
  b.querySelector('.tr-iconlabel').textContent = on ? 'Privacy on' : 'Privacy'
}

/* ------------------------------------------------------------------ keyboard */

function cardsIn(colIdx) {
  return [...root.querySelectorAll(`[data-list="${COLS[colIdx][0]}"] .tr-card:not(.tr-skel)`)]
}
function focusCard() {
  const list = cardsIn(S.col)
  if (!list.length) return null
  S.idx = Math.max(0, Math.min(S.idx, list.length - 1))
  for (const c of root.querySelectorAll('.tr-card.is-sel')) c.classList.remove('is-sel')
  const c = list[S.idx]
  c.classList.add('is-sel')
  c.focus({ preventScroll: false })
  c.scrollIntoView({ block: 'nearest' })
  return c
}
let selAsset = null
function restoreFocus() {
  if (!selAsset) return
  const c = root.querySelector(`.tr-card[data-asset="${CSS.escape(selAsset)}"]`)
  if (!c) return
  c.classList.add('is-sel')
  if (document.activeElement === document.body) c.focus({ preventScroll: true })
}
root.addEventListener('focusin', (e) => {
  const c = e.target.closest?.('.tr-card')
  if (!c) return
  selAsset = c.dataset.asset
  const key = c.closest('[data-list]').dataset.list
  S.col = COLS.findIndex(([k]) => k === key)
  S.idx = cardsIn(S.col).indexOf(c)
})
root.addEventListener('click', (e) => {
  const c = e.target.closest?.('.tr-card')
  if (c && !e.target.closest('a,button')) {
    c.focus()
    const m = S.view?.markets.find((x) => x.assetId === c.dataset.asset)
    if (m) openDrawer(m)
  }
})

document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]') && e.key !== 'Escape') return
  const a = keyAction({ key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, targetTag: e.target?.tagName, editable: e.target?.isContentEditable })
  if (!a) return
  const sel = () => root.querySelector('.tr-card.is-sel') ?? null
  switch (a.type) {
    case 'search':
      e.preventDefault()
      $('#tr-q').focus()
      break
    case 'escape':
      if (document.activeElement === $('#tr-q')) {
        $('#tr-q').value = ''
        S.query = ''
        render()
        $('#tr-q').blur()
      }
      break
    case 'help':
      openHelp()
      break
    case 'privacy':
      openPrivacy()
      break
    case 'preset':
      pickPreset(a.index)
      break
    case 'move':
      e.preventDefault()
      if (root.querySelector('.tr-card.is-sel')) S.idx += a.dy
      focusCard()
      break
    case 'column': {
      e.preventDefault()
      S.col = (S.col + a.dx + COLS.length) % COLS.length
      if (matchMedia('(max-width: 900px)').matches) showCol(COLS[S.col][0])
      S.idx = 0
      focusCard()
      break
    }
    case 'buy': {
      const c = sel()
      const m = c && S.view?.markets.find((x) => x.assetId === c.dataset.asset)
      if (m) quickBuy(m)
      else toast('info', 'Pick a coin first: j and k move through a column.')
      break
    }
    case 'open': {
      const c = sel()
      const m = c && S.view?.markets.find((x) => x.assetId === c.dataset.asset)
      if (m) openDrawer(m)
      break
    }
  }
})

setInterval(() => {
  if (S.view && !document.hidden) {
    const live = $('#tr-live span')
    if (live && !S.error) {
      live.textContent = liveText()
      live.parentElement.dataset.state = Date.now() - S.at > 20_000 ? 'stale' : 'live'
    }
  }
}, 1000)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !S.live) poll()
})
bal.onBalance?.(() => paintBalance())
// A pending buy keeps its own slower check while its sheet is closed (the live
// view drives it otherwise). It only repaints; it never buys.
setInterval(() => { if (!document.hidden && loadPending()) paintPending() }, 15_000)

build()
paintColAmounts()
startLive()
pollSide()
paintPending()
