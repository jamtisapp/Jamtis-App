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
  hex,
  loadNotes,
  maxPriceFromQuote,
  minOutFromQuote,
  mountBanner,
  pct,
  saveNotes,
  sellFloorSentence,
  setSlippageFor,
  setStatus,
  signingReady,
  slippageFor,
  slippageLabel,
  slippageWarning,
  tokens,
  xmr,
} from './core.js'
import { mountOnramp } from './onramp.js'
import { followUntilSellable, renderOrderTimeline } from './timeline.js'
import { amountLine, buddy, celebrate } from './fun.js'
import { BLOCK_SECONDS, blocksAsTime, fundProgress } from './fund.js'
import { mountGuide } from './guide.js'
import { lockScroll } from './shell.js'
import { drawQr } from './qr.js'
import * as bal from './balance.js'

const assetId = new URLSearchParams(location.search).get('asset')
const status = $('#status')
const pal = buddy($('#buddy'), { hello: 'Pick an amount and I\u2019ll get you an address.' })
const info = await mountBanner()
mountGuide($('#guide'), info)
const signing = await signingReady()

// The price chart, pump.fun-style candles. Mounted without awaiting so a slow
// chart never holds up the buy box.
async function mountTokenChart() {
  const host = $('#tokcharthost')
  const stateNode = $('#tokchartstate')
  if (!host || !assetId) return
  const say = (text, bad = false) => {
    stateNode.textContent = text ?? ''
    stateNode.hidden = !text
    stateNode.classList.toggle('bad', bad)
  }
  const chips = $('#tokintervals')
  let current = '15m'
  let chart = null
  for (const id of ['1m', '5m', '15m', '1h', '4h', '1d']) {
    const b = el('button', { type: 'button', class: 'chip', 'aria-pressed': String(id === current), text: id })
    b.addEventListener('click', async () => {
      if (id === current) return
      current = id
      for (const c of chips.children) c.setAttribute('aria-pressed', String(c === b))
      await chart?.setResolution(id)
    })
    chips.append(b)
  }
  try {
    const { createClassicChart } = await import('/js/classic-chart.js')
    chart = await createClassicChart({
      el: host,
      symbol: assetId,
      resolution: current,
      onReady: () => say(null),
      onError: (err) => say(err?.code === 'empty' ? 'No trades yet. The first buy draws the first candle.' : `The chart could not load: ${err?.message ?? err}`, err?.code !== 'empty'),
    })
  } catch (err) {
    say(`The chart could not load: ${err?.message ?? err}`, true)
  }
  // Price / market cap switch. Market cap = price x total supply; in USD from
  // our server's XMR/USD quote when available, else in XMR.
  for (const b of document.querySelectorAll('#tokvalue button')) {
    b.addEventListener('click', async () => {
      for (const o of document.querySelectorAll('#tokvalue button')) o.setAttribute('aria-pressed', String(o === b))
      if (b.dataset.value !== 'mcap') return chart?.setValueMode('price')
      const [m, q] = await Promise.all([api.token(assetId).catch(() => null), fetch('/api/xmrusd').then((r) => r.json()).then((j) => j.data).catch(() => null)])
      chart?.setValueMode('mcap', { supply: Number(m?.supply ?? 0), usd: q?.available ? Number(q.usd) : null })
    })
  }
}
mountTokenChart()

// Stellar class and sell depth under the chart: both read from this book's
// own trades and quotes, refreshed every 30 seconds.
/** The last 24h pressure read, for the volume line in the coin header. */
let dayPressure = null

/** 24h change, 24h volume and total volume under the coin name. */
function hubStatsNode() {
  const p = dayPressure
  const change = p && p.changeBps !== null && p.changeBps !== undefined ? Number(p.changeBps) : null
  const stat = (k, v, cls = '') => el('span', {}, `${k} `, el('b', { class: cls, text: v }))
  return el(
    'p',
    { class: 'xp-hubstats', id: 'hubstats' },
    stat('24h', change === null ? 'no trades' : `${change >= 0 ? '+' : ''}${(change / 100).toFixed(1)}%`, change === null ? '' : change >= 0 ? 'up' : 'down'),
    stat('24h volume', p ? `${xmr(p.volumeAtomic, { digits: 4 })} XMR` : '…'),
    stat('Total volume', p ? `${xmr(p.totalVolumeAtomic, { digits: 4 })} XMR` : '…'),
  )
}

async function renderInsights() {
  if (!assetId) return
  const [p, d] = await Promise.all([api.pressure(assetId, '24h').catch(() => null), api.depth(assetId).catch(() => null)])
  if (p) {
    dayPressure = p
    $('#hubstats')?.replaceWith(hubStatsNode())
  }
  const badge = $('#stellar')
  if (badge && p) {
    const { stellarClass } = await import('/js/stellar.js')
    const c = stellarClass(p)
    badge.textContent = c.name
    badge.title = c.hint
    badge.dataset.class = c.name.toLowerCase().replace(/\s+/g, '-')
    badge.hidden = false
  }
  const host = $('#selldepth')
  if (host && d) {
    const sellable = BigInt(d.sellableUnits)
    if (sellable === 0n) {
      host.replaceChildren(el('p', { class: 'muted', text: 'Sell depth: nothing has been bought yet, so there is nothing to sell into.' }))
    } else {
      host.replaceChildren(
        el('div', { class: 'xp-depth-head' }, el('strong', { text: 'Sell depth' }), el('span', { class: 'muted', text: 'How much sells at once before the price drops' })),
        el(
          'div',
          { class: 'xp-depth-row' },
          ...d.levels.map((l) =>
            el(
              'div',
              { class: 'xp-depth-cell' },
              el('span', { class: 'muted', text: `−${Number(l.impactBps) / 100}%` }),
              el('b', { text: `${xmr(l.grossAtomic, { digits: 4 })} XMR` }),
              el('small', { class: 'muted', text: `${tokens(l.units, info.tokensPerUnit)} units` }),
            ),
          ),
        ),
      )
    }
    host.hidden = false
  }
}
renderInsights()
setInterval(() => {
  if (!document.hidden) renderInsights().catch(() => {})
}, 30_000)

// Buy / sell pressure over 5m, 1h, 6h or 24h (as on the terminal).
let pressureWindow = '24h'
let pressureTimer = null
async function renderPressure() {
  const host = $('#pressbody')
  if (!host || !assetId) return
  clearTimeout(pressureTimer)
  const asked = pressureWindow
  let p
  try {
    p = await api.pressure(assetId, asked)
  } catch (err) {
    host.replaceChildren(el('p', { class: 'muted', text: `Could not load: ${err.message}` }))
    return
  }
  if (asked !== pressureWindow) return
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
      el('div', {}, el('span', { class: 'k', text: `Volume ${asked}` }), el('b', { text: `${xmr(p.volumeAtomic, { digits: 4 })} XMR` })),
      el('div', {}, el('span', { class: 'k', text: 'Total volume' }), el('b', { text: `${xmr(p.totalVolumeAtomic, { digits: 4 })} XMR` })),
    ),
    pair('buys', String(buys), 'sells', String(sells), share(buys, sells), `${buys} buys and ${sells} sells in ${asked}`),
    pair('buy vol', xmr(bv, { digits: 4 }), 'sell vol', xmr(sv, { digits: 4 }), volShare, `${xmr(bv)} XMR bought and ${xmr(sv)} XMR sold in ${asked}`),
    el('p', { class: 'muted pf-note', text: 'Counts trades, not people: every buy uses a fresh private key.' }),
  )
  pressureTimer = setTimeout(() => {
    if (!document.hidden) renderPressure().catch(() => {})
  }, 15_000)
}
for (const b of document.querySelectorAll('.xp-press-win button')) {
  b.addEventListener('click', () => {
    pressureWindow = b.dataset.win
    for (const o of document.querySelectorAll('.xp-press-win button')) o.setAttribute('aria-pressed', String(o === b))
    renderPressure().catch(() => {})
  })
}
renderPressure().catch(() => {})

// Trades | Holders | Your activity: one tab list, arrow keys move between tabs.
{
  const tabs = [...document.querySelectorAll('#hubtabs [role="tab"]')]
  const pick = (tab, focus = false) => {
    for (const t of tabs) {
      const on = t === tab
      t.setAttribute('aria-selected', String(on))
      t.tabIndex = on ? 0 : -1
      $(`#${t.getAttribute('aria-controls')}`).hidden = !on
    }
    if (focus) tab.focus()
    if (tab.id === 'tab-mine') renderMine()
  }
  for (const t of tabs) {
    t.addEventListener('click', () => pick(t))
    t.addEventListener('keydown', (e) => {
      const i = tabs.indexOf(t)
      const to = e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length] : e.key === 'ArrowLeft' ? tabs[(i - 1 + tabs.length) % tabs.length] : e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs[tabs.length - 1] : null
      if (to) {
        e.preventDefault()
        pick(to, true)
      }
    })
  }
}

/** The three buying steps at the top of the buy box: amount, pay, done. */
function setStep(name) {
  for (const li of document.querySelectorAll('#buysteps li')) {
    const order = ['amount', 'pay', 'done']
    const at = order.indexOf(name)
    const mine = order.indexOf(li.dataset.step)
    li.toggleAttribute('aria-current', mine === at)
    if (mine === at) li.setAttribute('aria-current', 'step')
    li.dataset.state = mine < at ? 'done' : mine === at ? 'now' : 'next'
  }
}
setStep('amount')

