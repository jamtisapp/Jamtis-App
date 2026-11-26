import { $, $$, api, el, health, mountBanner, setStatus, tokens, xmr } from './core.js'
import { fundProgress, fundState, isCrowdfund } from './fund.js'
import { mountGuide } from './guide.js'

const list = $('#list')
const status = $('#status')
const stats = $('#boardstats')
const params = new URLSearchParams(location.search)
const FILTERS = ['all', 'fund', 'curve', 'pool']
const view = {
  filter: FILTERS.includes(params.get('show')) ? params.get('show') : 'all',
  q: params.get('q') ?? '',
  sort: 'new',
}
let last = null

const STATUS_LABEL = {
  awaiting_fee: 'Awaiting create fee',
  active: 'Live',
}

function initials(m) {
  return String(m.symbol || m.name || '?').replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase() || '?'
}

// Only art this server stores and serves is drawn. A creator's off-site URL
// would make every visitor's browser call that host, and leak their IP to it.
function avatar(m) {
  const url = m.identity?.logo?.url
  if (typeof url === 'string' && url.startsWith('/')) {
    return el('img', { class: 'xp-av', src: url, alt: '', width: '44', height: '44', loading: 'lazy' })
  }
  return el('span', { class: 'xp-av xp-av-text', 'aria-hidden': 'true', text: initials(m) })
}

function badge(m) {
  if (m.frozen) return el('span', { class: 'xp-badge xp-badge-bad', text: 'Frozen' })
  if (m.status !== 'active') return el('span', { class: 'xp-badge xp-badge-wait', text: STATUS_LABEL[m.status] ?? m.status.replace(/_/g, ' ') })
  if (isCrowdfund(m) && m.outcome === '') return el('span', { class: 'xp-badge xp-badge-fund', text: 'Crowdfund' })
  if (m.outcome === 'failed') return el('span', { class: 'xp-badge xp-badge-wait', text: 'Refunded' })
  return m.graduated
    ? el('span', { class: 'xp-badge xp-badge-pool', text: 'Pool' })
    : el('span', { class: 'xp-badge xp-badge-curve', text: 'New' })
}

/** A crowdfund is judged by its goal and deadline, not its price. */
function fundCard(m, info) {
  const f = fundProgress(m)
  const state = fundState(m, info.wallet?.height)
  return el(
    'a',
    { class: 'xp-coin xp-coin-fund', href: `/token.html?asset=${m.assetId}` },
    el(
      'span',
      { class: 'xp-coin-top' },
      avatar(m),
      el('span', { class: 'xp-coin-id' }, el('strong', { text: m.name }), el('small', { text: `$${m.symbol}` })),
      badge(m),
    ),
    m.identity?.tagline ? el('span', { class: 'xp-coin-tag', text: m.identity.tagline }) : null,
    el(
      'span',
      { class: 'xp-coin-price' },
      el('small', { text: 'Raised' }),
      el('b', { text: `${xmr(f.raised, { digits: 3 })} XMR` }),
      el('span', { class: 'xp-coin-of', text: `of ${xmr(f.goal, { digits: 3 })} XMR goal` }),
    ),
    el(
      'div',
      { class: 'xp-curve' },
      el(
        'span',
        {
          class: 'xp-track',
          role: 'progressbar',
          'aria-label': 'Progress to the goal',
          'aria-valuemin': '0',
          'aria-valuemax': '100',
          'aria-valuenow': f.pct.toFixed(1),
        },
        el('i', { style: `width:${f.pct}%` }),
      ),
      el('small', { text: `${f.pct.toFixed(0)}% of goal · ${state.text}` }),
    ),
    el('span', { class: 'xp-coin-foot' }, el('span', { text: 'Refunded in full if the goal is missed' })),
    m.status === 'active' && m.outcome === '' ? el('span', { class: 'xp-coin-buy', 'aria-hidden': 'true', text: 'Back this coin' }) : null,
  )
}

