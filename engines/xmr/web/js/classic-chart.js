// The classic candlestick chart: the TradingView look traders expect from
// pump.fun and Trojan. Drawn with TradingView Lightweight Charts (Apache-2.0,
// vendored at /vendor/lightweight-charts.js, loaded only when a chart is shown).
// Reads the same /api/candles the 3D chart and the text table read, so every
// candle still traces back to the book's own fills.

const ATOMIC = 1e12
const POLL_MS = 5000
const COLORS = { up: '#22c55e', down: '#ef4444', upVol: 'rgba(34,197,94,.45)', downVol: 'rgba(239,68,68,.45)' }

let library = null
function loadLibrary() {
  library ??= new Promise((resolve, reject) => {
    if (globalThis.LightweightCharts) return resolve(globalThis.LightweightCharts)
    const s = document.createElement('script')
    s.src = '/vendor/lightweight-charts.js'
    s.onload = () => (globalThis.LightweightCharts ? resolve(globalThis.LightweightCharts) : reject(new Error('the chart library did not start')))
    s.onerror = () => {
      library = null
      reject(new Error('the chart library did not load'))
    }
    document.head.append(s)
  })
  return library
}

const SUBSCRIPT = '₀₁₂₃₄₅₆₇₈₉'

/** 0.000002058 -> "0.0₅2058": the leading-zero count as a subscript, as pump.fun and Trojan show tiny prices. */
export function formatPrice(value) {
  if (!Number.isFinite(value)) return ''
  const v = Math.abs(value)
  if (v === 0) return '0'
  if (v >= 1) return value.toFixed(4)
  if (v >= 0.001) return value.toFixed(6)
  const zeros = Math.ceil(-Math.log10(v)) - 1
  const digits = Math.round(v * 10 ** (zeros + 4)).toString().replace(/0+$/, '') || '0'
  const sub = String(zeros).split('').map((d) => SUBSCRIPT[Number(d)]).join('')
  return `${value < 0 ? '-' : ''}0.0${sub}${digits}`
}

/**
 * Candles from the first trade on (empty, carried-forward candles before a
 * project's first trade are not history), as chart rows.
 */
export function toRows(candles) {
  const first = candles.findIndex((c) => Number(c.trades) > 0)
  const start = first === -1 ? Math.max(0, candles.length - 60) : Math.max(0, first - 3)
  const out = []
  // Each candle opens at the previous traded close, as pump.fun and Trojan
  // draw them: one trade in a period still shows how far the price moved,
  // instead of a flat dash.
  let prevClose = null
  for (const c of candles.slice(start)) {
    // A period with no trades draws nothing, as on pump.fun: a flat "candle"
    // there would be a price nobody traded at.
    if (!(Number(c.trades) > 0)) {
      out.push({ time: Math.floor(Number(c.openTime) / 1000), empty: true })
      continue
    }
    const open = prevClose ?? Number(c.open) / ATOMIC
    const close = Number(c.close) / ATOMIC
    prevClose = close
    out.push({
      time: Math.floor(Number(c.openTime) / 1000),
      open,
      high: Math.max(open, Number(c.high) / ATOMIC),
      low: Math.min(open, Number(c.low) / ATOMIC),
      close,
      volume: Number(c.volumeAtomic) / ATOMIC,
      up: close >= open,
    })
  }
  return out
}

/**
 * Same surface as the 3D widget (setSymbol, setResolution, setStyle,
 * setMode, destroy), so the terminal can swap one for the other.
 */
/**
 * Your own buys and sells on this device (local notes), as chart markers.
 * Nothing is sent anywhere: the notes never leave the browser.
 */
