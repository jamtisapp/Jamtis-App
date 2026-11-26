// Small moments around a buy: a short line in a speech bubble,
// and a filled order gets a burst of confetti. Decoration only: every fact a
// buyer needs is still in the page's own status lines, so the bubble is hidden
// from screen readers and nothing here is the only place information lives.

const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches

/**
 * Mount a speech bubble into `host`.
 * Returns { say(text, mood) } where mood is '', 'wait', 'happy', 'oops', 'done' or 'think'.
 */
export function buddy(host, { hello = '' } = {}) {
  if (!host) return { say() {}, moveTo() {} }
  const wrap = document.createElement('div')
  wrap.className = 'xp-buddy xp-say'
  wrap.setAttribute('aria-hidden', 'true')
  const bubble = document.createElement('p')
  bubble.className = 'xp-say-bubble'
  wrap.append(bubble)
  host.prepend(wrap)
  let last = ''
  const say = (text, mood = '') => {
    if (!text || text === last) return
    last = text
    bubble.textContent = text
    wrap.dataset.mood = mood
    // Restart the pop: drop the class, force a style read, add it back.
    wrap.classList.remove('xp-buddy-pop')
    void wrap.offsetWidth
    wrap.classList.add('xp-buddy-pop')
  }
  say(hello)
  /** Follow the buyer: put the buddy at the top of another section. */
  const moveTo = (next, before = false) => (before ? next?.before(wrap) : next?.prepend(wrap))
  return { say, moveTo }
}

/** What the bubble says about an amount typed in XMR. */
export function amountLine(raw, symbol, minXmr) {
  const v = Number(String(raw ?? '').trim())
  if (!raw || !Number.isFinite(v) || v <= 0) return `How much XMR do you want to put into $${symbol}?`
  if (minXmr && v < minXmr) return `That's under the ${minXmr} XMR minimum. A bit more?`
  return `${v} XMR into $${symbol}. Only spend what you can afford to lose.`
}

const COLORS = ['#ff6600', '#ffffff', '#ffb066', '#4c4c4c', '#ff8a3d']

/** A one-second confetti burst from the middle of `anchor`. */
export function celebrate(anchor) {
  if (!anchor || calm()) return
  const r = anchor.getBoundingClientRect()
  const layer = document.createElement('div')
  layer.className = 'xp-confetti'
  layer.setAttribute('aria-hidden', 'true')
  layer.style.left = `${r.left + r.width / 2}px`
  layer.style.top = `${r.top + Math.min(r.height, 120) / 2}px`
  for (let i = 0; i < 28; i++) {
    const s = document.createElement('i')
    const angle = (Math.PI * 2 * i) / 28 + Math.random() * 0.4
    const dist = 70 + Math.random() * 90
    s.style.setProperty('--x', `${Math.cos(angle) * dist}px`)
    s.style.setProperty('--y', `${Math.sin(angle) * dist - 40}px`)
    s.style.setProperty('--r', `${Math.round(Math.random() * 540 - 270)}deg`)
    s.style.background = COLORS[i % COLORS.length]
    s.style.animationDelay = `${Math.random() * 80}ms`
    layer.append(s)
  }
  document.body.append(layer)
  setTimeout(() => layer.remove(), 1400)
}