// XMR/USD from our own server (it fetches; the browser never calls an exchange).
let usdPerXmr = null
export async function loadUsd() {
  try {
    const d = await fetch('/api/xmrusd').then((r) => r.json()).then((j) => j.data)
    usdPerXmr = d?.available ? Number(d.usd) : null
  } catch {
    usdPerXmr = null
  }
}

function usd(atomic) {
  if (!usdPerXmr) return null
  const v = (Number(atomic) / 1e12) * usdPerXmr
  if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`
  return `$${v.toFixed(v >= 1 ? 0 : 2)}`
}

/** Market cap (price x total supply), fee and who the fee goes to, in one line each. */
function coinStats(m) {
  const mcapAtomic = BigInt(m.spotAtomic ?? 0) * BigInt(m.supply ?? 0)
  const f = m.fees ?? {}
  const total = Number(f.totalBps ?? m.feeSchedule?.totalBuyBps ?? 0)
  const creator = Number(f.creatorBps ?? 0)
  const holders = Number(f.toHolderRewardsBps ?? 0)
  const pct = (bps) => `${(bps / 100).toFixed(bps % 100 ? 2 : 0).replace(/\.?0+$/, '')}%`
  return el(
    'span',
    { class: 'xp-coin-stats' },
    el('span', {}, el('small', { text: 'MC' }), el('b', { text: usd(mcapAtomic) ?? `${xmr(mcapAtomic, { digits: 2 })} XMR` })),
    el('span', {}, el('small', { text: 'Fee' }), el('b', { text: pct(total) })),
    creator - holders > 0 ? el('span', { class: 'xp-pill-dev', text: `Dev ${pct(creator - holders)}` }) : null,
    holders > 0 ? el('span', { class: 'xp-pill-hold', text: `Holders ${pct(holders)}` }) : null,
  )
}

function marketCard(m, info) {
  if (isCrowdfund(m) && m.outcome !== 'succeeded') return fundCard(m, info)
  const progress = Math.min(100, Number(m.graduationProgressBps ?? 0) / 100)
  const curve = m.graduated
    ? el('div', { class: 'xp-curve xp-curve-done' }, el('small', { text: 'Trading in its pool' }))
    : el(
        'div',
        { class: 'xp-curve' },
        el(
          'span',
          {
            class: 'xp-track',
            role: 'progressbar',
            'aria-label': 'Progress to its trading pool',
            'aria-valuemin': '0',
            'aria-valuemax': '100',
            'aria-valuenow': progress.toFixed(1),
          },
          el('i', { style: `width:${progress}%` }),
        ),
        el('small', { text: `${progress.toFixed(1)}% of the way to its pool` }),
      )
  return el(
    'a',
    { class: 'xp-coin', href: `/token.html?asset=${m.assetId}` },
    el(
      'span',
      { class: 'xp-coin-top' },
      avatar(m),
      el('span', { class: 'xp-coin-id' }, el('strong', { text: m.name }), el('small', { text: `$${m.symbol}` })),
      badge(m),
    ),
    coinStats(m),
    curve,
  )
}

/** How far along a market is: a crowdfund toward its goal, a launch toward its pool. */
function along(m) {
  if (isCrowdfund(m) && m.outcome === '') return fundProgress(m).pct * 100
  return m.graduated ? -1 : Number(m.graduationProgressBps ?? 0)
}

function sortMarkets(markets) {
  const by = {
    reserve: (a, b) => (BigInt(b.reserveAtomic ?? 0) > BigInt(a.reserveAtomic ?? 0) ? 1 : BigInt(b.reserveAtomic ?? 0) < BigInt(a.reserveAtomic ?? 0) ? -1 : 0),
    progress: (a, b) => along(b) - along(a),
    new: (a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0),
  }
  return [...markets].sort(by[view.sort] ?? by.new)
}

function paintStats(markets, info) {
  if (!stats) return
  const live = markets.filter((m) => m.status === 'active')
  const funds = live.filter((m) => isCrowdfund(m) && m.outcome === '').length
  const pool = live.filter((m) => m.graduated).length
  const reserve = markets.reduce((s, m) => s + BigInt(m.reserveAtomic ?? 0), 0n)
  const net = info.simulated ? 'simulated wallet' : `Monero ${info.network}`
  stats.replaceChildren(
    el('span', {}, el('b', { text: String(live.length) }), ` live coin${live.length === 1 ? '' : 's'}`),
    el('span', {}, el('b', { text: String(funds) }), ` raising`),
    el('span', {}, el('b', { text: String(pool) }), ' in a pool'),
    el('span', {}, el('b', { text: `${xmr(reserve, { digits: 3 })} XMR` }), ' in coin reserves'),
    el('small', { class: 'xp-statsbar-src', text: `Source: this book's ledger (/api/tokens), ${net}` }),
  )
}

