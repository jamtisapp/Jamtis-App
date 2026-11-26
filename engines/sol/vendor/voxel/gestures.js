/* ----------------------------------------------------------------------------
   Pointer and touch gestures.

   Written against Pointer Events so mouse, touch and pen share one path.
   Nothing here knows about the chart; it emits intents with enough context
   (pointer position, velocity) for the chart to anchor and coast correctly.

   Desktop                      Mobile
   â”€â”€â”€â”€â”€â”€â”€                      â”€â”€â”€â”€â”€â”€
   drag            pan          one finger drag    pan
   right-drag      orbit        two finger drag    orbit
   wheel           zoom         pinch              zoom
   shift+wheel     pan          two finger twist   orbit yaw
   drag price axis stretch Y    drag price axis    stretch Y
   drag time axis  zoom X       drag time axis     zoom X
   double click    reset        double tap         reset
---------------------------------------------------------------------------- */

const AXIS_Y_W = 78 // right-hand strip that means "price scale"
const AXIS_X_H = 30 // bottom strip that means "time scale"
const FLING_MIN = 90 // px/s below which a release is not a fling

export function attachGestures(el, handlers) {
  const {
    onPan = () => {},
    onOrbit = () => {},
    onZoom = () => {},
    onHover = () => {},
    onTap = () => {},
    onDoubleTap = () => {},
    onFling = () => {},
    onPriceScale = () => {},
    onTimeScale = () => {},
    onGestureStart = () => {},
  } = handlers

  const pts = new Map()
  let lastDist = 0
  let lastMid = null
  let lastAngle = 0
  let moved = 0
  let downAt = 0
  let orbitMode = false
  let zone = 'plot' // 'plot' | 'priceAxis' | 'timeAxis'
  let lastTapAt = 0

  // rolling samples for velocity, so a fling uses recent motion not the whole drag
  let samples = []

  const two = () => pts.size >= 2
  const list = () => [...pts.values()]
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
  const angle = (a, b) => Math.atan2(b.y - a.y, b.x - a.x)

  function zoneAt(clientX, clientY) {
    const r = el.getBoundingClientRect()
    if (clientX > r.right - AXIS_Y_W) return 'priceAxis'
    if (clientY > r.bottom - AXIS_X_H) return 'timeAxis'
    return 'plot'
  }

  function pushSample(x) {
    const now = performance.now()
    samples.push({ x, t: now })
    // keep only the last 120ms
    while (samples.length > 2 && now - samples[0].t > 120) samples.shift()
  }

  function velocity() {
    if (samples.length < 2) return 0
    const a = samples[0]
    const b = samples[samples.length - 1]
    const dt = (b.t - a.t) / 1000
    if (dt <= 0) return 0
    return (b.x - a.x) / dt // px per second
  }

  el.addEventListener('pointerdown', (e) => {
    el.setPointerCapture(e.pointerId)
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY })
    moved = 0
    downAt = performance.now()
    orbitMode = e.button === 2 || e.ctrlKey
    zone = zoneAt(e.clientX, e.clientY)
    samples = []
    pushSample(e.clientX)
    onGestureStart()
    if (two()) {
      const [a, b] = list()
      lastDist = dist(a, b)
      lastMid = mid(a, b)
      lastAngle = angle(a, b)
    }
  })

  el.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) {
      onHover(e.clientX, e.clientY)
      return
    }
    const prev = pts.get(e.pointerId)
    const dx = e.clientX - prev.x
    const dy = e.clientY - prev.y
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY })
    moved += Math.abs(dx) + Math.abs(dy)
    pushSample(e.clientX)

    if (two()) {
      const [a, b] = list()
      const d = dist(a, b)
      const m = mid(a, b)
      const ang = angle(a, b)
      if (lastDist > 0) {
        const ratio = lastDist / d
        if (Math.abs(ratio - 1) > 0.004) onZoom(ratio, m.x, m.y)
      }
      if (lastMid) onOrbit((m.x - lastMid.x) * 1.1, (m.y - lastMid.y) * 1.1)
      const dAng = ang - lastAngle
      if (Math.abs(dAng) > 0.002) onOrbit(dAng * 160, 0)
      lastDist = d
      lastMid = m
      lastAngle = ang
      return
    }

    if (zone === 'priceAxis') return onPriceScale(dy)
    if (zone === 'timeAxis') return onTimeScale(dx)
    if (orbitMode) return onOrbit(dx, dy)
    onPan(dx, dy)
  })

  const up = (e) => {
    const wasTap = moved < 8 && performance.now() - downAt < 450
    const had = pts.size
    const v = velocity()
    pts.delete(e.pointerId)
    if (pts.size < 2) {
      lastDist = 0
      lastMid = null
    }

    if (wasTap && had === 1) {
      const now = performance.now()
      if (now - lastTapAt < 320) {
        onDoubleTap(e.clientX, e.clientY)
        lastTapAt = 0
      } else {
        lastTapAt = now
        onTap(e.clientX, e.clientY)
      }
    } else if (had === 1 && zone === 'plot' && Math.abs(v) > FLING_MIN) {
      onFling(v)
    }

    if (pts.size === 0) {
      orbitMode = false
      zone = 'plot'
      samples = []
    }
  }
  el.addEventListener('pointerup', up)
  el.addEventListener('pointercancel', (e) => {
    pts.delete(e.pointerId)
    if (pts.size < 2) {
      lastDist = 0
      lastMid = null
    }
  })
  el.addEventListener('pointerleave', () => onHover(-1, -1))
  el.addEventListener('contextmenu', (e) => e.preventDefault())
  el.addEventListener('dblclick', (e) => onDoubleTap(e.clientX, e.clientY))

  el.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault()
      const z = zoneAt(e.clientX, e.clientY)
      if (e.shiftKey) return onPan(-e.deltaY, 0)
      if (z === 'priceAxis') return onPriceScale(e.deltaY * 0.6)
      // zoom anchored on the pointer, not the middle of the view
      onZoom(e.deltaY > 0 ? 1.12 : 0.89, e.clientX, e.clientY)
    },
    { passive: false },
  )

  return () => pts.clear()
}
