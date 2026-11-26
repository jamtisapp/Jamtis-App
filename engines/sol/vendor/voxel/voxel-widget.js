import { Chart3D } from './chart.js'
import { attachGestures } from './gestures.js'
import { formatPrice, formatTime, niceTicks, logTicks } from './format.js'

/* ----------------------------------------------------------------------------
   Embeddable chart widget.

   Drop-in for a launchpad or terminal. It owns its own canvas, axes, crosshair
   and gestures, and deliberately ships no toolbar â€” the host app already has
   one and should drive the widget through its methods.

     const chart = createVoxelChart({
       el: document.querySelector('#chart'),
       source: 'geckoterminal',
       symbol: 'solana:6e3jZLtf4tQbWZm3f7A66jF8tfZn6MRQVrbDFgcNWarA',
       resolution: '60',
       indicators: ['ema', 'vol', 'rsi'],
       mode: '3d',
       onSelect: (bar) => {},
     })

     chart.setSymbol('solana:...')
     chart.setResolution('5')
     chart.setIndicators(['ema', 'macd'])
     chart.setMode('2d')
     await chart.capture()
     chart.destroy()
---------------------------------------------------------------------------- */

// Upstream kept a `BUILTIN` map of named remote sources here (hyperliquid,
// binance, geckoterminal). Those adapters were not copied into this project, so
// the map referenced three identifiers that do not exist and threw a
// ReferenceError the moment the module was evaluated. The only source on this
// site is the one the host passes in, so the map is gone rather than emptied.

const CSS = `
.vx-root{position:relative;width:100%;height:100%;overflow:hidden;background:#070a0c;
  font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#e6edf0}
.vx-canvas{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;cursor:crosshair}
.vx-axis{position:absolute;pointer-events:none;z-index:3;transition:opacity .3s}
.vx-axis-y{top:0;right:0;width:74px;height:100%}
.vx-axis-x{left:0;bottom:0;height:22px;width:100%}
.vx-axis span{position:absolute;color:#6f7c85;font-size:10px;white-space:nowrap}
.vx-axis-y span{right:7px;transform:translateY(-50%)}
.vx-axis-x span{bottom:5px;transform:translateX(-50%)}
.vx-cross{position:absolute;background:#3d474e;z-index:4;pointer-events:none;opacity:0;transition:opacity .12s}
.vx-cross.h{left:0;right:74px;height:1px}
.vx-cross.v{top:0;bottom:22px;width:1px}
.vx-cross.on{opacity:.7}
.vx-tag{position:absolute;z-index:5;background:#171d22;border:1px solid #222a30;font-size:10px;
  padding:2px 6px;border-radius:4px;pointer-events:none;opacity:0;white-space:nowrap;transition:opacity .12s}
.vx-tag.on{opacity:1}
.vx-tag.y{right:3px;transform:translateY(-50%)}
.vx-tag.x{bottom:2px;transform:translateX(-50%)}
.vx-tag.last{right:3px;transform:translateY(-50%);border:0;font-weight:700;color:#06120c}
.vx-ohlc{position:absolute;top:8px;left:10px;z-index:6;display:flex;flex-wrap:wrap;gap:8px;
  font-size:10px;color:#6f7c85;pointer-events:none}
.vx-ohlc b{color:#e6edf0;font-weight:500}
.vx-status{position:absolute;inset:0;display:grid;place-items:center;z-index:7;color:#6f7c85;
  font-size:11px;letter-spacing:.12em;text-transform:uppercase;pointer-events:none;transition:opacity .3s}
.vx-status.gone{opacity:0}
`

let styleInjected = false
function injectCSS() {
  if (styleInjected) return
  const s = document.createElement('style')
  s.textContent = CSS
  document.head.appendChild(s)
  styleInjected = true
}

