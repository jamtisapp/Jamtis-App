import * as THREE from '../three.js'
import { GALAXY_PRESETS, makeGalaxy } from './galaxy.js'

export { GALAXY_PRESETS }

/* ----------------------------------------------------------------------------
   Scene backdrop.

   Two sources: built-in generated gradients, or an image the user uploads.

   Uploaded images are downscaled and re-encoded before being stored, because
   localStorage caps out around 5 MB and a phone photo will blow straight past
   that as a data URL. A dim layer sits on top so a busy picture never makes the
   candles unreadable.
---------------------------------------------------------------------------- */

const KEY = 'voxelchart/background'
const MAX_EDGE = 1920
const JPEG_Q = 0.82

export const PRESETS = [
  { id: 'void', label: 'Void', stops: ['#070a0c', '#070a0c'] },
  { id: 'deep', label: 'Deep', stops: ['#0a1220', '#05080d'] },
  { id: 'dusk', label: 'Dusk', stops: ['#1b1030', '#07060f'] },
  { id: 'ember', label: 'Ember', stops: ['#2a1207', '#080505'] },
  { id: 'forest', label: 'Forest', stops: ['#05190f', '#04080a'] },
  { id: 'steel', label: 'Steel', stops: ['#141a1f', '#080a0c'] },
  { id: 'aurora', label: 'Aurora', stops: ['#06202a', '#0a0620'] },
]

function gradientTexture(stops) {
  const c = document.createElement('canvas')
  c.width = 4
  c.height = 256
  const g = c.getContext('2d')
  const grad = g.createLinearGradient(0, 0, 0, 256)
  grad.addColorStop(0, stops[0])
  grad.addColorStop(1, stops[1])
  g.fillStyle = grad
  g.fillRect(0, 0, 4, 256)
  const tex = new THREE.CanvasTexture(c)
  tex.colorSpace = THREE.SRGBColorSpace
  return tex
}

/** Downscale + re-encode so the result fits comfortably in localStorage. */
export function shrinkImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('could not read that file'))
    reader.onload = () => {
      const img = new Image()
      img.onerror = () => reject(new Error('that file is not an image'))
      img.onload = () => {
        const scale = Math.min(1, MAX_EDGE / Math.max(img.width, img.height))
        const w = Math.max(1, Math.round(img.width * scale))
        const h = Math.max(1, Math.round(img.height * scale))
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        c.getContext('2d').drawImage(img, 0, 0, w, h)
        resolve({ dataUrl: c.toDataURL('image/jpeg', JPEG_Q), width: w, height: h })
      }
      img.src = reader.result
    }
    reader.readAsDataURL(file)
  })
}

export class Background {
  constructor(scene, camera) {
    this.scene = scene
    this.camera = camera
    this.state = {
      preset: 'void',
      image: null,
      dim: 0.45,
      blur: 0,
      fit: 'cover',
      galaxy: null, // { preset, seed, density, planets, constellations }
    }

    // Full-screen backdrop quad, drawn behind everything and never lit.
    this.mat = new THREE.MeshBasicMaterial({ map: null, depthWrite: false, depthTest: false })
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.mat)
    this.quad.frustumCulled = false
    this.quad.renderOrder = -1000
    this.quad.visible = false

