// The trading terminal: the surface a trader can stay on all day.
//
// On a chain-based launchpad this page is five separate products — a pad, a
// router, a charting site, a screener and a terminal — because none of them owns
// the ledger, so each one reconstructs state it does not have. This book owns the
// ledger. Every fill, note, order and price is a row this server wrote, so the
// screener, the chart, the tape, the position and the solvency proof are all the
// same read of the same SQLite file, and they can live on one page.
//
// Rules this file keeps:
//   - Every number comes from an API response. Nothing is filled in to make the
//     layout look complete, and a market with two trades shows two candles.
//   - Loading, empty and error states everywhere, including "this market has
//     never traded", which is a real answer and not a failure.
//   - Money is BigInt until the moment it is formatted. The only place a price
//     becomes a float is inside the chart, which is WebGL and has no choice.
//   - Selling is irreversible, so it asks twice and never guesses an address.

import {
  $,
  ATOMIC,
  api,
  buildExit,
  buildOrder,
  buyLimitSentence,
  copy,
  el,
  health,
  loadNotes,
  minOutFromQuote,
  mountBanner,
  pct,
  saveNotes,
  sellFloorSentence,
  setSlippageFor,
  setStatus,
  slippageFor,
  slippageLabel,
  slippageWarning,
  tokens,
  xmr,
} from './core.js'
import { INTERVALS, LABELS, xmrpadFeed } from './feed-xmrpad.js'
import { mountPool } from './pool.js'
import { followUntilSellable, renderOrderTimeline } from './timeline.js'
import { amountLine, buddy, celebrate } from './fun.js'
import * as bal from './balance.js'
import { mountTerminalOrders } from './terminal-orders-ui.js'
import { effectivePriceAtomic, reviewFeeRows, reviewTransaction } from './transaction-review.js'

let proOrders = null

const pal = buddy(document.querySelector('#buddy'), { art: 'presenter', hello: 'Pick an amount and I\u2019ll get you an address.' })
const palSymbol = () => {
  try {
    return state.market?.symbol ?? ''
  } catch {
    return '' // state is declared further down; before that there is no market
  }
}
const palMin = () => {
  try {
    return Number(info?.minBuyAtomic ?? 0) / 1e12
  } catch {
    return 0
  }
}
for (const b of document.querySelectorAll('.xp-quick [data-amt]')) {
  b.addEventListener('click', () => {
    const input = document.querySelector('#amount')
    input.value = b.dataset.amt
    input.dispatchEvent(new Event('input', { bubbles: true }))
    for (const o of document.querySelectorAll('.xp-quick [data-amt]')) o.setAttribute('aria-pressed', String(o === b))
  })
}
document.querySelector('#amount').addEventListener('input', (e) => {
  if (e.isTrusted) {
    for (const o of document.querySelectorAll('.xp-quick [data-amt]')) o.setAttribute('aria-pressed', String(o.dataset.amt === e.target.value.trim()))
  }
  if (palSymbol()) pal.say(amountLine(e.target.value, palSymbol(), palMin()))
})
// The chart engine is imported on demand rather than at the top of this module,
// and the reason is the 687 KB of three.js behind it. As a static import, a
// download that fails — a slow link, a dropped connection, a blocked range —
// would stop this whole module from evaluating, and the screener, the tape and
// the trading panel would die with it over a chart.

const status = $('#status')
const info = await mountBanner()

// Every trade placed from the terminal is signed with venue 'terminal' and pays
// the terminal fee on top of the pad fee (docs/fees.md). The project page
// never signs it: trading there pays the pad fee only.
const VENUE = 'terminal'
const feeParts = (q) =>
  `pad fee ${xmr(BigInt(q.platformFeeAtomic ?? 0) + BigInt(q.creatorFeeAtomic ?? 0))} + terminal fee ${xmr(BigInt(q.terminalFeeAtomic ?? 0))}`
const marketLabel = () => state.market ? `${state.market.name ?? state.market.symbol} ($${state.market.symbol})` : 'Selected coin'
const feeReview = (quote, options) => reviewFeeRows(quote, xmr, options)

/* ----------------------------------------------------------------- helpers */

/** The routes core.js does not wrap. Same error shape as core.js's own. */
async function get(path) {
  let res
  try {
    res = await fetch(path)
  } catch (err) {
    throw new Error(`the book is unreachable (${err.message})`)
  }
  let body = null
  try {
    body = await res.json()
  } catch {
    throw new Error(`${path} returned a response that was not JSON (HTTP ${res.status})`)
  }
  if (!res.ok || body.success === false) {
    throw new Error(body?.error ?? `${path} failed with HTTP ${res.status}`)
  }
  return body.data
}

const screener = () => get('/api/screener')
const tape = (asset, limit = 50) => get(`/api/tape?asset=${encodeURIComponent(asset)}&limit=${limit}`)
const candles = (asset, interval, limit) =>
  get(`/api/candles?asset=${encodeURIComponent(asset)}&interval=${interval}&limit=${limit}`)
const rewards = (owner) => get(`/api/rewards?owner=${encodeURIComponent(owner)}`)
const liabilityRoot = () => get('/api/liability-root')

/** XMR string to atomic units, without ever touching a float. */
function toAtomic(input, what = 'amount') {
  const raw = String(input ?? '').trim()
  if (!raw) return null
  const m = /^(\d*)(?:\.(\d{0,12}))?$/.exec(raw)
  if (!m || (!m[1] && !m[2])) throw new Error(`${what} must be a number with at most 12 decimals`)
  return BigInt(m[1] || '0') * ATOMIC + BigInt((m[2] ?? '').padEnd(12, '0'))
}

const big = (v) => BigInt(v ?? 0)

/**
 * A change, rendered so it never depends on colour alone. The sign is always
 * printed, and the stylesheet underlines a rise and strikes through a fall, so
 * the two are still distinguishable in greyscale or with any colour vision.
 */
function direction(bps, { word = true, none = 'no trades' } = {}) {
  if (bps === null || bps === undefined) {
    return el('span', { class: 'dir dir-flat', text: none })
  }
  const v = BigInt(bps)
  const how = v > 0n ? 'up' : v < 0n ? 'down' : 'flat'
  const sign = v > 0n ? '+' : v < 0n ? '\u2212' : ''
  const abs = v < 0n ? -v : v
  return el('span', {
    class: `dir dir-${how}`,
    title: `${how} ${pct(abs)}`,
    text: `${sign}${pct(abs)}${word ? ` ${how}` : ''}`,
  })
}

const stamp = (ms) => new Date(Number(ms)).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'

