/* ----------------------------------------------------------------------------
   Number formatting for launchpad-scale prices.

   A token at 0.0000000412 must not render as "0.00".

   Two changes from the upstream engine, both deliberate:

   1. The file was copied into this project with its encoding mangled: the
      subscript digits in SUB, and every em dash, had been re-encoded twice and
      came out as sequences like "a,?". SUB is not a comment, it is data, so the
      chart's price labels rendered as punctuation soup. The characters below are
      the real ones.

   2. `plain` now defaults to true, so a small price is written out in full
      (0.00002619) rather than in the subscript-zero convention (0.0#42619).
      This site has no web font by choice, the system monospace stack is not
      guaranteed to carry U+2080..U+2089, and a chart axis that disagreed with
      the tape and the buy panel next to it would be worse than a long number.
      Pass `{ plain: false }` to get the compact form back.
---------------------------------------------------------------------------- */

const SUB = '\u2080\u2081\u2082\u2083\u2084\u2085\u2086\u2087\u2088\u2089'
const sub = (n) => String(n).split('').map((d) => SUB[+d]).join('')

/** What is shown when a value is not a number at all. */
const NOT_A_NUMBER = '\u2014'

/**
 * @param {number} p
 * @param {{ sig?: number, plain?: boolean }} opts
 *   sig   - significant digits to keep below 1 (default 4)
 *   plain - never use subscripts, emit a normal decimal string (default true)
 */
export function formatPrice(p, { sig = 4, plain = true } = {}) {
  const n = Number(p)
  if (!Number.isFinite(n)) return NOT_A_NUMBER
  if (n === 0) return '0'

  const abs = Math.abs(n)
  const sign = n < 0 ? '-' : ''

  if (abs >= 1000) {
    return sign + abs.toLocaleString('en-US', { maximumFractionDigits: 2 })
  }
  if (abs >= 1) {
    return sign + abs.toFixed(abs >= 100 ? 2 : abs >= 10 ? 3 : 4)
  }

  // below 1: count the zeros between the point and the first real digit
  const exp = Math.floor(Math.log10(abs)) // -8 for 4.12e-8
  const zeros = -exp - 1

  if (zeros < 4 || plain) {
    return sign + abs.toFixed(Math.min(18, zeros + sig))
  }
  const digits = Math.round(abs * Math.pow(10, zeros + sig))
  return `${sign}0.0${sub(zeros)}${digits}`
}

/** Compact notation for volume, market cap, liquidity. */
export function formatCompact(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return NOT_A_NUMBER
  const abs = Math.abs(n)
  const sign = n < 0 ? '-' : ''
  if (abs >= 1e12) return sign + (abs / 1e12).toFixed(2) + 'T'
  if (abs >= 1e9) return sign + (abs / 1e9).toFixed(2) + 'B'
  if (abs >= 1e6) return sign + (abs / 1e6).toFixed(2) + 'M'
  if (abs >= 1e3) return sign + (abs / 1e3).toFixed(2) + 'K'
  if (abs >= 1) return sign + abs.toFixed(2)
  return sign + abs.toFixed(4)
}

export function formatPercent(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return NOT_A_NUMBER
  return (n >= 0 ? '+' : '') + n.toFixed(2) + '%'
}

/** Axis time label, tightened to the resolution being viewed. */
export function formatTime(ms, resolution) {
  const d = new Date(ms)
  const daily = /D|W|M|1d/.test(String(resolution))
  if (daily) {
    return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' })
  }
  return d.toLocaleTimeString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
    hour12: false,
  })
}

export function formatDateTime(ms) {
  const d = new Date(ms)
  return (
    d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit', timeZone: 'UTC' }) +
    '  ' +
    d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC', hour12: false })
  )
}

/* --- axis ticks ----------------------------------------------------------- */

/** Round, human-friendly tick values across [lo, hi]. */
export function niceTicks(lo, hi, count = 6) {
  if (!(hi > lo)) return [lo]
  const raw = (hi - lo) / count
  const mag = Math.pow(10, Math.floor(Math.log10(raw)))
  const norm = raw / mag
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag
  const out = []
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(v)
  return out
}

/** Ticks spaced evenly in log space, which is what a 100x chart needs. */
export function logTicks(lo, hi, count = 6) {
  if (!(hi > lo) || lo <= 0) return [lo]
  const a = Math.log10(lo)
  const b = Math.log10(hi)
  const decades = b - a
  if (decades >= count * 0.6) {
    const out = []
    for (let d = Math.ceil(a); d <= Math.floor(b); d++) out.push(Math.pow(10, d))
    return out.length > 1 ? out : niceTicks(lo, hi, count)
  }
  const out = []
  for (let i = 0; i <= count; i++) out.push(Math.pow(10, a + ((b - a) * i) / count))
  return out
}