/** The payment progress bar: a share of the confirmations, in plain words. */
function setPaybar(pct, text, state = '') {
  const track = $('#paybar .xp-paybar-track')
  track.querySelector('i').style.width = `${Math.max(0, Math.min(100, pct))}%`
  track.setAttribute('aria-valuenow', String(Math.round(pct)))
  $('#paybar').dataset.state = state
  $('#paybartext').textContent = text
  // While an order is open, the phone bar takes you back to it.
  $('#buybar').textContent = state === 'done' || state === 'refund' ? buyLabel : 'See your payment'
  buySheet.sync()
}
let buyLabel = 'Buy'

/** The last quote's average price per unit, for the price protection. */
let lastPer = null
/** The last buy quote ({ spentAtomic, unitsOut }), the limit is derived from. */
let lastQuote = null

/**
 * The refund rule (#limit): this wallet's pay-per-order slippage, 0.5-20%,
 * default 5%, remembered per wallet. A plain sentence under it says what it
 * does, and a warning shows above 10% (docs/slippage.md).
 */
function buySlipBps() {
  const sel = $('#limit')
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
  const note = $('#limitnote')
  note.textContent = buyLimitSentence(bps) + (slippageWarning(bps) ? ` Warning: ${slippageLabel(bps)} is a wide limit; you may pay much more than the quote.` : '')
  note.classList.toggle('status-warn', slippageWarning(bps))
}
buySlipWords()
const minXmr = () => Number(info?.minBuyAtomic ?? 0) / 1e12
$('#amount').addEventListener('input', () => {
  try {
    if (market) pal.say(amountLine($('#amount').value, market.symbol, minXmr()))
  } catch {
    /* typed before the market loaded: nothing to say yet */
  }
})

/**
 * The on-ramp, if this book has one. It owns the payment-method chooser and the
 * swap panel; everything else on this page is unchanged by it, because a swap
 * pays the same subaddress a Monero wallet would.
 */
const onramp = await mountOnramp(info)

if (!assetId) {
  setStatus(status, 'bad', 'No coin id in the address bar.')
  throw new Error('missing asset')
}

/**
 * Chain height, re-read on every market refresh. The cached /api/health in
 * core.js is fine for constants but would freeze this number, and an escrow
 * deadline is meaningless without the height it is being compared against.
 */
let currentHeight = Number(info?.wallet?.height ?? 0)

/** The rewards route is not in core.js's api object, so it is called directly here. */
async function fetchRewards(owner) {
  let res
  try {
    // With the asset, the fee figures use this coin's own locked platform fee.
    res = await fetch(`/api/rewards?owner=${encodeURIComponent(owner)}${assetId ? `&asset=${encodeURIComponent(assetId)}` : ''}`)
  } catch (err) {
    throw new Error(`the book is unreachable (${err.message})`)
  }
  let body = null
  try {
    body = await res.json()
  } catch {
    throw new Error(`/api/rewards returned a response that was not JSON (HTTP ${res.status})`)
  }
  if (!res.ok || body.success === false) {
    throw new Error(body?.error ?? `/api/rewards failed with HTTP ${res.status}`)
  }
  return body.data
}

/** One place decides whether buying is allowed, so the button and the copy agree. */
function buyBlockReason() {
  if (!market) return 'Still loading this coin.'
  if (!signing.ok) return 'This browser cannot sign orders, so it cannot buy. The note at the top of the page says which browsers can.'
  if (market.outcome === 'failed') {
    return 'This coin missed its goal. Every backer was refunded and the coin is closed, so it cannot be bought.'
  }
  if (market.status !== 'active') {
    return 'This coin is not live yet: its create fee has not confirmed, so buys are refused.'
  }
  return ''
}

/** Same for selling, which escrow suspends and a failed launch ends. */
function sellBlockReason() {
  if (!market) return 'Still loading this coin.'
  if (market.outcome === 'failed') {
    return 'This coin missed its goal. Every backer was refunded and these holdings are void, so there is nothing to sell.'
  }
  if (market.settlementMode === 'escrow' && market.outcome === '') {
    return 'Selling opens once this coin reaches its goal. Until then every payment waits in escrow, and if the goal is missed everyone is refunded.'
  }
  return ''
}

/** The book's own words for a mode, never this page's. */
const explain = (axis, value) => info?.modes?.[axis]?.[value] ?? ''

/** XMR string to atomic units, without ever touching a float. */
function toAtomic(input, what = 'amount') {
  const raw = String(input ?? '').trim()
  if (!raw) return null
  const m = /^(\d*)(?:\.(\d{0,12}))?$/.exec(raw)
  if (!m || (!m[1] && !m[2])) throw new Error(`${what} must be a number with at most 12 decimals`)
  return BigInt(m[1] || '0') * ATOMIC + BigInt((m[2] ?? '').padEnd(12, '0'))
}

let market = null