function ago(ms) {
  if (!ms) return 'never'
  const s = Math.max(0, Math.round((Date.now() - Number(ms)) / 1000))
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86_400)}d ago`
}

/* ------------------------------------------------------------------- state */

const params = new URLSearchParams(location.search)
const state = {
  assetId: params.get('asset') ?? '',
  interval: INTERVALS.includes(params.get('interval')) ? params.get('interval') : '1h',
  // Once someone picks an interval, or arrives on a link that names one, this
  // page stops choosing for them.
  intervalPinned: INTERVALS.includes(params.get('interval')),
  // The classic candlestick chart first, the one traders read at a glance; the
  // 3D voxel chart is one tap away.
  mode: params.get('chart') === '3d' ? '3d' : '2d',
  style: 'candle',
  rows: [],
  filter: '',
  activityFilter: 'all',
  dataView: 'positions',
  returnView: 'chart',
  sort: 'volume',
  onlyLive: false,
  market: null,
  day: null,
  chart: null,
  chartFailed: false,
  poll: null,
  side: ['sell', 'pool'].includes(params.get('side')) ? params.get('side') : 'buy',
}

function pushUrl() {
  const q = new URLSearchParams()
  if (state.assetId) q.set('asset', state.assetId)
  if (state.side !== 'buy') q.set('side', state.side)
  q.set('interval', state.interval)
  history.replaceState(null, '', `${location.pathname}?${q}`)
}

/* ---------------------------------------------------------------- screener */

const SORTS = {
  volume: (a, b) => cmpBig(b.volumeAtomic, a.volumeAtomic),
  'change-up': (a, b) => cmpChange(b, a),
  'change-down': (a, b) => cmpChange(a, b),
  holders: (a, b) => b.holders - a.holders,
  graduation: (a, b) => cmpBig(b.graduationProgressBps, a.graduationProgressBps),
  price: (a, b) => cmpBig(b.spotAtomic, a.spotAtomic),
  trades: (a, b) => b.trades - a.trades,
  newest: (a, b) => Number(b.createdAt) - Number(a.createdAt),
}

const cmpBig = (x, y) => (big(x) < big(y) ? -1 : big(x) > big(y) ? 1 : 0)

/** A market that has not traded has no change, so it sorts after every market that has. */
function cmpChange(a, b) {
  if (a.changeBps === null && b.changeBps === null) return 0
  if (a.changeBps === null) return -1
  if (b.changeBps === null) return 1
  return cmpBig(a.changeBps, b.changeBps)
}

async function loadScreener() {
  try {
    const data = await screener()
    state.rows = data.markets
  } catch (err) {
    $('#marketlist').replaceChildren(el('p', { class: 'status status-bad', text: err.message }))
    $('#screenercount').textContent = 'unavailable'
    return false
  }
  if (state.rows.length === 0) {
    $('#marketlist').replaceChildren(
      el('p', {
        class: 'empty',
        text: 'This book has no coins yet, so there is nothing to trade or chart. The Create page starts one.',
      }),
    )
    $('#screenercount').textContent = '0 coins'
    return false
  }
  if (!state.rows.some((r) => r.assetId === state.assetId)) {
    // Default to the most active market rather than the newest: an empty market
    // is a bad first screen.
    state.assetId = [...state.rows].sort(SORTS.volume)[0].assetId
  }
  renderScreener()
  return true
}

function visibleRows() {
  const q = state.filter.trim().toLowerCase()
  return state.rows
    .filter((r) => !state.onlyLive || r.status === 'active')
    .filter(
      (r) =>
        !q ||
        r.symbol.toLowerCase().includes(q) ||
        r.name.toLowerCase().includes(q) ||
        r.assetId.toLowerCase().startsWith(q),
    )
    .sort(SORTS[state.sort] ?? SORTS.volume)
}

function renderScreener() {
  const host = $('#marketlist')
  // The ten-second refresh rebuilds this list. Rebuilding it under someone's
  // keyboard focus would throw them out of the row they were on, so a refresh
  // waits until they have moved away.
  if (document.activeElement?.classList?.contains('mrow')) return
  const rows = visibleRows()
  const total = state.rows.length
  $('#screenercount').textContent =
    rows.length === total
      ? `${total} coin${total === 1 ? '' : 's'}`
      : `${rows.length} of ${total} coins shown`
  if (rows.length === 0) {
    host.replaceChildren(
      el('p', {
        class: 'empty',
        text: state.filter
          ? `Nothing matches "${state.filter}".`
          : 'No coin matches this filter.',
      }),
    )
    return
  }
  host.replaceChildren(
    ...rows.map((r) => {
      const notLive = r.status !== 'active'
      const failed = r.outcome === 'failed'
      return el(
        'button',
        {
          type: 'button',
          class: 'mrow',
          'data-asset': r.assetId,
          'aria-pressed': String(r.assetId === state.assetId),
          onclick: () => selectAsset(r.assetId),
        },
        el(
          'span',
          { class: 'c sym' },
          r.symbol,
          el('em', { text: r.name }),
          failed
            ? el('span', { class: 'tag', text: 'closed, launch failed' })
            : notLive
              ? el('span', { class: 'tag', text: 'not live yet' })
              : null,
          // The list is where a buyer picks a market, so the two facts that
          // change which row they should pick are marked on the row itself.
          r.frozen ? el('span', { class: 'tag', text: 'frozen' }) : null,
          r.symbolClashCount > 0
            ? el('span', {
                class: 'tag',
                text: `${r.symbolClashCount} lookalike${r.symbolClashCount === 1 ? '' : 's'}`,
              })
            : null,
        ),
        el('span', { class: 'c' }, el('em', { text: 'price' }), `${xmr(r.spotAtomic, { digits: 8 })} XMR`),
        el('span', { class: 'c' }, el('em', { text: '24h' }), direction(r.changeBps, { word: false })),
        el(
          'span',
          { class: 'c' },
          el('em', { text: '24h vol' }),
          `${xmr(r.volumeAtomic, { digits: 4 })} XMR`,
        ),
        el('span', { class: 'c' }, el('em', { text: 'supporters' }), String(r.holders)),
        el(
          'span',
          { class: 'c' },
          el('em', { text: 'to trading pool' }),
          r.venueMode === 'curve' ? pct(r.graduationProgressBps) : 'in trading pool',
        ),
      )
    }),
  )
}

$('#search').addEventListener('input', (event) => {
  state.filter = event.currentTarget.value
  renderScreener()
})
$('#sortby').addEventListener('change', (event) => {
  state.sort = event.currentTarget.value
  renderScreener()
})
$('#onlylive').addEventListener('change', (event) => {
  state.onlyLive = event.currentTarget.checked
  renderScreener()
})

async function selectAsset(assetId) {
  // The project list is a drawer on desktop and a view on a phone: picking a
  // project closes it either way.
  if (app.dataset.view === 'markets') showView(state.returnView || 'chart')
  if (assetId === state.assetId) return
  state.assetId = assetId
  pushUrl()
  renderScreener()
  // The click that got here focused a row, so renderScreener held off; mark
  // the pick in place or the old row would stay highlighted.
  for (const b of document.querySelectorAll('#marketlist .mrow')) {
    b.setAttribute('aria-pressed', String(b.dataset.asset === assetId))
  }
  await selectMarket()
}

/* -------------------------------------------------------------- chart tools */

function buildIntervalChips() {
  $('#intervals').replaceChildren(
    ...INTERVALS.map((id) =>
      el('button', {
        type: 'button',
        class: 'chip',
        'data-interval': id,
        'aria-pressed': String(id === state.interval),
        'aria-label': `${id}, ${LABELS[id]} candles`,
        text: id,
        onclick: () => setResolution(id),
      }),
    ),
  )
}

function syncIntervalChips() {
  for (const b of document.querySelectorAll('#intervals .chip')) {
    b.setAttribute('aria-pressed', String(b.dataset.interval === state.interval))
  }
}

async function setResolution(id) {
  state.intervalPinned = true
  if (id === state.interval) return
  state.interval = id
  syncIntervalChips()
  pushUrl()
  showChartState('Loading candles…')
  // The feed reports its own summary when the load lands, and that is what
  // repaints the text alternative; nothing is cleared in the meantime.
  if (state.chart) await state.chart.setResolution(id)
  else if (state.chartFailed) await loadAltDirectly()
}

$('#modetoggle').addEventListener('click', async (event) => {
  const btn = event.currentTarget
  state.mode = state.mode === '3d' ? '2d' : '3d'
  // A toggle keeps one label; aria-pressed (and the pressed style) carries on/off.
  btn.setAttribute('aria-pressed', String(state.mode === '3d'))
  // 2D is the classic chart and 3D the voxel chart: two engines, so swap them.
  state.chart?.destroy()
  state.chart = null
  state.chartFailed = false
  showChartState('Loading candles…')
  await mountChart()
})

$('#chartstyle').addEventListener('change', (event) => {
  state.style = event.currentTarget.value
  state.chart?.setStyle({ type: state.style })
})

function showChartState(message, bad = false) {
  const node = $('#chartstate')
  node.textContent = message ?? ''
  node.classList.toggle('bad', Boolean(bad))
  node.hidden = !message
}

/* -------------------------------------------------------------- the chart */

/**
 * Hollow candles by default: a rising body is dimmed and a falling one solid, so
 * direction is carried by fill as well as hue. Every direction fact on this page
 * is also available as text, in the readout, the tape and the chart's text
 * alternative, so nothing here depends on telling red from green.
 */
const CHART_STYLE = { up: '#35c46a', down: '#ff4d4d', shape: 'box' }

const feed = xmrpadFeed({
  pollMs: 5000,
  onSummary: (data) => renderAlt(data),
  onTick: (data) => {
    if (data?.summary?.close !== undefined) paintLast(data.summary.close)
  },
  onError: () => {
    /* a single failed poll is not worth a banner; the next one recovers */
  },
})

/** True when this browser will give a page a WebGL context (some privacy browsers turn it off). */
function hasWebGL() {
  try {
    const c = document.createElement('canvas')
    return !!(c.getContext('webgl2') || c.getContext('webgl'))
  } catch {
    return false
  }
}

async function mountChart() {
  if (state.chart || state.chartFailed) return
  if (state.mode === '2d') return mountClassic()
  return mountVoxel()
}

const chartEvents = () => ({
  onReady: () => showChartState(null),
  onError: (err) => {
    if (err?.code === 'empty') {
      showChartState('No trades on this coin yet, so there are no candles to draw. The tape is empty for the same reason.')
    } else {
      showChartState(`The chart could not load: ${err?.message ?? err}`, true)
    }
  },
})

async function mountClassic() {
  try {
    const { createClassicChart } = await import('/js/classic-chart.js')
    const chart = await createClassicChart({
      el: $('#charthost'),
      symbol: state.assetId,
      resolution: state.interval,
      style: state.style,
      onSummary: (data) => renderAlt(data),
      onTick: (data) => {
        if (data?.summary?.close !== undefined) paintLast(data.summary.close)
      },
      ...chartEvents(),
    })
    if (state.mode !== '2d' || state.chart) chart.destroy()
    else state.chart = chart
  } catch (err) {
    state.chartFailed = true
    showChartState(`The chart could not load (${err?.message ?? err}). "This chart as text" below has the same numbers.`, true)
  }
}

async function mountVoxel() {
  // Checked before the 687 KB chart engine is fetched, so a browser without
  // WebGL downloads nothing it cannot use and says why in plain words.
  if (!hasWebGL()) {
    state.chartFailed = true
    showChartState(
      'This browser has WebGL turned off, so the chart cannot be drawn. Many privacy browsers and hardened settings do that on purpose. ' +
        'Everything else on this page still works, and "This chart as text" below has the same numbers.',
      true,
    )
    // The 2D button stays live: the classic chart needs no WebGL.
    return
  }
  let createVoxelChart
  try {
    ;({ createVoxelChart } = await import('/vendor/voxel/voxel-widget.js'))
  } catch (err) {
    state.chartFailed = true
    showChartState(
      `The chart engine did not load (${err?.message ?? err}). It is a 687 KB download and this one did not finish. ` +
        'Everything else on this page still works, and "This chart as text" below has the same numbers.',
      true,
    )
    // The 2D button stays live: the classic chart needs no WebGL.
    return
  }
  try {
    state.chart = createVoxelChart({
      el: $('#charthost'),
      source: feed,
      symbol: state.assetId,
      info: {}, // the candle route validates the asset, so resolve() is skipped
      resolution: state.interval,
      indicators: ['ema', 'vol'],
      mode: state.mode,
      bars: 300,
      style: { ...CHART_STYLE, type: state.style },
      showOHLC: true,
      onReady: () => showChartState(null),
      onError: (err) => {
        if (err?.code === 'empty') {
          showChartState(
            'No trades on this coin yet, so there are no candles to draw. The tape is empty for the same reason.',
          )
        } else {
          showChartState(`The chart could not load: ${err?.message ?? err}`, true)
        }
        renderAlt(null)
      },
      onSelect: () => {
        $('#chartalt').open = true
      },
    })
  } catch (err) {
    // No WebGL, or three.js failed. The rest of the page is still useful, so it
    // keeps working and this says what is missing instead of leaving a black box.
    state.chartFailed = true
    showChartState(
      `This browser could not start the 3D chart (${err?.message ?? err}). ` +
        'Everything else on this page still works, and "This chart as text" below has the same numbers.',
      true,
    )
    // The 2D button stays live: the classic chart needs no WebGL.
  }
}

/** Keeps the headline price in step with the chart's own polling. */
function paintLast(closeAtomic) {
  const node = $('#lastprice')
  if (node) node.textContent = `${xmr(closeAtomic)} XMR`
}

/* --------------------------------------------- the chart, as text (a11y) -- */

/**
 * A canvas cannot be read by a screen reader, and a chart nobody can read is not
 * a feature. This is the same window the chart drew, as a table, always present
 * rather than hidden behind a setting.
 */
function renderAlt(data) {
  const host = $('#chartalt-body')
  const box = $('#chartbox')
  const symbol = state.market?.symbol ?? 'this coin'
  if (!data || !data.candles?.length) {
    host.replaceChildren(
      el('p', {
        class: 'muted',
        text: state.market
          ? 'No candles for this coin and interval. The chart is empty because the book has no fills to draw, not because it failed.'
          : 'Loading…',
      }),
    )
    box.setAttribute('aria-label', `Price chart for ${symbol}: no candles yet.`)
    return
  }
  const s = data.summary
  const label = LABELS[data.interval] ?? data.interval
  const dl = el('dl', { class: 'kv' })
  for (const [k, v] of [
    ['Interval', `${label} candles`],
    ['Window', `${stamp(s.first)} to ${stamp(s.last)}`],
    ['Candles drawn', `${data.candles.length}, of which ${s.tradedCandles} contain trades`],
    ['Open', `${xmr(s.open)} XMR per unit`],
    ['Close, latest', `${xmr(s.close)} XMR per unit`],
    ['Highest', `${xmr(s.high)} XMR per unit`],
    ['Lowest', `${xmr(s.low)} XMR per unit`],
    ['Trades in this window', String(s.trades)],
    ['Volume in this window', `${xmr(s.volumeAtomic)} XMR`],
  ]) {
    dl.append(el('dt', { text: k }), el('dd', { text: v }))
  }
  dl.append(el('dt', { text: 'Change across the window' }), el('dd', {}, direction(s.changeBps)))
  host.replaceChildren(
    dl,
    el('p', {
      class: 'muted',
      text:
        `A flat candle with no volume means nothing traded in that ${label} bucket. ` +
        'The price is carried forward so the time axis stays evenly spaced, because a missing bucket would make the axis lie.',
    }),
  )
  paintLast(s.close)
  box.setAttribute(
    'aria-label',
    `Price chart for ${symbol}, ${label} candles. ` +
      `${data.candles.length} candles from ${stamp(s.first)} to ${stamp(s.last)}. ` +
      `Ranged between ${xmr(s.low)} and ${xmr(s.high)} XMR per unit, last ${xmr(s.close)}. ` +
      `${s.trades} trades in this window.`,
  )
}

/** Used when the chart never started: the text alternative still gets its data. */
async function loadAltDirectly() {
  if (!state.assetId) return
  try {
    renderAlt(await candles(state.assetId, state.interval, 300))
  } catch (err) {
    setStatus(status, 'bad', err.message)
  }
}

/* --------------------------------------------------------------- headline */

const venueWord = (m) =>
  m.venueMode === 'pool'
    ? 'pool from the first block'
    : m.graduated
      ? 'curve, now in its trading pool'
      : 'curve, not yet in its trading pool'

function renderHead() {
  const head = $('#head')
  const m = state.market
  head.setAttribute('aria-busy', 'false')
  // The trade pane can be the only thing on screen, so it names its own market
  // rather than relying on a header the viewer may have tabbed away from.
  $('#tradesymbol').textContent = m ? m.symbol : ''
  if (!m) {
    head.replaceChildren(el('p', { class: 'muted', text: 'No coin selected.' }))
    $('#mobile-market-symbol').textContent = 'Choose coin'
    $('#mobile-market-name').textContent = 'Search the coin book'
    $('#mobile-market-price').textContent = '—'
    $('#mobile-market-change').textContent = '—'
    return
  }
  const row = state.rows.find((r) => r.assetId === m.assetId)
  const gradPct = Number(m.graduationProgressBps ?? 0) / 100
  $('#mobile-market-symbol').textContent = `$${m.symbol}`
  $('#mobile-market-name').textContent = m.name ?? m.symbol
  $('#mobile-market-price').textContent = `${xmr(m.spotAtomic, { digits: 6 })} XMR`
  const mobileChange = $('#mobile-market-change')
  mobileChange.replaceChildren(direction(state.day && state.day.trades > 0 ? state.day.changeBps : null, { word: false }))
  // Below the desktop breakpoint the chart pane is the whole screen, and eight
  // metrics stacked above it leave the chart 140px tall. The three a trader
  // reads first stay; the rest are marked `metric-more`, hidden by CSS on narrow
  // screens, and are all present in full in the Stats tab one tap away.
  const metric = (k, ...v) =>
    el(
      'div',
      { class: 'metric metric-more' },
      el('span', { class: 'k', text: k }),
      el('span', { class: 'v' }, ...v),
    )
  const bigMetric = (k, node) =>
    el('div', { class: 'metric big' }, el('span', { class: 'k', text: k }), node)

  head.replaceChildren(
    ...[
      el(
        'div',
        { class: 'metrics' },
        el(
          'div',
          { class: 'metric big metric-id' },
          typeof m.identity?.logo?.url === 'string' && m.identity.logo.url.startsWith('/media/')
            ? el('img', { class: 'term-logo', src: m.identity.logo.url, alt: '', width: '40', height: '40' })
            : el('span', { class: 'term-logo term-logo-text', 'aria-hidden': 'true', text: String(m.symbol).slice(0, 2) }),
          el('span', { class: 'term-id' }, el('span', { class: 'v', text: m.symbol }), el('span', { class: 'k', text: m.name ?? '' })),
          el('span', { class: 'xp-stellar', id: 'termstellar', hidden: state.stellar?.assetId !== m.assetId || undefined, 'data-class': state.stellar?.cls ?? '', title: state.stellar?.hint ?? '', text: state.stellar?.assetId === m.assetId ? state.stellar.name : '' }),
        ),
        bigMetric('price', el('span', { class: 'v', id: 'lastprice', text: `${xmr(m.spotAtomic)} XMR` })),
        el(
          'div',
          { class: 'metric' },
          el('span', { class: 'k', text: '24h' }),
          el('span', { class: 'v' }, direction(state.day && state.day.trades > 0 ? state.day.changeBps : null)),
        ),
        metric('24h volume', state.day ? `${xmr(state.day.volumeAtomic, { digits: 4 })} XMR` : 'unknown'),
        el('div', { class: 'metric metric-more' }, el('span', { class: 'k', text: 'total volume' }), el('span', { class: 'v', id: 'totalvolume', text: state.totalVolume?.assetId === m.assetId ? state.totalVolume.text : '…' })),
        metric('supporters', row ? String(row.holders) : 'unknown'),
        metric('venue', venueWord(m)),
        metric(
          'to trading pool',
          m.venueMode === 'curve'
            ? `${gradPct.toFixed(1)}% of ${tokens(m.graduateAt, info.tokensPerUnit)}`
            : 'not applicable to a pool',
        ),
        metric('last trade', row?.lastTradeAt ? ago(row.lastTradeAt) : 'never traded'),
      ),
      el('p', { class: 'muted metric-more', style: 'margin:0', text: m.name }),
      m.venueMode === 'curve'
        ? el('div', { class: 'progress' }, el('i', { style: `width:${Math.min(100, gradPct)}%` }))
        : null,
      m.status !== 'active' && m.outcome !== 'failed'
        ? el('p', {
            class: 'status status-warn',
            style: 'margin:0',
            text: 'This coin is not live yet: its create fee has not confirmed, so buys are refused.',
          })
        : null,
      // A reorg froze this market. The strongest banner on the page, because
      // the reserve itself is in doubt until an operator has looked.
      m.frozen
        ? el('p', {
            class: 'status status-bad',
            style: 'margin:0',
            text: `Frozen: ${m.frozenReason}. Buying and selling are paused; holdings are untouched.`,
          })
        : null,
      // Another market could be mistaken for this one. The warning carries
      // the clashing assetIds, because the assetId is the only thing a buyer
      // can actually verify — the symbol is just a display string.
      m.symbolWarning
        ? el(
            'p',
            { class: 'status status-warn', style: 'margin:0' },
            el('span', { text: `${m.symbolWarning} ` }),
            el('span', {
              class: 'muted',
              text:
                'Clashing: ' +
                (m.symbolClashes ?? [])
                  .map((c) => `${c.symbol} (${c.assetId.slice(0, 8)}…, ${c.status})`)
                  .join(', ') +
                `. You are viewing ${m.assetId.slice(0, 8)}…`,
            }),
          )
        : null,
      m.outcome === 'failed'
        ? el('p', {
            class: 'status status-bad',
            style: 'margin:0',
            text: 'Closed: this coin missed its goal, every backer was refunded, and holdings on it are void. Buying and selling are both off.',
          })
        : null,
    ].filter(Boolean),
  )
}

/* ----------------------------------------------------- buy / sell pressure */

let pressureWindow = '24h'
let pressureTimer = null

async function renderPressure() {
  const host = $('#pfstats-body')
  if (!host) return
  clearTimeout(pressureTimer)
  if (!state.assetId) {
    host.replaceChildren(el('p', { class: 'muted', text: 'No coin selected.' }))
    return
  }
  const asked = `${state.assetId}|${pressureWindow}`
  let p
  try {
    p = await api.pressure(state.assetId, pressureWindow)
  } catch (err) {
    host.replaceChildren(el('p', { class: 'muted', text: `Could not load: ${err.message}` }))
    return
  }
  if (asked !== `${state.assetId}|${pressureWindow}`) return
  state.totalVolume = { assetId: state.assetId, text: `${xmr(p.totalVolumeAtomic, { digits: 4 })} XMR` }
  if (pressureWindow === '24h') {
    const { stellarClass } = await import('/js/stellar.js')
    const c = stellarClass(p)
    state.stellar = { assetId: state.assetId, name: c.name, hint: c.hint, cls: c.name.toLowerCase().replace(/\s+/g, '-') }
    const b = $('#termstellar')
    if (b) {
      b.textContent = c.name
      b.title = c.hint
      b.dataset.class = state.stellar.cls
      b.hidden = false
    }
  }
  const total = $('#totalvolume')
  if (total) total.textContent = state.totalVolume.text
  const buys = Number(p.buys)
  const sells = Number(p.sells)
  const bv = BigInt(p.buyVolumeAtomic)
  const sv = BigInt(p.sellVolumeAtomic)
  const share = (a, b) => (a + b > 0 ? (a / (a + b)) * 100 : 50)
  const volShare = bv + sv > 0n ? Number((bv * 10_000n) / (bv + sv)) / 100 : 50
  const bar = (pct, label) =>
    el('div', { class: 'pf-bar', role: 'img', 'aria-label': label }, el('i', { class: 'pf-bar-buy', style: `width:${pct}%` }), el('i', { class: 'pf-bar-sell', style: `width:${100 - pct}%` }))
  const pair = (leftK, leftV, rightK, rightV, pct, label) =>
    el(
      'div',
      { class: 'pf-pair' },
      el('div', { class: 'pf-pair-row' }, el('span', { class: 'pf-buy' }, el('b', { text: leftV }), ` ${leftK}`), el('span', { class: 'pf-sell' }, el('b', { text: rightV }), ` ${rightK}`)),
      bar(pct, label),
    )
  const change = p.changeBps === null ? null : Number(p.changeBps)
  host.replaceChildren(
    el(
      'div',
      { class: 'pf-top' },
      el('div', {}, el('span', { class: 'k', text: 'Price change' }), el('b', { class: change === null ? '' : change >= 0 ? 'pf-buy' : 'pf-sell', text: change === null ? 'no trades' : `${change >= 0 ? '+' : ''}${(change / 100).toFixed(1)}%` })),
      el('div', {}, el('span', { class: 'k', text: `Volume ${pressureWindow}` }), el('b', { text: `${xmr(p.volumeAtomic, { digits: 4 })} XMR` })),
      el('div', {}, el('span', { class: 'k', text: 'Total volume' }), el('b', { text: `${xmr(p.totalVolumeAtomic, { digits: 4 })} XMR` })),
    ),
    pair('buys', String(buys), 'sells', String(sells), share(buys, sells), `${buys} buys and ${sells} sells in ${pressureWindow}`),
    pair('buy vol', xmr(bv, { digits: 4 }), 'sell vol', xmr(sv, { digits: 4 }), volShare, `${xmr(bv)} XMR bought and ${xmr(sv)} XMR sold in ${pressureWindow}`),
    el('p', { class: 'muted pf-note', text: 'Counts trades, not people: every buy uses a fresh private key.' }),
  )
  pressureTimer = setTimeout(() => {
    if (!document.hidden) renderPressure().catch(() => {})
  }, 15_000)
}

for (const b of document.querySelectorAll('#pfstats .pf-windows button')) {
  b.addEventListener('click', () => {
    pressureWindow = b.dataset.window
    for (const o of document.querySelectorAll('#pfstats .pf-windows button')) o.setAttribute('aria-pressed', String(o === b))
    renderPressure().catch(() => {})
  })
}

/* ------------------------------------------------------------ market stats */

function renderStats() {
  const dl = $('#stats')
  const m = state.market
  if (!m) {
    dl.replaceChildren(el('dt', { text: 'Unavailable' }), el('dd', { text: 'no coin selected' }))
    return
  }
  const d = state.day
  const row = state.rows.find((r) => r.assetId === m.assetId)
  const traded = Boolean(d && d.trades > 0)
  const rows = [
    ['Status', m.status === 'active' ? 'live' : m.status.replace(/_/g, ' ')],
    ['Venue', venueWord(m)],
    ['Settlement', m.settlementMode === 'escrow' ? `escrow (${m.outcome || 'undecided'})` : 'instant'],
    ['Fill', m.fillMode === 'sealed' ? 'sealed bids' : 'continuous'],
    ['Spot price', `${xmr(m.spotAtomic)} XMR per unit`],
    ['Supporters with an unspent note', row ? String(row.holders) : 'unknown'],
    ['Units held by buyers', tokens(m.circulatingUnits, info.tokensPerUnit)],
    ['Total supply', tokens(m.supply, info.tokensPerUnit)],
    ['Value at spot', `${xmr(m.marketCapAtomic)} XMR`],
    // Liquidity means two different things depending on the venue, so it is
    // named for what it actually is rather than collapsed into one word.
    [
      m.graduated || m.venueMode === 'pool' ? 'Pool liquidity, reserve side' : 'Reserve backing the notes',
      `${xmr(m.reserveAtomic)} XMR`,
    ],
    ...(m.graduated || m.venueMode === 'pool'
      ? [['Pool liquidity, units side', tokens(m.poolUnits, info.tokensPerUnit)]]
      : []),
    ...(m.settlementMode === 'escrow' ? [['Held in escrow', `${xmr(m.escrowAtomic)} XMR`]] : []),
    ['Trades, all time', row ? String(row.tradesAllTime) : 'unknown'],
    ['Trades in the last 24h', d ? String(d.trades) : 'unknown'],
    ['Volume in the last 24h', d ? `${xmr(d.volumeAtomic)} XMR` : 'unknown'],
    ['Range in the last 24h', traded ? `${xmr(d.low)} to ${xmr(d.high)} XMR` : 'no trades to range'],
    ['Last trade', row?.lastTradeAt ? `${ago(row.lastTradeAt)} (${stamp(row.lastTradeAt)})` : 'never'],
    ['Created', stamp(m.createdAt)],
    ['Asset id', m.assetId],
  ]
  dl.replaceChildren()
  for (const [k, v] of rows) dl.append(el('dt', { text: k }), el('dd', { class: 'long', text: v }))
  dl.append(
    el('dt', { text: 'Full coin page' }),
    el(
      'dd',
      {},
      el('a', {
        href: `/token.html?asset=${encodeURIComponent(m.assetId)}`,
        text: 'receipts, escrow detail and mode notes',
      }),
    ),
  )
}

/* -------------------------------------------------------------------- tape */

async function renderTape() {
  const body = $('#tape')
  if (!state.assetId) return
  try {
    const { fills } = await tape(state.assetId, 50)
    const visible = state.activityFilter === 'all' ? fills : fills.filter((fill) => fill.kind === state.activityFilter)
    if (visible.length === 0) {
      body.replaceChildren(
        el('tr', {}, el('td', {
          colspan: '6',
          text: fills.length === 0 ? 'No trades on this coin yet.' : `No ${state.activityFilter} fills match this filter.`,
        })),
      )
      return
    }
    body.replaceChildren(
      ...visible.map((f) =>
        el(
          'tr',
          {},
          el(
            'td',
            {},
            el('span', { class: f.kind === 'buy' ? 'side side-buy' : 'side side-sell', text: f.kind }),
          ),
          el('td', { text: tokens(f.units, info.tokensPerUnit) }),
          el('td', { text: xmr(f.atomic) }),
          el('td', { text: xmr(f.pricePerUnit) }),
          el('td', { text: f.venue }),
          el('td', { text: String(f.height) }),
        ),
      ),
    )
  } catch (err) {
    body.replaceChildren(el('tr', {}, el('td', { colspan: '6', text: err.message })))
  }
}

/* ------------------------------------------------- notes, position, selling */

/**
 * The notes this device holds on this market, checked against the book. One read
 * feeds both the position summary and the sell list, so the two can never
 * disagree about what is sellable.
 */
async function readNotes() {
  const local = loadNotes().filter((n) => n.assetId === state.assetId)
  if (local.length === 0) return { local, rows: [], units: 0n, pending: 0 }
  const byOwner = new Map()
  for (const n of local) {
    if (!byOwner.has(n.ownerPk)) byOwner.set(n.ownerPk, api.notes(n.ownerPk).catch(() => []))
  }
  const server = new Map()
  for (const [pk, promise] of byOwner) {
    for (const row of await promise) server.set(`${pk}:${row.rho}`, row)
  }
  const rows = []
  let units = 0n
  let pending = 0
  for (const note of local) {
    const row = server.get(`${note.ownerPk}:${note.rho}`)
    if (!row) {
      pending += 1
      continue
    }
    rows.push({ note, units: BigInt(row.units), spent: row.spent })
    if (!row.spent) units += BigInt(row.units)
  }
  return { local, rows, units, pending }
}

async function renderPositionAndSells() {
  const posHost = $('#position')
  const sellHost = $('#selllist')
  if (!state.assetId) {
    posHost.replaceChildren(el('p', { class: 'muted', text: 'No coin selected.' }))
    sellHost.replaceChildren(el('li', { class: 'empty', text: 'No coin selected.' }))
    renderBrowserActivity(null)
    return
  }
  posHost.replaceChildren(el('p', { class: 'muted', text: 'Checking the book…' }))
  let data
  try {
    data = await readNotes()
  } catch (err) {
    posHost.replaceChildren(el('p', { class: 'status status-bad', text: err.message }))
    sellHost.replaceChildren(el('li', { class: 'empty', text: err.message }))
    $('#browseractivity').replaceChildren(el('p', { class: 'status status-bad', text: `Browser activity is unavailable: ${err.message}` }))
    return
  }

  renderBrowserActivity(data)

  if (data.local.length === 0) {
    posHost.replaceChildren(
      el('p', {
        class: 'muted',
        text: 'No notes for this coin on this device. Each buy makes its own note, kept in this browser and recoverable from the key on the Wallet page.',
      }),
    )
    sellHost.replaceChildren(
      el('li', {
        class: 'empty',
        text: 'Nothing to sell on this coin from this device.',
      }),
    )
    return
  }

  const unspent = data.rows.filter((r) => !r.spent)
  const dl = el('dl', { class: 'kv' })
  for (const [k, v] of [
    ['Units held', tokens(data.units, info.tokensPerUnit)],
    ['Sellable notes', String(unspent.length)],
    ['Notes already sold', String(data.rows.length - unspent.length)],
    ['Orders not filled yet', String(data.pending)],
  ]) {
    dl.append(el('dt', { text: k }), el('dd', { text: v }))
  }
  // What the whole position is worth if it were sold now, quoted by the book.
  const valueLine = el('p', { class: 'muted', text: data.units > 0n ? 'Valuing the position…' : '' })
  posHost.replaceChildren(dl, valueLine)
  if (data.units > 0n) {
    api
      .quoteSell(state.assetId, data.units, VENUE)
      .then((q) => {
        valueLine.textContent = q.payable
          ? `Selling all of it now would pay ${xmr(q.payoutAtomic)} XMR (${xmr(q.grossAtomic)} gross, ${feeParts(q)}, ${xmr(q.exitFeeAtomic)} exit fee). A quote, not a promise.`
          : 'Selling all of it now would pay nothing: the proceeds do not cover the exit fee.'
      })
      .catch((err) => (valueLine.textContent = err.message))
  }

  state.balDefault = await bal.balanceIsDefault()
  if (state.balDefault && !bal.lastBalance()) await bal.readBalance().catch(() => null)
  renderSellList(unspent)
}

function renderBrowserActivity(data) {
  const host = $('#browseractivity')
  if (!data) {
    host.replaceChildren(el('p', { class: 'muted', text: 'No coin selected.' }))
    return
  }
  const active = data.rows.filter((row) => !row.spent)
  const sold = data.rows.filter((row) => row.spent)
  const dl = el('dl', { class: 'browser-activity-list' })
  for (const [label, value] of [
    ['Notes saved for this coin', String(data.local.length)],
    ['Active notes found in the book', String(active.length)],
    ['Units held by active notes', tokens(data.units, info.tokensPerUnit)],
    ['Notes already spent', String(sold.length)],
    ['Saved notes awaiting a book match', String(data.pending)],
  ]) {
    dl.append(el('div', {}, el('dt', { text: label }), el('dd', { text: value })))
  }
  host.replaceChildren(
    dl,
    el('p', {
      class: 'muted',
      text: 'Coin-scoped snapshot from keys saved in this browser. It does not search for or link wallets across coins.',
    }),
  )
}

let holderOffset = 0
let holderAsset = ''
let holderBusy = false

async function renderHolders(reset = false) {
  if (!state.assetId || holderBusy) return
  const body = $('#holders')
  const more = $('#holdersmore')
  const statusNode = $('#holdersstatus')
  if (reset || holderAsset !== state.assetId) {
    holderAsset = state.assetId
    holderOffset = 0
    body.replaceChildren(el('tr', {}, el('td', { colspan: '3', text: 'Loading coin holders…' })))
  }
  holderBusy = true
  more.disabled = true
  setStatus(statusNode, 'info', '')
  try {
    const assetAtStart = state.assetId
    const data = await api.holders(assetAtStart, 50, holderOffset)
    if (assetAtStart !== state.assetId) return
    if (holderOffset === 0) body.replaceChildren()
    $('#holderstats').replaceChildren(
      el('dt', { text: 'Coin holders' }), el('dd', { text: String(data.holderCount) }),
      el('dt', { text: 'Units held' }), el('dd', { text: `${data.ledgerUnits} of ${data.supplyUnits}` }),
      el('dt', { text: 'Largest holder of this coin' }), el('dd', {
        text: data.concentration.topHolder
          ? `${data.concentration.topHolder.units} units · ${data.concentration.topHolder.supplyPercent}% of supply`
          : 'None yet',
      }),
    )
    if (data.empty) body.replaceChildren(el('tr', {}, el('td', { colspan: '3', text: data.emptyMessage })))
    else body.append(...data.holders.map((holder) => el('tr', {},
      el('td', { text: holder.label }),
      el('td', { text: holder.units }),
      el('td', { text: `${holder.supplyPercent}%` }),
    )))
    holderOffset = data.page.nextOffset ?? 0
    more.hidden = data.page.nextOffset === null
  } catch (err) {
    if (holderOffset === 0) body.replaceChildren(el('tr', {}, el('td', { colspan: '3', text: 'Holder data is unavailable.' })))
    setStatus(statusNode, 'bad', `Could not load coin holders: ${err.message}`)
  } finally {
    holderBusy = false
    more.disabled = false
  }
}

/** One place decides whether selling is allowed, so buttons and copy agree. */
function sellBlockReason() {
  const m = state.market
  if (!m) return 'Still loading this coin.'
  if (m.frozen) {
    return `Frozen: ${m.frozenReason}. Selling is paused — your notes are untouched and exit normally once the freeze is resolved.`
  }
  if (m.outcome === 'failed') {
    return 'This coin missed its goal. Every backer was refunded and these holdings are void, so there is nothing to sell.'
  }
  if (m.settlementMode === 'escrow' && m.outcome === '') {
    return `Selling is disabled until this coin is decided. It needs ${tokens(m.goalUnits, info.tokensPerUnit)} units of ${m.symbol} sold before height ${m.deadlineHeight}; until then every payment is held in escrow, not spent.`
  }
  return ''
}

function renderSellList(unspent) {
  const host = $('#selllist')
  if (unspent.length === 0) {
    host.replaceChildren(
      el('li', {
        class: 'empty',
        text: 'No unspent note on this coin. A note holds units once its payment confirms, and selling spends it whole.',
      }),
    )
    return
  }
  const blocked = sellBlockReason()
  host.replaceChildren(
    ...unspent.map(({ note, units }) => {
      const short = note.rho.slice(0, 12)
      const payout = el('input', {
        id: `payout-${short}`,
        autocomplete: 'off',
        placeholder: 'Your own Monero address',
      })
      const floor = el('input', {
        id: `floor-${short}`,
        inputmode: 'decimal',
        autocomplete: 'off',
        placeholder: `Minimum XMR to accept (default: the quote less ${slippageLabel(slippageFor('instant'))})`,
      })
      const quoteLine = el('p', {
        class: 'muted',
        text: blocked ? 'Not quoting: selling is off on this coin.' : 'Quoting…',
      })
      const button = el('button', { class: 'row', type: 'button', text: `Sell ${tokens(units, info.tokensPerUnit)} units` })
      button.addEventListener('click', async () => {
        const ss = $('#sellstatus')
        const stillBlocked = sellBlockReason()
        if (stillBlocked) {
          setStatus(ss, 'warn', stillBlocked)
          button.disabled = true
          return
        }
        if (!payout.value.trim()) {
          setStatus(ss, 'bad', 'A sell needs a payout address: the book will not hold the proceeds for you.')
          payout.setAttribute('aria-invalid', 'true')
          payout.focus()
          return
        }
        payout.removeAttribute('aria-invalid')
        button.disabled = true
        try {
          const typedFloor = toAtomic(floor.value, 'minimum')
          const fresh = await api.quoteSell(state.assetId, units, VENUE)
          if (!fresh.payable) throw new Error('This sale would pay nothing right now: the proceeds do not cover the exit fee.')
          const minimum = typedFloor !== null && typedFloor > 0n ? typedFloor : minOutFromQuote(fresh.payoutAtomic, slippageFor('instant'))
          const per = effectivePriceAtomic(fresh.payoutAtomic, units)
          const accepted = await reviewTransaction({
            project: marketLabel(),
            action: 'Sell to a Monero address',
            rows: [
              ['Units sold', `${tokens(units, info.tokensPerUnit)} units`],
              ['Estimated output', `${xmr(fresh.payoutAtomic)} XMR`],
              ...(per === null ? [] : [['Effective price', `≈ ${xmr(per)} XMR per unit`]]),
              ...feeReview(fresh, { includeExit: true }),
              ['Price floor', `${xmr(minimum)} XMR total`],
              ['Payout destination', payout.value.trim()],
              ['Refund', 'Not applicable; a rejected sale leaves the note unspent'],
              ['Minimum received', `${xmr(minimum)} XMR or the sale is refused`],
            ],
            consequence: 'This spends the whole note and cannot be undone after acceptance.',
            confirmLabel: `Sell ${tokens(units, info.tokensPerUnit)} units`,
          })
          if (!accepted) return
          setStatus(ss, 'info', 'Signing the exit…')
          const op = await buildExit({
            note,
            units,
            minProceeds: minimum,
            quotedPayoutAtomic: BigInt(fresh.payoutAtomic),
            payoutTo: payout.value.trim(),
            venue: VENUE,
          })
          const result = await api.submitExit(op)
          setStatus(
            ss,
            result.status === 'paid' ? 'good' : 'warn',
            result.status === 'paid'
              ? `Sold. ${xmr(result.payoutAtomic)} XMR sent to ${result.payoutTo} (tx ${String(result.txid).slice(0, 12)}…).`
              : `Recorded, but the payout failed: ${result.reason}. The book owes it and reports it as an undelivered payout below.`,
          )
          await refreshMarket()
          await Promise.all([renderTape(), renderPositionAndSells(), renderRewards(), renderProof(), loadScreener()])
        } catch (err) {
          setStatus(ss, 'bad', err.message)
        } finally {
          button.disabled = sellBlockReason() !== ''
        }
      })
      if (blocked) button.disabled = true
      else {
        api
          .quoteSell(state.assetId, units, VENUE)
          .then((q) => {
            quoteLine.textContent = q.payable
              ? `Would pay ${xmr(q.payoutAtomic)} XMR now (${xmr(q.grossAtomic)} gross, ${feeParts(q)}, ${xmr(q.exitFeeAtomic)} exit fee). ` +
                sellFloorSentence(xmr(minOutFromQuote(q.payoutAtomic, slippageFor('instant'))))
              : 'Would pay nothing right now: the proceeds do not cover the exit fee.'
            if (!q.payable) button.disabled = true
          })
          .catch((err) => (quoteLine.textContent = err.message))
      }
      const toAddress = [el('label', { for: payout.id, text: 'Payout address (required)' }), payout, el('label', { for: floor.id, text: 'Price floor (optional)' }), floor, button]
      let viaBalance = []
      if (state.balDefault) {
        // Default: sell into the balance, instantly and with no network fee.
        const toBal = el('button', { type: 'button', class: 'primary row', text: `Sell ${tokens(units, info.tokensPerUnit)} to my balance` })
        const wait = el('p', { class: 'xb-countdown', hidden: true, 'aria-live': 'polite' })
        let stop = null
        const waitFor = (blocks) => {
          toBal.disabled = true
          wait.hidden = false
          stop?.()
          stop = bal.countdown(wait, blocks, { note, done: () => {
            wait.hidden = true
            toBal.disabled = sellBlockReason() !== ''
          } })
        }
        toBal.disabled = blocked !== ''
        toBal.addEventListener('click', async () => {
          const ss = $('#sellstatus')
          const stillBlocked = sellBlockReason()
          if (stillBlocked) {
            setStatus(ss, 'warn', stillBlocked)
            return
          }
          toBal.disabled = true
          try {
            const q = await api.quoteSell(state.assetId, units, VENUE)
            if (BigInt(q.netAtomic ?? q.payoutAtomic) <= 0n) throw new Error('This sale would credit nothing after pad and terminal trading fees.')
            const net = BigInt(q.netAtomic ?? q.payoutAtomic)
            const minimum = minOutFromQuote(net, slippageFor('instant'))
            const per = effectivePriceAtomic(net, units)
            const accepted = await reviewTransaction({
              project: marketLabel(),
              action: 'Sell to XMR balance',
              rows: [
                ['Units sold', `${tokens(units, info.tokensPerUnit)} units`],
                ['Estimated balance credit', `${xmr(net)} XMR`],
                ...(per === null ? [] : [['Effective price', `≈ ${xmr(per)} XMR per unit`]]),
                ...feeReview(q),
                ['Price protection', slippageLabel(slippageFor('instant'))],
                ['Refund', 'Not applicable; a rejected sale leaves the note unspent'],
                ['Minimum received', `${xmr(minimum)} XMR or the sale is refused`],
              ],
              consequence: 'This spends the whole note. XMR is credited internally; no withdrawal or network fee applies now.',
              confirmLabel: `Sell ${tokens(units, info.tokensPerUnit)} units to balance`,
            })
            if (!accepted) {
              toBal.disabled = false
              setStatus(ss, 'info', '')
              return
            }
            setStatus(ss, 'info', 'Selling into your balance…')
            const r = await bal.sellToBalance({ note, units, assetId: state.assetId, quote: q, venue: VENUE })
            setStatus(ss, 'good', `Sold. ${xmr(r.creditedAtomic)} XMR added to your balance.`)
            await refreshMarket()
            await Promise.all([renderTape(), renderPositionAndSells(), renderRewards(), renderProof(), loadScreener()])
          } catch (err) {
            if (err.blocks) {
              setStatus(ss, 'info', '')
              waitFor(err.blocks)
            } else {
              setStatus(ss, 'bad', bal.plain(err))
              toBal.disabled = false
            }
          }
        })
        const waitBlocks = bal.noteWaitBlocks(note)
        if (waitBlocks > 0 && !blocked) waitFor(waitBlocks)
        viaBalance = [toBal, wait, el('details', { class: 'xb-sellalt' }, el('summary', { text: 'Send to a Monero address instead' }), ...toAddress)]
      }
      return el(
        'li',
        {},
        el('div', {}, el('b', { text: tokens(units, info.tokensPerUnit) }), ' units'),
        el('div', { class: 'muted', text: `note ${short}…` }),
        quoteLine,
        ...(state.balDefault ? viaBalance : toAddress),
        blocked ? el('p', { class: 'status status-warn', text: blocked }) : null,
      )
    }),
  )
}

/* ---------------------------------------------------------------- rewards */

async function renderRewards() {
  const host = $('#rewardsbody')
  const local = loadNotes().filter((n) => n.assetId === state.assetId)
  if (local.length === 0) {
    host.replaceChildren(
      el('p', {
        class: 'muted',
        text: 'Buy once on this coin to start earning points.',
      }),
    )
    return
  }
  const newest = local.reduce((a, b) => ((b.createdAt ?? 0) > (a.createdAt ?? 0) ? b : a))
  host.replaceChildren(el('p', { class: 'muted', text: 'Loading…' }))
  let r
  try {
    r = await rewards(newest.ownerPk)
  } catch (err) {
    host.replaceChildren(el('p', { class: 'status status-bad', text: err.message }))
    return
  }
  const dl = el('dl', { class: 'kv' })
  for (const [k, v] of [
    ['Points', String(r.points)],
    ['Tier', r.tier],
    // No market in context here: these are on the fee new markets are
    // created with. Each coin keeps its own; its trade page shows that one.
    ['Base buy fee (new coins)', pct(BigInt(r.platformBps ?? info.fees.buyBps))],
    ['Your effective buy fee (new coins)', pct(r.effectiveBuyFeeBps)],
    ['Fee discount', pct(r.feeDiscountBps)],
    ['Buying streak', `${r.streakDays} day${Number(r.streakDays) === 1 ? '' : 's'}`],
    [
      'Next tier',
      r.nextTier ? `${r.nextTier}, ${String(r.pointsToNextTier)} points away` : 'none, this is the top tier',
    ],
    ['Key these points belong to', `${newest.ownerPk.slice(0, 12)}…`],
  ]) {
    dl.append(el('dt', { text: k }), el('dd', { text: v }))
  }
  host.replaceChildren(
    dl,
    el('p', {
      class: 'warnbox',
      text: r.note ?? 'Points set a fee discount and a tier. They are never redeemable for Monero.',
    }),
  )
}

/* ------------------------------------------------- solvency and liability */

async function renderProof() {
  const dl = $('#solvency')
  if (!state.assetId) {
    dl.replaceChildren(el('dt', { text: 'Unavailable' }), el('dd', { text: 'no coin selected' }))
  } else {
    dl.replaceChildren(el('dt', { text: 'Loading…' }), el('dd', { text: '' }))
    try {
      const s = await api.solvency(state.assetId)
      const outcomeWords = {
        undecided: 'undecided, the money is held and not spent',
        succeeded: 'succeeded, the escrow was released into the reserve',
        failed: 'failed, every backer was refunded',
        'n/a': 'not an escrow launch',
      }
      const rows = [
        ['Reserve held', `${xmr(s.reserveAtomic)} XMR`],
        ['Units outstanding', tokens(s.outstandingUnits, info.tokensPerUnit)],
        ['If every supporter exited now', `${xmr(s.collectiveExitAtomic)} XMR`],
        ['Shortfall', `${xmr(s.shortfallAtomic)} XMR`],
        ['Solvent', s.solvent ? 'yes, the reserve covers a simultaneous exit' : 'NO'],
        ['Held in escrow, owed back if the launch fails', `${xmr(s.escrowHeldAtomic)} XMR`],
        ['Escrow outcome', outcomeWords[s.escrowOutcome] ?? s.escrowOutcome],
        ['Payouts owed but not delivered', `${xmr(s.undeliveredPayoutsAtomic)} XMR`],
        ['Change too small to send back', `${xmr(s.unreturnedChangeAtomic)} XMR`],
        ['Fees taken by the operator', `${xmr(s.operatorFeesAtomic)} XMR`],
        ['Wallet should hold at least', `${xmr(s.walletShouldHoldAtLeastAtomic)} XMR`],
      ]
      dl.replaceChildren()
      for (const [k, v] of rows) dl.append(el('dt', { text: k }), el('dd', { text: v }))
      if (!s.solvent) {
        dl.append(
          el('dt', { text: 'Warning' }),
          el('dd', { text: 'The reserve does not cover a simultaneous exit. Do not buy.' }),
        )
      }
    } catch (err) {
      dl.replaceChildren(el('dt', { text: 'Unavailable' }), el('dd', { text: err.message }))
    }
  }

  const ldl = $('#liability')
  const note = $('#liabilitynote')
  ldl.replaceChildren(el('dt', { text: 'Loading…' }), el('dd', { text: '' }))
  try {
    const root = await liabilityRoot()
    ldl.replaceChildren()
    for (const [k, v] of [
      ['Root', root.root],
      ['Notes committed to', String(root.leafCount)],
      ['Units committed to', tokens(root.totalUnits, info.tokensPerUnit)],
      ['Chain height when published', String(root.height)],
      ['Published', `${ago(root.publishedAt)} (${stamp(root.publishedAt)})`],
      [
        'Operator signature',
        root.signatureValid ? 'valid for the published operator key' : 'DOES NOT VERIFY',
      ],
      ['Operator key', root.operatorPk],
    ]) {
      ldl.append(el('dt', { text: k }), el('dd', { class: 'long', text: v }))
    }
    note.textContent =
      root.note ??
      'Every outstanding note is hashed into this root, so ask for a proof that yours is in it.'
    if (!root.signatureValid) {
      ldl.append(
        el('dt', { text: 'Warning' }),
        el('dd', { text: 'This root does not verify against the operator key this book publishes.' }),
      )
    }
  } catch (err) {
    ldl.replaceChildren(el('dt', { text: 'Unavailable' }), el('dd', { text: err.message }))
    note.textContent =
      'A root is published as notes are issued. Until one exists there is nothing to check, which is itself worth knowing before buying.'
  }
}

/* -------------------------------------------------------------- buy panel */

function buyBlockReason() {
  const m = state.market
  if (!m) return 'Still loading this coin.'
  if (m.frozen) {
    return `Frozen: ${m.frozenReason}. Buying is paused until an operator resolves it; a payment sent now would sit unprocessed.`
  }
  if (m.outcome === 'failed') {
    return 'This coin missed its goal. Every backer was refunded and the coin is closed, so it cannot be bought.'
  }
  if (m.status !== 'active') {
    return 'This coin is not live yet: its create fee has not confirmed, so buys are refused.'
  }
  if (m.fillMode === 'sealed') {
    return 'This coin clears sealed bids at each window close, which the terminal does not place. Bid on the coin page.'
  }
  return ''
}

// ---- the in-app balance (web/js/balance.js): the default way to pay when
// balances are on and max privacy mode is off; sealed and undecided escrow
// launches and privacy mode keep the pay-per-order flow below.
const balHost = el('div', { id: 'balstrip', hidden: true })
// Amount and quick picks stay first on a phone; balance funding is supporting
// context, not the task the trader came here to complete.
document.querySelector('#buyform .xp-quick').after(balHost)
let strip = null
const usingBalance = () => Boolean(strip) && strip.mode(state.market) === 'balance'
const balMax = el('button', { type: 'button', 'data-amt': 'max', hidden: true, text: 'Max' })
document.querySelector('#buyform .xp-quick')?.append(balMax)
balMax.addEventListener('click', () => {
  const view = bal.lastBalance()
  if (!view) return
  $('#amount').value = xmr(view.balanceAtomic).replace(/\.?0+$/, '')
  $('#amount').dispatchEvent(new Event('input'))
})
function syncPayWay() {
  if (!strip) return
  strip.repaint?.()
  const on = usingBalance()
  for (const n of [$('#buyopts'), $('#buyslipnote')]) if (n) n.hidden = on
  balMax.hidden = !on
  if (!on || buyBlockReason()) return
  let typed = null
  try {
    typed = toAtomic($('#amount').value, 'amount')
  } catch {
    typed = null
  }
  $('#buybtn').textContent = bal.buyButtonWords(typed)
}
$('#amount').addEventListener('input', () => syncPayWay())

function renderBuyGates() {
  const m = state.market
  const blocked = buyBlockReason()
  const btn = $('#buybtn')
  btn.disabled = blocked !== ''
  btn.textContent = blocked ? 'Buying is off on this coin' : m ? `Buy $${m.symbol}` : 'Get a payment address'
  queueMicrotask(syncPayWay)

  const escrowed = m?.settlementMode === 'escrow'
  $('#refund').required = Boolean(escrowed)
  $('#refundlabel').textContent = escrowed ? 'Refund address (required here)' : 'Refund address'
  $('#refundnote').textContent = escrowed
    ? 'If this coin misses its goal, everyone is refunded. Yours goes here.'
    : "If your order can't fill, your XMR comes back here. Without one it is kept as a debt owed to you."
  // A required field must never hide behind a closed disclosure.
  if (escrowed) $('#buyopts').open = true
  if (m) pal.say(amountLine($('#amount').value, m.symbol, Number(info?.minBuyAtomic ?? 0) / 1e12))

  const note = $('#sealednote')
  if (m?.fillMode === 'sealed') {
    const closes = Number(m.windowCloses ?? 0)
    setStatus(
      note,
      'info',
      closes > 0
        ? `Sealed bidding. A payment becomes a locked bid, not a fill: every bid in this window clears at one price when it closes at height ${closes}. Bidding earlier buys no advantage.`
        : 'Sealed bidding. A payment becomes a locked bid rather than a fill, and every bid in a window clears at one price when the window closes.',
    )
  } else {
    setStatus(note, 'info', '')
  }
}

let quoteTimer = null
$('#amount').addEventListener('input', () => {
  clearTimeout(quoteTimer)
  quoteTimer = setTimeout(refreshQuote, 250)
})

/** The refund rule (#buyslip): this wallet's pay-per-order slippage, default 5%, remembered per wallet. */
function buySlipBps() {
  const sel = $('#buyslip')
  if (!sel.dataset.synced) {
    sel.dataset.synced = '1'
    const saved = String(slippageFor('order'))
    if (![...sel.options].some((o) => o.value === saved)) sel.append(el('option', { value: saved, text: slippageLabel(saved) }))
    sel.value = saved
    sel.addEventListener('change', () => {
      setSlippageFor('order', Number(sel.value))
      buySlipWords()
    })
  }
  return Number(sel.value)
}
function buySlipWords() {
  const bps = buySlipBps()
  const note = $('#buyslipnote')
  note.textContent = buyLimitSentence(bps) + (slippageWarning(bps) ? ` Warning: ${slippageLabel(bps)} is a wide limit; you may pay much more than the quote.` : '')
  note.classList.toggle('status-warn', slippageWarning(bps))
}
buySlipWords()

async function refreshQuote() {
  const line = $('#quote')
  if (!state.assetId) return
  let atomic
  try {
    atomic = toAtomic($('#amount').value, 'amount')
  } catch (err) {
    line.textContent = err.message
    return
  }
  // The minimum in force, not the static floor. The book derives it from live
  // network fees so that fixed round-trip costs stay a bounded fraction of a
  // buy; on an expensive chain it can sit far above the floor, and quoting
  // the floor here would invite payments the book will refund.
  const minInForce = BigInt(info.minBuy?.atomic ?? info.minBuyAtomic)
  const minWhy =
    info.minBuy?.basis === 'derived'
      ? ' The minimum moves with network fees: below it, fees would eat more than 5% of the buy.'
      : ''
  if (atomic === null || atomic === 0n) {
    line.textContent = `Minimum buy ${xmr(minInForce)} XMR.${minWhy} The platform fee is ${Number(info.fees.buyBps) / 100}% on every buy and sell (before any tier discount on curve buys), plus each coin's creator's share. Trades here also pay the ${Number(info.terminalBps ?? 0) / 100}% terminal fee.`
    return
  }
  if (atomic < minInForce) {
    line.textContent = `Below the ${xmr(minInForce)} XMR minimum; it would be refunded, not filled.${minWhy}`
    return
  }
  try {
    const q = await api.quoteBuy(state.assetId, atomic, VENUE)
    const per = BigInt(q.spentAtomic) / BigInt(q.unitsOut)
    line.textContent =
      `You get about ${tokens(q.unitsOut, info.tokensPerUnit)} units${state.market ? ` of ${state.market.symbol}` : ''} at ~${xmr(per)} XMR per unit ` +
      `(${xmr(q.spentAtomic)} XMR spent: ${feeParts(q)} included; ${xmr(q.refundableAtomic)} XMR change) on the ${q.venue}. ` +
      'A quote, not a promise: the fill uses the price when your payment confirms.'
  } catch (err) {
    line.textContent = err.message
  }
}

$('#buyform').addEventListener('submit', async (event) => {
  event.preventDefault()
  const btn = $('#buybtn')
  const bs = $('#buystatus')
  const blocked = buyBlockReason()
  if (blocked) {
    setStatus(bs, 'bad', blocked)
    return
  }
  btn.disabled = true
  if (usingBalance()) {
    try {
      const view = bal.lastBalance() ?? (await bal.readBalance())
      const atomic = toAtomic($('#amount').value, 'amount')
      if (BigInt(view.balanceAtomic) > 0n && (atomic === null || atomic === 0n)) throw new Error('Type how much XMR to spend.')
      if (atomic === null || BigInt(view.balanceAtomic) < atomic) {
        bal.openDeposit(balHost)
        throw new Error(`Your balance has ${xmr(view.balanceAtomic)} XMR. Add XMR to your balance (the address is just above), or pick a smaller amount.`)
      }
      const q = await api.quoteBuy(state.assetId, atomic, VENUE)
      const per = effectivePriceAtomic(q.spentAtomic, q.unitsOut)
      const accepted = await reviewTransaction({
        project: marketLabel(),
        action: 'Buy from XMR balance',
        rows: [
          ['XMR amount', `${xmr(atomic)} XMR`],
          ['Estimated output', `${tokens(q.unitsOut, info.tokensPerUnit)} units`],
          ...(per === null ? [] : [['Effective price', `≈ ${xmr(per)} XMR per unit`]]),
          ...feeReview(q),
          ['Price protection', `${slippageLabel(slippageFor('instant'))} above this quote`],
          ['Refund', 'Not applicable; a rejected buy leaves your balance untouched'],
          ['Fill condition', 'Nothing is spent if the signed maximum all-in price is exceeded'],
        ],
        consequence: 'Quote can move before signing. Review uses the latest quote returned by the book.',
        confirmLabel: `Buy $${state.market.symbol} from balance`,
      })
      if (!accepted) return
      setStatus(bs, 'info', 'Buying from your balance…')
      const r = await bal.instantBuy({ assetId: state.assetId, spendAtomic: atomic, quote: { spentAtomic: BigInt(q.spentAtomic), unitsOut: BigInt(q.unitsOut) }, venue: VENUE })
      setStatus(
        bs,
        'good',
        `Bought ${tokens(r.unitsOut, info.tokensPerUnit)} ${state.market.symbol} for ${xmr(r.spentAtomic)} XMR. ` +
          (r.sellableNow ? 'You can sell any time.' : `Sellable once your deposit is final on Monero (${bal.minutesFor(bal.blocksUntilFinal())}).`),
      )
      pal.say(`It\u2019s yours! Your $${state.market.symbol} is in your position.`, 'happy')
      await refreshMarket()
      await Promise.all([renderTape(), renderPositionAndSells(), renderRewards(), renderProof(), loadScreener()])
    } catch (err) {
      setStatus(bs, 'bad', bal.plain(err))
    } finally {
      btn.disabled = buyBlockReason() !== ''
      syncPayWay()
    }
    return
  }
  setStatus(bs, 'info', 'Preparing the latest quote…')
  try {
    const refundTo = $('#refund').value.trim()
    if (!refundTo && state.market.settlementMode === 'escrow') {
      throw new Error(
        'This coin refunds every buyer if it misses its goal, so an order must carry a refund address.',
      )
    }
    const amount = toAtomic($('#amount').value, 'amount')
    if (amount === null || amount === 0n) throw new Error('Type an amount first, so the price protection knows the price to protect.')
    const quote = await api.quoteBuy(state.assetId, amount, VENUE)
    if (BigInt(quote.unitsOut) <= 0n) throw new Error('This payment would receive no units at the current quote.')
    // Every order carries a limit: the typed one, else this quote plus the
    // wallet's pay-per-order slippage (docs/slippage.md).
    const typed = toAtomic($('#maxprice').value, 'price limit')
    const per = effectivePriceAtomic(quote.spentAtomic, quote.unitsOut)
    const refund = refundTo || 'None — a failed fill is held as a recorded debt instead of being sent back'
    const accepted = await reviewTransaction({
      project: marketLabel(),
      action: 'Create one-time buy payment',
      rows: [
        ['XMR amount', `${xmr(amount)} XMR`],
        ['Estimated output', `${tokens(quote.unitsOut, info.tokensPerUnit)} units`],
        ...(per === null ? [] : [['Effective price', `≈ ${xmr(per)} XMR per unit`]]),
        ...feeReview(quote),
        ['Price limit', typed !== null && typed > 0n ? `${xmr(typed)} XMR per unit` : `${slippageLabel(buySlipBps())} above this quote`],
        ['Refund destination', refund],
        ['Fill condition', `At least ${xmr(info.minBuy?.atomic ?? info.minBuyAtomic)} XMR and within the price limit; otherwise a full refund is due`],
      ],
      consequence: refundTo
        ? 'The fill uses the price when payment confirms. A failed fill is returned to the refund destination.'
        : 'The fill uses the price when payment confirms. Without a refund address, any refund remains a debt recorded by the book.',
      confirmLabel: 'Create payment address',
    })
    if (!accepted) return
    setStatus(bs, 'info', 'Signing the order…')
    const built = await buildOrder({
      assetId: state.assetId,
      maxPricePerUnit: typed !== null && typed > 0n ? typed : null,
      quote: { spentAtomic: BigInt(quote.spentAtomic), unitsOut: BigInt(quote.unitsOut) },
      slippageBps: buySlipBps(),
      refundTo,
      venue: VENUE,
    })
    const placed = await api.submitOrder(built.op)
    const notes = loadNotes()
    const entry = notes.find((n) => n.rho === built.rho)
    if (entry) {
      entry.orderId = placed.orderId
      entry.subaddress = placed.payTo
      saveNotes(notes)
    }
    setStatus(
      bs,
      'good',
      state.market.fillMode === 'sealed'
        ? 'Order signed. Pay the address below to lock your bid into the current window.'
        : 'Order signed. Pay the address below to place it.',
    )
    showPayment(placed, built)
  } catch (err) {
    setStatus(bs, 'bad', err.message)
  } finally {
    btn.disabled = buyBlockReason() !== ''
  }
})

function showPayment(placed, built) {
  if (state.poll) clearInterval(state.poll)
  if (state.follow) clearInterval(state.follow)
  state.follow = null
  $('#payment').hidden = false
  pal.moveTo($('#payment'))
  pal.say('Send exactly that to the address below. I\u2019ll keep watch.')
  $('#payTo').textContent = placed.payTo
  const uri = $('#uri')
  uri.href = placed.uriTemplate
  uri.textContent = 'Open in a Monero wallet'
  // currentTarget is captured before any await: it is null once the event has
  // finished dispatching, which an async handler always outlives.
  $('#copy').onclick = (event) => copy(placed.payTo, event.currentTarget)
  $('#paynote').textContent =
    state.market.fillMode === 'sealed'
      ? `${placed.note} On this coin a confirmed payment becomes a locked bid, not a fill.`
      : placed.note
  $('#paymeta').replaceChildren(
    ...[
      el('dt', { text: 'Minimum' }),
      el('dd', { text: `${xmr(placed.minAtomic)} XMR` }),
      el('dt', { text: 'Confirmations needed' }),
      el('dd', { text: String(placed.confirmationsRequired) }),
      el('dt', { text: 'Sellable after' }),
      el('dd', {
        text: placed.sellableAfterConfirmations
          ? `${placed.sellableAfterConfirmations} confirmations of your deposit (it fills earlier; selling waits until the deposit is past any reorg seen on Monero)`
          : 'when the deposit is final',
      }),
      el('dt', { text: 'Order expires at height' }),
      el('dd', { text: `${placed.expiresHeight} (now ${placed.currentHeight})` }),
      state.market.fillMode === 'sealed' ? el('dt', { text: 'Bids clear at height' }) : null,
      state.market.fillMode === 'sealed'
        ? el('dd', { text: state.market.windowCloses ? String(state.market.windowCloses) : 'not published yet' })
        : null,
      el('dt', { text: 'Order id' }),
      el('dd', { class: 'long', text: placed.orderId }),
    ].filter(Boolean),
  )

  if (info.simulated) {
    $('#simbox').hidden = false
    $('#simamount').value = $('#amount').value || '0.01'
    $('#simpay').onclick = async (event) => {
      const btn = event.currentTarget
      btn.disabled = true
      try {
        const order = await api.order(placed.orderId)
        await api.simPay(order.addressIndex, toAtomic($('#simamount').value, 'amount'))
        setStatus($('#paystatus'), 'info', 'Simulated payment sent. Waiting for the watcher…')
      } catch (err) {
        setStatus($('#paystatus'), 'bad', err.message)
      } finally {
        btn.disabled = false
      }
    }
  }

  const timelineCtx = () => ({
    required: placed.confirmationsRequired,
    sellableAfter: placed.sellableAfterConfirmations,
    tokensPerUnit: info.tokensPerUnit,
    sealed: state.market?.fillMode === 'sealed',
    windowCloses: Number(state.market?.windowCloses ?? 0),
  })
  renderOrderTimeline($('#paytimeline'), { status: 'awaiting_payment', expiresHeight: placed.expiresHeight }, timelineCtx())

  let spotted = false
  state.poll = setInterval(async () => {
    const ps = $('#paystatus')
    try {
      const order = await api.order(placed.orderId)
      renderOrderTimeline($('#paytimeline'), order, timelineCtx())
      if (order.status === 'awaiting_payment') {
        const seenAtomic = BigInt(order.seenAtomic ?? order.receivedAtomic ?? 0)
        // order.progress says in plain words that a seen payment is not final.
        setStatus(ps, order.seenDropped && seenAtomic === 0n ? 'warn' : 'info', order.progress || 'Waiting for a payment to this address…')
        if (seenAtomic > 0n && !spotted) {
          spotted = true
          pal.say('Payment spotted! Now we wait for confirmations.', 'happy')
        }
        if (seenAtomic === 0n) spotted = false
        return
      }
      if (order.status === 'bid_locked') pal.say('Your bid is in! It clears when the round ends.', 'happy')
      else if (order.status === 'filled') {
        pal.say(`It\u2019s yours! Your $${palSymbol()} is under Your position.`, 'happy')
        pal.moveTo($('#paystatus'), true)
        requestAnimationFrame(() => celebrate($('#paystatus')))
      } else if (order.status !== 'refunding') pal.say('That one didn\u2019t go through. The reason is just below.', 'oops')
      if (order.status === 'bid_locked') {
        setStatus(
          ps,
          'warn',
          `Bid locked: ${xmr(order.receivedAtomic)} XMR received and held. Nothing is filled yet; every bid clears at one price when the window closes.`,
        )
        return
      }
      clearInterval(state.poll)
      state.poll = null
      if (order.status === 'filled') {
        state.follow = followUntilSellable($('#paytimeline'), () => api.order(placed.orderId), timelineCtx)
        const notes = loadNotes()
        const entry = notes.find((n) => n.rho === built.rho)
        if (entry) {
          entry.units = order.unitsFilled
          saveNotes(notes)
        }
        const clearing = BigInt(order.clearingPrice ?? 0)
        setStatus(
          ps,
          'good',
          `Filled: ${tokens(order.unitsFilled, info.tokensPerUnit)} units${state.market ? ` of ${state.market.symbol}` : ''} for ${xmr(order.spentAtomic)} XMR.` +
            (clearing > 0n ? ` The sealed window cleared at ${xmr(clearing)} XMR per unit.` : '') +
            (order.reason ? ` Note: ${order.reason}` : ''),
        )
        await refreshMarket()
        await Promise.all([
          renderTape(),
          renderPositionAndSells(),
          renderRewards(),
          renderProof(),
          loadScreener(),
        ])
        return
      }
      // A refund that is queued or being retried is still in motion.
      if (order.status === 'refunding') {
        setStatus(ps, 'warn', `Refund being sent${order.reason ? `: ${order.reason}` : '.'}`)
        return
      }
      setStatus(
        ps,
        order.status === 'refunded' ? 'warn' : 'bad',
        `Order ${order.status.replace(/_/g, ' ')}${order.reason ? `: ${order.reason}` : ''}`,
      )
    } catch (err) {
      setStatus(ps, 'bad', err.message)
    }
  }, 3000)
}

/* -------------------------------------------------------------- app shell */

const app = $('#app')
const narrow = () => window.matchMedia('(max-width: 999px)').matches

/**
 * On a phone the four regions are one tap apart instead of stacked into a
 * column four screens long. On a desktop they are all on screen at once and this
 * only tracks which one the keyboard last went to.
 */
function showView(view) {
  // On a phone the chart and the buy box share one scrolling "Trade" view.
  if (view === 'trade') view = 'chart'
  if (view === 'book') view = 'activity'
  if (view === 'markets' && app.dataset.view !== 'markets') state.returnView = app.dataset.view || 'chart'
  app.dataset.view = view
  for (const b of document.querySelectorAll('.apptab')) {
    b.setAttribute('aria-pressed', String(b.dataset.view === view))
  }
  if (view === 'chart') resizeChart()
  if (view === 'activity') {
    showBook('tape')
    renderTape().catch(() => {})
  }
  if (view === 'data') showData(state.dataView)
}

/**
 * A pane that was `display: none` had no size, and WebGL does not notice that on
 * its own. The widget's ResizeObserver fires on the way back in, but only after
 * layout, so this asks the renderer to re-measure on the next frame.
 */
function resizeChart() {
  requestAnimationFrame(() => {
    const c = state.chart?.chart
    if (!c) return
    c.invalidateRect()
    c.resize()
  })
}

for (const b of document.querySelectorAll('.apptab')) {
  b.addEventListener('click', () => showView(b.dataset.view))
}
$('#project-switcher-toggle').addEventListener('click', () => showView('markets'))
$('#project-switcher-close').addEventListener('click', () => showView(state.returnView || 'chart'))
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && app.dataset.view === 'markets' && state.assetId) showView(state.returnView || 'chart')
})
window.addEventListener('resize', resizeChart)

function showBook(which) {
  for (const [tab, view] of [
    ['#tab-tape', '#view-tape'],
    ['#tab-stats', '#view-stats'],
    ['#tab-proof', '#view-proof'],
  ]) {
    const on = tab === `#tab-${which}`
    $(tab).setAttribute('aria-selected', String(on))
    $(view).hidden = !on
  }
}
$('#tab-tape').addEventListener('click', () => showBook('tape'))
$('#tab-stats').addEventListener('click', () => showBook('stats'))
$('#tab-proof').addEventListener('click', () => showBook('proof'))

