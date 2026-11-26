import * as THREE from '../three.js'

/* ----------------------------------------------------------------------------
   Drawing tools.

   Every drawing is stored in DATA space as { i: barIndex, p: price }, never in
   pixels. That is the whole design decision: a trendline anchored to bar 412 at
   $84,210 stays welded to those candles through pan, zoom, timeframe changes
   and camera orbit. Screen-space drawings would drift the moment anything
   moved, which is the usual way this gets built wrong.

   Rendering rebuilds geometry from those anchors each frame, so the drawings
   live in the same coordinate system the indicators already use.
---------------------------------------------------------------------------- */

export const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]
export const FIB_EXT = [1.272, 1.618, 2.618]

export const TOOLS = [
  { id: 'cursor', label: 'Cursor', points: 0, icon: 'â†–' },
  { id: 'trend', label: 'Trend line', points: 2, icon: 'â•±' },
  { id: 'ray', label: 'Ray', points: 2, icon: 'â†—' },
  { id: 'hline', label: 'Horizontal', points: 1, icon: 'â”€' },
  { id: 'vline', label: 'Vertical', points: 1, icon: 'â”‚' },
  { id: 'fib', label: 'Fib retracement', points: 2, icon: 'Æ’' },
  { id: 'rect', label: 'Rectangle', points: 2, icon: 'â–­' },
  { id: 'measure', label: 'Measure', points: 2, icon: 'â†”' },
]

const COLORS = {
  trend: 0x4dd2ff,
  ray: 0x4dd2ff,
  hline: 0xffb454,
  vline: 0x8d9aa3,
  fib: 0xb98cff,
  rect: 0x2fd8c4,
  measure: 0xffffff,
}

const FIB_COLORS = [0xf2405a, 0xff8a4d, 0xffb454, 0xb8e04a, 0x2fd8c4, 0x4dd2ff, 0xb98cff]

let seq = 0
const uid = () => `d${Date.now().toString(36)}${(seq++).toString(36)}`

/* ------------------------------------------------------------- text labels */

const labelCache = new Map()
function labelSprite(text, color = '#cfd8dd') {
  const key = text + '|' + color
  if (labelCache.has(key)) return labelCache.get(key).clone()
  const pad = 6
  const c = document.createElement('canvas')
  const ctx = c.getContext('2d')
  ctx.font = '600 32px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
  const w = Math.ceil(ctx.measureText(text).width) + pad * 2
  c.width = w
  c.height = 46
  const g = c.getContext('2d')
  g.font = '600 32px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
  g.textBaseline = 'middle'
  g.fillStyle = 'rgba(8,12,14,0.78)'
  g.fillRect(0, 0, w, 46)
  g.fillStyle = color
  g.fillText(text, pad, 24)
  const tex = new THREE.CanvasTexture(c)
  tex.colorSpace = THREE.SRGBColorSpace
  const sp = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }),
  )
  sp.userData.aspect = w / 46
  labelCache.set(key, sp)
  return sp.clone()
}

/* ---------------------------------------------------------------- the layer */

export class DrawingLayer {
  /**
   * @param {THREE.Object3D} parent  the price pane, so drawings inherit its transform
   * @param {object} chart           needs indexToX, priceToY, window(), plotW
   */
  constructor(parent, chart) {
    this.parent = parent
    this.chart = chart
    this.items = []
    this.selected = null
    this.draft = null // in-progress drawing
    this.group = new THREE.Group()
    parent.add(this.group)
    this._meshes = new Map() // id -> { objects: [] }
  }

  /* ------------------------------------------------------------ model ---- */

  add(type, points, style = {}) {
    const item = { id: uid(), type, points: points.map((p) => ({ ...p })), style }
    this.items.push(item)
    this.selected = item.id
    return item
  }

  remove(id) {
    const i = this.items.findIndex((d) => d.id === id)
    if (i < 0) return false
    this.items.splice(i, 1)
    this._disposeMeshes(id)
    if (this.selected === id) this.selected = null
    return true
  }

  clear() {
    for (const d of this.items) this._disposeMeshes(d.id)
    this.items = []
    this.selected = null
  }

  setDraft(type, points) {
    this.draft = points?.length ? { id: '__draft', type, points, style: {} } : null
  }

  /* ---------------------------------------------------------- hit test ---- */