async function loadMarket() {
  market = await api.token(assetId)
  try {
    const now = await api.health()
    currentHeight = Number(now?.wallet?.height ?? currentHeight)
  } catch {
    /* the banner already reports a book that cannot be reached */
  }
  const head = $('#head')
  head.setAttribute('aria-busy', 'false')
  const progress = Math.min(100, Number(market.graduationProgressBps ?? 0) / 100)
  const venueWord =
    market.venueMode === 'pool'
      ? 'pool (from the first block)'
      : market.graduated
        ? 'curve, moved to its trading pool'
        : 'curve (not in its trading pool yet)'
  // replaceChildren renders a literal "null" if handed one, so the optional
  // rows are filtered out rather than passed through as null.
  // Only art this server stores is drawn; an off-site logo URL would make every
  // visitor's browser call that host.
  const logo = market.identity?.logo?.url
  const statusWord = market.status === 'active' ? 'Live' : market.status.replace(/_/g, ' ')
  // An undecided crowdfund is judged by its goal, so the goal panel leads and
  // the curve's own graduation bar (a second, different progress) is not drawn.
  const raising = market.settlementMode === 'escrow' && market.outcome === ''
  if (raising && $('#launchpanel').nextElementSibling !== $('#head')) $('#head').before($('#launchpanel'))
  $('#launchpanel').classList.toggle('xp-launch-lead', raising)
  document.title = `${market.symbol} · ${market.name} — jamtis`
  const banner = market.identity?.banner?.url
  head.replaceChildren(
    ...[
    typeof banner === 'string' && banner.startsWith('/media/')
      ? el('img', { class: 'xp-token-banner', src: banner, alt: '', width: '1500', height: '500' })
      : null,
    el(
      'div',
      { class: 'xp-coinhead' },
      typeof logo === 'string' && logo.startsWith('/')
        ? el('img', { class: 'xp-av xp-av-lg', src: logo, alt: '', width: '64', height: '64' })
        : el('span', { class: 'xp-av xp-av-lg xp-av-text', 'aria-hidden': 'true', text: String(market.symbol).slice(0, 2).toUpperCase() }),
      el(
        'div',
        { class: 'xp-coinhead-id' },
        el('h1', { text: market.name }),
        market.identity?.tagline ? el('p', { class: 'xp-coinhead-tag', text: market.identity.tagline }) : null,
        el(
          'p',
          {},
          el('span', { class: 'xp-ticker', text: `$${market.symbol}` }),
          raising
            ? el('span', { class: 'xp-badge xp-badge-fund', text: 'Crowdfund' })
            : market.venueMode === 'pool' || market.graduated
              ? el('span', { class: 'xp-badge xp-badge-pool', text: 'Pool' })
              : el('span', { class: 'xp-badge xp-badge-curve', text: 'New' }),
          market.status !== 'active' ? el('span', { class: 'xp-badge xp-badge-wait', text: statusWord }) : null,
        ),
      ),
      el(
        'div',
        { class: 'xp-coinhead-px' },
        el('small', { text: `Price per ${tokens(1n, info.tokensPerUnit)} units` }),
        el('b', { text: `${xmr(market.spotAtomic)} XMR` }),
      ),
    ),
    hubStatsNode(),
    // One plain sentence about where this coin is, instead of a grid of numbers.
    market.venueMode === 'curve' && !raising && !market.graduated
      ? el(
          'div',
          { class: 'xp-headline' },
          el('p', {}, `Moves to a trading pool at ${xmr(info.graduationReserveAtomic ?? 0, { digits: 2 })} XMR. `, el('b', { text: `${progress.toFixed(0)}% of the way there.` })),
          el('div', { class: 'progress', role: 'progressbar', 'aria-label': 'Progress to the trading pool', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': progress.toFixed(1) }, el('i', { style: `width:${progress}%` })),
        )
      : !raising
        ? el('p', { class: 'xp-headline' }, `Trading in its pool, with ${xmr(market.reserveAtomic, { digits: 3 })} XMR in it.`)
        : null,
    // The rules matter, but they are not what a buyer looks at first.
    el(
      'details',
      { class: 'xp-rules-fold xp-learn' },
      el('summary', { text: 'Learn more: how this coin works' }),
      el(
        'dl',
        { class: 'kv xp-rules' },
        el('dt', { text: 'Venue' }),
        el('dd', { text: venueWord }),
        el('dt', { text: 'Settlement' }),
        el('dd', { text: settlementWord() }),
        el('dt', { text: 'Fill' }),
        el('dd', { text: fillWord() }),
        el('dt', { text: 'Chain height' }),
        el('dd', { text: currentHeight ? String(currentHeight) : 'unknown' }),
      ),
      el(
        'div',
        { class: 'muted', style: 'margin-top:10px' },
        ...['venue', 'settlement', 'fill'].map((axis) => {
          const value = market[`${axis}Mode`]
          const words = explain(axis, value)
          return el(
            'div',
            {},
            el('b', { text: `${axis} = ${value ?? 'unknown'}: ` }),
            words || 'this book did not describe this mode',
          )
        }),
      ),
    ),
    market.status !== 'active' && market.outcome !== 'failed'
      ? el('p', {
          class: 'status status-warn',
          text: 'This coin is not live yet: its create fee has not confirmed, so buys are refused.',
        })
      : null,
    market.outcome === 'failed'
      ? el('p', {
          class: 'status status-bad',
          text: 'Closed: this coin missed its goal, every backer was refunded, and holdings on it are void. Buying and selling are both off.',
        })
      : null,
    ].filter(Boolean),
  )
  renderLaunchPanel()
  renderSealedNote()
  renderRefundRequirement()
  const blocked = buyBlockReason()
  $('#buybtn').disabled = blocked !== ''
  if (blocked && $('#payment').hidden) setStatus($('#buystatus'), 'warn', blocked)
  if ($('#buyhead').textContent === 'Buy') pal.say(amountLine($('#amount').value, market.symbol, minXmr()))
  buyLabel = raising ? 'Back this coin' : `Buy $${market.symbol}`
  $('#buyhead').textContent = tradeSide === 'sell' ? `Sell $${market.symbol}` : buyLabel
  if ($('#payment').hidden || $('#paybar').dataset.state === 'done') $('#buybar').textContent = buyLabel
  $('#sellbar').textContent = `Sell $${market.symbol}`
  syncPayWay()
  buySheet.sync()
}

// ---------- Buy | Sell switch ----------

let tradeSide = 'buy'
function setSide(side) {
  tradeSide = side
  for (const b of document.querySelectorAll('#tradeseg button')) b.setAttribute('aria-pressed', String(b.dataset.side === side))
  $('#buypane').hidden = side !== 'buy'
  $('#sellpane').hidden = side !== 'sell'
  $('#buyhead').textContent = side === 'sell' ? `Sell $${market?.symbol ?? ''}` : buyLabel
  $('#buybox').classList.toggle('xp-selling', side === 'sell')
  if (side === 'sell') renderSellPane().catch(() => {})
}
for (const b of document.querySelectorAll('#tradeseg button')) b.addEventListener('click', () => setSide(b.dataset.side))

// ---------- the in-app balance (web/js/balance.js) ----------
//
// With balances on and max privacy mode off, a buy is paid from the balance
// at once: no address, no wait. Sealed and undecided escrow launches, and
// privacy mode, keep the pay-per-order flow below unchanged.

const balHost = el('div', { id: 'balstrip', hidden: true })
$('#buyform').prepend(balHost)
let strip = null
const usingBalance = () => Boolean(strip) && strip.mode(market) === 'balance'
const maxBtn = el('button', { type: 'button', 'data-amt': 'max', hidden: true, text: 'Max' })
document.querySelector('#xmrbox .xp-quick')?.append(maxBtn)
maxBtn.addEventListener('click', () => {
  const view = bal.lastBalance()
  if (!view) return
  $('#amount').value = xmr(view.balanceAtomic).replace(/\.?0+$/, '')
  $('#amount').dispatchEvent(new Event('input'))
})

function syncPayWay() {
  if (!strip) return
  strip.repaint?.()
  const on = usingBalance()
  for (const n of [$('label[for="limit"]'), $('#limit'), $('#limitnote'), $('#buyopts'), $('#buysteps')]) if (n) n.hidden = on
  // Paying from the balance: the Monero / another-coin choice is for pay-per-order.
  if (on) {
    $('#payway').hidden = true
    const xmrWay = document.querySelector('input[name="payway"][value="xmr"]')
    if (xmrWay && !xmrWay.checked) {
      xmrWay.checked = true
      xmrWay.dispatchEvent(new Event('change'))
    }
  } else if (onramp?.enabled) $('#payway').hidden = false
  maxBtn.hidden = !on
  let typed = null
  try {
    typed = toAtomic($('#amount').value, 'amount')
  } catch {
    typed = null
  }
  if ($('#payment').hidden) $('#buybtn').textContent = on ? bal.buyButtonWords(typed) : 'Continue to pay'
}
$('#amount').addEventListener('input', () => syncPayWay())

async function balanceBuy(bs) {
  const view = bal.lastBalance() ?? (await bal.readBalance())
  const atomic = toAtomic($('#amount').value, 'amount')
  if (BigInt(view.balanceAtomic) > 0n && (atomic === null || atomic === 0n)) throw new Error('Type how much XMR to spend.')
  if (atomic === null || BigInt(view.balanceAtomic) < atomic) {
    // Not enough: open the deposit, never a raw error.
    bal.openDeposit(balHost)
    throw new Error(`Your balance has ${xmr(view.balanceAtomic)} XMR. Add XMR to your balance (the address is just above), or pick a smaller amount.`)
  }
  // Always a fresh quote: the one shown when the amount was typed is stale as
  // soon as anyone (this buyer included) trades, and a stale quote tripped the
  // price protection until the page was reloaded.
  await refreshQuote()
  if (lastQuote === null) throw new Error('Could not get a price for that amount. Try again in a moment.')
  setStatus(bs, 'info', 'Buying from your balance…')
  let r
  try {
    r = await bal.instantBuy({ assetId, spendAtomic: atomic, quote: lastQuote })
  } catch (err) {
    refreshQuote().catch(() => {})
    throw err
  }
  setStep('done')
  pal.say(`It\u2019s yours! Your $${market?.symbol ?? ''} is in Your holdings.`, 'happy')
  setStatus(
    bs,
    'good',
    `Bought ${tokens(r.unitsOut, info.tokensPerUnit)} ${market?.symbol ?? ''} for ${xmr(r.spentAtomic)} XMR. ` +
      (r.sellableNow ? 'You can sell any time.' : `Sellable once your deposit is final on Monero (${bal.minutesFor(bal.blocksUntilFinal())}).`),
  )
  requestAnimationFrame(() => celebrate($('#buystatus')))
  await Promise.all([loadMarket(), renderNotes(), renderSolvency(), renderFills(), renderRewards()])
  renderMine()
  refreshQuote().catch(() => {})
}

function settlementWord() {
  if (market.settlementMode !== 'escrow') return 'instant, each confirmed payment is final'
  if (market.outcome === 'succeeded') return 'escrow, goal met and released'
  if (market.outcome === 'failed') return 'escrow, goal missed and refunded'
  return 'escrow, still undecided'
}

function fillWord() {
  if (market.fillMode !== 'sealed') return 'continuous, each payment fills on its own'
  return market.windowCloses
    ? `sealed bids, this window closes at height ${market.windowCloses}`
    : 'sealed bids, the first window opens when the coin goes live'
}

/**
 * Escrow is the only state where money is held rather than spent, so it gets a
 * panel of its own rather than a line buried in the header.
 */
function renderLaunchPanel() {
  const panel = $('#launchpanel')
  const body = $('#launchbody')
  if (market.settlementMode !== 'escrow') {
    panel.hidden = true
    body.replaceChildren()
    return
  }
  panel.hidden = false

  if (market.outcome === 'failed') {
    $('#launchhead').textContent = 'This coin missed its goal'
    const f = fundProgress(market)
    body.replaceChildren(
      el(
        'div',
        { class: 'xp-say' },
        el('p', { class: 'xp-say-bubble', text: 'It didn\u2019t reach its goal in time, so everyone got their XMR back. Nobody lost money here.' }),
      ),
      el('p', {
        class: 'muted',
        text: `It raised ${xmr(f.raised, { digits: 3 })} of ${xmr(f.goal, { digits: 3 })} XMR. Every backer was refunded to the address on their order, and its units are void.`,
      }),
    )
    return
  }

  if (market.outcome === 'succeeded') {
    $('#launchhead').textContent = 'Goal reached'
    body.replaceChildren(
      el(
        'div',
        { class: 'xp-say' },
        el('p', { class: 'xp-say-bubble', text: 'It made it! The money left escrow and now backs the units, and buying and selling are open.' }),
      ),
    )
    return
  }

  // Undecided: what a backer needs before handing money over, in XMR and time.
  $('#launchhead').textContent = 'Raising for this coin'
  const goal = BigInt(market.goalUnits ?? 0)
  const sold = BigInt(market.sold ?? 0)
  const f = fundProgress(market)
  const deadline = Number(market.deadlineHeight ?? 0)
  const blocksLeft = deadline > 0 && currentHeight ? deadline - currentHeight : null
  const ends =
    blocksLeft === null
      ? 'The deadline is unknown: this page cannot read the chain height.'
      : blocksLeft > 0
        ? `${blocksAsTime(blocksLeft)} left. Ends around ${new Date(Date.now() + blocksLeft * BLOCK_SECONDS * 1000).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}.`
        : 'The deadline has passed. The book decides this coin on its next check.'
  const id = market.identity ?? {}
  // The links shown now (a signed change after launch replaces them; see Project links).
  const site = market.links ? market.links.website : id.links?.website
  body.replaceChildren(
    el(
      'div',
      { class: 'xp-fund' },
      el(
        'p',
        { class: 'xp-fund-amount' },
        el('b', { text: `${xmr(f.raised, { digits: 4 })} XMR` }),
        el('span', { text: ` raised of a ${xmr(f.goal, { digits: 4 })} XMR goal` }),
      ),
      el(
        'div',
        { class: 'xp-fund-bar', role: 'progressbar', 'aria-label': 'Progress to the goal', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': f.pct.toFixed(1) },
        el('i', { style: `width:${f.pct}%` }),
      ),
      el('p', { class: 'xp-fund-when' }, el('b', { text: `${f.pct.toFixed(0)}% of the goal.` }), ` ${ends}`),
    ),
    el(
      'div',
      { class: 'xp-fund-promise' },
      el('b', { text: 'Refund promise. ' }),
      'Your XMR waits in escrow, not spent, until the goal is met. If the deadline passes first, every backer is refunded to the address on their order and the units are void. Until then, nothing can be sold.',
    ),
    el(
      'section',
      { class: 'xp-fund-who', 'aria-labelledby': 'whohead' },
      el('h3', { id: 'whohead', text: 'Who is behind it' }),
      el('p', { class: 'xp-fund-by', text: id.creator?.label ? id.creator.label : 'The creator did not give a name.' }),
      id.description ? el('p', { text: id.description }) : el('p', { class: 'muted', text: 'The creator did not say what this is for. Ask before you back it.' }),
      site
        ? el('p', {}, 'Website: ', /^https?:/i.test(site) ? el('a', { href: site, rel: 'noopener noreferrer nofollow', target: '_blank', text: site }) : el('code', { text: site }))
        : null,
      id.creator?.pubkey ? el('p', { class: 'muted' }, 'Creator key ', el('code', { text: `${id.creator.pubkey.slice(0, 16)}…` }), ', published when this launched.') : null,
    ),
    el(
      'section',
      { class: 'xp-fund-updates', 'aria-labelledby': 'updhead' },
      el('h3', { id: 'updhead', text: 'Updates' }),
      el('p', { class: 'muted', text: 'No updates posted. Coin updates are not supported on this book yet, so check the creator\u2019s own links above for news.' }),
    ),
    el(
      'details',
      { class: 'xp-fund-raw' },
      el('summary', { text: 'The exact numbers the book uses' }),
      el(
        'dl',
        { class: 'kv' },
        el('dt', { text: 'Goal' }),
        el('dd', { text: goal > 0n ? `${tokens(goal, info.tokensPerUnit)} units sold` : 'not set by this coin' }),
        el('dt', { text: 'Sold so far' }),
        el('dd', { text: `${tokens(sold, info.tokensPerUnit)} units` }),
        el('dt', { text: 'Held in escrow' }),
        el('dd', { text: `${xmr(market.escrowAtomic ?? 0)} XMR` }),
        el('dt', { text: 'Deadline block' }),
        el('dd', { text: deadline > 0 ? String(deadline) : 'not set by this coin' }),
        el('dt', { text: 'Current block' }),
        el('dd', { text: currentHeight ? String(currentHeight) : 'unknown' }),
      ),
      el('p', { class: 'muted', text: 'XMR figures above come from the coin\u2019s public price formula; times assume Monero\u2019s two-minute blocks.' }),
    ),
  )
}

/** Sealed bidding changes what paying actually does, so the buy panel says so up front. */
function renderSealedNote() {
  const note = $('#sealednote')
  if (market.fillMode !== 'sealed') {
    setStatus(note, 'info', '')
    return
  }
  const closes = Number(market.windowCloses ?? 0)
  setStatus(
    note,
    'info',
    closes > 0
      ? `Sealed bids: every bid in this round fills at one price at block ${closes} (now ${currentHeight || 'unknown'}). Bidding early gives no edge.`
      : 'Sealed bids: every bid in a round fills at one price when the round ends. The first round starts when the coin goes live. Bidding early gives no edge.',
  )
}

/** An escrow launch cannot keep its refund promise without an address, so it demands one. */
function renderRefundRequirement() {
  const escrowed = market.settlementMode === 'escrow'
  const input = $('#refund')
  input.required = escrowed
  $('#refundlabel').textContent = escrowed ? 'Refund address (required here)' : 'Refund address'
  $('#refundnote').textContent = escrowed
    ? 'If this coin misses its goal, everyone is refunded. Yours goes here.'
    : "If your order can't fill, your XMR comes back here. Without one it is kept as a debt owed to you."
  $('#optshint').textContent = escrowed ? 'required' : 'recommended'
  // A required field must never hide behind a closed disclosure.
  if (escrowed) $('#buyopts').open = true
}

// ---------- quick amounts and the phone buy bar ----------

for (const b of document.querySelectorAll('.xp-quick [data-amt]')) {
  b.addEventListener('click', () => {
    const input = $('#amount')
    input.value = b.dataset.amt
    input.dispatchEvent(new Event('input', { bubbles: true }))
    for (const o of document.querySelectorAll('.xp-quick [data-amt]')) o.setAttribute('aria-pressed', String(o === b))
  })
}
$('#amount').addEventListener('input', (e) => {
  if (!e.isTrusted) return
  for (const o of document.querySelectorAll('.xp-quick [data-amt]')) o.setAttribute('aria-pressed', String(o.dataset.amt === e.target.value.trim()))
})

// On a phone the buy flow lives in a full-height sheet opened from the bar
// above the tab bar: one step per screen, the main button at the bottom, and
// the page behind it locked only while the sheet is open. On wider screens the
// buy box sits in the page as before.
const buySheet = (() => {
  const bar = $('#buybar')
  const box = $('#buybox')
  const phone = matchMedia('(max-width: 760px)')
  const close = el('button', { type: 'button', class: 'xp-sheet-x', 'aria-label': 'Close' }, '\u00d7')
  box.prepend(close)
  let isOpen = false
  function open() {
    if (isOpen) return
    isOpen = true
    box.classList.add('xp-buysheet-open')
    box.setAttribute('role', 'dialog')
    box.setAttribute('aria-modal', 'true')
    box.setAttribute('aria-labelledby', 'buyhead')
    lockScroll(true)
    box.scrollTop = 0
    const first = tradeSide === 'sell' ? $('#sellamount') : $('#payment').hidden ? $('#amount') : $('#copy')
    setTimeout(() => first?.focus({ preventScroll: true }), 50)
  }
  function shut() {
    if (!isOpen) return
    isOpen = false
    box.classList.remove('xp-buysheet-open')
    box.removeAttribute('role')
    box.removeAttribute('aria-modal')
    lockScroll(false)
    if (phone.matches) bar.focus({ preventScroll: true })
  }
  const sellBar = $('#sellbar')
  for (const [b, side] of [[bar, 'buy'], [sellBar, 'sell']]) {
    b.addEventListener('click', (e) => {
      e.preventDefault()
      setSide(side)
      if (phone.matches) open()
      else box.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' })
    })
  }
  close.addEventListener('click', shut)
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') shut()
  })
  const sync = () => {
    if (!phone.matches) shut()
    bar.hidden = !phone.matches || !market || ($('#buybtn').disabled && $('#payment').hidden)
    // The phone Sell bar shows once this device holds units of this coin.
    sellBar.hidden = !phone.matches || !market || !(holdings?.live.length > 0)
  }
  phone.addEventListener('change', sync)
  return { open, shut, sync, bar }
})()

// ---------- live quote ----------

let quoteTimer = null
$('#amount').addEventListener('input', () => {
  clearTimeout(quoteTimer)
  quoteTimer = setTimeout(refreshQuote, 250)
})

async function refreshQuote() {
  const line = $('#quote')
  let atomic
  try {
    atomic = toAtomic($('#amount').value, 'amount')
  } catch (err) {
    line.textContent = err.message
    return
  }
  lastPer = null
  lastQuote = null
  if (atomic === null || atomic === 0n) {
    line.textContent = `The smallest amount is ${xmr(info.minBuyAtomic)} XMR.`
    return
  }
  if (atomic < BigInt(info.minBuyAtomic)) {
    line.textContent = `That's under the ${xmr(info.minBuyAtomic)} XMR minimum, so it would be sent back.`
    return
  }
  try {
    const q = await api.quoteBuy(assetId, atomic)
    const per = BigInt(q.spentAtomic) / BigInt(q.unitsOut)
    lastPer = per
    lastQuote = { spentAtomic: BigInt(q.spentAtomic), unitsOut: BigInt(q.unitsOut) }
    const change = BigInt(q.refundableAtomic ?? 0)
    line.replaceChildren(
      'You pay ',
      el('b', { text: `${xmr(atomic)} XMR` }),
      ' and get about ',
      el('b', { text: `${tokens(q.unitsOut, info.tokensPerUnit)} ${market?.symbol ?? ''}` }),
      `.${change > 0n ? ` ${xmr(change)} XMR of it comes back to you as change.` : ''}`,
    )
  } catch (err) {
    line.textContent = err.message
  }
}

/** The price limit the order carries: the typed one, else the quote plus the refund rule. Never 0. */
async function priceLimitAtomic() {
  const typed = toAtomic($('#maxprice').value, 'price limit')
  if (typed !== null && typed > 0n) return typed
  if (lastQuote === null) await refreshQuote()
  if (lastQuote === null) throw new Error('Type an amount first, so the price protection knows the price to protect.')
  // Rounded up, so the limit never lands just below the quoted price.
  return maxPriceFromQuote(lastQuote, buySlipBps())
}

/** On the swap path: the XMR the swap is expected to deliver, quoted as a buy. */
async function swapPriceLimitAtomic() {
  const typed = toAtomic($('#maxprice').value, 'price limit')
  if (typed !== null && typed > 0n) return typed
  const sel = onramp.selection()
  const est = await api.onrampQuote(sel.from, sel.amount)
  if (!est.acceptable) throw new Error(est.refusal)
  const q = await api.quoteBuy(assetId, BigInt(est.xmrAtomic))
  return maxPriceFromQuote(q, buySlipBps())
}

// ---------- buy ----------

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
  if (usingBalance() && !onramp.usingSwap()) {
    try {
      await balanceBuy(bs)
    } catch (err) {
      setStatus(bs, 'bad', bal.plain(err))
    } finally {
      btn.disabled = buyBlockReason() !== ''
      syncPayWay()
    }
    return
  }
  setStatus(bs, 'info', 'Signing the order…')
  try {
    // On the swap path the money has not been committed yet either, so check the
    // swap form before signing rather than after.
    if (onramp.usingSwap()) onramp.selection()
    const refundTo = $('#refund').value.trim()
    if (!refundTo && market.settlementMode === 'escrow') {
      throw new Error(
        'This coin refunds every buyer if it misses its goal, so an order must carry a refund address.',
      )
    }
    const maxAtomic = onramp.usingSwap() ? await swapPriceLimitAtomic() : await priceLimitAtomic()
    const built = await buildOrder({
      assetId,
      maxPricePerUnit: maxAtomic,
      refundTo,
    })
    const placed = await api.submitOrder(built.op)
    // Record which local note this order belongs to, so a sell can find it.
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
      market.fillMode === 'sealed'
        ? 'Order signed. Pay the address below to lock your bid into the current window.'
        : 'Order signed. Pay the address below to place it.',
    )
    showPayment(placed, built)

    // The swap is created after the order, never before: it needs the order's
    // subaddress to pay, and an order nobody could sign should never have
    // somebody's Bitcoin pointed at it.
    if (onramp.usingSwap()) {
      setStatus(bs, 'info', 'Order signed. Asking the swap desk for a deposit address…')
      try {
        await onramp.start(placed)
        setStatus(bs, 'good', 'Swap opened. Send your coin to the address below.')
      } catch (err) {
        // The order is still perfectly good, so say what still works.
        setStatus(
          bs,
          'bad',
          `${err.message} Your order is signed and still open: you can pay its Monero address directly instead.`,
        )
        $('#directpay').hidden = false
      }
    }
  } catch (err) {
    setStatus(bs, 'bad', err.message)
  } finally {
    btn.disabled = buyBlockReason() !== ''
  }
})