function showData(which) {
  state.dataView = ['positions', 'orders', 'holders', 'stats', 'proof'].includes(which) ? which : 'positions'
  app.dataset.data = state.dataView
  for (const tab of document.querySelectorAll('.data-tab')) {
    tab.setAttribute('aria-selected', String(tab.dataset.data === state.dataView))
  }
  $('#view-stats').hidden = state.dataView !== 'stats'
  $('#view-proof').hidden = state.dataView !== 'proof'
  $('#view-holders').hidden = state.dataView !== 'holders'
  if (state.dataView === 'holders') renderHolders(holderAsset !== state.assetId).catch(() => {})
  if (state.dataView === 'orders') proOrders?.refresh().catch(() => {})
}

for (const tab of document.querySelectorAll('.data-tab')) {
  tab.addEventListener('click', () => showData(tab.dataset.data))
}
$('#activity-filter').addEventListener('change', (event) => {
  state.activityFilter = ['buy', 'sell'].includes(event.currentTarget.value) ? event.currentTarget.value : 'all'
  renderTape().catch(() => {})
})
$('#holdersmore').addEventListener('click', () => renderHolders(false))

/* ------------------------------------------------------------------- tabs */

function showSide(side) {
  state.side = side
  pushUrl()
  for (const [id, panel] of [
    ['#tab-buy', '#panel-buy'],
    ['#tab-sell', '#panel-sell'],
    ['#tab-pool', '#panel-pool'],
  ]) {
    const on = id === `#tab-${side}`
    $(id).setAttribute('aria-selected', String(on))
    $(panel).hidden = !on
  }
  if (side === 'pool' && state.assetId) pool.render().catch((err) => setStatus(status, 'bad', err.message))
}
$('#tab-buy').addEventListener('click', () => showSide('buy'))
$('#tab-sell').addEventListener('click', () => showSide('sell'))
$('#tab-pool').addEventListener('click', () => showSide('pool'))