export function ownMarkers(notes, assetId, stepMs, firstTime) {
  const snap = (ms) => Math.floor(Math.floor(ms / stepMs) * stepMs / 1000)
  // One marker per candle per side: a sell spread over several notes, or the
  // change note a partial sell leaves behind, is still one action.
  const seen = new Map()
  const add = (time, side) => {
    const key = `${time}|${side}`
    const m = seen.get(key)
    if (m) {
      m.count++
      m.text = `You ${side === 'buy' ? 'bought' : 'sold'} ×${m.count}`
      return
    }
    seen.set(key, side === 'buy'
      ? { time, position: 'belowBar', color: COLORS.up, shape: 'arrowUp', text: 'You bought', count: 1 }
      : { time, position: 'aboveBar', color: COLORS.down, shape: 'arrowDown', text: 'You sold', count: 1 })
  }
  const soldTimes = new Set()
  for (const n of notes) {
    if (n.assetId !== assetId) continue
    // a change note is what was left after a sell, not a buy
    if (n.createdAt && !n.changeOf) add(snap(n.createdAt), 'buy')
    if (n.soldAt) {
      const t = snap(n.soldAt)
      // several notes sold in one go (same second) count once
      const k = `${t}|${Math.floor(n.soldAt / 5000)}`
      if (!soldTimes.has(k)) {
        soldTimes.add(k)
        add(t, 'sell')
      }
    }
  }
  return [...seen.values()]
    .map(({ count, ...m }) => (void count, m))
    .filter((m) => firstTime === null || m.time >= firstTime)
    .sort((a, b) => a.time - b.time)
}