function showPayment(placed, built) {
  $('#payment').hidden = false
  $('#buyform').hidden = true
  setStep('pay')
  pal.say('Send it from any Monero wallet. I\u2019ll keep watch.', 'wait')
  $('#payTo').textContent = placed.payTo
  // The amount typed is what the buyer means to spend, so the wallet link and
  // the QR code carry it; any amount above the minimum still fills.
  let amount = null
  try {
    amount = toAtomic($('#amount').value, 'amount')
  } catch {
    amount = null
  }
  const target = amount && amount > 0n ? `monero:${placed.payTo}?tx_amount=${xmr(amount)}` : placed.uriTemplate
  $('#paytitle').textContent = amount && amount > 0n ? `Send ${xmr(amount)} XMR to this address` : 'Send XMR to this address'
  const uri = $('#uri')
  uri.href = target
  uri.textContent = 'Open in a Monero wallet'
  try {
    drawQr($('#qr'), target)
  } catch {
    $('#qr').hidden = true
  }
  $('#copy').onclick = (e) => copy(placed.payTo, e.currentTarget)
  setPaybar(0, 'Waiting for your payment…')
  $('#paybar .xp-btn')?.remove()
  $('#payment').scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  $('#paynote').textContent =
    market.fillMode === 'sealed'
      ? `${placed.note} On this coin the confirmed payment becomes a locked bid, not a fill: it clears with every other bid in the window at one price when the window closes.`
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
      market.fillMode === 'sealed' ? el('dt', { text: 'Bids clear at height' }) : null,
      market.fillMode === 'sealed'
        ? el('dd', {
            text: market.windowCloses ? String(market.windowCloses) : 'not published yet',
          })
        : null,
      el('dt', { text: 'Order id' }),
      el('dd', { text: placed.orderId }),
    ].filter(Boolean),
  )

  // On the swap path the simulated *payment* control would be a second way to
  // pay the same order, which is exactly the confusion the swap panel exists to
  // remove. The swap panel has its own controls.
  if (info.simulated && !onramp.usingSwap()) {
    $('#simbox').hidden = false
    $('#simamount').value = $('#amount').value || '0.01'
    $('#simpay').onclick = async (event) => {
      // Captured before the first await: currentTarget is null once the event
      // has finished dispatching, which an async handler always outlives.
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
    sealed: market?.fillMode === 'sealed',
    windowCloses: Number(market?.windowCloses ?? 0),
  })
  renderOrderTimeline($('#paytimeline'), { status: 'awaiting_payment', expiresHeight: placed.expiresHeight }, timelineCtx())

  let spotted = false
  const poll = setInterval(async () => {
    try {
      const order = await api.order(placed.orderId)
      renderOrderTimeline($('#paytimeline'), order, timelineCtx())
      const ps = $('#paystatus')
      if (order.status === 'awaiting_payment') {
        const seenAtomic = BigInt(order.seenAtomic ?? order.receivedAtomic ?? 0)
        const need = Number(order.confirmationsRequired ?? placed.confirmationsRequired ?? 0)
        const have = Math.min(need, Number(order.confirmations ?? 0))
        if (seenAtomic > 0n) {
          setStep('done')
          setPaybar(
            need > 0 ? 8 + (92 * have) / need : 50,
            `Received ${xmr(seenAtomic)} XMR, confirming ${have}/${need}. About ${Math.max(2, (need - have) * 2)} minutes to go.`,
            'confirming',
          )
          setStatus(ps, 'info', null)
        } else {
          setPaybar(0, order.seenDropped ? 'That payment dropped out before it confirmed. Nothing was taken; you can send again.' : 'Waiting for your payment…', order.seenDropped ? 'bad' : '')
          setStatus(ps, 'info', null)
        }
        if (seenAtomic > 0n && !spotted) {
          spotted = true
          pal.say('Got it! Now Monero confirms it. You can close this page; your units will still arrive.', 'wait')
        }
        if (seenAtomic === 0n) spotted = false
        return
      }
      setStep('done')
      if (order.status === 'bid_locked') pal.say('Your bid is in! It clears when the round ends.', 'happy')
      else if (order.status === 'filled') {
        pal.say(`It\u2019s yours! Your $${market?.symbol ?? ''} is in Your holdings.`, 'happy')
        setPaybar(100, `Done! ${tokens(order.unitsFilled, info.tokensPerUnit)} ${market?.symbol ?? ''} are yours.`, 'done')
        requestAnimationFrame(() => celebrate($('#paybar')))
      } else {
        // Refunds are calm news: the money is coming back, and the words say so.
        const back = order.status === 'refunding' || order.status === 'refunded'
        pal.say(back ? 'Nothing bought this time, and that\u2019s OK: your XMR is coming back to you.' : 'That one didn\u2019t go through. The reason is just below.', 'oops')
        setPaybar(
          100,
          order.status === 'refunding' ? 'Sending your XMR back…' : order.status === 'refunded' ? 'Your XMR was sent back. The reason is just below.' : 'This order did not go through. The reason is just below.',
          'refund',
        )
      }
      // A locked sealed bid is paid for and working, not stuck, so it says so
      // instead of leaving the panel on "waiting for a payment".
      if (order.status === 'bid_locked') {
        const closes = Number(market?.windowCloses ?? 0)
        setStatus(
          ps,
          'warn',
          `Bid locked: ${xmr(order.receivedAtomic)} XMR received and held. Nothing is filled yet. ` +
            (closes > 0
              ? `It clears with every other bid in this window at one price when the window closes at height ${closes} (current height ${currentHeight || 'unknown'}).`
              : 'It clears with every other bid in this window at one price when the window closes; this book has not published the closing height yet.'),
        )
        return
      }
      if (order.status === 'filled') {
        clearInterval(poll)
        followUntilSellable($('#paytimeline'), () => api.order(placed.orderId), timelineCtx)
        const notes = loadNotes()
        const entry = notes.find((n) => n.rho === built.rho)
        if (entry) {
          entry.units = order.unitsFilled
          saveNotes(notes)
        }
        const clearing = BigInt(order.clearingPrice ?? 0)
        const again = el('button', { type: 'button', class: 'xp-btn xp-btn-soft', text: 'Buy more' })
        again.addEventListener('click', () => {
          $('#payment').hidden = true
          $('#buyform').hidden = false
          setStatus($('#buystatus'), 'info', null)
          setStep('amount')
          pal.say('How much this time?', '')
          $('#amount').focus()
        })
        $('#paybar').append(again)
        setStatus(
          ps,
          'good',
          `Filled: ${tokens(order.unitsFilled, info.tokensPerUnit)} units for ${xmr(order.spentAtomic)} XMR.` +
            (clearing > 0n
              ? ` The sealed window cleared at ${xmr(clearing)} XMR per unit, the same price for every bid in it.`
              : '') +
            (order.reason ? ` Note: ${order.reason}` : ''),
        )
        await Promise.all([loadMarket(), renderNotes(), renderSolvency(), renderFills(), renderRewards()])
        return
      }
      // A refund that is queued or being retried is still in motion: keep
      // polling until it lands rather than freezing on an alarming state.
      if (order.status === 'refunding') {
        setStatus(ps, 'warn', `Refund being sent${order.reason ? `: ${order.reason}` : '.'}`)
        return
      }
      clearInterval(poll)
      setStatus(
        ps,
        order.status === 'refunded' ? 'warn' : 'bad',
        `Order ${order.status.replace('_', ' ')}${order.reason ? `: ${order.reason}` : ''}`,
      )
    } catch (err) {
      setStatus($('#paystatus'), 'bad', err.message)
    }
  }, 3000)
}