// Liquidity. Everything a deposit or withdrawal changes is re-read afterwards:
// the pool moves the price, and a withdrawal can mint a note.
const pool = mountPool({
  info,
  toAtomic,
  getAsset: () => state.assetId,
  getMarket: () => state.market,
  onChanged: async () => {
    await refreshMarket()
    await Promise.all([renderTape(), renderPositionAndSells(), renderProof(), loadScreener()])
  },
})

/* ------------------------------------------------------------------- boot */

async function refreshMarket() {
  state.market = await api.token(state.assetId)
  // "24h" means 24 hourly candles from the same aggregation the chart uses,
  // rather than a second definition of a day living in the browser.
  try {
    state.day = (await candles(state.assetId, '1h', 24)).summary
  } catch {
    state.day = null
  }
  renderHead()
  renderStats()
  renderBuyGates()
  renderTerminalFee()
}

/** "pad fee X% + terminal fee 1%", and the way to pay the pad fee only. */
function renderTerminalFee() {
  const m = state.market
  const f = m?.fees
  const padBps = f ? (m.graduated ? f.pool?.buyBps : f.curve?.buyBps) ?? f.totalBps ?? 0 : null
  const p = (bps) => `${Number(bps) / 100}%`
  $('#terminalfeeline').textContent =
    `Fees here: ${padBps === null ? 'pad fee' : `pad fee ${p(padBps)}`} + terminal fee ${p(info.terminalBps ?? 0)}.`
  $('#padlink').href = state.assetId ? `/token.html?asset=${encodeURIComponent(state.assetId)}` : '/token.html'
}