export async function createClassicChart({ el, symbol, resolution = '1h', style = 'candle', onSummary = () => {}, onTick = () => {}, onReady = () => {}, onError = () => {} }) {
  const LWC = await loadLibrary()
  const root = document.createElement('div')
  root.className = 'classic-chart'
  root.style.cssText = 'position:absolute;inset:0;z-index:1'
  el.append(root)
  let notesOf = () => []
  try {
    const core = await import('/js/core.js')
    notesOf = () => core.loadNotes()
  } catch {
    notesOf = () => []
  }

  const chart = LWC.createChart(root, {
    autoSize: true,
    layout: { background: { type: 'solid', color: 'transparent' }, textColor: '#9aa0a6', fontFamily: 'inherit', fontSize: 11 },
    grid: { vertLines: { color: 'rgba(255,255,255,.04)' }, horzLines: { color: 'rgba(255,255,255,.05)' } },
    rightPriceScale: { borderColor: 'rgba(255,255,255,.08)', scaleMargins: { top: 0.12, bottom: 0.26 } },
    timeScale: { borderColor: 'rgba(255,255,255,.08)', timeVisible: true, secondsVisible: false, rightOffset: 6, barSpacing: 9, minBarSpacing: 3 },
    crosshair: { mode: LWC.CrosshairMode.Normal },
    localization: { priceFormatter: formatPrice },
  })
  const volume = chart.addHistogramSeries({ priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false })
  chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } })

  const st = { symbol, resolution, style, series: null, timer: null, dead: false, rows: [], fitted: false, stepMs: 60_000 }

  function applyMarkers() {
    if (!st.series) return
    const first = st.rows.length ? st.rows[0].time : null
    try {
      st.series.setMarkers(ownMarkers(notesOf(), st.symbol, st.stepMs, first))
    } catch {
      /* a marker on a time the series does not hold is skipped, not fatal */
    }
  }
  // Price or market cap. Market cap = price x total supply, shown in USD when
  // the page knows XMR/USD, else in XMR. Same candles, scaled.
  st.mode = { kind: 'price', mult: 1, usd: null }
  const fmtValue = (v) => {
    if (st.mode.kind === 'price') return formatPrice(v)
    if (st.mode.usd) {
      const u = v * st.mode.usd
      return u >= 1e6 ? `$${(u / 1e6).toFixed(2)}M` : u >= 1e3 ? `$${(u / 1e3).toFixed(1)}K` : `$${u.toFixed(u >= 1 ? 0 : 2)}`
    }
    return `${v >= 1 ? v.toFixed(2) : v.toFixed(4)} XMR`
  }
  const priceFormat = { type: 'custom', formatter: (v) => fmtValue(v), minMove: 1e-12 }
  chart.applyOptions({ localization: { priceFormatter: (v) => fmtValue(v) } })

  function makeSeries() {
    if (st.series) chart.removeSeries(st.series)
    if (st.style === 'line') st.series = chart.addAreaSeries({ lineColor: COLORS.up, topColor: 'rgba(34,197,94,.25)', bottomColor: 'rgba(34,197,94,0)', lineWidth: 2, priceFormat })
    else if (st.style === 'bar') st.series = chart.addBarSeries({ upColor: COLORS.up, downColor: COLORS.down, priceFormat })
    else {
      const hollow = st.style === 'hollow'
      st.series = chart.addCandlestickSeries({
        upColor: hollow ? 'rgba(0,0,0,0)' : COLORS.up,
        downColor: COLORS.down,
        borderUpColor: COLORS.up,
        borderDownColor: COLORS.down,
        wickUpColor: COLORS.up,
        wickDownColor: COLORS.down,
        priceFormat,
      })
    }
    paint()
  }

  function paint() {
    const rows = st.rows
    const line = st.style === 'line'
    const k = st.mode.mult
    st.series.setData(rows.filter((r) => !(line && r.empty)).map((r) => (r.empty ? { time: r.time } : line ? { time: r.time, value: r.close * k } : { time: r.time, open: r.open * k, high: r.high * k, low: r.low * k, close: r.close * k })))
    volume.setData(rows.map((r) => (r.empty ? { time: r.time } : { time: r.time, value: r.volume, color: r.up ? COLORS.upVol : COLORS.downVol })))
    if (!st.fitted && rows.length) {
      // Show the last ~80 candles, the way a trader opens a chart.
      chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, rows.length - 80), to: rows.length + 4 })
      st.fitted = true
    }
    applyMarkers()
  }

  async function load() {
    const want = `${st.symbol}|${st.resolution}`
    const res = await fetch(`/api/candles?asset=${encodeURIComponent(st.symbol)}&interval=${encodeURIComponent(st.resolution)}&limit=500`)
    const body = await res.json().catch(() => null)
    if (st.dead || want !== `${st.symbol}|${st.resolution}`) return
    if (!res.ok || !body?.success) throw new Error(body?.error ?? `HTTP ${res.status}`)
    const data = body.data
    st.stepMs = Number(data.stepMs) || st.stepMs
    st.rows = toRows(data.candles ?? [])
    paint()
    onSummary(data)
    onTick(data)
    if (!data.summary?.trades) {
      const err = new Error('no trades yet')
      err.code = 'empty'
      onError(err)
    } else onReady()
  }

  function schedule() {
    clearTimeout(st.timer)
    st.timer = setTimeout(async () => {
      if (st.dead) return
      if (!document.hidden) await load().catch(() => {})
      schedule()
    }, POLL_MS)
  }

  makeSeries()
  try {
    await load()
  } catch (err) {
    onError(err)
  }
  schedule()

  return {
    get symbol() {
      return st.symbol
    },
    async setSymbol(s, _info, resolution) {
      st.symbol = s
      if (resolution) st.resolution = resolution
      st.fitted = false
      st.rows = []
      await load().catch(onError)
    },
    async setResolution(r) {
      st.resolution = r
      st.fitted = false
      await load().catch(onError)
    },
    setStyle({ type } = {}) {
      if (!type || type === st.style) return
      st.style = type
      makeSeries()
    },
    setMode() {},
    /** 'price' or 'mcap' (needs the coin's total supply in units; usd = XMR/USD or null). */
    setValueMode(kind, { supply = 0, usd = null } = {}) {
      st.mode = kind === 'mcap' && supply > 0 ? { kind: 'mcap', mult: supply, usd } : { kind: 'price', mult: 1, usd: null }
      paint()
    },
    destroy() {
      st.dead = true
      clearTimeout(st.timer)
      chart.remove()
      root.remove()
    },
  }
}