// ---------- holdings and selling ----------

/** This device's notes of this coin, matched against the book. `live` are the unspent ones. */
let holdings = null
async function loadHoldings() {
  const local = loadNotes().filter((n) => n.assetId === assetId)
  const byOwner = new Map()
  for (const n of local) {
    if (n.ownerPk && !byOwner.has(n.ownerPk)) byOwner.set(n.ownerPk, api.notes(n.ownerPk).catch(() => []))
  }
  const server = new Map()
  for (const [pk, promise] of byOwner) {
    for (const row of await promise) server.set(`${pk}:${row.rho}`, row)
  }
  const rows = local.map((note) => ({ note, row: server.get(`${note.ownerPk}:${note.rho}`) ?? null }))
  const live = rows
    .filter((r) => r.row && !r.row.spent)
    .map((r) => ({ note: { ...r.note, units: String(r.row.units) }, units: BigInt(r.row.units) }))
  holdings = { local, rows, live, total: live.reduce((t, l) => t + l.units, 0n) }
  buySheet.sync()
  return holdings
}

async function renderNotes() {
  const host = $('#notes')
  const local = loadNotes().filter((n) => n.assetId === assetId)
  const balanceDefault = await bal.balanceIsDefault()
  if (balanceDefault && !bal.lastBalance()) await bal.readBalance().catch(() => null)
  $('#holdempty').hidden = local.length !== 0
  host.hidden = local.length === 0
  if (local.length === 0) {
    $('#ownerline').textContent = ''
    host.replaceChildren()
    holdings = { local, rows: [], live: [], total: 0n }
    if (tradeSide === 'sell') renderSellPane().catch(() => {})
    return
  }
  host.replaceChildren(el('li', { class: 'empty', text: 'Checking the book…' }))

  const { rows, live } = await loadHoldings()
  $('#ownerline').textContent = live.length
    ? `${live.length} note${live.length === 1 ? '' : 's'} on this device. Sell any share with the Sell tab above; the buttons here sell one whole note.`
    : ''
  if (tradeSide === 'sell') renderSellPane().catch(() => {})

  host.replaceChildren()
  let shown = 0
  for (const { note, row } of rows) {
    // Sold notes live in Your activity; this list is what you hold now.
    if (row?.spent) continue
    if (!row) {
      if (note.soldAt) continue
      host.append(
        el(
          'li',
          {},
          el('div', { class: 'muted', text: `note ${note.rho.slice(0, 12)}…` }),
          el('div', { text: 'Not filled yet, or the order was refunded.' }),
        ),
      )
      continue
    }
    shown++
    const units = BigInt(row.units)
    const item = el(
      'li',
      {},
      el('div', {}, el('b', { text: tokens(units, info.tokensPerUnit) }), ' units'),
      el('div', { class: 'muted', text: `note ${note.rho.slice(0, 12)}… ${row.spent ? 'spent' : 'unspent'}` }),
    )
    if (!row.spent) {
      const blocked = sellBlockReason()
      const quoteLine = el('div', { class: 'muted', text: blocked ? 'Not quoting: selling is off.' : 'quoting…' })
      const payoutId = `payout-${note.rho.slice(0, 12)}`
      const floorId = `floor-${note.rho.slice(0, 12)}`
      const payout = el('input', {
        id: payoutId,
        placeholder: 'Payout Monero address',
        autocomplete: 'off',
      })
      const floor = el('input', {
        id: floorId,
        placeholder: `Minimum XMR to accept (default: the quote less ${slippageLabel(slippageFor('instant'))})`,
        inputmode: 'decimal',
      })
      const sell = el('button', {
        class: 'row',
        onclick: async () => {
          const ss = $('#sellstatus')
          // Re-checked at click time, because the market can be decided while
          // this list is on screen.
          const stillBlocked = sellBlockReason()
          if (stillBlocked) {
            setStatus(ss, 'warn', stillBlocked)
            sell.disabled = true
            return
          }
          sell.disabled = true
          setStatus(ss, 'info', 'Signing the exit…')
          try {
            // A typed floor, else a fresh quote less this wallet's 1% instant-trade slippage.
            const typedFloor = toAtomic(floor.value, 'minimum')
            const fresh = typedFloor !== null && typedFloor > 0n ? null : await api.quoteSell(assetId, units)
            if (fresh && !fresh.payable) throw new Error('This sale would pay nothing right now: the proceeds do not cover the fees.')
            const op = await buildExit({
              note,
              units,
              minProceeds: typedFloor !== null && typedFloor > 0n ? typedFloor : null,
              quotedPayoutAtomic: fresh ? BigInt(fresh.payoutAtomic) : null,
              payoutTo: payout.value.trim(),
            })
            const result = await api.submitExit(op)
            setStatus(
              ss,
              result.status === 'paid' ? 'good' : 'warn',
              result.status === 'paid'
                ? `Sold. ${xmr(result.payoutAtomic)} XMR sent to ${result.payoutTo} (tx ${result.txid.slice(0, 12)}…).`
                : `Recorded, but the payout failed: ${result.reason}`,
            )
            await Promise.all([loadMarket(), renderNotes(), renderSolvency(), renderFills()])
          } catch (err) {
            setStatus(ss, 'bad', err.message)
            sell.disabled = false
          }
        },
        text: 'Sell this note',
      })
      sell.disabled = blocked !== ''
      const toAddress = [el('label', { for: payoutId, text: 'Payout address' }), payout, el('label', { for: floorId, text: 'Price floor' }), floor, sell]
      if (balanceDefault) {
        // Default: sell into the balance, instantly and with no network fee.
        const toBal = el('button', { type: 'button', class: 'primary row', text: 'Sell to my balance' })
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
          setStatus(ss, 'info', 'Selling into your balance…')
          try {
            const q = await api.quoteSell(assetId, units)
            if (BigInt(q.netAtomic ?? q.payoutAtomic) <= 0n) throw new Error('This sale would credit nothing after trading fees.')
            const r = await bal.sellToBalance({ note, units, assetId, quote: q })
            setStatus(ss, 'good', `Sold. ${xmr(r.creditedAtomic)} XMR added to your balance.`)
            await Promise.all([loadMarket(), renderNotes(), renderSolvency(), renderFills()])
          } catch (err) {
            if (err.blocks) {
              setStatus(ss, 'info', null)
              waitFor(err.blocks)
            } else {
              setStatus(ss, 'bad', bal.plain(err))
              toBal.disabled = false
            }
          }
        })
        const waitBlocks = bal.noteWaitBlocks(note)
        if (waitBlocks > 0 && !blocked) waitFor(waitBlocks)
        item.append(quoteLine, toBal, wait, el('details', { class: 'xb-sellalt' }, el('summary', { text: 'Send to a Monero address instead' }), ...toAddress))
      } else {
        item.append(quoteLine, ...toAddress)
      }
      if (blocked) {
        item.append(el('p', { class: 'status status-warn', text: blocked }))
      } else {
        api
          .quoteSell(assetId, units)
          .then((q) => {
            quoteLine.textContent = q.payable
              ? `On-chain payout ${xmr(q.payoutAtomic)} XMR now (${xmr(q.grossAtomic)} gross, ${xmr(BigInt(q.platformFeeAtomic ?? 0) + BigInt(q.creatorFeeAtomic ?? 0))} trading fee, ${xmr(q.withdrawalFeeAtomic ?? 0)} withdrawal fee, ${xmr(q.exitFeeAtomic)} network charge). Selling into your balance credits ${xmr(q.netAtomic)} XMR, without withdrawal or network fees. ` +
                sellFloorSentence(xmr(minOutFromQuote(q.payoutAtomic, slippageFor('instant'))))
              : 'Would pay nothing right now: the proceeds do not cover the fees.'
            if (!q.payable) sell.disabled = true
          })
          .catch((err) => (quoteLine.textContent = err.message))
      }
    }
    host.append(item)
  }
  if (shown === 0 && local.length > 0) {
    host.append(el('li', { class: 'muted', text: 'Nothing of this coin held on this device right now. Your past trades are under Your activity.' }))
  }
}