function paint() {
  if (!last) return
  const { info, markets } = last
  const q = view.q.trim().toLowerCase()
  const shown = sortMarkets(markets).filter((m) => {
    if (view.filter === 'fund' && !(isCrowdfund(m) && m.outcome === '')) return false
    if (view.filter === 'curve' && (m.graduated || m.status !== 'active' || (isCrowdfund(m) && m.outcome === ''))) return false
    if (view.filter === 'pool' && !m.graduated) return false
    if (q && !`${m.name} ${m.symbol}`.toLowerCase().includes(q)) return false
    return true
  })
  list.setAttribute('aria-busy', 'false')
  if (markets.length === 0) {
    list.replaceChildren(
      el(
        'div',
        { class: 'xp-empty' },
        el('strong', { text: 'No coins yet' }),
        el('p', { text: 'Nobody has started a coin on this book. Start one: name it, pick how it raises money, and pay the create fee in Monero.' }),
        el('a', { class: 'xp-btn xp-btn-primary', href: '/create.html', text: 'Start the first one' }),
      ),
    )
    return
  }
  if (shown.length === 0) {
    const reset = el('button', { type: 'button', text: 'Show every coin' })
    reset.addEventListener('click', () => {
      view.q = ''
      view.filter = 'all'
      $('#q').value = ''
      syncFilter()
      paint()
    })
    list.replaceChildren(
      el('div', { class: 'xp-empty' }, el('strong', { text: 'Nothing matches' }), el('p', { text: `No coin fits "${view.q || view.filter}".` }), reset),
    )
    return
  }
  list.replaceChildren(...shown.map((m) => marketCard(m, info)))
}

function syncFilter() {
  for (const b of $$('[data-filter]')) b.setAttribute('aria-pressed', String(b.dataset.filter === view.filter))
}

async function refresh() {
  try {
    const [info, markets] = await Promise.all([health(), api.tokens()])
    last = { info, markets }
    paintStats(markets, info)
    paint()
    setStatus(status, 'info', null)
  } catch (err) {
    list.setAttribute('aria-busy', 'false')
    if (!last) list.replaceChildren()
    if (stats) stats.textContent = 'The book could not be read.'
    setStatus(status, 'bad', `Could not load coins: ${err.message}`)
  }
}

async function paintSide() {
  let info
  try {
    info = await health()
  } catch {
    return
  }
  mountGuide($('#guide'), info)
  const s = info.solvency
  if (s?.heldAtomic != null && s?.requiredAtomic != null) {
    $('#proofline').textContent = s.solvent === true ? 'Yes: everything owed is covered. Check it yourself.' : 'Not fully right now. See the details.'
  }
}

for (const b of $$('[data-filter]')) {
  b.addEventListener('click', () => {
    view.filter = b.dataset.filter
    syncFilter()
    paint()
  })
}
syncFilter()
$('#q').value = view.q
$('#q').addEventListener('input', (e) => {
  view.q = e.target.value
  paint()
})
$('#sort').addEventListener('change', (e) => {
  view.sort = e.target.value
  paint()
})

await mountBanner()
paintSide()
await loadUsd()
setInterval(loadUsd, 120_000)
await refresh()
setInterval(refresh, 8000)