export function createVoxelChart(opts = {}) {
  const {
    el,
    source: srcOpt = 'hyperliquid',
    symbol: initialSymbol,
    resolution = '60',
    indicators = ['ema', 'vol', 'rsi'],
    style,
    mode = '3d',
    bars: wantBars = 800,
    showOHLC = true,
    showAxes = true,
    onSelect,
    onBar,
    onReady,
    onError,
  } = opts

  if (!el) throw new Error('createVoxelChart needs an `el`')
  injectCSS()

  // Named built-in sources are gone on purpose. Upstream shipped hyperliquid,
  // binance and geckoterminal adapters, and every one of them is a request to
  // somebody else's server from the visitor's own IP address. On this site the
  // only source is the one the host passes in, and the only one that exists
  // points at our own /api/candles.
  const source = srcOpt
  if (!source || typeof source === 'string') {
    throw new Error('createVoxelChart needs a source object; remote named sources are not available here')
  }

  /* ---------------------------------------------------------------- DOM */

  const root = document.createElement('div')
  root.className = 'vx-root'
  const canvas = document.createElement('canvas')
  canvas.className = 'vx-canvas'
  root.appendChild(canvas)

  const mk = (cls, parent = root) => {
    const d = document.createElement('div')
    d.className = cls
    parent.appendChild(d)
    return d
  }
  const axisY = showAxes ? mk('vx-axis vx-axis-y') : null
  const axisX = showAxes ? mk('vx-axis vx-axis-x') : null
  const crossH = mk('vx-cross h')
  const crossV = mk('vx-cross v')
  const tagY = mk('vx-tag y')
  const tagX = mk('vx-tag x')
  const tagLast = mk('vx-tag last')
  const ohlc = showOHLC ? mk('vx-ohlc') : null
  const status = mk('vx-status')
  status.textContent = 'Loading'
  el.appendChild(root)

  /* -------------------------------------------------------------- chart */

  const chart = new Chart3D(canvas)
  chart.setActive(indicators)
  if (style) chart.setStyle(style)
  chart.setMode(mode === '2d' ? 0 : 1)

  const st = { symbol: initialSymbol, resolution, info: opts.info ?? null, stop: null, dead: false, fetching: false, done: false, retry: 0 }

  const setStatus = (m) => {
    status.textContent = m ?? ''
    status.classList.toggle('gone', !m)
  }

  async function load() {
    setStatus('Loading')
    try {
      if (st.stop) {
        st.stop()
        st.stop = null
      }
      if (!st.symbol && source.defaultSymbol) st.symbol = await source.defaultSymbol()

      // Skip resolve() when the host already knows the symbol. A scanner has
      // the pool metadata in the row the user just clicked, so calling the API
      // again doubles the upstream requests per chart switch for nothing â€”
      // and on a rate-limited free tier that is the difference between the
      // chart loading and not.
      const info = st.info ?? (await source.resolve(st.symbol))
      const to = Math.floor(Date.now() / 1000)
      const rows = await source.history({
        symbol: st.symbol,
        resolution: st.resolution,
        from: to - wantBars * 3600,
        to,
        countBack: wantBars,
      })
      rows.sort((a, b) => a.time - b.time)
      if (!rows.length) throw new Error('no data')
      chart.setBars(rows)
      setStatus(null)
      paintOHLC(chart.bars.length - 1)
      st.stop = source.stream({
        symbol: st.symbol,
        resolution: st.resolution,
        onBar: (b) => {
          chart.updateLast(b)
          if (chart.hover < 0) paintOHLC(chart.bars.length - 1)
          onBar?.(b)
        },
      })
      onReady?.({ symbol: st.symbol, info, bars: rows.length })
    } catch (err) {
      // Say what actually went wrong. "Could not load" hid an upstream rate
      // limit behind a generic message and made it look like a broken chart.
      if (err?.code === 'throttled') {
        const secs = err.retryAfter ?? 30
        setStatus(`Rate limited - retrying in ${secs}s`)
        clearTimeout(st.retry)
        st.retry = setTimeout(() => !st.dead && load(), (secs + 1) * 1000)
      } else {
        setStatus(err?.message ? 'Error: ' + err.message : 'Could not load')
      }
      onError?.(err)
    }
  }

  async function loadMore() {
    if (st.fetching || st.done || !chart.bars.length) return
    st.fetching = true
    try {
      const oldest = Math.floor(chart.bars[0].time / 1000)
      const older = await source.history({
        symbol: st.symbol,
        resolution: st.resolution,
        from: oldest - wantBars * 3600,
        to: oldest,
        countBack: wantBars,
      })
      older.sort((a, b) => a.time - b.time)
      const before = chart.bars.length
      chart.prependBars(older)
      if (chart.bars.length === before) st.done = true
    } catch {
      st.done = true
    }
    st.fetching = false
  }

  /* ------------------------------------------------------------ painting */

  function paintOHLC(i) {
    if (!ohlc) return
    const b = chart.bars[i]
    if (!b) return
    const up = b.close >= b.open
    ohlc.innerHTML = ''
    for (const [k, v] of [
      ['O', formatPrice(b.open)],
      ['H', formatPrice(b.high)],
      ['L', formatPrice(b.low)],
      ['C', formatPrice(b.close)],
    ]) {
      const s = document.createElement('span')
      s.innerHTML = `${k}<b></b>`
      s.querySelector('b').textContent = v
      s.querySelector('b').style.color = up ? '#26d07c' : '#f2405a'
      ohlc.appendChild(s)
    }
  }

  const yPool = []
  const xPool = []
  const grab = (pool, host) => {
    for (const s of pool) if (!s.dataset.used) return s
    const s = document.createElement('span')
    host.appendChild(s)
    pool.push(s)
    return s
  }

  function paintAxes() {
    if (!showAxes) return
    for (const s of yPool) s.dataset.used = ''
    for (const s of xPool) s.dataset.used = ''

    const ticks = (chart.log ? logTicks : niceTicks)(chart.lo, chart.hi, 6)
    chart.setGridTicks(ticks)
    for (const t of ticks) {
      const p = chart.projectPrice(t)
      if (!p.visible) continue
      const e = grab(yPool, axisY)
      e.dataset.used = '1'
      e.textContent = formatPrice(t)
      e.style.top = p.y + 'px'
      e.style.display = ''
    }

    const { from, to } = chart.window()
    // pixel-based spacing so labels never collide on a narrow viewport
    const stride = Math.max(1, Math.ceil(78 / Math.max(chart._pxPerBar(), 0.5)))
    for (let i = from; i < to; i += stride) {
      const bar = chart.bars[i]
      if (!bar) continue
      const p = chart.project(chart.indexToX(i), chart.panePrice.position.y - 2, 0)
      if (!p.visible) continue
      const e = grab(xPool, axisX)
      e.dataset.used = '1'
      e.textContent = formatTime(bar.time, st.resolution)
      e.style.left = p.x + 'px'
      e.style.display = ''
    }
    for (const s of yPool) if (!s.dataset.used) s.style.display = 'none'
    for (const s of xPool) if (!s.dataset.used) s.style.display = 'none'

    const fade = 1 - Math.min(1, chart.mode3d * Math.abs(chart.orbit.yaw) * 1.6)
    axisY.style.opacity = String(Math.max(0.15, fade))
    axisX.style.opacity = String(Math.max(0.15, fade))

    const last = chart.bars[chart.bars.length - 1]
    if (last) {
      const p = chart.projectPrice(last.close)
      tagLast.textContent = formatPrice(last.close)
      tagLast.style.top = p.y + 'px'
      tagLast.style.background = last.close >= last.open ? '#26d07c' : '#f2405a'
      tagLast.style.color = last.close >= last.open ? '#06120c' : '#fff'
      tagLast.classList.add('on')
    }
  }

  let ptr = null
  function paintCross() {
    const els = [crossH, crossV, tagY, tagX]
    if (!ptr || chart.hover < 0) {
      for (const e of els) e.classList.remove('on')
      return
    }
    for (const e of els) e.classList.add('on')
    crossH.style.top = ptr.y + 'px'
    crossV.style.left = ptr.x + 'px'
    const y0 = chart.projectPrice(chart.lo).y
    const y1 = chart.projectPrice(chart.hi).y
    const t = y1 === y0 ? 0 : (ptr.y - y0) / (y1 - y0)
    tagY.textContent = formatPrice(chart.yToPrice(t * 46))
    tagY.style.top = ptr.y + 'px'
    const b = chart.bars[chart.hover]
    tagX.textContent = b ? formatTime(b.time, st.resolution) : ''
    tagX.style.left = ptr.x + 'px'
  }

  /* ----------------------------------------------------------- gestures */

  let acc = 0
  attachGestures(canvas, {
    onPan(dx, dy) {
      chart.stopFling()
      // In 3D a one-finger or left-button drag turns the camera. Panning
      // through time stays on 2D, where it is the only thing a drag can mean.
      if (chart.modeWant >= 0.5) {
        chart.orbitBy(dx * 1.4, dy * 1.4)
        chart.hover = -1
        ptr = null
        return
      }
      acc += -dx / chart._pxPerBar()
      const whole = Math.trunc(acc)
      if (whole !== 0) {
        chart.pan(whole)
        acc -= whole
        if (chart.needsHistory()) loadMore()
      }
      chart.hover = -1
      ptr = null
    },
    onFling(v) {
      if (chart.modeWant < 0.5) chart.fling(v)
    },
    onOrbit(dx, dy) {
      chart.orbitBy(dx, dy)
    },
    onZoom(f, cx) {
      chart.zoomAt(f, cx)
      if (chart.needsHistory()) loadMore()
    },
    onPriceScale(dy) {
      chart.scalePrice(dy)
    },
    onTimeScale(dx) {
      chart.zoomBars(dx > 0 ? 0.97 : 1.03)
    },
    onDoubleTap() {
      chart.resetScale()
    },
    onHover(x, y) {
      if (x < 0) {
        ptr = null
        chart.hover = -1
        if (chart.bars.length) paintOHLC(chart.bars.length - 1)
        return
      }
      const r = canvas.getBoundingClientRect()
      ptr = { x: x - r.left, y: y - r.top }
      const i = chart.pick(x, y)
      chart.hover = i
      if (i >= 0) paintOHLC(i)
    },
    onTap(x, y) {
      const i = chart.pick(x, y)
      if (i >= 0) {
        chart.hover = i
        paintOHLC(i)
        onSelect?.(chart.bars[i], i)
      }
    },
  })

  /* --------------------------------------------------------------- loop */

  let raf = 0
  const frame = () => {
    if (st.dead) return
    chart.update()
    paintAxes()
    paintCross()
    raf = requestAnimationFrame(frame)
  }
  frame()
  load()

  const ro = new ResizeObserver(() => {
    chart.invalidateRect()
    chart.resize()
  })
  ro.observe(el)

  /* ---------------------------------------------------------------- API */

  return {
    chart,
    get symbol() {
      return st.symbol
    },
    /**
     * @param {string} s
     * @param {object} [info] known symbol info, skips resolve()
     * @param {string} [resolution]
     *   Optional, and added here: a host that switches market and interval at
     *   the same moment would otherwise call setSymbol and setResolution and
     *   trigger two loads, the first of which fetches the old market at the new
     *   interval and can only be thrown away.
     */
    setSymbol(s, info, resolution) {
      st.symbol = s
      st.info = info ?? null
      if (resolution) st.resolution = resolution
      st.done = false
      clearTimeout(st.retry)
      return load()
    },
    setResolution(r) {
      st.resolution = r
      st.done = false
      return load()
    },
    setIndicators(ids) {
      chart.setActive(ids)
    },
    setStyle(patch) {
      chart.setStyle(patch)
    },
    setMode(m) {
      chart.setMode(m === '2d' || m === 0 ? 0 : 1)
    },
    setBackground(preset) {
      chart.background.applyPreset(preset)
    },
    async setBackgroundImage(file) {
      await chart.background.setImageFile(file)
    },
    capture(caption) {
      return chart.capture({ caption })
    },
    toCSV() {
      return chart.toCSV()
    },
    resetView() {
      chart.resetScale()
      chart.orbitStep('reset')
    },
    /** Nudge the 3D camera: 'left' | 'right' | 'up' | 'down' | 'reset'. */
    orbitStep(dir) {
      chart.orbitStep(dir)
    },
    /**
     * Aim the 3D camera from device tilt. yaw and pitch are -1..1 offsets
     * from the resting view; the chart clamps and eases toward them.
     */
    tilt(yaw, pitch) {
      if (chart.modeWant < 0.5) return
      const c = (v) => Math.max(-1, Math.min(1, v))
      chart.orbitWant.yaw = Math.max(-0.85, Math.min(0.85, 0.34 + c(yaw) * 0.8))
      // Pitch floor matches chart.js: never aim the camera under the panes.
      chart.orbitWant.pitch = Math.max(0, Math.min(1.05, 0.3 + c(pitch) * 0.7))
    },
    destroy() {
      st.dead = true
      clearTimeout(st.retry)
      cancelAnimationFrame(raf)
      ro.disconnect()
      st.stop?.()
      chart.renderer.dispose()
      root.remove()
    },
  }
}