// ---------- reserve panel ----------

async function renderSolvency() {
  const dl = $('#solvency')
  try {
    const s = await api.solvency(assetId)
    const outcomeWords = {
      undecided: 'undecided — the money is held, not spent',
      succeeded: 'succeeded — the escrow was released into the reserve',
      failed: 'failed — every backer was refunded',
      'n/a': 'not an escrow launch',
    }
    const rows = [
      ['Reserve held', `${xmr(s.reserveAtomic)} XMR`],
      [
        'Held in escrow, owed back if the launch fails',
        s.escrowHeldAtomic === undefined ? 'not reported by this book' : `${xmr(s.escrowHeldAtomic)} XMR`,
      ],
      [
        'Escrow outcome',
        s.escrowOutcome === undefined
          ? 'not reported by this book'
          : (outcomeWords[s.escrowOutcome] ?? s.escrowOutcome),
      ],
      ['Units outstanding', tokens(s.outstandingUnits, info.tokensPerUnit)],
      ['If every supporter sold now', `${xmr(s.collectiveExitAtomic)} XMR`],
      ['Shortfall', `${xmr(s.shortfallAtomic)} XMR`],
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

// ---------- rewards ----------

/**
 * Points come from the buyer's own pubkey, so with no note on this device there
 * is no key to ask about and nothing honest to show. That is an empty state,
 * not a row of zeros.
 */
async function renderRewards() {
  const host = $('#rewardsbody')
  const local = loadNotes().filter((n) => n.assetId === assetId)
  if (local.length === 0) {
    host.replaceChildren(
      el('p', {
        class: 'empty',
        text: 'Buy once on this coin to start earning points.',
      }),
    )
    return
  }
  const newest = local.reduce((a, b) => ((b.createdAt ?? 0) > (a.createdAt ?? 0) ? b : a))
  host.replaceChildren(el('p', { class: 'muted', text: 'Loading…' }))
  let r
  try {
    r = await fetchRewards(newest.ownerPk)
  } catch (err) {
    host.replaceChildren(el('p', { class: 'status status-bad', text: err.message }))
    return
  }
  const baseBps = BigInt(r.platformBps ?? info.fees.buyBps)
  const rows = [
    ['Points', String(r.points)],
    ['Tier', r.tier],
    ['Base buy fee', pct(baseBps)],
    ['Your buy fee', pct(r.effectiveBuyFeeBps)],
    ['Fee discount', pct(r.feeDiscountBps)],
    ['Buying streak', `${r.streakDays} day${Number(r.streakDays) === 1 ? '' : 's'}`],
    [
      'Next tier',
      r.nextTier
        ? `${r.nextTier}, ${String(r.pointsToNextTier)} points away`
        : 'none — this is the top tier',
    ],
    ['Key these points belong to', `${newest.ownerPk.slice(0, 12)}…`],
  ]
  const dl = el('dl', { class: 'kv' })
  for (const [k, v] of rows) dl.append(el('dt', { text: k }), el('dd', { text: v }))
  host.replaceChildren(
    dl,
    el('p', {
      class: 'warnbox',
      text: r.note ?? 'Points are not redeemable for Monero.',
    }),
    el('p', {
      class: 'muted',
      text: 'Points are not redeemable for Monero, and nothing here can be cashed out. Each buy makes its own key, so this shows the newest one on this device.',
    }),
  )
}

// ---------- trades feed and your activity ----------

/** "12s", "4m", "3h", "2d" since a millisecond (or second) timestamp. */
function ago(at) {
  let t = Number(at ?? 0)
  if (!t) return ''
  if (t < 1e12) t *= 1000
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86_400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86_400)}d`
}

const feedHead = () =>
  el('li', { class: 'xp-feed-head', 'aria-hidden': 'true' }, el('span', { text: 'side' }), el('span', { text: 'XMR' }), el('span', { text: 'units' }), el('span', { class: 'xp-feed-px', text: 'XMR / unit' }), el('span', { class: 'xp-feed-age', text: 'age' }))

/** The book's last fills, newest first: green buys, red sells. */
async function renderFills() {
  const body = $('#fills')
  try {
    const fills = await api.fills(assetId, 60)
    if (fills.length === 0) {
      body.replaceChildren(el('li', { class: 'xp-feed-empty muted', text: 'No trades yet. The first buy shows up here.' }))
      return
    }
    body.replaceChildren(
      feedHead(),
      ...fills.map((f) => {
        const buy = f.kind === 'buy'
        const words = `${buy ? 'Buy' : f.kind === 'sell' ? 'Sell' : f.kind}: ${tokens(f.units, info.tokensPerUnit)} units for ${xmr(f.atomic)} XMR at block ${f.height}`
        return el(
          'li',
          { 'aria-label': words, title: `block ${f.height}` },
          el('span', { class: buy ? 'xp-side-buy' : 'xp-side-sell', text: buy ? 'Buy' : f.kind === 'sell' ? 'Sell' : f.kind }),
          el('span', { text: xmr(f.atomic, { digits: 4 }) }),
          el('span', { text: tokens(f.units, info.tokensPerUnit) }),
          el('span', { class: 'xp-feed-px', text: xmr(f.pricePerUnit) }),
          el('span', { class: 'xp-feed-age', text: ago(f.at) || `#${f.height}` }),
        )
      }),
    )
  } catch (err) {
    body.replaceChildren(el('li', { class: 'xp-feed-empty muted', text: err.message }))
  }
}

