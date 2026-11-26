import * as THREE from '../three.js'

/* ----------------------------------------------------------------------------
   Procedural pixel-art environments.

   Layered silhouettes placed at real Z depths behind the chart, so orbiting
   the camera produces genuine parallax rather than a painted backdrop that
   slides. Every layer is generated to a small canvas (chunky pixels, limited
   palette, nearest-neighbour upscale) and seeded, so one seed always rebuilds
   the same skyline and a few KB of code replaces a few hundred KB of art.

   All artwork is generated from scratch here. Nothing traced or sampled.

   Layer stack, back to front:
     sky dome  ->  far ridge  ->  mid skyline  ->  near silhouette  ->  ground
---------------------------------------------------------------------------- */

const rng = (seed) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const hash = (s) => {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/* --------------------------------------------------------------- palettes */

export const THEMES = [
  {
    id: 'metro-dawn',
    label: 'Metro Dawn',
    sky: ['#bcd8e6', '#e8dcc8'],
    sun: '#f5efc0',
    layers: ['#a8c4d4', '#7ba0b8', '#3f6480', '#16293d'],
    ground: '#101e2c',
    accent: '#e05a4a',
    kind: 'city',
  },
  {
    id: 'metro-dusk',
    label: 'Metro Dusk',
    sky: ['#2b2350', '#c8623f'],
    sun: '#ffd07a',
    layers: ['#6a4e74', '#4d3760', '#2e2443', '#140f22'],
    ground: '#0d0a18',
    accent: '#ffb454',
    kind: 'city',
  },
  {
    id: 'harbor',
    label: 'Harbor',
    sky: ['#9dc6d8', '#dfeaec'],
    sun: '#fbf3cf',
    layers: ['#9fc0cc', '#6d94a8', '#3b5c72', '#122435'],
    ground: '#15384f',
    accent: '#e8523f',
    kind: 'city',
    water: true,
  },
  {
    id: 'peaks',
    label: 'Peaks',
    sky: ['#8fb4d0', '#e4e9e4'],
    sun: '#fff4d6',
    layers: ['#b4c8d4', '#8aa4b4', '#5a7488', '#2a3c4a'],
    ground: '#1d2a2e',
    accent: '#9fd8c8',
    kind: 'mountains',
  },
  {
    id: 'orbital',
    label: 'Orbital',
    sky: ['#0a0618', '#1d1038'],
    sun: '#8de8ff',
    layers: ['#2a1f52', '#3d2a6b', '#1f1640', '#0c0820'],
    ground: '#070414',
    accent: '#4dd2ff',
    kind: 'orbital',
  },
]

/* ------------------------------------------------------------- generators */

/** Chunky pixel canvas: draw small, upscale with NearestFilter. */
function pixelCanvas(w, h) {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const g = c.getContext('2d')
  g.imageSmoothingEnabled = false
  return { c, g }
}

/** A run of buildings, silhouetted, with lit window grids. */
function drawCity(g, W, H, color, r, { density = 1, detail = true, accent = null } = {}) {
  g.fillStyle = color
  let x = -4
  while (x < W) {
    const bw = 8 + Math.floor(r() * 26 * density)
    const bh = Math.floor(H * (0.22 + r() * 0.62))
    const y = H - bh
    g.fillRect(x, y, bw, bh)

    // roof furniture
    if (r() > 0.6) {
      const aw = Math.max(2, Math.floor(bw * 0.18))
      g.fillRect(x + Math.floor(bw / 2) - Math.floor(aw / 2), y - Math.floor(4 + r() * 10), aw, 12)
    }
    if (r() > 0.85) {
      const sw = Math.max(3, Math.floor(bw * 0.4))
      g.fillRect(x + 2, y - Math.floor(3 + r() * 5), sw, 6)
    }

    // windows, only on layers close enough to read
    if (detail && bw > 10 && bh > 14) {
      const cols = Math.floor((bw - 4) / 4)
      const rows = Math.floor((bh - 6) / 5)
      for (let cx = 0; cx < cols; cx++) {
        for (let cy = 0; cy < rows; cy++) {
          if (r() > 0.45) continue
          g.fillStyle = r() > 0.82 && accent ? accent : 'rgba(255,240,190,0.55)'
          g.fillRect(x + 3 + cx * 4, y + 4 + cy * 5, 2, 2)
        }
      }
      g.fillStyle = color
    }
    x += bw + (r() > 0.75 ? 3 : 1)
  }
}

function drawMountains(g, W, H, color, r, { jag = 1 } = {}) {
  g.fillStyle = color
  g.beginPath()
  g.moveTo(0, H)
  let x = 0
  let y = H * (0.5 + r() * 0.2)
  while (x < W) {
    const run = 10 + r() * 34
    const rise = (r() - 0.45) * H * 0.34 * jag
    x += run
    y = Math.max(H * 0.12, Math.min(H * 0.92, y + rise))
    g.lineTo(x, y)
  }
  g.lineTo(W, H)
  g.closePath()
  g.fill()
}

function drawOrbital(g, W, H, color, r) {
  g.fillStyle = color
  // slabs and gantries rather than buildings
  let x = -10
  while (x < W) {
    const bw = 14 + Math.floor(r() * 40)
    const bh = Math.floor(H * (0.15 + r() * 0.4))
    const y = H - bh
    g.fillRect(x, y, bw, bh)
    if (r() > 0.5) g.fillRect(x + bw * 0.2, y - 6, bw * 0.6, 6)
    // connecting strut
    if (r() > 0.55) g.fillRect(x + bw, y + bh * 0.4, 6 + r() * 14, 3)
    x += bw + 6 + r() * 20
  }
  // ring arc overhead
  g.strokeStyle = color
  g.lineWidth = 3
  g.beginPath()
  g.arc(W * 0.5, H * 1.5, H * 1.1, Math.PI * 1.18, Math.PI * 1.82)
  g.stroke()
}

/** Ordered dither, so gradients keep the pixel-art look instead of banding. */
const BAYER = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
]
function ditherGradient(g, W, H, top, bottom) {
  const ct = new THREE.Color(top)
  const cb = new THREE.Color(bottom)
  const mix = new THREE.Color()
  for (let y = 0; y < H; y++) {
    const t = y / (H - 1)
    mix.copy(ct).lerp(cb, t)
    for (let x = 0; x < W; x++) {
      const th = (BAYER[y & 3][x & 3] + 0.5) / 16
      const jitter = (th - 0.5) * 0.045
      const c = new THREE.Color(
        Math.min(1, Math.max(0, mix.r + jitter)),
        Math.min(1, Math.max(0, mix.g + jitter)),
        Math.min(1, Math.max(0, mix.b + jitter)),
      )
      g.fillStyle = '#' + c.getHexString()
      g.fillRect(x, y, 1, 1)
    }
  }
}