async function selectMarket() {
  setStatus(status, 'info', '')
  $('#payment').hidden = true
  pal.moveTo($('#buddy'))
  setStatus($('#buystatus'), 'info', '')
  setStatus($('#sellstatus'), 'info', '')
  pool.reset()
  if (state.poll) {
    clearInterval(state.poll)
    state.poll = null
  }
  if (state.follow) {
    clearInterval(state.follow)
    state.follow = null
  }
  showChartState('Loading candles…')
  try {
    await refreshMarket()
  } catch (err) {
    state.market = null
    setStatus(status, 'bad', err.message)
    renderHead()
    renderStats()
    return
  }
  // A young market has every trade inside one hourly bucket, and one candle is
  // not a chart. Unless the viewer has chosen an interval, open on the coarsest
  // one that actually has shape: the 24 hourly candles fetched above already say
  // how many of them contain trades, so this costs no extra request.
  if (!state.intervalPinned) {
    const wanted = state.day && state.day.tradedCandles >= 3 ? '1h' : '1m'
    if (wanted !== state.interval) {
      state.interval = wanted
      syncIntervalChips()
      pushUrl()
    }
  }
  if (state.chart) await state.chart.setSymbol(state.assetId, {}, state.interval)
  else await mountChart()
  if (state.chartFailed) await loadAltDirectly()
  await Promise.all([
    renderTape(),
    renderPressure().catch(() => {}),
    renderPositionAndSells(),
    renderRewards(),
    renderProof(),
    refreshQuote(),
    proOrders?.refresh(),
    state.side === 'pool' ? pool.render().catch(() => {}) : null,
  ])
}