/** This browser's own buys and sells of this coin, from its local notes. */
function renderMine() {
  const host = $('#mine')
  if (!host) return
  const local = loadNotes().filter((n) => n.assetId === assetId)
  const events = []
  for (const n of local) {
    // A change note is the unsold rest of a sell, not a buy.
    if (!n.changeOf) events.push({ at: n.createdAt ?? 0, side: 'buy', units: n.units, atomic: null, pending: n.units === null || n.units === undefined })
    if (n.soldAt) events.push({ at: n.soldAt, side: 'sell', units: n.soldUnits ?? n.units, atomic: n.soldAtomic ?? null })
  }
  events.sort((a, b) => b.at - a.at)
  if (events.length === 0) {
    host.replaceChildren(el('li', { class: 'xp-feed-empty muted', text: 'No trades of this coin from this device yet.' }))
    return
  }
  host.replaceChildren(
    feedHead(),
    ...events.map((e) =>
      el(
        'li',
        {},
        el('span', { class: e.side === 'buy' ? 'xp-side-buy' : 'xp-side-sell', text: e.side === 'buy' ? 'Buy' : 'Sell' }),
        el('span', { text: e.atomic === null ? '—' : xmr(e.atomic, { digits: 4 }) }),
        el('span', { text: e.pending ? 'pending' : e.units === null || e.units === undefined ? '—' : tokens(e.units, info.tokensPerUnit) }),
        el('span', { class: 'xp-feed-px', text: e.atomic !== null && e.units ? xmr(BigInt(e.atomic) / BigInt(e.units)) : '' }),
        el('span', { class: 'xp-feed-age', text: ago(e.at) }),
      ),
    ),
  )
}

// ---------- the Sell tab ----------
//
// Sells any share of what this device holds into the balance. A share across
// several notes takes the fewest notes: one note if one covers it, else whole
// notes largest first, then part of one more note for the rest; one signed op
// per note, in turn, stopping at the first refusal.

/** Typed display units back to book units (display = units x tokensPerUnit). */
function sellUnitsTyped() {
  const raw = String($('#sellamount').value ?? '').replace(/[,\s_]/g, '')
  if (!raw) return null
  // "33%" or "12.5%": that share of what can be sold now
  const pct = /^(\d{1,3}(?:\.\d{1,2})?)%$/.exec(raw)
  if (pct) {
    const bps = BigInt(Math.round(Number(pct[1]) * 100))
    if (bps <= 0n || bps > 10_000n) throw new Error('A percent is between 0.01% and 100%.')
    return (sellableNow(holdings).total * bps) / 10_000n
  }
  if (!/^\d+$/.test(raw)) throw new Error('Type a whole number of units, or a percent like 33%.')
  return BigInt(raw) / BigInt(info.tokensPerUnit ?? 1)
}

/** Notes that can be sold now, and the longest wait among the rest (in blocks). */
function sellableNow(h) {
  const ready = []
  let waitBlocks = 0
  let waiting = 0n
  for (const l of h?.live ?? []) {
    const b = bal.noteWaitBlocks(l.note)
    if (b > 0) {
      waitBlocks = Math.max(waitBlocks, b)
      waiting += l.units
    } else ready.push(l)
  }
  return { ready, total: ready.reduce((t, l) => t + l.units, 0n), waitBlocks, waiting }
}

/** Which notes to sell for `target` units: [{ note, units, whole }]. */
function planSell(ready, target) {
  const plan = []
  let rest = target
  // One note covers it: sell from the smallest such note, one op.
  const one = ready.filter((l) => l.units >= target).sort((a, b) => (a.units > b.units ? 1 : a.units < b.units ? -1 : 0))[0]
  if (one) return [{ note: one.note, units: target, whole: one.units === target }]
  const used = new Set()
  for (const l of [...ready].sort((a, b) => (b.units > a.units ? 1 : b.units < a.units ? -1 : 0))) {
    if (rest === 0n) break
    if (l.units <= rest) {
      plan.push({ note: l.note, units: l.units, whole: true })
      used.add(l)
      rest -= l.units
    }
  }
  if (rest > 0n) {
    const part = ready.filter((l) => !used.has(l) && l.units > rest).sort((a, b) => (a.units > b.units ? 1 : a.units < b.units ? -1 : 0))[0]
    if (!part) return null
    plan.push({ note: part.note, units: rest, whole: false })
  }
  return plan
}

let sellQuoteTimer = null
let sellWaitStop = null
let sellBusy = false
let sellBalanceMode = null
let sellBlockShown = ''

async function renderSellPane() {
  if (sellBalanceMode === null) sellBalanceMode = await bal.balanceIsDefault()
  const h = holdings ?? (await loadHoldings())
  const holdLine = $('#sellhold')
  const form = $('#sellform')
  const sym = market?.symbol ?? ''
  const blocked = sellBlockReason()
  const s = sellableNow(h)
  if (h.live.length === 0) {
    holdLine.replaceChildren(`You don't hold any $${sym} on this device yet. Buy some first, then sell any share of it here.`)
    form.hidden = true
    return
  }
  holdLine.replaceChildren(
    'You hold ',
    el('b', { text: `${tokens(h.total, info.tokensPerUnit)} units` }),
    ` of $${sym} in ${h.live.length} note${h.live.length === 1 ? '' : 's'}`,
    s.waiting > 0n ? `; ${tokens(s.total, info.tokensPerUnit)} can be sold now.` : '.',
  )
  form.hidden = false
  if (!sellBalanceMode) {
    form.hidden = true
    holdLine.append(
      el('br'),
      'Selling a share into your balance is off on this device (privacy mode is on, or this book has no balances). Sell a whole note to a Monero address under Your holdings below.',
    )
    return
  }
  const wait = $('#sellwait')
  sellWaitStop?.()
  sellWaitStop = null
  if (s.waitBlocks > 0 && !blocked) {
    wait.hidden = false
    sellWaitStop = bal.countdown(wait, s.waitBlocks, {
      prefix: `${tokens(s.waiting, info.tokensPerUnit)} units are ready to sell`,
      done: () => {
        wait.hidden = true
        renderSellPane().catch(() => {})
      },
    })
  } else wait.hidden = true
  const ss = $('#sellboxstatus')
  if (blocked) setStatus(ss, 'warn', blocked)
  else if (!ss.hidden && ss.textContent === sellBlockShown) setStatus(ss, 'info', null)
  sellBlockShown = blocked
  await refreshSellQuote()
}