/* ------------------------------------------------------------ the system */

export class Environment {
  /**
   * @param {THREE.Scene} scene
   * @param {object} opts  { width, height } of the world box to cover
   */
  constructor(scene, { width = 2400, height = 900 } = {}) {
    this.scene = scene
    this.W = width
    this.H = height
    this.group = new THREE.Group()
    this.group.renderOrder = -500
    scene.add(this.group)
    this.layers = []
    this.theme = null
    this.t = 0
  }

  /** Depths chosen so each layer shifts visibly against the next when orbiting. */
  // Just behind the chart's own geometry. Ortho has no perspective scaling,
  // so depth here only controls draw order and parallax rate.
  static DEPTHS = [-260, -190, -130, -80]

  setTheme(id, { seed = 'voxel', density = 1 } = {}) {
    this.dispose(false)
    const th = THEMES.find((t) => t.id === id) ?? THEMES[0]
    this.theme = th
    const r = rng(hash(id + '|' + seed))

    /* ---- sky: one big dithered plane furthest back ---- */
    const SKY_W = 512
    const SKY_H = 256
    const sky = pixelCanvas(SKY_W, SKY_H)
    ditherGradient(sky.g, SKY_W, SKY_H, th.sky[0], th.sky[1])

    // sun or moon
    const sx = Math.floor(SKY_W * (0.18 + r() * 0.64))
    const sy = Math.floor(SKY_H * (0.12 + r() * 0.3))
    const sr = 12 + Math.floor(r() * 9)
    sky.g.fillStyle = th.sun
    sky.g.beginPath()
    sky.g.arc(sx, sy, sr, 0, Math.PI * 2)
    sky.g.fill()
    sky.g.globalAlpha = 0.16
    sky.g.beginPath()
    sky.g.arc(sx, sy, sr * 2.1, 0, Math.PI * 2)
    sky.g.fill()
    sky.g.globalAlpha = 1

    // blocky clouds
    for (let i = 0; i < 16; i++) {
      const cw = 22 + r() * 60
      const cx = r() * SKY_W
      const cy = SKY_H * (0.08 + r() * 0.45)
      sky.g.fillStyle = 'rgba(255,255,255,' + (0.16 + r() * 0.3) + ')'
      for (let k = 0; k < 4; k++) {
        sky.g.fillRect(cx + k * cw * 0.22, cy + (r() - 0.5) * 8, cw * 0.4, 5 + r() * 7)
      }
    }
    this._addLayer(sky.c, -340, 100, 60, false, 1).userData.near = 0

    /* ---- silhouette layers, hazier the further back ---- */
    const LW = 480
    const LH = 180
    Environment.DEPTHS.forEach((z, i) => {
      const { c, g } = pixelCanvas(LW, LH)
      const col = th.layers[i] ?? th.layers.at(-1)
      const near = i / (Environment.DEPTHS.length - 1) // 0 far, 1 near

      if (th.kind === 'mountains') drawMountains(g, LW, LH, col, r, { jag: 0.6 + near })
      else if (th.kind === 'orbital') drawOrbital(g, LW, LH, col, r)
      else drawCity(g, LW, LH, col, r, { density: 1.4 - near * 0.5, detail: near > 0.55, accent: th.accent })

      // Base size is nominal; update() rescales every layer to the live
      // camera frustum each frame, so these numbers only set the aspect.
      const layer = this._addLayer(c, z, 100, 40, true, 0.55 + near * 0.45)
      layer.userData.near = near
    })

    /* ---- ground, and a reflection for water themes ---- */
    const gnd = new THREE.Mesh(
      new THREE.PlaneGeometry(1200, 600),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(th.ground), transparent: true, opacity: 0.92 }),
    )
    gnd.rotation.x = -Math.PI / 2
    gnd.position.set(0, -40, -300)
    this.group.add(gnd)
    this.layers.push(gnd)

    if (th.water) {
      const ref = this.layers.find((l) => l.userData?.silhouette)
      if (ref) {
        const mirror = ref.clone()
        mirror.material = ref.material.clone()
        mirror.material.opacity = 0.18
        mirror.scale.y *= -1
        mirror.position.y = -160
        this.group.add(mirror)
        this.layers.push(mirror)
      }
    }

    return th
  }

  _addLayer(canvas, z, w, h, silhouette, opacity = 1) {
    const tex = new THREE.CanvasTexture(canvas)
    tex.magFilter = THREE.NearestFilter // keeps the pixels chunky
    tex.minFilter = THREE.LinearMipmapLinearFilter
    tex.colorSpace = THREE.SRGBColorSpace
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(w, h),
      // depthTest MUST stay on. With it off these planes ignore the depth
      // buffer entirely and blend over the candles instead of sitting behind
      // them, which washed the whole chart out.
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity, depthWrite: false, depthTest: true }),
    )
    // Set Z here. update() only touches x and y, so without this every layer
    // sat at z = 0 â€” on top of the chart and outside the frame.
    mesh.position.z = z
    mesh.renderOrder = -500 + Math.round(z / 10)
    mesh.userData.silhouette = silhouette
    mesh.userData.baseZ = z
    mesh.userData.depth = z
    mesh.userData.baseW = w
    mesh.userData.baseH = h
    mesh.userData.sky = !silhouette
    this.group.add(mesh)
    this.layers.push(mesh)
    return mesh
  }

  /**
   * Tie the scene to what the market is doing. This is the gamification hook:
   * the world reacts instead of being wallpaper.
   */
  setMood({ trend = 0, volatility = 0 } = {}) {
    const warm = Math.max(-1, Math.min(1, trend))
    for (const l of this.layers) {
      if (!l.material?.color || l.userData.silhouette === undefined) continue
      l.material.color.offsetHSL(0, warm * 0.004, warm * 0.002)
    }
    this._shake = Math.min(1, Math.abs(volatility)) * 1.4
  }

  /**
   * Fit every layer to the live camera frustum, then offset by depth.
   *
   * The previous version used fixed world sizes picked out of the air â€” 2400
   * units wide when the chart itself is about 92 wide â€” so the layers rendered
   * correctly and entirely off-screen. Deriving size and position from the
   * camera each frame means they cannot miss the viewport, whatever the zoom,
   * aspect or orbit angle.
   *
   * @param {number} dt
   * @param {THREE.OrthographicCamera} camera
   */
  update(dt, camera, target) {
    this.t += dt
    if (!camera || !this.layers.length) return

    const halfH = camera.top
    const halfW = camera.right
    const cx = camera.position.x
    const cy = camera.position.y

    // camera yaw, recovered from its offset, drives the parallax shift
    const yaw = Math.atan2(camera.position.x, camera.position.z)

    for (const l of this.layers) {
      const d = l.userData.depth
      if (d == null) continue // ground plane and reflections keep their place

      // 0 = furthest, 1 = nearest. Far layers move least: that is parallax.
      const near = l.userData.near ?? 0.5
      const par = (1 - near) * 0.85

      const w = halfW * 2 * (1.15 + (1 - near) * 0.5)
      const h = halfH * 2 * (l.userData.sky ? 1.25 : 0.55)
      l.scale.set(w / l.userData.baseW, h / l.userData.baseH, 1)

      const drift = Math.sin(this.t * 0.04 * (0.4 + near)) * halfW * 0.02 * (1 - near)
      l.position.x = cx - yaw * halfW * par * 0.9 + drift
      l.position.y = l.userData.sky
        ? cy + halfH * 0.28
        : cy + halfH * (0.1 + (1 - near) * 0.16) + (this._shake ? Math.sin(this.t * 9 + near * 6) * 0.4 * this._shake : 0)
    }
  }

  setVisible(v) {
    this.group.visible = v
  }

  dispose(removeGroup = true) {
    for (const l of this.layers) {
      l.geometry?.dispose?.()
      l.material?.map?.dispose?.()
      l.material?.dispose?.()
      l.removeFromParent()
    }
    this.layers = []
    if (removeGroup) this.group.removeFromParent()
  }
}