  /**
   * Nearest drawing within `tolerance` screen pixels.
   * Works in screen space so the tolerance means the same thing at any zoom.
   */
  hitTest(clientX, clientY, tolerance = 10) {
    const c = this.chart
    const rect = c.canvas.getBoundingClientRect()
    const px = clientX - rect.left
    const py = clientY - rect.top
    let best = null
    let bestD = tolerance

    const toScreen = (pt) => {
      const local = new THREE.Vector3(c.indexToX(pt.i), c.priceToY(pt.p), 0)
      this.parent.updateMatrixWorld()
      local.applyMatrix4(this.parent.matrixWorld)
      return c.project(local.x, local.y, local.z)
    }

    for (const d of this.items) {
      const segs = this._segments(d)
      for (const [a, b] of segs) {
        const A = toScreen(a)
        const B = toScreen(b)
        const dist = pointToSegment(px, py, A.x, A.y, B.x, B.y)
        if (dist < bestD) {
          bestD = dist
          best = d.id
        }
      }
    }
    return best
  }

  /** Line segments in data space that represent a drawing, for hit testing. */
  _segments(d) {
    const { from, to } = this.chart.window()
    const [a, b] = d.points
    switch (d.type) {
      case 'hline':
        return [[{ i: from, p: a.p }, { i: to, p: a.p }]]
      case 'vline':
        return [[{ i: a.i, p: this.chart.lo }, { i: a.i, p: this.chart.hi }]]
      case 'ray': {
        if (!b) return []
        const di = b.i - a.i || 1
        const slope = (b.p - a.p) / di
        const end = { i: to + 20, p: a.p + slope * (to + 20 - a.i) }
        return [[a, end]]
      }
      case 'rect':
        if (!b) return []
        return [
          [{ i: a.i, p: a.p }, { i: b.i, p: a.p }],
          [{ i: b.i, p: a.p }, { i: b.i, p: b.p }],
          [{ i: b.i, p: b.p }, { i: a.i, p: b.p }],
          [{ i: a.i, p: b.p }, { i: a.i, p: a.p }],
        ]
      case 'fib': {
        if (!b) return []
        return FIB_LEVELS.map((lv) => {
          const p = b.p + (a.p - b.p) * lv
          return [{ i: a.i, p }, { i: b.i, p }]
        })
      }
      default:
        return b ? [[a, b]] : []
    }
  }

  /* ----------------------------------------------------------- render ---- */

  update() {
    const live = new Set()
    for (const d of [...this.items, ...(this.draft ? [this.draft] : [])]) {
      live.add(d.id)
      this._render(d)
    }
    for (const id of [...this._meshes.keys()]) if (!live.has(id)) this._disposeMeshes(id)
  }

  _disposeMeshes(id) {
    const rec = this._meshes.get(id)
    if (!rec) return
    for (const o of rec.objects) {
      o.geometry?.dispose?.()
      if (o.material?.map && !labelCache.has(o.userData?.cacheKey)) o.material.map.dispose?.()
      o.material?.dispose?.()
      o.removeFromParent()
    }
    this._meshes.delete(id)
  }

