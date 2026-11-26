import * as THREE from '../three.js'

/* ----------------------------------------------------------------------------
   Generic indicator pane.

   One Pane can render any indicator in the registry: polylines, a histogram,
   dot series, and horizontal reference levels. It derives its own value range
   from the visible slice unless the indicator declares a fixed one.

   Everything is preallocated. Writing a frame only touches buffers.
---------------------------------------------------------------------------- */

const MAX_PTS = 1400
const MAX_BARS = 900

export class Pane {
  constructor(parent, def) {
    this.def = def
    this.height = def.height ?? 13
    this.group = new THREE.Group()
    parent.add(this.group)

    this.lines = new Map()
    this.lo = 0
    this.hi = 1

    for (const o of def.outputs) {
      if (o.type === 'line') this.lines.set(o.key, this._line(o.color))
    }

    const histSpec = def.outputs.find((o) => o.type === 'hist')
    this.hist = histSpec ? this._instanced() : null
    this.histSpec = histSpec

    const dotSpec = def.outputs.find((o) => o.type === 'dots')
    this.dots = dotSpec ? this._instanced(dotSpec.color) : null
    this.dotSpec = dotSpec

    this.levels = (def.levels ?? []).map((lv) => {
      const m = new THREE.Mesh(
        new THREE.BoxGeometry(1, 0.05, 0.04),
        new THREE.MeshBasicMaterial({ color: 0x2a343b }),
      )
      m.userData.level = lv
      this.group.add(m)
      return m
    })

    this.zeroLine = def.zero
      ? (() => {
          const m = new THREE.Mesh(
            new THREE.BoxGeometry(1, 0.05, 0.04),
            new THREE.MeshBasicMaterial({ color: 0x38434b }),
          )
          this.group.add(m)
          return m
        })()
      : null

    this.label = this._label(def.label)
    this._d = new THREE.Object3D()
    this._c = new THREE.Color()
  }

  _line(color) {
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(MAX_PTS * 3), 3))
    const l = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: color ?? 0x8899a4 }))
    l.frustumCulled = false
    l.visible = false
    this.group.add(l)
    return l
  }

  _instanced(color) {
    const m = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshLambertMaterial(color != null ? { color } : {}),
      MAX_BARS,
    )
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    m.frustumCulled = false
    m.count = 0
    this.group.add(m)
    return m
  }

  _label(text) {
    const c = document.createElement('canvas')
    c.width = 512
    c.height = 80
    const g = c.getContext('2d')
    g.fillStyle = '#7d8a93'
    g.font = 'bold 42px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
    g.textBaseline = 'middle'
    g.fillText(String(text).toUpperCase(), 4, 44)
    const tex = new THREE.CanvasTexture(c)
    tex.colorSpace = THREE.SRGBColorSpace
    const sp = new THREE.Sprite(
      new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }),
    )
    this.group.add(sp)
    return sp
  }

  /** Value -> local Y inside this pane. */
  valueToY(v) {
    const t = (v - this.lo) / (this.hi - this.lo || 1)
    return Math.max(-0.5, Math.min(this.height + 0.5, t * this.height))
  }

  _range(data, from, to) {
    if (this.def.range) {
      this.lo = this.def.range[0]
      this.hi = this.def.range[1]
      return
    }
    let lo = Infinity
    let hi = -Infinity
    for (const o of this.def.outputs) {
      const s = data[o.key]
      if (!s) continue
      for (let i = from; i < to; i++) {
        const v = s[i]
        if (v == null || !Number.isFinite(v)) continue
        if (v < lo) lo = v
        if (v > hi) hi = v
      }
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
      this.lo = 0
      this.hi = 1
      return
    }
    if (this.def.zero) {
      // keep zero centred so the histogram reads symmetrically
      const mag = Math.max(Math.abs(lo), Math.abs(hi)) || 1
      lo = -mag
      hi = mag
    }
    if (hi === lo) hi = lo + 1
    const pad = (hi - lo) * 0.08
    this.lo = lo - pad
    this.hi = hi + pad
  }

  /**
   * @param ctx { bars, data, from, to, indexToX, plotW, bodyW, depth }
   */
  write(ctx) {
    const { bars, data, from, to, indexToX, plotW, bodyW, depth } = ctx
    if (!data) return
    this._range(data, from, to)

    for (const [key, line] of this.lines) {
      const s = data[key]
      const pos = line.geometry.getAttribute('position')
      let n = 0
      if (s) {
        for (let i = from; i < to && n < MAX_PTS; i++) {
          const v = s[i]
          if (v == null || !Number.isFinite(v)) continue
          pos.setXYZ(n++, indexToX(i), this.valueToY(v), 0)
        }
      }
      pos.needsUpdate = true
      line.geometry.setDrawRange(0, n)
      line.visible = n > 1
    }

    if (this.hist) {
      const s = data[this.histSpec.key]
      const d = this._d
      const c = this._c
      const base = this.def.zero ? this.valueToY(0) : 0
      let n = 0
      if (s) {
        for (let i = from; i < to && n < MAX_BARS; i++) {
          const v = s[i]
          if (v == null || !Number.isFinite(v)) continue
          const y = this.valueToY(v)
          d.position.set(indexToX(i), (base + y) / 2, 0)
          d.scale.set(bodyW, Math.max(Math.abs(y - base), 0.06), depth * 0.7)
          d.rotation.set(0, 0, 0)
          d.updateMatrix()
          this.hist.setMatrixAt(n, d.matrix)
          const up = this.histSpec.byCandle ? bars[i].close >= bars[i].open : v >= 0
          this.hist.setColorAt(n, c.setHex(up ? 0x1f9e63 : 0xb03349))
          n++
        }
      }
      this.hist.count = n
      this.hist.instanceMatrix.needsUpdate = true
      if (this.hist.instanceColor) this.hist.instanceColor.needsUpdate = true
    }

    if (this.dots) {
      const s = data[this.dotSpec.key]
      const d = this._d
      let n = 0
      if (s) {
        for (let i = from; i < to && n < MAX_BARS; i++) {
          const v = s[i]
          if (v == null || !Number.isFinite(v)) continue
          d.position.set(indexToX(i), this.valueToY(v), 0)
          d.scale.set(bodyW * 0.42, bodyW * 0.42, depth * 0.4)
          d.rotation.set(0, 0, 0)
          d.updateMatrix()
          this.dots.setMatrixAt(n++, d.matrix)
        }
      }
      this.dots.count = n
      this.dots.instanceMatrix.needsUpdate = true
    }

    for (const m of this.levels) {
      m.scale.set(plotW, 1, 1)
      m.position.set(0, this.valueToY(m.userData.level), 0)
      m.visible = true
    }
    if (this.zeroLine) {
      this.zeroLine.scale.set(plotW, 1, 1)
      this.zeroLine.position.set(0, this.valueToY(0), 0)
    }

    const s = Math.max(4, plotW * 0.07)
    this.label.position.set(-plotW / 2 + s * 0.55, this.height + s * 0.4, 0)
    this.label.scale.set(s, s * 0.16, 1)
  }

  setLabelOpacity(o) {
    this.label.material.opacity = o
    this.label.visible = o > 0.05
  }

  dispose() {
    this.group.removeFromParent()
    this.group.traverse((o) => {
      if (o.isMesh || o.isLine) {
        o.geometry?.dispose?.()
        const mats = Array.isArray(o.material) ? o.material : [o.material]
        for (const m of mats) m?.dispose?.()
      }
      if (o.isSprite) {
        o.material.map?.dispose?.()
        o.material.dispose?.()
      }
    })
  }
}