strip = await bal.mountTradeStrip(balHost, {
  getMarket: () => state.market,
  onChange: () => {
    syncPayWay()
    renderPositionAndSells().catch(() => {})
  },
  onUpdate: () => syncPayWay(),
})
// Balance UI is shared with Wallet. Intercept only Terminal's mounted copy,
// before its own click handler creates the reusable subaddress.
const reviewedDepositClicks = new WeakSet()
balHost.addEventListener('click', async (event) => {
  const button = event.target.closest?.('button')
  if (!button || button.textContent.trim() !== 'Show my deposit address' || reviewedDepositClicks.has(button)) return
  event.preventDefault()
  event.stopImmediatePropagation()
  const policy = strip?.policy
  const accepted = await reviewTransaction({
    project: 'Your Terminal XMR balance',
    action: 'Create reusable deposit address',
    rows: [
      ['XMR amount', 'Set in your Monero wallet; the address accepts any amount'],
      ['Estimated output', 'Full deposit amount credited after required confirmations'],
      ['Effective price', 'Not applicable; this is an XMR deposit'],
      ['Trading fees', 'No platform, creator, holder, LP, or terminal fee'],
      ['Price limit / slippage', 'Not applicable; no trade happens'],
      ['Withdrawal destination', 'Chosen later, when you withdraw'],
      ['Credit condition', `${policy?.confirmations?.credit ?? 'Required'} confirmations`],
    ],
    consequence: 'The amount becomes tradable after credit confirmations and withdrawable after finality confirmations.',
    confirmLabel: 'Create deposit address',
  })
  if (!accepted) return
  reviewedDepositClicks.add(button)
  button.click()
  reviewedDepositClicks.delete(button)
}, true)
buildIntervalChips()
proOrders = await mountTerminalOrders($('#terminal-pro'), {
  getAsset: () => state.assetId, getMarket: () => state.market,
  formatUnits: (value) => tokens(value, info.tokensPerUnit),
  onFill: async () => { await refreshMarket();await Promise.all([renderPositionAndSells(),renderRewards()]) },
})
$('#modetoggle').setAttribute('aria-pressed', String(state.mode === '3d'))
$('#chartstyle').value = state.style
$('#sortby').value = state.sort
showSide(state.side)
showBook('tape')

if (await loadScreener()) {
  pushUrl()
  await selectMarket()
} else {
  showView('markets')
  showChartState('No coin to chart.')
  renderHead()
  renderStats()
  renderAlt(null)
  await renderProof()
  $('#tape').replaceChildren(el('tr', {}, el('td', { colspan: '6', text: 'No coin selected.' })))
  $('#position').replaceChildren(el('p', { class: 'muted', text: 'No coin selected.' }))
  $('#selllist').replaceChildren(el('li', { class: 'empty', text: 'No coin selected.' }))
  $('#rewardsbody').replaceChildren(el('p', { class: 'muted', text: 'No coin selected.' }))
}

// The chart polls its own candles. This keeps the screener, the headline, the
// tape and the published figures moving with it.
setInterval(async () => {
  try {
    await loadScreener()
    if (!state.assetId) return
    await refreshMarket()
    await Promise.all([renderTape(), renderProof(), proOrders?.refresh()])
  } catch {
    /* transient; the banner and the status line already cover hard failures */
  }
}, 10_000)
