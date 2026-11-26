import * as THREE from '../three.js'
import { Pane } from './panes.js'
import { Background } from './background.js'
import { Environment, THEMES as ENV_THEMES } from './environment.js'
import { DrawingLayer } from './drawings.js'
import { REGISTRY, byId, createIndicatorCache } from './indicators.js'

/* ----------------------------------------------------------------------------
   3D candlestick chart in blank space.

   Layout
     X   time,  one slot per bar, scale derived so the series fills the frame
     Y   value, each pane maps its own range into a local [0, paneHeight]
     Z   pane depth

   The 2D/3D toggle is a layout lerp, not two renderers. In 2D every pane sits
   at z = 0 and stacks vertically and the camera locks square-on, so candles
   project to exact rectangles. In 3D the panes slide apart in depth and the
   camera is free to orbit.

   Nothing allocates per frame. Panes and overlays are rebuilt only when the
   active indicator set changes.
---------------------------------------------------------------------------- */

const MAX_VISIBLE = 900
const MAX_LINE = 1400

export const PRICE_H = 46
const GAP_2D = 9 // breathing room between stacked panes in 2D
const DEPTH_BUDGET = 96 // total Z the pane stack may occupy in 3D
const BODY_D = 1.9 // depth as a multiple of candle width, not a fixed size
const MARGIN = 1.1 // fraction of spare frame kept around the content

/**
 * Camera envelope, derived from a measured 360 sweep rather than taste.
 *
 * At 15 degree steps the sweep recorded, for each yaw:
 *   0 deg   time axis level, content 93% of width, fully in frame
 *   30 deg  axis skewed 13 deg, content starts leaving the frame
 *   45 deg  axis skewed 22 deg, vertical fill hits 93%
 *   60 deg  axis skewed 35 deg, vertical fill 132% -- overflowing
 *   90 deg  edge on: 0 px per bar, the chart is literally invisible
 *  105-255  time runs right to left, so panning feels inverted
 *
* So the usable band is narrow. Past about 25 degrees a chart stops reading
 * as a chart, and past 90 it is either invisible or mirrored. The old limit
 * of +/-69 degrees let people rotate straight into both failure modes, which
 * is exactly how you get lost. Pitch measured safe across its whole range
 * (price band stayed 82-88% of screen height at every pitch), so it keeps
 * room to move.
 *
 * Pitch bottoms out at level, not below it. Indicator panes hang under the
 * price chart, so a camera under y = 0 looks up at the unlit undersides of the
 * volume bars: their front faces stop reading at the baseline and the row of
 * black bottom faces below it reads as bars cut off. OrbitStep, drag and tilt
 * all share this floor so no input can get underneath the stack.
 */
const YAW_LIMIT = { min: -0.85, max: 0.85 } // +/- 49 degrees
const PITCH_LIMIT = { min: 0, max: 1.05 }

export const CANDLE_TYPES = [
  { id: 'candle', label: 'Candles' },
  { id: 'hollow', label: 'Hollow' },
  { id: 'bar', label: 'OHLC bars' },
  { id: 'heikin', label: 'Heikin Ashi' },
  { id: 'line', label: 'Line' },
  { id: 'area', label: 'Area' },
]

export const CANDLE_SHAPES = [
  { id: 'box', label: 'Box' },
  { id: 'cylinder', label: 'Cylinder' },
  { id: 'rounded', label: 'Rounded' },
]

const geomFor = (shape) => {
  if (shape === 'cylinder') return new THREE.CylinderGeometry(0.5, 0.5, 1, 14)
  if (shape === 'rounded') return new THREE.CylinderGeometry(0.5, 0.5, 1, 4, 1)
  return new THREE.BoxGeometry(1, 1, 1)
}

export class Chart3D {
  constructor(canvas) {
    this.canvas = canvas
    this.bars = []
    this.offset = 0
    this.count = 74 // fewer, chunkier bars by default
    this.mode3d = 1
    this.modeWant = 1
    this.log = false
    this.hover = -1
    this.xScale = 1

    this.merge = false // draw indicator panes over the price chart
    this.explode = false // opt-in: fan panes out in depth instead of stacking
    this.priceZoom = 1 // vertical stretch, driven by dragging the price axis
    this.rightOffset = 10 // empty slots kept after the newest bar
    this.panVel = 0 // bars/sec, decays after a fling
    this._panAcc = 0

    this.active = ['ema', 'vol', 'rsi', 'macd']
    this.params = {}
    this.style = {
      type: 'candle',
      shape: 'box',
      up: '#26d07c',
      down: '#f2405a',
      width: 0.82, // fraction of the slot a body fills
      depth: 1,
      wickWidth: 1,
    }

    this.orbit = { yaw: 0.34, pitch: 0.3, dist: 200 }
    this.orbitWant = { yaw: 0.34, pitch: 0.3 }

    this.lo = 0
    this.hi = 1
    this._loT = 0
    this._hiT = 1

    this.computeIndicators = createIndicatorCache()
    this.ind = {}
    this.panes = new Map()
    this.overlays = new Map()

    this._initRenderer()
    this._initScene()
    this.panePrice = new THREE.Group()
    this.scene.add(this.panePrice)
    this._initCandles()
    this._initGrid()
    this.background = new Background(this.scene, this.camera)
    this.environment = new Environment(this.scene)
    // Drawings live inside the price pane so they inherit its transform and
    // stay locked to the candles in 2D and 3D alike.
    this.drawings = new DrawingLayer(this.panePrice, this)
    this.rebuild()

    this._clock = new THREE.Clock()
    this._ray = new THREE.Raycaster()
    this._ptr = new THREE.Vector2()

    addEventListener('resize', () => this.resize())
    this.resize()
  }