  _render(d) {
    this._disposeMeshes(d.id)
    const objects = []
    const c = this.chart
    const sel = this.selected === d.id
    const isDraft = d.id === '__draft'
    const col = d.style.color ?? COLORS[d.type] ?? 0xffffff
    const width = sel ? 2 : 1

    const line = (pts, color, dashed = false, opacity = 1) => {
      const geo = new THREE.BufferGeometry().setFromPoints(
        pts.map((p) => new THREE.Vector3(c.indexToX(p.i), c.priceToY(p.p), 0.4)),
      )
      const mat = dashed
        ? new THREE.LineDashedMaterial({
            color,
            dashSize: 1.2,
            gapSize: 0.8,
            transparent: true,
            opacity,
            depthTest: false,
          })
        : new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthTest: false })
      const l = new THREE.Line(geo, mat)
      if (dashed) l.computeLineDistances()
      l.renderOrder = 600
      this.group.add(l)
      objects.push(l)
      return l
    }

    const label = (text, i, p, color) => {
      const sp = labelSprite(text, color)
      const h = Math.max(1.4, (c.hi - c.lo) / 40 > 0 ? c.plotW * 0.012 : 1.4)
      sp.scale.set(h * sp.userData.aspect, h, 1)
      sp.position.set(c.indexToX(i), c.priceToY(p), 0.6)
      sp.renderOrder = 601
      this.group.add(sp)
      objects.push(sp)
    }

    const [a, b] = d.points
    const { from, to } = c.window()
    const fmt = (v) => (v >= 1000 ? v.toLocaleString('en-US', { maximumFractionDigits: 2 }) : v.toPrecision(6))
    const hex = (n) => '#' + n.toString(16).padStart(6, '0')

    switch (d.type) {
      case 'trend':
        if (b) line([a, b], col, isDraft)
        break

      case 'ray': {
        if (!b) break
        const di = b.i - a.i || 1
        const slope = (b.p - a.p) / di
        const endI = to + 25
        line([a, { i: endI, p: a.p + slope * (endI - a.i) }], col, isDraft)
        break
      }

      case 'hline':
        line([{ i: from - 5, p: a.p }, { i: to + 25, p: a.p }], col, false, 0.9)
        label(fmt(a.p), to + 4, a.p, hex(col))
        break

      case 'vline':
        line([{ i: a.i, p: c.lo }, { i: a.i, p: c.hi }], col, true, 0.7)
        break

      case 'rect': {
        if (!b) break
        const corners = [
          { i: a.i, p: a.p },
          { i: b.i, p: a.p },
          { i: b.i, p: b.p },
          { i: a.i, p: b.p },
          { i: a.i, p: a.p },
        ]
        line(corners, col, isDraft, 0.95)
        // translucent fill so a zone reads as an area, not an outline
        const geo = new THREE.PlaneGeometry(1, 1)
        const mesh = new THREE.Mesh(
          geo,
          new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.1, depthTest: false }),
        )
        const x0 = c.indexToX(a.i)
        const x1 = c.indexToX(b.i)
        const y0 = c.priceToY(a.p)
        const y1 = c.priceToY(b.p)
        mesh.position.set((x0 + x1) / 2, (y0 + y1) / 2, 0.3)
        mesh.scale.set(Math.abs(x1 - x0) || 0.1, Math.abs(y1 - y0) || 0.1, 1)
        mesh.renderOrder = 599
        this.group.add(mesh)
        objects.push(mesh)
        break
      }

      case 'fib': {
        if (!b) break
        const span = a.p - b.p
        const levels = d.style.extensions ? [...FIB_LEVELS, ...FIB_EXT] : FIB_LEVELS
        levels.forEach((lv, idx) => {
          const p = b.p + span * lv
          const color = FIB_COLORS[idx % FIB_COLORS.length]
          line([{ i: a.i, p }, { i: to + 20, p }], color, lv !== 0 && lv !== 1, 0.85)
          label(`${(lv * 100).toFixed(1)}%  ${fmt(p)}`, a.i, p, hex(color))
        })
        // the two anchors, connected
        line([a, b], col, true, 0.4)
        break
      }

      case 'measure': {
        if (!b) break
        line([a, b], col, true, 0.9)
        line([{ i: a.i, p: a.p }, { i: b.i, p: a.p }], col, true, 0.35)
        line([{ i: b.i, p: a.p }, { i: b.i, p: b.p }], col, true, 0.35)
        const pct = a.p ? ((b.p - a.p) / a.p) * 100 : 0
        const bars = Math.abs(b.i - a.i)
        label(
          `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%  ${bars} bars`,
          (a.i + b.i) / 2,
          b.p,
          pct >= 0 ? '#26d07c' : '#f2405a',
        )
        break
      }
    }

    // selection handles
    if (sel && !isDraft) {
      for (const pt of d.points) {
        const dot = new THREE.Mesh(
          new THREE.PlaneGeometry(1, 1),
          new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false }),
        )
        const s = Math.max(0.35, c.plotW * 0.005)
        dot.scale.set(s, ((c.hi - c.lo) / 46) * s * 8, 1)
        dot.position.set(c.indexToX(pt.i), c.priceToY(pt.p), 0.7)
        dot.renderOrder = 602
        this.group.add(dot)
        objects.push(dot)
      }
    }

    this._meshes.set(d.id, { objects })
  }

  /* -------------------------------------------------------- persistence -- */

  toJSON() {
    return this.items.map(({ id, type, points, style }) => ({ id, type, points, style }))
  }

  fromJSON(arr) {
    this.clear()
    if (!Array.isArray(arr)) return
    for (const d of arr) {
      if (!d?.type || !Array.isArray(d.points)) continue
      this.items.push({ id: d.id ?? uid(), type: d.type, points: d.points, style: d.style ?? {} })
    }
  }

  dispose() {
    this.clear()
    this.group.removeFromParent()
  }
}

/* ------------------------------------------------------------------ maths */

function pointToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1
  const dy = y2 - y1
  const len2 = dx * dx + dy * dy
  if (len2 === 0) return Math.hypot(px - x1, py - y1)
  let t = ((px - x1) * dx + (py - y1) * dy) / len2
  t = Math.max(0, Math.min(1, t))
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
}
