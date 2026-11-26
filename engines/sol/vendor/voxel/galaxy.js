/* ----------------------------------------------------------------------------
   Procedural galaxy backdrop.

   Generated to a canvas rather than shipped as an image: it costs a few KB of
   code instead of a few hundred KB of JPEG, scales to any viewport without
   resampling, and every seed gives a different sky. All original artwork â€”
   nothing traced from a photograph or another project.

   Layers, painted back to front:
     deep space gradient -> nebula clouds -> star field -> constellations ->
     planets -> occasional comet
---------------------------------------------------------------------------- */

/** Small deterministic PRNG so a seed always regenerates the same sky. */
function rng(seed) {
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

export const GALAXY_PRESETS = [
  { id: 'deep-field', label: 'Deep Field', base: ['#05070f', '#0a0618'], nebula: ['#2b1b6b', '#6b1f5a', '#123f6b'] },
  { id: 'nebula', label: 'Nebula', base: ['#0b0514', '#150a22'], nebula: ['#7a2361', '#3b2a8c', '#1f6b7a'] },
  { id: 'ember-sky', label: 'Ember Sky', base: ['#0d0604', '#180a06'], nebula: ['#8a2f14', '#b35a1c', '#3d1630'] },
  { id: 'aurora-void', label: 'Aurora Void', base: ['#03090c', '#06131a'], nebula: ['#0f7a6a', '#1a4f8c', '#5a1f7a'] },
]

/**
 * @param {object} o
 * @param {number} o.width
 * @param {number} o.height
 * @param {string} o.preset   id from GALAXY_PRESETS
 * @param {string} o.seed     any string; same seed, same sky
 * @param {number} o.density  0..2 star multiplier
 * @param {boolean} o.planets
 * @param {boolean} o.constellations
 * @returns {HTMLCanvasElement}
 */
export function makeGalaxy({
  width = 1920,
  height = 1080,
  preset = 'deep-field',
  seed = 'voxel',
  density = 1,
  planets = true,
  constellations = true,
} = {}) {
  const p = GALAXY_PRESETS.find((x) => x.id === preset) ?? GALAXY_PRESETS[0]
  const r = rng(hash(preset + '|' + seed))
  const c = document.createElement('canvas')
  c.width = width
  c.height = height
  const g = c.getContext('2d')
  const D = Math.hypot(width, height)

  /* ---- deep space ---- */
  const bg = g.createLinearGradient(0, 0, width * 0.35, height)
  bg.addColorStop(0, p.base[0])
  bg.addColorStop(1, p.base[1])
  g.fillStyle = bg
  g.fillRect(0, 0, width, height)

  /* ---- nebula clouds: stacked soft radial blooms ---- */
  g.globalCompositeOperation = 'lighter'
  for (let i = 0; i < 22; i++) {
    const col = p.nebula[Math.floor(r() * p.nebula.length)]
    const x = r() * width
    const y = r() * height
    const rad = D * (0.08 + r() * 0.3)
    const grd = g.createRadialGradient(x, y, 0, x, y, rad)
    grd.addColorStop(0, col + '2e')
    grd.addColorStop(0.45, col + '14')
    grd.addColorStop(1, col + '00')
    g.fillStyle = grd
    g.beginPath()
    g.arc(x, y, rad, 0, Math.PI * 2)
    g.fill()
  }

  /* ---- dust lanes: darker streaks that break up the clouds ---- */
  g.globalCompositeOperation = 'source-over'
  for (let i = 0; i < 9; i++) {
    const x = r() * width
    const y = r() * height
    const rad = D * (0.05 + r() * 0.16)
    const grd = g.createRadialGradient(x, y, 0, x, y, rad)
    grd.addColorStop(0, 'rgba(2,3,8,0.55)')
    grd.addColorStop(1, 'rgba(2,3,8,0)')
    g.fillStyle = grd
    g.beginPath()
    g.arc(x, y, rad, 0, Math.PI * 2)
    g.fill()
  }

  /* ---- star field: three size tiers, warm-to-cool tint ---- */
  const starCount = Math.round(((width * height) / 2600) * density)
  const tints = ['#ffffff', '#dfe9ff', '#ffe8c4', '#cfe0ff', '#ffd9d0']
  const stars = []
  g.globalCompositeOperation = 'lighter'
  for (let i = 0; i < starCount; i++) {
    const x = r() * width
    const y = r() * height
    const roll = r()
    const rad = roll > 0.985 ? 1.5 + r() * 1.5 : roll > 0.88 ? 0.8 + r() * 0.7 : 0.35 + r() * 0.45
    const a = 0.25 + r() * 0.75
    const tint = tints[Math.floor(r() * tints.length)]
    g.fillStyle = tint
    g.globalAlpha = a
    g.beginPath()
    g.arc(x, y, rad, 0, Math.PI * 2)
    g.fill()
    if (rad > 1.4) {
      // bloom + diffraction spikes on the brightest few
      const gl = g.createRadialGradient(x, y, 0, x, y, rad * 7)
      gl.addColorStop(0, tint + '66')
      gl.addColorStop(1, tint + '00')
      g.fillStyle = gl
      g.globalAlpha = 0.5
      g.beginPath()
      g.arc(x, y, rad * 7, 0, Math.PI * 2)
      g.fill()
      g.globalAlpha = 0.35
      g.strokeStyle = tint
      g.lineWidth = 0.6
      g.beginPath()
      g.moveTo(x - rad * 6, y)
      g.lineTo(x + rad * 6, y)
      g.moveTo(x, y - rad * 6)
      g.lineTo(x, y + rad * 6)
      g.stroke()
      stars.push({ x, y })
    }
  }
  g.globalAlpha = 1
  g.globalCompositeOperation = 'source-over'

  /* ---- constellations: link nearby bright stars into invented figures ---- */
  if (constellations && stars.length > 6) {
    g.strokeStyle = 'rgba(170,200,255,0.20)'
    g.lineWidth = 0.7
    const used = new Set()
    const groups = Math.min(5, Math.floor(stars.length / 5))
    for (let gi = 0; gi < groups; gi++) {
      let cur = Math.floor(r() * stars.length)
      if (used.has(cur)) continue
      const links = 3 + Math.floor(r() * 4)
      g.beginPath()
      g.moveTo(stars[cur].x, stars[cur].y)
      used.add(cur)
      for (let k = 0; k < links; k++) {
        // nearest unused star within a sane radius, so figures stay compact
        let best = -1
        let bestD = Infinity
        for (let j = 0; j < stars.length; j++) {
          if (used.has(j)) continue
          const d = Math.hypot(stars[j].x - stars[cur].x, stars[j].y - stars[cur].y)
          if (d < bestD && d < D * 0.14) {
            bestD = d
            best = j
          }
        }
        if (best < 0) break
        g.lineTo(stars[best].x, stars[best].y)
        used.add(best)
        cur = best
      }
      g.stroke()
    }
  }

  /* ---- planets: lit disc, terminator, ring on some ---- */
  if (planets) {
    const n = 1 + Math.floor(r() * 2)
    for (let i = 0; i < n; i++) {
      const rad = D * (0.035 + r() * 0.055)
      const x = r() * width
      const y = r() * height
      const hue = Math.floor(r() * 360)
      const lightAngle = r() * Math.PI * 2

      // body
      const body = g.createRadialGradient(
        x - Math.cos(lightAngle) * rad * 0.45,
        y - Math.sin(lightAngle) * rad * 0.45,
        rad * 0.1,
        x,
        y,
        rad,
      )
      body.addColorStop(0, `hsla(${hue},55%,62%,1)`)
      body.addColorStop(0.55, `hsla(${hue},48%,34%,1)`)
      body.addColorStop(1, `hsla(${hue},45%,9%,1)`)
      g.fillStyle = body
      g.beginPath()
      g.arc(x, y, rad, 0, Math.PI * 2)
      g.fill()

      // banding
      g.save()
      g.beginPath()
      g.arc(x, y, rad, 0, Math.PI * 2)
      g.clip()
      g.globalAlpha = 0.16
      for (let b = 0; b < 7; b++) {
        g.fillStyle = b % 2 ? `hsl(${hue},40%,${18 + r() * 22}%)` : `hsl(${(hue + 22) % 360},40%,${12 + r() * 16}%)`
        const by = y - rad + (b / 7) * rad * 2
        g.fillRect(x - rad, by, rad * 2, (rad * 2) / 7)
      }
      g.restore()
      g.globalAlpha = 1

      // rim light
      g.strokeStyle = `hsla(${hue},70%,78%,0.28)`
      g.lineWidth = 1.2
      g.beginPath()
      g.arc(x, y, rad, lightAngle - 1.1, lightAngle + 1.1)
      g.stroke()

      // ring
      if (r() > 0.55) {
        g.save()
        g.translate(x, y)
        g.rotate(-0.4 + r() * 0.8)
        g.scale(1, 0.26)
        for (let k = 0; k < 3; k++) {
          g.strokeStyle = `hsla(${(hue + 40) % 360},50%,70%,${0.22 - k * 0.05})`
          g.lineWidth = rad * (0.1 + k * 0.05)
          g.beginPath()
          g.arc(0, 0, rad * (1.35 + k * 0.22), 0, Math.PI * 2)
          g.stroke()
        }
        g.restore()
      }
    }
  }

  /* ---- a comet, sometimes ---- */
  if (r() > 0.55) {
    const x = r() * width
    const y = r() * height * 0.6
    const len = D * (0.08 + r() * 0.1)
    const ang = -0.6 + r() * 1.2
    const tail = g.createLinearGradient(x, y, x - Math.cos(ang) * len, y - Math.sin(ang) * len)
    tail.addColorStop(0, 'rgba(210,235,255,0.7)')
    tail.addColorStop(1, 'rgba(210,235,255,0)')
    g.strokeStyle = tail
    g.lineWidth = 1.6
    g.beginPath()
    g.moveTo(x, y)
    g.lineTo(x - Math.cos(ang) * len, y - Math.sin(ang) * len)
    g.stroke()
    g.fillStyle = '#eaf4ff'
    g.beginPath()
    g.arc(x, y, 1.7, 0, Math.PI * 2)
    g.fill()
  }

  /* ---- vignette, so the chart keeps contrast against the sky ---- */
  const vig = g.createRadialGradient(width / 2, height / 2, D * 0.18, width / 2, height / 2, D * 0.62)
  vig.addColorStop(0, 'rgba(0,0,0,0)')
  vig.addColorStop(1, 'rgba(0,0,0,0.55)')
  g.fillStyle = vig
  g.fillRect(0, 0, width, height)

  return c
}