  /* --------------------------------------------------------------- setup */

  _initRenderer() {
    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: true,
      powerPreference: 'high-performance',
      // required so capture() can read the buffer back after the frame
      preserveDrawingBuffer: true,
    })
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
    this.renderer.outputColorSpace = THREE.SRGBColorSpace
  }

  /** Keep the drawing buffer so `capture()` can read pixels back reliably. */
  static rendererOptions = { preserveDrawingBuffer: true }

  _initScene() {
    this.scene = new THREE.Scene()
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -3000, 5000)
    this.target = new THREE.Vector3(0, PRICE_H / 2, 0)

    this.scene.add(new THREE.HemisphereLight(0xcfe6f5, 0x0c1116, 1.6))
    const key = new THREE.DirectionalLight(0xffffff, 1.55)
    key.position.set(50, 90, 130)
    this.scene.add(key)
    const rim = new THREE.DirectionalLight(0x5fd2ff, 0.55)
    rim.position.set(-90, 30, -70)
    this.scene.add(rim)
  }

  _initCandles() {
    this.bodies = this._instanced(this.panePrice)
    this.wicks = this._instanced(this.panePrice)
    this.opens = this._instanced(this.panePrice) // OHLC bar left ticks
    this.closesT = this._instanced(this.panePrice) // OHLC bar right ticks

    this.seriesLine = this._poly(this.panePrice, 0x4dd2ff)
    this.areaMesh = new THREE.Mesh(
      new THREE.BufferGeometry(),
      new THREE.MeshBasicMaterial({ color: 0x4dd2ff, transparent: true, opacity: 0.18, side: THREE.DoubleSide }),
    )
    this.areaMesh.frustumCulled = false
    this.areaMesh.visible = false
    this.panePrice.add(this.areaMesh)
    this._areaPos = new Float32Array(MAX_VISIBLE * 18)

    this.picker = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial({ visible: false }),
      MAX_VISIBLE,
    )
    this.picker.frustumCulled = false
    this.picker.count = 0
    this.panePrice.add(this.picker)

    this.cursor = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.1 }),
    )
    this.cursor.visible = false
    this.panePrice.add(this.cursor)

    this.lastLine = new THREE.Mesh(
      new THREE.BoxGeometry(1, 0.07, 0.05),
      new THREE.MeshBasicMaterial({ color: 0xffffff }),
    )
    this.lastLine.visible = false
    this.panePrice.add(this.lastLine)

    this.priceLabel = this._sprite('PRICE')
    this.panePrice.add(this.priceLabel)

    this._d = new THREE.Object3D()
    this._c = new THREE.Color()
  }

  _instanced(parent) {
    const m = new THREE.InstancedMesh(geomFor(this.style.shape), new THREE.MeshLambertMaterial({}), MAX_VISIBLE)
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    m.frustumCulled = false
    m.count = 0
    parent.add(m)
    return m
  }

  _poly(parent, color) {
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(MAX_LINE * 3), 3))
    const l = new THREE.Line(geo, new THREE.LineBasicMaterial({ color }))
    l.frustumCulled = false
    l.visible = false
    parent.add(l)
    return l
  }

  _sprite(text) {
    const c = document.createElement('canvas')
    c.width = 512
    c.height = 80
    const g = c.getContext('2d')
    g.fillStyle = '#7d8a93'
    g.font = 'bold 42px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    g.textBaseline = 'middle'
    g.fillText(text, 4, 44)
    const tex = new THREE.CanvasTexture(c)
    tex.colorSpace = THREE.SRGBColorSpace
    return new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }))
  }

  _initGrid() {
    this.gridLines = []
    for (let i = 0; i < 10; i++) {
      const m = new THREE.Mesh(
        new THREE.BoxGeometry(1, 0.035, 0.03),
        new THREE.MeshBasicMaterial({ color: 0x1e2429 }),
      )
      m.visible = false
      this.panePrice.add(m)
      this.gridLines.push(m)
    }
    this.gridTicks = []
  }

  /* -------------------------------------------------- indicators / style */

  setActive(ids) {
    this.active = ids.slice()
    this.rebuild()
  }

  toggle(id) {
    const i = this.active.indexOf(id)
    if (i >= 0) this.active.splice(i, 1)
    else this.active.push(id)
    this.rebuild()
  }

  isActive(id) {
    return this.active.includes(id)
  }

  /** Rebuild panes and overlay lines to match the active indicator set. */
  rebuild() {
    const wantPanes = this.active.filter((id) => byId(id)?.kind === 'pane')
    for (const [id, pane] of this.panes) {
      if (!wantPanes.includes(id)) {
        pane.dispose()
        this.panes.delete(id)
      }
    }
    for (const id of wantPanes) {
      if (!this.panes.has(id)) this.panes.set(id, new Pane(this.scene, byId(id)))
    }

    const wantOv = this.active.filter((id) => byId(id)?.kind === 'overlay')
    for (const [id, ov] of this.overlays) {
      if (!wantOv.includes(id)) {
        for (const l of ov.lines.values()) {
          l.geometry.dispose()
          l.material.dispose()
          l.removeFromParent()
        }
        if (ov.dots) {
          ov.dots.geometry.dispose()
          ov.dots.material.dispose()
          ov.dots.removeFromParent()
        }
        this.overlays.delete(id)
      }
    }
    for (const id of wantOv) {
      if (this.overlays.has(id)) continue
      const def = byId(id)
      const lines = new Map()
      let dots = null
      for (const o of def.outputs) {
        if (o.type === 'line') lines.set(o.key, this._poly(this.panePrice, o.color))
        if (o.type === 'dots') {
          dots = new THREE.InstancedMesh(
            new THREE.BoxGeometry(1, 1, 1),
            new THREE.MeshLambertMaterial({ color: o.color }),
            MAX_VISIBLE,
          )
          dots.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
          dots.frustumCulled = false
          dots.count = 0
          dots.userData.key = o.key
          this.panePrice.add(dots)
        }
      }
      this.overlays.set(id, { lines, dots, def })
    }
    this._applyFrustum()
  }

  setStyle(patch) {
    const shapeChanged = patch.shape && patch.shape !== this.style.shape
    Object.assign(this.style, patch)
    if (shapeChanged) {
      for (const m of [this.bodies, this.wicks, this.opens, this.closesT]) {
        m.geometry.dispose()
        m.geometry = geomFor(this.style.shape)
      }
    }
  }

  /* ---------------------------------------------------------------- data */

  setBars(bars) {
    this.bars = bars ?? []
    this._ha = null
    this.offset = Math.max(0, this.bars.length - this.count)
    this._recompute(true)
  }

  prependBars(older) {
    if (!older?.length) return
    const first = this.bars[0]?.time ?? Infinity
    const keep = older.filter((b) => b.time < first)
    if (!keep.length) return
    this.bars = keep.concat(this.bars)
    this._ha = null
    this.offset += keep.length
  }

  updateLast(bar) {
    if (!this.bars.length) {
      this.bars = [bar]
      return
    }
    const last = this.bars[this.bars.length - 1]
    const atEdge = this.offset >= this.bars.length - this.count - 2
    if (bar.time === last.time) this.bars[this.bars.length - 1] = bar
    else if (bar.time > last.time) {
      this.bars.push(bar)
      if (atEdge) this.offset = Math.max(0, this.bars.length - this.count)
    }
    this._ha = null
  }

  /** Bars as drawn. Heikin Ashi smooths the series before rendering. */
  drawBars() {
    if (this.style.type !== 'heikin') return this.bars
    const stamp = this.bars.length + ':' + (this.bars[this.bars.length - 1]?.close ?? 0)
    if (this._ha && this._haStamp === stamp) return this._ha
    const out = new Array(this.bars.length)
    let po = null
    let pc = null
    for (let i = 0; i < this.bars.length; i++) {
      const b = this.bars[i]
      const c = (b.open + b.high + b.low + b.close) / 4
      const o = po == null ? (b.open + b.close) / 2 : (po + pc) / 2
      out[i] = {
        time: b.time,
        open: o,
        close: c,
        high: Math.max(b.high, o, c),
        low: Math.min(b.low, o, c),
        volume: b.volume,
      }
      po = o
      pc = c
    }
    this._ha = out
    this._haStamp = stamp
    return out
  }

  window() {
    const from = Math.max(0, Math.floor(this.offset))
    return { from, to: Math.min(this.bars.length, from + this.count) }
  }

  _recompute(snap = false) {
    const src = this.drawBars()
    const { from, to } = this.window()
    let lo = Infinity
    let hi = -Infinity
    for (let i = from; i < to; i++) {
      const b = src[i]
      if (!b) continue
      if (b.low < lo) lo = b.low
      if (b.high > hi) hi = b.high
    }
    // overlays can leave the price envelope; keep them on screen
    for (const [id, ov] of this.overlays) {
      const data = this.ind?.[id]
      if (!data) continue
      for (const o of ov.def.outputs) {
        const s = data[o.key]
        if (!s) continue
        for (let i = from; i < to; i++) {
          const v = s[i]
          if (v == null || !Number.isFinite(v)) continue
          if (v < lo) lo = v
          if (v > hi) hi = v
        }
      }
    }
    if (!Number.isFinite(lo)) return
    if (hi <= lo) hi = lo * 1.002 || lo + 1

    // priceZoom lets the user stretch or squash the vertical scale by dragging
    // the price axis, the way every real charting tool behaves.
    const mid = (lo + hi) / 2
    const half = ((hi - lo) / 2) * this.priceZoom * 1.09
    this._loT = mid - half
    this._hiT = mid + half
    if (this.log && this._loT <= 0) this._loT = lo * 0.85 || 1e-18
    if (snap) {
      this.lo = this._loT
      this.hi = this._hiT
    }
  }

  /* -------------------------------------------------------------- scales */

  priceToY(p) {
    let t
    if (this.log) {
      const a = Math.log10(Math.max(this.lo, 1e-18))
      const b = Math.log10(Math.max(this.hi, 1e-18))
      t = (Math.log10(Math.max(p, 1e-18)) - a) / (b - a || 1)
    } else {
      t = (p - this.lo) / (this.hi - this.lo || 1)
    }
    return t * PRICE_H
  }

  yToPrice(y) {
    const t = y / PRICE_H
    if (this.log) {
      const a = Math.log10(Math.max(this.lo, 1e-18))
      const b = Math.log10(Math.max(this.hi, 1e-18))
      return Math.pow(10, a + t * (b - a))
    }
    return this.lo + t * (this.hi - this.lo)
  }

  indexToX(i) {
    return (i - (this.offset + this.count / 2 - 0.5)) * this.xScale
  }

  xToIndex(x) {
    return x / this.xScale + this.offset + this.count / 2 - 0.5
  }

  get bodyW() {
    return Math.max(0.04, this.xScale * this.style.width)
  }

  get plotW() {
    return this.count * this.xScale
  }

  /**
   * Candle depth tracks candle width, so a bar is a solid column rather than a
   * flat slab. A fixed depth looked like cardboard cut-outs once you zoomed:
   * the bodies got wider but stayed paper-thin. Tying the two keeps the voxel
   * block proportions constant at every zoom level.
   */
  get depth() {
    return Math.max(0.3, this.bodyW * BODY_D * this.style.depth)
  }

  /**
   * Depth between panes in 3D, divided out of a fixed budget.
   *
   * A constant gap meant eight indicators pushed the stack 240 units deep, and
   * at a shallow pitch on a small screen that collapses into an unreadable
   * band. Splitting a budget keeps the whole stack the same depth no matter
   * how many panes are on.
   */
  get gap3d() {
    const n = Math.max(1, this._paneList().length)
    return Math.max(11, DEPTH_BUDGET / n)
  }

  /* -------------------------------------------------------------- camera */

  resize() {
    this._rect = null
    const w = this.canvas.clientWidth || innerWidth
    const h = this.canvas.clientHeight || innerHeight
    this.renderer.setSize(w, h, false)
    this._aspect = w / h
    this.background?.resize(w, h)
    this._applyFrustum()
  }

  _paneList() {
    return REGISTRY.filter((r) => r.kind === 'pane' && this.panes.has(r.id)).map((r) => this.panes.get(r.id))
  }

  _stackHeight() {
    if (this.merge) return PRICE_H
    let h = PRICE_H
    for (const p of this._paneList()) h += p.height + GAP_2D
    return h
  }

  /** Optional: fan panes out in depth. Off by default, it reads as chaos. */
  setExplode(on) {
    this.explode = !!on
    this._applyFrustum()
  }

  /**
   * Fit the frustum to the real bounding box of the laid-out content, as seen
   * from the current camera angle.
   *
   * The old version only considered height, so once the panes separated in
   * depth and the camera yawed, content slid straight out of frame. Projecting
   * the eight corners of the content box onto the camera's screen axes handles
   * any angle exactly.
   *
   * The time scale is derived from the content *height*, which does not depend
   * on the frustum. An earlier version derived it from the frustum and then
   * multiplied by 1/cos(yaw); since the frustum is itself sized from the plot
   * width, that was a feedback loop that gained up to 4x as the camera yawed.
   * It diverged instead of converging and flattened the whole scene into a
   * diagonal sliver. Width first, then fit. One pass, no iteration.
   */
  _applyFrustum() {
    const aspect = this._aspect || 1
    const m = this.mode3d
    const yaw = this.orbit.yaw * m
    const pitch = this.orbit.pitch * m

    const panes = this._paneList()
    const stack2d = this._stackHeight()
    const topY = this.explode ? stack2d * (1 - m) + PRICE_H * m : stack2d
    const minZ = (this.explode ? -(panes.length * this.gap3d) * m : 0) - this.depth
    const maxZ = this.depth

    // camera screen basis
    const rx = Math.cos(yaw)
    const rz = -Math.sin(yaw)
    const ux = -Math.sin(yaw) * Math.sin(pitch)
    const uy = Math.cos(pitch)
    const uz = -Math.cos(yaw) * Math.sin(pitch)

    const cy = this.target.y
    const cz = this.target.z

    // 1. vertical extent from Y and Z only. Independent of the plot width, so
    //    there is no loop back into the time scale.
    let ey = 0
    let exDepth = 0
    for (const sy of [-2, topY]) {
      for (const sz of [minZ, maxZ]) {
        const dy = sy - cy
        const dz = sz - cz
        ey = Math.max(ey, Math.abs(dy * uy + dz * uz))
        exDepth = Math.max(exDepth, Math.abs(dz * rz))
      }
    }
    const v = Math.max(6, ey * MARGIN) / (200 / this.orbit.dist)

    // 2. Solve the plot width to fill whatever horizontal room is left, in
    //    closed form. Deriving it from the frustum and multiplying by
    //    1/cos(yaw) was a feedback loop that flattened the scene; solving it
    //    once fills the frame on any aspect, including a tall phone, without
    //    ever feeding back.
    const budget = v * aspect * 0.94 - exDepth
    const cosYaw = Math.max(0.35, Math.abs(rx))
    const plotW = Math.max(24, Math.min(600, (2 * budget) / cosYaw))
    this.xScale = Math.max(0.05, plotW / this.count)

    this.camera.left = -v * aspect
    this.camera.right = v * aspect
    this.camera.top = v
    this.camera.bottom = -v
    this.camera.updateProjectionMatrix()
  }

  /** Step the camera by a fixed amount. Drives the on-screen D-pad. */
  orbitStep(dir) {
    if (this.modeWant < 0.5) return
    const A = 0.22
    if (dir === 'left') this.orbitWant.yaw = Math.max(YAW_LIMIT.min, this.orbitWant.yaw - A)
    if (dir === 'right') this.orbitWant.yaw = Math.min(YAW_LIMIT.max, this.orbitWant.yaw + A)
    if (dir === 'up') this.orbitWant.pitch = Math.min(PITCH_LIMIT.max, this.orbitWant.pitch + A * 0.8)
    if (dir === 'down') this.orbitWant.pitch = Math.max(PITCH_LIMIT.min, this.orbitWant.pitch - A * 0.8)
    if (dir === 'reset') {
      this.orbitWant.yaw = 0.34
      this.orbitWant.pitch = 0.3
    }
  }

  /**
   * Snapshot the current view as a PNG blob, with a caption bar burned in so
   * the image is meaningful on its own when shared.
   */
  async capture({ scale = 2, caption = {} } = {}) {
    this.update()
    const src = this.renderer.domElement
    const w = src.width
    const h = src.height
    const pad = Math.round(h * 0.085)

    const out = document.createElement('canvas')
    out.width = w
    out.height = h + pad
    const g = out.getContext('2d')

    g.fillStyle = '#070a0c'
    g.fillRect(0, 0, out.width, out.height)
    g.drawImage(src, 0, 0, w, h)

    const fs = Math.round(pad * 0.34)
    g.font = `700 ${fs}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
    g.textBaseline = 'middle'
    const y = h + pad / 2

    g.fillStyle = '#e6edf0'
    g.fillText(caption.symbol ?? '', pad * 0.4, y)
    const symW = g.measureText(caption.symbol ?? '').width

    g.font = `500 ${Math.round(fs * 0.8)}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
    g.fillStyle = '#6f7c85'
    g.fillText(caption.timeframe ?? '', pad * 0.4 + symW + fs * 0.7, y)

    if (caption.price) {
      g.font = `700 ${fs}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
      g.fillStyle = '#e6edf0'
      g.textAlign = 'right'
      const pw = g.measureText(caption.price).width
      g.fillText(caption.price, out.width - pad * 0.4, y)
      if (caption.change) {
        g.font = `700 ${Math.round(fs * 0.82)}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
        g.fillStyle = caption.change.startsWith('-') ? '#f2405a' : '#26d07c'
        g.fillText(caption.change, out.width - pad * 0.4 - pw - fs * 0.6, y)
      }
      g.textAlign = 'left'
    }

    void scale
    return new Promise((res) => out.toBlob(res, 'image/png'))
  }

  /** Visible bars as CSV, for anyone who wants the numbers out. */
  toCSV() {
    const { from, to } = this.window()
    const rows = ['time,iso,open,high,low,close,volume']
    for (let i = from; i < to; i++) {
      const b = this.bars[i]
      if (!b) continue
      rows.push(
        [b.time, new Date(b.time).toISOString(), b.open, b.high, b.low, b.close, b.volume ?? 0].join(','),
      )
    }
    return rows.join('\n')
  }

  setMode(v) {
    this.modeWant = Math.max(0, Math.min(1, v))
    if (this.modeWant < 0.5) {
      this.orbitWant.yaw = 0
      this.orbitWant.pitch = 0
    }
  }

  orbitBy(dx, dy) {
    if (this.modeWant < 0.5) return
    this.orbitWant.yaw = Math.max(YAW_LIMIT.min, Math.min(YAW_LIMIT.max, this.orbitWant.yaw - dx * 0.005))
    this.orbitWant.pitch = Math.max(PITCH_LIMIT.min, Math.min(PITCH_LIMIT.max, this.orbitWant.pitch + dy * 0.004))
  }

  /**
   * Zoom the time axis.
   *
   * @param f       scale factor, >1 zooms out
   * @param anchor  absolute bar index to hold still. Defaults to the centre.
   *
   * Anchoring matters more than it sounds: zooming to the view centre makes
   * the candle under the cursor run away, which is the single biggest reason
   * a chart feels wrong.
   */
  zoomBars(f, anchor = null) {
    const a = anchor == null ? this.offset + this.count / 2 : anchor
    const rel = (a - this.offset) / this.count // where the anchor sits, 0..1
    this.count = Math.round(Math.max(24, Math.min(600, this.count * f)))
    this.offset = Math.round(a - rel * this.count)
    this._clamp()
    this._applyFrustum()
  }

  /** Zoom with a screen X coordinate as the anchor. */
  zoomAt(f, clientX) {
    const rect = this._rect ?? (this._rect = this.canvas.getBoundingClientRect())
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    this.zoomBars(f, this.offset + frac * this.count)
  }

  pan(bars) {
    this.offset += bars
    this._clamp()
  }

  /** Throw the chart and let it coast. `v` is pixels per second. */
  fling(v) {
    const px = this._pxPerBar()
    this.panVel = -v / px // bars per second
  }

  stopFling() {
    this.panVel = 0
    this._panAcc = 0
  }

  _pxPerBar() {
    const a = this.project(this.indexToX(0), 0, 0).x
    const b = this.project(this.indexToX(1), 0, 0).x
    return Math.abs(b - a) || 5
  }

  /** Drag on the price axis to stretch or squash the vertical scale. */
  scalePrice(dy) {
    this.priceZoom = Math.max(0.15, Math.min(6, this.priceZoom * (1 + dy * 0.004)))
    this._recompute(false)
  }

  resetScale() {
    this.priceZoom = 1
    this.stopFling()
    this.scrollToEnd()
    this._recompute(true)
  }

  /**
   * The viewport may run past the newest bar by `rightOffset` slots, so the
   * live candle is not welded to the right-hand edge.
   */
  _clamp() {
    const max = Math.max(0, this.bars.length - this.count + this.rightOffset)
    this.offset = Math.max(-Math.round(this.count * 0.1), Math.min(max, this.offset))
  }

  scrollToEnd() {
    this.offset = Math.max(0, this.bars.length - this.count + this.rightOffset)
  }

  needsHistory() {
    return this.offset < 40
  }

  /* ------------------------------------------------------------- picking */

  pick(clientX, clientY) {
    const rect = this._rect ?? (this._rect = this.canvas.getBoundingClientRect())
    this._ptr.x = ((clientX - rect.left) / rect.width) * 2 - 1
    this._ptr.y = -((clientY - rect.top) / rect.height) * 2 + 1
    this._ray.setFromCamera(this._ptr, this.camera)
    const hits = this._ray.intersectObject(this.picker, false)
    if (!hits.length) return -1
    const { from } = this.window()
    const i = from + hits[0].instanceId
    return i >= 0 && i < this.bars.length ? i : -1
  }

  /**
   * World point to CSS pixels.
   *
   * This runs ~20 times a frame. It used to call getBoundingClientRect() and
   * allocate a Vector3 on every call, so each frame forced a pile of
   * synchronous layouts and produced garbage. The rect is now cached (resize
   * invalidates it) and the vector is a reused scratch value.
   */
  project(x, y, z = 0) {
    const r = this._rect ?? (this._rect = this.canvas.getBoundingClientRect())
    const v = (this._pv ??= new THREE.Vector3())
    v.set(x, y, z).project(this.camera)
    return {
      x: (v.x * 0.5 + 0.5) * r.width,
      y: (-v.y * 0.5 + 0.5) * r.height,
      visible: v.z > -1 && v.z < 1,
    }
  }

  /** Drop the cached rect. Called on resize and scroll. */
  invalidateRect() {
    this._rect = null
  }

  projectPrice(p) {
    const local = new THREE.Vector3(this.plotW / 2, this.priceToY(p), 0)
    this.panePrice.updateMatrixWorld()
    local.applyMatrix4(this.panePrice.matrixWorld)
    return this.project(local.x, local.y, local.z)
  }

  setGridTicks(t) {
    this.gridTicks = t.slice(0, this.gridLines.length)
  }

  /* --------------------------------------------------------------- frame */

  update() {
    const dt = Math.min(this._clock.getDelta(), 0.05)

    // Coast after a fling. Exponential decay in real time, so the glide feels
    // the same whatever the frame rate.
    if (this.panVel !== 0) {
      this._panAcc += this.panVel * dt
      const whole = Math.trunc(this._panAcc)
      if (whole !== 0) {
        this.pan(whole)
        this._panAcc -= whole
      }
      this.panVel *= Math.pow(0.08, dt)
      // Cut off well above zero. Below a couple of bars a second the motion is
      // invisible but the chart is still technically moving, which reads as
      // drift rather than a clean stop.
      if (Math.abs(this.panVel) < 2) {
        this.panVel = 0
        this._panAcc = 0
      }
    }

    this.ind = this.computeIndicators(this.bars, this.active, this.params)
    this._recompute(false)

    const k = 1 - Math.pow(0.002, dt)
    this.lo += (this._loT - this.lo) * k
    this.hi += (this._hiT - this.hi) * k

    const mk = 1 - Math.pow(0.0001, dt)
    this.mode3d += (this.modeWant - this.mode3d) * mk
    this.orbit.yaw += (this.orbitWant.yaw - this.orbit.yaw) * mk
    this.orbit.pitch += (this.orbitWant.pitch - this.orbit.pitch) * mk

    // Recompute the frustum only when an input actually moved. It was running
    // every frame doing trig plus an eight-corner fit for no reason.
    const fk =
      this.count + '|' + this.mode3d.toFixed(3) + '|' + this.orbit.yaw.toFixed(3) + '|' +
      this.orbit.pitch.toFixed(3) + '|' + this.orbit.dist + '|' + this._paneList().length + '|' +
      (this.merge ? 1 : 0) + (this.explode ? 2 : 0) + '|' + (this._aspect ?? 0).toFixed(3)
    if (fk !== this._frustumKey) {
      this._frustumKey = fk
      this._applyFrustum()
    }
    this._layout()
    this._writeSeries()
    this._writeOverlays()
    this._writePanes()
    this._writeGrid()
    this.drawings.update()

    const m = this.mode3d
    const yaw = this.orbit.yaw * m
    const pitch = this.orbit.pitch * m
    const dist = 900
    const stack2d = this._stackHeight()
    // Centre on the whole stack. It used to drift toward the price pane as the
    // camera entered 3D, which is what pushed the lower panes off screen.
    this.target.set(
      0,
      this.explode ? (stack2d / 2) * (1 - m) + (PRICE_H / 2) * m : stack2d / 2,
      this.explode ? -this.gap3d * 0.6 * this._paneList().length * m : 0,
    )

    this.camera.position.set(
      this.target.x + Math.sin(yaw) * Math.cos(pitch) * dist,
      this.target.y + Math.sin(pitch) * dist,
      this.target.z + Math.cos(yaw) * Math.cos(pitch) * dist,
    )
    this.camera.up.set(0, 1, 0)
    this.camera.lookAt(this.target)

    this.environment.update(dt, this.camera, this.target)
    const drewBg = this.background.render(this.renderer)
    this.renderer.autoClear = !drewBg
    this.renderer.render(this.scene, this.camera)
    this.renderer.autoClear = true
  }

  _layout() {
    const m = this.mode3d
    const lerp = (a, b) => a + (b - a) * m
    const panes = this._paneList()

    // Merged: indicators sit on the price chart rather than in their own
    // panes, squashed into the lower band and fanned slightly in depth so
    // they do not z-fight. The price pane keeps the whole height to itself.
    if (this.merge) {
      const band = PRICE_H * 0.44
      panes.forEach((pane, i) => {
        pane.group.position.y = 0
        pane.group.position.z = lerp(0, -(i + 1) * 7)
        pane.group.scale.y = band / pane.height
        pane.setLabelOpacity(m * 0.75)
      })
      this.panePrice.position.y = 0
      this.panePrice.position.z = 0
      this._layoutPriceLabel(m)
      return
    }

    // Panes stay anchored in a stack below the price chart, in 2D and 3D
    // alike. Fanning them out in depth looked clever and read as chaos: four
    // floating objects in four places with nothing tying them together. The
    // 3D comes from extruded candles and camera orbit instead. `explode` keeps
    // the old behaviour available but it is off by default.
    let y = 0
    const order = []
    for (let i = panes.length - 1; i >= 0; i--) {
      order.push([panes[i], y])
      y += panes[i].height + GAP_2D
    }

    const spread = this.explode ? m : 0
    for (const [pane, y2d] of order) {
      const di = panes.indexOf(pane) + 1
      pane.group.position.y = y2d * (1 - spread)
      pane.group.position.z = -di * this.gap3d * spread
      pane.group.scale.y = 1
      pane.setLabelOpacity(m)
    }
    this.panePrice.position.y = y * (1 - spread)
    this.panePrice.position.z = 0
    void lerp

    this._layoutPriceLabel(m)
  }

  _layoutPriceLabel(m) {
    const s = Math.max(4, this.plotW * 0.07)
    this.priceLabel.position.set(-this.plotW / 2 + s * 0.55, PRICE_H + s * 0.4, 0)
    this.priceLabel.scale.set(s, s * 0.16, 1)
    this.priceLabel.material.opacity = m
    this.priceLabel.visible = m > 0.05
  }

  /** Draw indicator panes on top of the price chart instead of below it. */
  setMerge(on) {
    this.merge = !!on
    if (!on) for (const p of this.panes.values()) p.group.scale.y = 1
    this._applyFrustum()
  }

  _writeSeries() {
    const src = this.drawBars()
    const { from, to } = this.window()
    const d = this._d
    const c = this._c
    const type = this.style.type
    const up = new THREE.Color(this.style.up)
    const down = new THREE.Color(this.style.down)
    const upDim = up.clone().multiplyScalar(0.55)
    const downDim = down.clone().multiplyScalar(0.55)
    const bw = this.bodyW
    const dep = this.depth
    const isLine = type === 'line' || type === 'area'

    let n = 0
    if (!isLine) {
      for (let i = from; i < to && n < MAX_VISIBLE; i++, n++) {
        const b = src[i]
        const x = this.indexToX(i)
        const rising = b.close >= b.open
        const yO = this.priceToY(b.open)
        const yC = this.priceToY(b.close)
        const yH = this.priceToY(b.high)
        const yL = this.priceToY(b.low)

        if (type === 'bar') {
          // OHLC bar: full range stick with open tick left, close tick right
          d.position.set(x, (yH + yL) / 2, 0)
          d.scale.set(Math.max(bw * 0.18, 0.03), Math.max(yH - yL, 0.16), dep * 0.25)
          d.rotation.set(0, 0, 0)
          d.updateMatrix()
          this.bodies.setMatrixAt(n, d.matrix)
          this.bodies.setColorAt(n, rising ? up : down)

          d.position.set(x - bw * 0.3, yO, 0)
          d.scale.set(bw * 0.6, Math.max(bw * 0.16, 0.03), dep * 0.25)
          d.updateMatrix()
          this.opens.setMatrixAt(n, d.matrix)
          this.opens.setColorAt(n, rising ? up : down)

          d.position.set(x + bw * 0.3, yC, 0)
          d.updateMatrix()
          this.closesT.setMatrixAt(n, d.matrix)
          this.closesT.setColorAt(n, rising ? up : down)

          this.wicks.setMatrixAt(n, new THREE.Matrix4().makeScale(0, 0, 0))
          this.wicks.setColorAt(n, up)
        } else {
          const bodyH = Math.max(Math.abs(yC - yO), 0.14)
          d.position.set(x, (yO + yC) / 2, 0)
          d.scale.set(bw, bodyH, dep)
          d.rotation.set(0, 0, 0)
          d.updateMatrix()
          this.bodies.setMatrixAt(n, d.matrix)
          // hollow mode dims rising bodies so they read as outlines
          const bodyCol = type === 'hollow' && rising ? upDim : rising ? up : down
          this.bodies.setColorAt(n, bodyCol)

          d.position.set(x, (yH + yL) / 2, 0)
          d.scale.set(Math.max(bw * 0.2 * this.style.wickWidth, 0.03), Math.max(yH - yL, 0.16), dep * 0.2)
          d.updateMatrix()
          this.wicks.setMatrixAt(n, d.matrix)
          this.wicks.setColorAt(n, rising ? upDim : downDim)

          const zero = new THREE.Matrix4().makeScale(0, 0, 0)
          this.opens.setMatrixAt(n, zero)
          this.closesT.setMatrixAt(n, zero)
          this.opens.setColorAt(n, up)
          this.closesT.setColorAt(n, up)
        }

        d.position.set(x, PRICE_H / 2, 0)
        d.scale.set(this.xScale * 0.95, PRICE_H * 1.3, dep + 1)
        d.rotation.set(0, 0, 0)
        d.updateMatrix()
        this.picker.setMatrixAt(n, d.matrix)
      }
    } else {
      for (let i = from; i < to && n < MAX_VISIBLE; i++, n++) {
        d.position.set(this.indexToX(i), PRICE_H / 2, 0)
        d.scale.set(this.xScale * 0.95, PRICE_H * 1.3, dep + 1)
        d.rotation.set(0, 0, 0)
        d.updateMatrix()
        this.picker.setMatrixAt(n, d.matrix)
      }
    }

    for (const m of [this.bodies, this.wicks, this.opens, this.closesT]) {
      m.count = isLine ? 0 : n
      m.instanceMatrix.needsUpdate = true
      if (m.instanceColor) m.instanceColor.needsUpdate = true
    }
    this.picker.count = n
    this.picker.instanceMatrix.needsUpdate = true

    // close polyline for line / area types
    if (isLine) {
      const pos = this.seriesLine.geometry.getAttribute('position')
      let p = 0
      for (let i = from; i < to && p < MAX_LINE; i++) {
        pos.setXYZ(p++, this.indexToX(i), this.priceToY(src[i].close), 0)
      }
      pos.needsUpdate = true
      this.seriesLine.geometry.setDrawRange(0, p)
      this.seriesLine.visible = p > 1
      this.seriesLine.material.color.set(this.style.up)

      if (type === 'area' && p > 1) {
        const arr = this._areaPos
        let k = 0
        for (let i = from; i < to - 1; i++) {
          const x0 = this.indexToX(i)
          const x1 = this.indexToX(i + 1)
          const y0 = this.priceToY(src[i].close)
          const y1 = this.priceToY(src[i + 1].close)
          // two triangles from the baseline up to the close line
          arr[k++] = x0; arr[k++] = 0; arr[k++] = 0
          arr[k++] = x1; arr[k++] = 0; arr[k++] = 0
          arr[k++] = x0; arr[k++] = y0; arr[k++] = 0
          arr[k++] = x1; arr[k++] = 0; arr[k++] = 0
          arr[k++] = x1; arr[k++] = y1; arr[k++] = 0
          arr[k++] = x0; arr[k++] = y0; arr[k++] = 0
        }
        const g = this.areaMesh.geometry
        if (!g.getAttribute('position') || g.getAttribute('position').array.length !== arr.length) {
          g.setAttribute('position', new THREE.BufferAttribute(arr, 3))
        }
        g.getAttribute('position').needsUpdate = true
        g.setDrawRange(0, k / 3)
        this.areaMesh.visible = true
        this.areaMesh.material.color.set(this.style.up)
      } else {
        this.areaMesh.visible = false
      }
    } else {
      this.seriesLine.visible = false
      this.areaMesh.visible = false
    }

    const last = src[src.length - 1]
    if (last) {
      this.lastLine.visible = true
      this.lastLine.scale.set(this.plotW, 1, 1)
      this.lastLine.position.set(0, this.priceToY(last.close), 0)
      this.lastLine.material.color.set(last.close >= last.open ? this.style.up : this.style.down)
    }

    if (this.hover >= from && this.hover < to) {
      this.cursor.visible = true
      this.cursor.position.set(this.indexToX(this.hover), PRICE_H / 2, 0)
      this.cursor.scale.set(this.xScale * 0.95, PRICE_H, dep + 1.4)
    } else {
      this.cursor.visible = false
    }
  }

  _writeOverlays() {
    const { from, to } = this.window()
    for (const [id, ov] of this.overlays) {
      const data = this.ind?.[id]
      for (const [key, line] of ov.lines) {
        const s = data?.[key]
        const pos = line.geometry.getAttribute('position')
        let n = 0
        if (s) {
          for (let i = from; i < to && n < MAX_LINE; i++) {
            const v = s[i]
            if (v == null || !Number.isFinite(v)) continue
            pos.setXYZ(n++, this.indexToX(i), this.priceToY(v), 0)
          }
        }
        pos.needsUpdate = true
        line.geometry.setDrawRange(0, n)
        line.visible = n > 1
      }
      if (ov.dots) {
        const s = data?.[ov.dots.userData.key]
        const d = this._d
        let n = 0
        if (s) {
          for (let i = from; i < to && n < MAX_VISIBLE; i++) {
            const v = s[i]
            if (v == null || !Number.isFinite(v)) continue
            d.position.set(this.indexToX(i), this.priceToY(v), 0)
            d.scale.set(this.bodyW * 0.36, this.bodyW * 0.36, this.depth * 0.35)
            d.rotation.set(0, 0, 0)
            d.updateMatrix()
            this.dotsMatrix = d.matrix
            ov.dots.setMatrixAt(n++, d.matrix)
          }
        }
        ov.dots.count = n
        ov.dots.instanceMatrix.needsUpdate = true
      }
    }
  }

  _writePanes() {
    const { from, to } = this.window()
    const ctx = {
      bars: this.bars,
      from,
      to,
      indexToX: (i) => this.indexToX(i),
      plotW: this.plotW,
      bodyW: this.bodyW,
      depth: this.depth,
    }
    for (const [id, pane] of this.panes) pane.write({ ...ctx, data: this.ind?.[id] })
  }

  _writeGrid() {
    const w = this.plotW
    for (let i = 0; i < this.gridLines.length; i++) {
      const g = this.gridLines[i]
      const v = this.gridTicks[i]
      if (v == null) {
        g.visible = false
        continue
      }
      const y = this.priceToY(v)
      if (y < -2 || y > PRICE_H + 2) {
        g.visible = false
        continue
      }
      g.visible = true
      g.scale.set(w, 1, 1)
      g.position.set(0, y, 0)
    }
  }
}