    this.bgScene = new THREE.Scene()
    this.bgCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)
    this.bgScene.add(this.quad)

    this.dimMat = new THREE.MeshBasicMaterial({
      color: 0x000000,
      transparent: true,
      opacity: 0.45,
      depthWrite: false,
      depthTest: false,
    })
    this.dimQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.dimMat)
    this.dimQuad.frustumCulled = false
    this.dimQuad.visible = false
    this.bgScene.add(this.dimQuad)

    this.restore()
  }

  /** Draw the backdrop before the chart. Returns true if it drew anything. */
  render(renderer) {
    if (!this.state.image && !this.state.galaxy) return false
    renderer.autoClear = false
    renderer.clear()
    renderer.render(this.bgScene, this.bgCamera)
    renderer.clearDepth()
    return true
  }

  applyPreset(id) {
    const p = PRESETS.find((x) => x.id === id) ?? PRESETS[0]
    this.state.preset = p.id
    this.state.image = null
    this.state.galaxy = null
    this.quad.visible = false
    this.dimQuad.visible = false
    this.scene.background = gradientTexture(p.stops)
    this.save()
  }

  /**
   * Generated starfield. Rendered to a canvas at viewport size, so it is sharp
   * at any resolution and costs a few KB of code rather than a large image.
   */
  applyGalaxy(opts = {}) {
    const cfg = {
      preset: opts.preset ?? this.state.galaxy?.preset ?? 'deep-field',
      seed: opts.seed ?? this.state.galaxy?.seed ?? String(Math.floor(Math.random() * 1e9)),
      density: opts.density ?? this.state.galaxy?.density ?? 1,
      planets: opts.planets ?? this.state.galaxy?.planets ?? true,
      constellations: opts.constellations ?? this.state.galaxy?.constellations ?? true,
    }
    const w = Math.max(1280, Math.round(this._w || 1920))
    const h = Math.max(720, Math.round(this._h || 1080))
    const canvas = makeGalaxy({ ...cfg, width: w, height: h })

    const tex = new THREE.CanvasTexture(canvas)
    tex.colorSpace = THREE.SRGBColorSpace
    this.mat.map?.dispose?.()
    this.mat.map = tex
    this.mat.needsUpdate = true
    this.quad.visible = true
    this.dimQuad.visible = true
    this.quad.scale.set(1, 1, 1)
    this.scene.background = null

    this.state.galaxy = cfg
    this.state.image = null
    this.save()
    return cfg
  }

  /** New random sky, same style. */
  reseedGalaxy() {
    return this.applyGalaxy({ seed: String(Math.floor(Math.random() * 1e9)) })
  }

  async setImageFile(file) {
    const { dataUrl, width, height } = await shrinkImage(file)
    this.setImageDataUrl(dataUrl, width, height)
    this.save()
  }

  setImageDataUrl(dataUrl, width, height) {
    const loader = new THREE.TextureLoader()
    loader.load(dataUrl, (tex) => {
      tex.colorSpace = THREE.SRGBColorSpace
      this.mat.map?.dispose?.()
      this.mat.map = tex
      this.mat.needsUpdate = true
      this.quad.visible = true
      this.dimQuad.visible = true
      this.scene.background = null
      this.state.image = { dataUrl, width: width ?? tex.image.width, height: height ?? tex.image.height }
      this._fit()
    })
  }

  /** Cover-fit the image to the viewport without distorting it. */
  _fit() {
    const img = this.state.image
    if (!img) return
    const view = (this._w || 1) / (this._h || 1)
    const asset = img.width / img.height
    const s = this.state.fit === 'cover' ? (asset > view ? [asset / view, 1] : [1, view / asset]) : [1, 1]
    this.quad.scale.set(s[0], s[1], 1)
  }

  resize(w, h) {
    const changed = Math.abs((this._w ?? 0) - w) > 80 || Math.abs((this._h ?? 0) - h) > 80
    this._w = w
    this._h = h
    this._fit()
    // regenerate only on a meaningful size change, never on every frame
    if (changed && this.state.galaxy) this.applyGalaxy({})
  }

  setDim(v) {
    this.state.dim = v
    this.dimMat.opacity = v
    this.save()
  }

  clearImage() {
    this.state.image = null
    this.state.galaxy = null
    this.quad.visible = false
    this.dimQuad.visible = false
    this.applyPreset(this.state.preset)
  }

  save() {
    try {
      localStorage.setItem(KEY, JSON.stringify(this.state))
    } catch {
      // image too large for the quota; keep it for this session only
    }
  }

  restore() {
    let s = null
    try {
      s = JSON.parse(localStorage.getItem(KEY) || 'null')
    } catch {}
    if (s?.galaxy) {
      this.state.dim = s.dim ?? 0.45
      this.dimMat.opacity = this.state.dim
      this.state.galaxy = s.galaxy
      this.applyGalaxy(s.galaxy)
      return
    }
    if (s?.image?.dataUrl) {
      this.state.dim = s.dim ?? 0.45
      this.dimMat.opacity = this.state.dim
      this.state.preset = s.preset ?? 'void'
      this.setImageDataUrl(s.image.dataUrl, s.image.width, s.image.height)
      return
    }
    this.applyPreset(s?.preset ?? 'void')
    if (s?.dim != null) this.setDim(s.dim)
  }
}