async function refreshSellQuote() {
  const line = $('#sellquote')
  const floorLine = $('#sellfloor')
  const btn = $('#sellbtn')
  btn.disabled = true
  floorLine.textContent = ''
  let units
  try {
    units = sellUnitsTyped()
  } catch (err) {
    line.textContent = err.message
    return
  }
  const s = sellableNow(holdings)
  if (units === null || units === 0n) {
    line.textContent = s.total > 0n ? 'Pick a share above or type how many units to sell.' : ''
    btn.textContent = 'Sell'
    return
  }
  if (units > s.total) {
    line.textContent = `You can sell up to ${tokens(s.total, info.tokensPerUnit)} units right now.`
    return
  }
  try {
    const q = await api.quoteSell(assetId, units)
    if (sellUnitsTyped() !== units) return
    const net = BigInt(q.netAtomic ?? q.payoutAtomic)
    const fees = BigInt(q.grossAtomic ?? net) - net
    if (net <= 0n) {
      line.textContent = 'This sale would credit nothing after trading fees.'
      return
    }
    line.replaceChildren(
      'You sell ',
      el('b', { text: `${tokens(units, info.tokensPerUnit)} ${market?.symbol ?? ''}` }),
      ' and get about ',
      el('b', { text: `${xmr(net)} XMR` }),
      ` in your balance, after ${xmr(fees)} XMR in trading fees. No network fee: XMR only pays one when it leaves.`,
    )
    const plan = planSell(s.ready, units)
    floorLine.textContent =
      `Price protection: ${sellFloorSentence(xmr(minOutFromQuote(net, slippageFor('instant'))))}` +
      (plan && plan.length > 1 ? ` This sells ${plan.length} of your notes, one after another.` : '')
    btn.textContent = `Sell ${tokens(units, info.tokensPerUnit)} $${market?.symbol ?? ''}`
    btn.disabled = sellBusy || sellBlockReason() !== '' || !plan
  } catch (err) {
    line.textContent = bal.plain(err)
  }
}

$('#sellamount').addEventListener('input', (e) => {
  if (e.isTrusted) for (const o of document.querySelectorAll('#sellquick button')) o.setAttribute('aria-pressed', 'false')
  clearTimeout(sellQuoteTimer)
  sellQuoteTimer = setTimeout(() => refreshSellQuote().catch(() => {}), 250)
})
// Quick buttons the trader can re-set: their own percents (sell) and XMR
// amounts (buy), saved on this device.
const QUICK_KEYS = { sell: 'moonero.quick.sellPct.v1', buy: 'moonero.quick.buyXmr.v1' }
const loadQuick = (kind, fallback) => {
  try {
    const v = JSON.parse(localStorage.getItem(QUICK_KEYS[kind]) ?? 'null')
    return Array.isArray(v) && v.length === fallback.length ? v.map(String) : fallback
  } catch {
    return fallback
  }
}
function applyQuick(kind, values) {
  const btns = kind === 'sell' ? document.querySelectorAll('#sellquick button[data-pct]') : document.querySelectorAll('.xp-quick [data-amt]:not([data-amt="max"])')
  values.forEach((v, i) => {
    const b = btns[i]
    if (!b) return
    if (kind === 'sell') {
      b.dataset.pct = v
      b.textContent = `${v}%`
    } else {
      b.dataset.amt = v
      b.textContent = v
    }
  })
}
function quickEditor(kind, row, valid, hint) {
  if (!row) return
  const edit = el('button', { type: 'button', class: 'xp-quick-edit', title: 'Edit these buttons', 'aria-label': 'Edit these buttons', text: '✎' })
  const box = el('div', { class: 'xp-quick-editor', hidden: true })
  row.after(edit, box)
  edit.addEventListener('click', () => {
    const btns = kind === 'sell' ? [...row.querySelectorAll('button[data-pct]')] : [...row.querySelectorAll('[data-amt]:not([data-amt="max"])')]
    const inputs = btns.map((b) => el('input', { inputmode: 'decimal', value: kind === 'sell' ? b.dataset.pct : b.dataset.amt, 'aria-label': 'Button value' }))
    const msg = el('small', { class: 'muted', text: hint })
    const save = el('button', { type: 'button', class: 'primary', text: 'Save' })
    const reset = el('button', { type: 'button', text: 'Reset' })
    box.replaceChildren(el('div', { class: 'xp-quick-inputs' }, ...inputs), msg, el('div', { class: 'xp-quick-actions' }, reset, save))
    box.hidden = !box.hidden
    save.addEventListener('click', () => {
      const vals = inputs.map((i) => i.value.trim())
      if (!vals.every(valid)) {
        msg.textContent = `Not saved. ${hint}`
        return
      }
      localStorage.setItem(QUICK_KEYS[kind], JSON.stringify(vals))
      applyQuick(kind, vals)
      box.hidden = true
    })
    reset.addEventListener('click', () => {
      localStorage.removeItem(QUICK_KEYS[kind])
      applyQuick(kind, kind === 'sell' ? ['25', '50', '75', '100'] : ['0.05', '0.1', '0.25', '0.5'])
      box.hidden = true
    })
  })
}
applyQuick('sell', loadQuick('sell', ['25', '50', '75', '100']))
applyQuick('buy', loadQuick('buy', ['0.05', '0.1', '0.25', '0.5']))
quickEditor('sell', $('#sellquick'), (v) => /^\d{1,3}(\.\d{1,2})?$/.test(v) && Number(v) > 0 && Number(v) <= 100, 'Each is a percent from 0.01 to 100. You can also type a percent like 33% in the box above.')
quickEditor('buy', document.querySelector('#buyform .xp-quick, .xp-buybox .xp-quick, .xp-quick:not(#sellquick)'), (v) => /^\d{1,4}(\.\d{1,6})?$/.test(v) && Number(v) > 0, 'Each is an XMR amount above 0.')

for (const b of document.querySelectorAll('#sellquick button')) {
  b.addEventListener('click', () => {
    const s = sellableNow(holdings)
    const bps = BigInt(Math.round(Number(b.dataset.pct) * 100))
    const units = (s.total * bps) / 10_000n
    $('#sellamount').value = units > 0n ? String(units * BigInt(info.tokensPerUnit ?? 1)) : ''
    for (const o of document.querySelectorAll('#sellquick button')) o.setAttribute('aria-pressed', String(o === b))
    $('#sellamount').dispatchEvent(new Event('input'))
  })
}

$('#sellbtn').addEventListener('click', async () => {
  const ss = $('#sellboxstatus')
  const btn = $('#sellbtn')
  const blocked = sellBlockReason()
  if (blocked) {
    setStatus(ss, 'warn', blocked)
    return
  }
  let units
  try {
    units = sellUnitsTyped()
  } catch (err) {
    setStatus(ss, 'bad', err.message)
    return
  }
  const h = await loadHoldings()
  const s = sellableNow(h)
  if (!units || units > s.total) {
    setStatus(ss, 'bad', `Pick between 1 and ${tokens(s.total, info.tokensPerUnit)} units.`)
    return
  }
  const plan = planSell(s.ready, units)
  if (!plan) {
    setStatus(ss, 'bad', 'Could not split that amount across your notes. Pick a share with the buttons.')
    return
  }
  sellBusy = true
  btn.disabled = true
  let soldUnits = 0n
  let credited = 0n
  const sym = market?.symbol ?? ''
  try {
    for (const [i, piece] of plan.entries()) {
      setStatus(ss, 'info', plan.length > 1 ? `Selling note ${i + 1} of ${plan.length}…` : 'Selling into your balance…')
      const q = await api.quoteSell(assetId, piece.units)
      if (BigInt(q.netAtomic ?? q.payoutAtomic) <= 0n) throw new Error('This sale would credit nothing after trading fees.')
      const r = await bal.sellToBalance({ note: piece.note, units: piece.units, assetId, quote: q })
      soldUnits += piece.units
      credited += BigInt(r.creditedAtomic)
    }
    setStatus(ss, 'good', `Sold ${tokens(soldUnits, info.tokensPerUnit)} $${sym}. ${xmr(credited)} XMR added to your balance.`)
    $('#sellamount').value = ''
    for (const o of document.querySelectorAll('#sellquick button')) o.setAttribute('aria-pressed', 'false')
  } catch (err) {
    const done = soldUnits > 0n ? `Sold ${tokens(soldUnits, info.tokensPerUnit)} of ${tokens(units, info.tokensPerUnit)} units (${xmr(credited)} XMR added to your balance), then stopped: ` : ''
    if (err.blocks) {
      setStatus(ss, 'info', `${done}${done ? 'the next note' : 'This note'} is not sellable yet.`)
      const wait = $('#sellwait')
      wait.hidden = false
      sellWaitStop?.()
      sellWaitStop = bal.countdown(wait, err.blocks, { done: () => (wait.hidden = true) })
    } else setStatus(ss, 'bad', `${done}${bal.plain(err)}`)
  } finally {
    sellBusy = false
    await Promise.all([loadMarket(), renderNotes(), renderSolvency(), renderFills()]).catch(() => {})
    renderMine()
    renderPressure().catch(() => {})
    await renderSellPane().catch(() => {})
  }
})

// ---------- boot ----------

await health()
strip = await bal.mountTradeStrip(balHost, {
  getMarket: () => market,
  // The privacy switch changes how buys and sells are paid: redraw both.
  onChange: () => {
    sellBalanceMode = null
    syncPayWay()
    renderNotes().catch(() => {})
  },
  onUpdate: () => syncPayWay(),
})
// A link may open the coin straight on the Sell tab (token.html?asset=…&side=sell).
if (new URLSearchParams(location.search).get('side') === 'sell') setSide('sell')
try {
  await loadMarket()
  await Promise.all([renderNotes(), renderSolvency(), renderFills(), renderRewards(), refreshQuote()])
  renderMine()
} catch (err) {
  setStatus(status, 'bad', err.message)
}

setInterval(async () => {
  try {
    await loadMarket()
    await Promise.all([renderSolvency(), renderFills()])
    if (!$('#pane-mine').hidden) renderMine()
  } catch {
    /* transient, the banner and status already cover hard failures */
  }
}, 10_000)
