/* ----------------------------------------------------------------------------
   Technical indicator library.

   Every indicator is implemented from its published mathematical definition
   (Wilder, Appel, Lane, Bollinger, Donchian, Ichimoku, Chaikin and friends).
   These are standard formulas, not ports of anyone's proprietary code.

   Convention: every series returned is the same length as `bars`, with `null`
   through the warm-up region, so index i always lines up with bars[i].
---------------------------------------------------------------------------- */

/* ------------------------------------------------------------- extractors */

const closes = (b) => b.map((x) => x.close)
const highs = (b) => b.map((x) => x.high)
const lows = (b) => b.map((x) => x.low)
const vols = (b) => b.map((x) => x.volume ?? 0)
const hlc3 = (b) => b.map((x) => (x.high + x.low + x.close) / 3)
const hl2 = (b) => b.map((x) => (x.high + x.low) / 2)

/* ---------------------------------------------------------------- averages */

export function sma(v, n) {
  const out = new Array(v.length).fill(null)
  let sum = 0
  for (let i = 0; i < v.length; i++) {
    if (v[i] == null) continue
    sum += v[i]
    if (i >= n) sum -= v[i - n]
    if (i >= n - 1) out[i] = sum / n
  }
  return out
}

export function ema(v, n) {
  const out = new Array(v.length).fill(null)
  const k = 2 / (n + 1)
  let prev = null
  let seed = 0
  let c = 0
  for (let i = 0; i < v.length; i++) {
    if (v[i] == null) continue
    if (prev == null) {
      seed += v[i]
      if (++c === n) out[i] = prev = seed / n
      continue
    }
    out[i] = prev = v[i] * k + prev * (1 - k)
  }
  return out
}

/** Wilder's smoothing. RSI, ATR and ADX are all defined on this, not EMA. */
export function rma(v, n) {
  const out = new Array(v.length).fill(null)
  let prev = null
  let seed = 0
  let c = 0
  for (let i = 0; i < v.length; i++) {
    if (v[i] == null) continue
    if (prev == null) {
      seed += v[i]
      if (++c === n) out[i] = prev = seed / n
      continue
    }
    out[i] = prev = (prev * (n - 1) + v[i]) / n
  }
  return out
}

export function wma(v, n) {
  const out = new Array(v.length).fill(null)
  const denom = (n * (n + 1)) / 2
  for (let i = n - 1; i < v.length; i++) {
    let acc = 0
    let ok = true
    for (let j = 0; j < n; j++) {
      const x = v[i - n + 1 + j]
      if (x == null) {
        ok = false
        break
      }
      acc += x * (j + 1)
    }
    if (ok) out[i] = acc / denom
  }
  return out
}

export function stdev(v, n) {
  const out = new Array(v.length).fill(null)
  const m = sma(v, n)
  for (let i = n - 1; i < v.length; i++) {
    if (m[i] == null) continue
    let acc = 0
    for (let j = i - n + 1; j <= i; j++) {
      const d = v[j] - m[i]
      acc += d * d
    }
    out[i] = Math.sqrt(acc / n)
  }
  return out
}

const highest = (v, n) => {
  const out = new Array(v.length).fill(null)
  for (let i = n - 1; i < v.length; i++) {
    let m = -Infinity
    for (let j = i - n + 1; j <= i; j++) m = Math.max(m, v[j])
    out[i] = m
  }
  return out
}

const lowest = (v, n) => {
  const out = new Array(v.length).fill(null)
  for (let i = n - 1; i < v.length; i++) {
    let m = Infinity
    for (let j = i - n + 1; j <= i; j++) m = Math.min(m, v[j])
    out[i] = m
  }
  return out
}

/** Shift a series forward (+) or backward (-) in time. */
const shift = (v, by) => {
  const out = new Array(v.length).fill(null)
  for (let i = 0; i < v.length; i++) {
    const j = i - by
    if (j >= 0 && j < v.length) out[i] = v[j]
  }
  return out
}

/* ------------------------------------------------------------ true range */

export function trueRange(bars) {
  const out = new Array(bars.length).fill(null)
  for (let i = 1; i < bars.length; i++) {
    const h = bars[i].high
    const l = bars[i].low
    const pc = bars[i - 1].close
    out[i] = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc))
  }
  return out
}

export const atr = (bars, n = 14) => rma(trueRange(bars), n)

/* ------------------------------------------------------------ oscillators */

export function rsi(v, n = 14) {
  const gains = new Array(v.length).fill(null)
  const losses = new Array(v.length).fill(null)
  for (let i = 1; i < v.length; i++) {
    const d = v[i] - v[i - 1]
    gains[i] = d > 0 ? d : 0
    losses[i] = d < 0 ? -d : 0
  }
  const ag = rma(gains, n)
  const al = rma(losses, n)
  return v.map((_, i) =>
    ag[i] == null || al[i] == null ? null : al[i] === 0 ? 100 : 100 - 100 / (1 + ag[i] / al[i]),
  )
}

export function macd(v, fast = 12, slow = 26, sig = 9) {
  const f = ema(v, fast)
  const s = ema(v, slow)
  const line = v.map((_, i) => (f[i] != null && s[i] != null ? f[i] - s[i] : null))
  const signal = ema(line, sig)
  const hist = line.map((x, i) => (x != null && signal[i] != null ? x - signal[i] : null))
  return { macd: line, signal, hist }
}

export function stochastic(bars, kLen = 14, kSmooth = 3, dSmooth = 3) {
  const hh = highest(highs(bars), kLen)
  const ll = lowest(lows(bars), kLen)
  const raw = bars.map((b, i) =>
    hh[i] == null || ll[i] == null || hh[i] === ll[i] ? null : ((b.close - ll[i]) / (hh[i] - ll[i])) * 100,
  )
  const k = sma(raw, kSmooth)
  const d = sma(k, dSmooth)
  return { k, d }
}

export function stochRsi(v, rsiLen = 14, stochLen = 14, kSmooth = 3, dSmooth = 3) {
  const r = rsi(v, rsiLen)
  const hh = highest(r.map((x) => (x == null ? -Infinity : x)), stochLen)
  const ll = lowest(r.map((x) => (x == null ? Infinity : x)), stochLen)
  const raw = r.map((x, i) =>
    x == null || hh[i] == null || !Number.isFinite(hh[i]) || hh[i] === ll[i]
      ? null
      : ((x - ll[i]) / (hh[i] - ll[i])) * 100,
  )
  const k = sma(raw, kSmooth)
  const d = sma(k, dSmooth)
  return { k, d }
}

export function cci(bars, n = 20) {
  const tp = hlc3(bars)
  const m = sma(tp, n)
  const out = new Array(bars.length).fill(null)
  for (let i = n - 1; i < bars.length; i++) {
    if (m[i] == null) continue
    let dev = 0
    for (let j = i - n + 1; j <= i; j++) dev += Math.abs(tp[j] - m[i])
    dev /= n
    out[i] = dev === 0 ? 0 : (tp[i] - m[i]) / (0.015 * dev)
  }
  return out
}

/** Average Directional Index with its two directional components. */
export function adx(bars, n = 14) {
  const plusDM = new Array(bars.length).fill(null)
  const minusDM = new Array(bars.length).fill(null)
  for (let i = 1; i < bars.length; i++) {
    const up = bars[i].high - bars[i - 1].high
    const down = bars[i - 1].low - bars[i].low
    plusDM[i] = up > down && up > 0 ? up : 0
    minusDM[i] = down > up && down > 0 ? down : 0
  }
  const tr = rma(trueRange(bars), n)
  const pdm = rma(plusDM, n)
  const mdm = rma(minusDM, n)
  const plusDI = bars.map((_, i) => (tr[i] && pdm[i] != null ? (pdm[i] / tr[i]) * 100 : null))
  const minusDI = bars.map((_, i) => (tr[i] && mdm[i] != null ? (mdm[i] / tr[i]) * 100 : null))
  const dx = bars.map((_, i) => {
    if (plusDI[i] == null || minusDI[i] == null) return null
    const sum = plusDI[i] + minusDI[i]
    return sum === 0 ? 0 : (Math.abs(plusDI[i] - minusDI[i]) / sum) * 100
  })
  return { adx: rma(dx, n), plusDI, minusDI }
}

export const roc = (v, n = 9) =>
  v.map((x, i) => (i < n || v[i - n] == null || v[i - n] === 0 ? null : ((x - v[i - n]) / v[i - n]) * 100))

export const momentum = (v, n = 10) => v.map((x, i) => (i < n ? null : x - v[i - n]))

export function williamsR(bars, n = 14) {
  const hh = highest(highs(bars), n)
  const ll = lowest(lows(bars), n)
  return bars.map((b, i) =>
    hh[i] == null || hh[i] === ll[i] ? null : ((hh[i] - b.close) / (hh[i] - ll[i])) * -100,
  )
}

export function mfi(bars, n = 14) {
  const tp = hlc3(bars)
  const pos = new Array(bars.length).fill(null)
  const neg = new Array(bars.length).fill(null)
  for (let i = 1; i < bars.length; i++) {
    const flow = tp[i] * (bars[i].volume ?? 0)
    pos[i] = tp[i] > tp[i - 1] ? flow : 0
    neg[i] = tp[i] < tp[i - 1] ? flow : 0
  }
  const sp = sma(pos, n)
  const sn = sma(neg, n)
  return bars.map((_, i) =>
    sp[i] == null || sn[i] == null ? null : sn[i] === 0 ? 100 : 100 - 100 / (1 + sp[i] / sn[i]),
  )
}

export function obv(bars) {
  const out = new Array(bars.length).fill(null)
  let acc = 0
  out[0] = 0
  for (let i = 1; i < bars.length; i++) {
    const v = bars[i].volume ?? 0
    if (bars[i].close > bars[i - 1].close) acc += v
    else if (bars[i].close < bars[i - 1].close) acc -= v
    out[i] = acc
  }
  return out
}

export function cmf(bars, n = 20) {
  const mfv = bars.map((b) => {
    const range = b.high - b.low
    if (!range) return 0
    return (((b.close - b.low) - (b.high - b.close)) / range) * (b.volume ?? 0)
  })
  const sv = sma(vols(bars), n)
  const sm = sma(mfv, n)
  return bars.map((_, i) => (sm[i] == null || !sv[i] ? null : sm[i] / sv[i]))
}

export function awesome(bars, fast = 5, slow = 34) {
  const m = hl2(bars)
  const f = sma(m, fast)
  const s = sma(m, slow)
  return bars.map((_, i) => (f[i] != null && s[i] != null ? f[i] - s[i] : null))
}

/* --------------------------------------------------------------- overlays */

export function bollinger(v, n = 20, mult = 2) {
  const basis = sma(v, n)
  const sd = stdev(v, n)
  return {
    basis,
    upper: v.map((_, i) => (basis[i] == null ? null : basis[i] + sd[i] * mult)),
    lower: v.map((_, i) => (basis[i] == null ? null : basis[i] - sd[i] * mult)),
  }
}

export function keltner(bars, n = 20, mult = 2, atrLen = 10) {
  const basis = ema(closes(bars), n)
  const a = atr(bars, atrLen)
  return {
    basis,
    upper: bars.map((_, i) => (basis[i] == null || a[i] == null ? null : basis[i] + a[i] * mult)),
    lower: bars.map((_, i) => (basis[i] == null || a[i] == null ? null : basis[i] - a[i] * mult)),
  }
}

export function donchian(bars, n = 20) {
  const upper = highest(highs(bars), n)
  const lower = lowest(lows(bars), n)
  return {
    upper,
    lower,
    basis: bars.map((_, i) => (upper[i] == null ? null : (upper[i] + lower[i]) / 2)),
  }
}

export function ichimoku(bars, conv = 9, base = 26, spanB = 52, disp = 26) {
  const h = highs(bars)
  const l = lows(bars)
  const mid = (n) => {
    const hh = highest(h, n)
    const ll = lowest(l, n)
    return bars.map((_, i) => (hh[i] == null ? null : (hh[i] + ll[i]) / 2))
  }
  const tenkan = mid(conv)
  const kijun = mid(base)
  const senkouA = shift(
    bars.map((_, i) => (tenkan[i] == null || kijun[i] == null ? null : (tenkan[i] + kijun[i]) / 2)),
    disp,
  )
  const senkouB = shift(mid(spanB), disp)
  const chikou = shift(closes(bars), -disp)
  return { tenkan, kijun, senkouA, senkouB, chikou }
}

/** Parabolic SAR. Stateful walk, flips on penetration. */
export function psar(bars, step = 0.02, max = 0.2) {
  const out = new Array(bars.length).fill(null)
  if (bars.length < 2) return out
  let bull = bars[1].close >= bars[0].close
  let af = step
  let ep = bull ? bars[0].high : bars[0].low
  let sar = bull ? bars[0].low : bars[0].high
  out[0] = sar

  for (let i = 1; i < bars.length; i++) {
    sar = sar + af * (ep - sar)
    if (bull) {
      sar = Math.min(sar, bars[i - 1].low, bars[Math.max(0, i - 2)].low)
      if (bars[i].low < sar) {
        bull = false
        sar = ep
        ep = bars[i].low
        af = step
      } else if (bars[i].high > ep) {
        ep = bars[i].high
        af = Math.min(af + step, max)
      }
    } else {
      sar = Math.max(sar, bars[i - 1].high, bars[Math.max(0, i - 2)].high)
      if (bars[i].high > sar) {
        bull = true
        sar = ep
        ep = bars[i].high
        af = step
      } else if (bars[i].low < ep) {
        ep = bars[i].low
        af = Math.min(af + step, max)
      }
    }
    out[i] = sar
  }
  return out
}

export function supertrend(bars, atrLen = 10, mult = 3) {
  const a = atr(bars, atrLen)
  const src = hl2(bars)
  const line = new Array(bars.length).fill(null)
  const dir = new Array(bars.length).fill(null)
  let upper = null
  let lower = null
  let trend = 1

  for (let i = 0; i < bars.length; i++) {
    if (a[i] == null) continue
    const bu = src[i] + mult * a[i]
    const bl = src[i] - mult * a[i]
    const pc = bars[i - 1]?.close
    upper = upper == null || pc == null || pc > upper ? bu : Math.min(bu, upper)
    lower = lower == null || pc == null || pc < lower ? bl : Math.max(bl, lower)
    if (bars[i].close > upper) trend = 1
    else if (bars[i].close < lower) trend = -1
    line[i] = trend === 1 ? lower : upper
    dir[i] = trend
  }
  return { line, dir }
}

/** Rolling VWAP. A true session VWAP needs session boundaries from the feed. */
export function vwap(bars, n = 0) {
  const out = new Array(bars.length).fill(null)
  const tp = hlc3(bars)
  if (n > 0) {
    for (let i = n - 1; i < bars.length; i++) {
      let pv = 0
      let vv = 0
      for (let j = i - n + 1; j <= i; j++) {
        pv += tp[j] * (bars[j].volume ?? 0)
        vv += bars[j].volume ?? 0
      }
      out[i] = vv ? pv / vv : null
    }
    return out
  }
  let pv = 0
  let vv = 0
  for (let i = 0; i < bars.length; i++) {
    pv += tp[i] * (bars[i].volume ?? 0)
    vv += bars[i].volume ?? 0
    out[i] = vv ? pv / vv : null
  }
  return out
}

/* ----------------------------------------------------------------------------
   Registry.

   `kind: 'overlay'` draws on the price pane. `kind: 'pane'` gets its own pane.
   `outputs` describe what to draw and how.
---------------------------------------------------------------------------- */

const C = {
  blue: 0x4dd2ff,
  amber: 0xffb454,
  violet: 0xb98cff,
  pink: 0xff7ac6,
  green: 0x26d07c,
  red: 0xf2405a,
  grey: 0x63727d,
  teal: 0x2fd8c4,
  lime: 0xb8e04a,
}

export const REGISTRY = [
  /* ----------------------------- overlays ----------------------------- */
  {
    id: 'ema',
    label: 'EMA',
    kind: 'overlay',
    params: { a: 9, b: 21 },
    outputs: [
      { key: 'a', type: 'line', color: C.blue, label: 'EMA' },
      { key: 'b', type: 'line', color: C.amber, label: 'EMA' },
    ],
    compute: (bars, p) => ({ a: ema(closes(bars), p.a), b: ema(closes(bars), p.b) }),
  },
  {
    id: 'sma',
    label: 'SMA',
    kind: 'overlay',
    params: { a: 50, b: 200 },
    outputs: [
      { key: 'a', type: 'line', color: C.violet, label: 'SMA' },
      { key: 'b', type: 'line', color: C.pink, label: 'SMA' },
    ],
    compute: (bars, p) => ({ a: sma(closes(bars), p.a), b: sma(closes(bars), p.b) }),
  },
  {
    id: 'wma',
    label: 'WMA',
    kind: 'overlay',
    params: { length: 20 },
    outputs: [{ key: 'wma', type: 'line', color: C.teal, label: 'WMA' }],
    compute: (bars, p) => ({ wma: wma(closes(bars), p.length) }),
  },
  {
    id: 'vwap',
    label: 'VWAP',
    kind: 'overlay',
    params: { length: 0 },
    outputs: [{ key: 'vwap', type: 'line', color: C.lime, label: 'VWAP' }],
    compute: (bars, p) => ({ vwap: vwap(bars, p.length) }),
  },
  {
    id: 'bb',
    label: 'Bollinger',
    kind: 'overlay',
    params: { length: 20, mult: 2 },
    outputs: [
      { key: 'upper', type: 'line', color: C.grey, label: 'BB up' },
      { key: 'basis', type: 'line', color: C.grey, label: 'BB mid' },
      { key: 'lower', type: 'line', color: C.grey, label: 'BB low' },
    ],
    compute: (bars, p) => bollinger(closes(bars), p.length, p.mult),
  },
  {
    id: 'keltner',
    label: 'Keltner',
    kind: 'overlay',
    params: { length: 20, mult: 2 },
    outputs: [
      { key: 'upper', type: 'line', color: C.teal, label: 'KC up' },
      { key: 'basis', type: 'line', color: C.teal, label: 'KC mid' },
      { key: 'lower', type: 'line', color: C.teal, label: 'KC low' },
    ],
    compute: (bars, p) => keltner(bars, p.length, p.mult),
  },
  {
    id: 'donchian',
    label: 'Donchian',
    kind: 'overlay',
    params: { length: 20 },
    outputs: [
      { key: 'upper', type: 'line', color: C.amber, label: 'DC up' },
      { key: 'basis', type: 'line', color: C.grey, label: 'DC mid' },
      { key: 'lower', type: 'line', color: C.amber, label: 'DC low' },
    ],
    compute: (bars, p) => donchian(bars, p.length),
  },
  {
    id: 'ichimoku',
    label: 'Ichimoku',
    kind: 'overlay',
    params: { conv: 9, base: 26, spanB: 52 },
    outputs: [
      { key: 'tenkan', type: 'line', color: C.blue, label: 'Tenkan' },
      { key: 'kijun', type: 'line', color: C.red, label: 'Kijun' },
      { key: 'senkouA', type: 'line', color: C.green, label: 'Span A' },
      { key: 'senkouB', type: 'line', color: C.pink, label: 'Span B' },
      { key: 'chikou', type: 'line', color: C.grey, label: 'Chikou' },
    ],
    compute: (bars, p) => ichimoku(bars, p.conv, p.base, p.spanB),
  },
  {
    id: 'psar',
    label: 'PSAR',
    kind: 'overlay',
    params: { step: 0.02, max: 0.2 },
    outputs: [{ key: 'psar', type: 'dots', color: C.amber, label: 'PSAR' }],
    compute: (bars, p) => ({ psar: psar(bars, p.step, p.max) }),
  },
  {
    id: 'supertrend',
    label: 'SuperTrend',
    kind: 'overlay',
    params: { length: 10, mult: 3 },
    outputs: [{ key: 'line', type: 'line', color: C.green, label: 'ST' }],
    compute: (bars, p) => supertrend(bars, p.length, p.mult),
  },

  /* ------------------------------- panes ------------------------------ */
  {
    id: 'vol',
    label: 'Volume',
    kind: 'pane',
    params: {},
    height: 12,
    outputs: [{ key: 'vol', type: 'hist', byCandle: true, label: 'Vol' }],
    compute: (bars) => ({ vol: vols(bars) }),
  },
  {
    id: 'rsi',
    label: 'RSI',
    kind: 'pane',
    params: { length: 14 },
    height: 14,
    range: [0, 100],
    levels: [30, 50, 70],
    outputs: [{ key: 'rsi', type: 'line', color: C.blue, label: 'RSI' }],
    compute: (bars, p) => ({ rsi: rsi(closes(bars), p.length) }),
  },
  {
    id: 'macd',
    label: 'MACD',
    kind: 'pane',
    params: { fast: 12, slow: 26, signal: 9 },
    height: 14,
    zero: true,
    outputs: [
      { key: 'hist', type: 'hist', label: 'Hist' },
      { key: 'macd', type: 'line', color: C.blue, label: 'MACD' },
      { key: 'signal', type: 'line', color: C.amber, label: 'Signal' },
    ],
    compute: (bars, p) => macd(closes(bars), p.fast, p.slow, p.signal),
  },
  {
    id: 'stoch',
    label: 'Stoch',
    kind: 'pane',
    params: { k: 14, kSmooth: 3, d: 3 },
    height: 13,
    range: [0, 100],
    levels: [20, 50, 80],
    outputs: [
      { key: 'k', type: 'line', color: C.blue, label: '%K' },
      { key: 'd', type: 'line', color: C.amber, label: '%D' },
    ],
    compute: (bars, p) => stochastic(bars, p.k, p.kSmooth, p.d),
  },
  {
    id: 'stochrsi',
    label: 'Stoch RSI',
    kind: 'pane',
    params: { rsiLen: 14, stochLen: 14 },
    height: 13,
    range: [0, 100],
    levels: [20, 50, 80],
    outputs: [
      { key: 'k', type: 'line', color: C.blue, label: '%K' },
      { key: 'd', type: 'line', color: C.amber, label: '%D' },
    ],
    compute: (bars, p) => stochRsi(closes(bars), p.rsiLen, p.stochLen),
  },
  {
    id: 'cci',
    label: 'CCI',
    kind: 'pane',
    params: { length: 20 },
    height: 13,
    zero: true,
    levels: [-100, 100],
    outputs: [{ key: 'cci', type: 'line', color: C.violet, label: 'CCI' }],
    compute: (bars, p) => ({ cci: cci(bars, p.length) }),
  },
  {
    id: 'atr',
    label: 'ATR',
    kind: 'pane',
    params: { length: 14 },
    height: 11,
    outputs: [{ key: 'atr', type: 'line', color: C.amber, label: 'ATR' }],
    compute: (bars, p) => ({ atr: atr(bars, p.length) }),
  },
  {
    id: 'adx',
    label: 'ADX',
    kind: 'pane',
    params: { length: 14 },
    height: 13,
    levels: [20, 25],
    outputs: [
      { key: 'adx', type: 'line', color: C.violet, label: 'ADX' },
      { key: 'plusDI', type: 'line', color: C.green, label: '+DI' },
      { key: 'minusDI', type: 'line', color: C.red, label: '-DI' },
    ],
    compute: (bars, p) => adx(bars, p.length),
  },
  {
    id: 'mfi',
    label: 'MFI',
    kind: 'pane',
    params: { length: 14 },
    height: 13,
    range: [0, 100],
    levels: [20, 50, 80],
    outputs: [{ key: 'mfi', type: 'line', color: C.teal, label: 'MFI' }],
    compute: (bars, p) => ({ mfi: mfi(bars, p.length) }),
  },
  {
    id: 'williams',
    label: 'Williams %R',
    kind: 'pane',
    params: { length: 14 },
    height: 13,
    range: [-100, 0],
    levels: [-80, -50, -20],
    outputs: [{ key: 'r', type: 'line', color: C.pink, label: '%R' }],
    compute: (bars, p) => ({ r: williamsR(bars, p.length) }),
  },
  {
    id: 'roc',
    label: 'ROC',
    kind: 'pane',
    params: { length: 9 },
    height: 12,
    zero: true,
    outputs: [{ key: 'roc', type: 'line', color: C.lime, label: 'ROC' }],
    compute: (bars, p) => ({ roc: roc(closes(bars), p.length) }),
  },
  {
    id: 'momentum',
    label: 'Momentum',
    kind: 'pane',
    params: { length: 10 },
    height: 12,
    zero: true,
    outputs: [{ key: 'mom', type: 'line', color: C.blue, label: 'Mom' }],
    compute: (bars, p) => ({ mom: momentum(closes(bars), p.length) }),
  },
  {
    id: 'obv',
    label: 'OBV',
    kind: 'pane',
    params: {},
    height: 12,
    outputs: [{ key: 'obv', type: 'line', color: C.teal, label: 'OBV' }],
    compute: (bars) => ({ obv: obv(bars) }),
  },
  {
    id: 'cmf',
    label: 'CMF',
    kind: 'pane',
    params: { length: 20 },
    height: 12,
    zero: true,
    outputs: [{ key: 'cmf', type: 'line', color: C.lime, label: 'CMF' }],
    compute: (bars, p) => ({ cmf: cmf(bars, p.length) }),
  },
  {
    id: 'ao',
    label: 'Awesome',
    kind: 'pane',
    params: { fast: 5, slow: 34 },
    height: 12,
    zero: true,
    outputs: [{ key: 'ao', type: 'hist', label: 'AO' }],
    compute: (bars, p) => ({ ao: awesome(bars, p.fast, p.slow) }),
  },
]

export const byId = (id) => REGISTRY.find((r) => r.id === id)

/* ----------------------------------------------------------------------------
   Cache. A live feed touches the last bar many times a second, so recompute
   only when the data or a parameter actually changed.
---------------------------------------------------------------------------- */

export function createIndicatorCache() {
  const cache = new Map() // id -> { stamp, data }

  return function compute(bars, activeIds, params) {
    if (!bars.length) return {}
    const last = bars[bars.length - 1]
    const dataStamp = bars.length + ':' + last.time + ':' + last.close
    const out = {}

    for (const id of activeIds) {
      const def = byId(id)
      if (!def) continue
      const p = { ...def.params, ...(params?.[id] ?? {}) }
      const stamp = dataStamp + ':' + JSON.stringify(p)
      const hit = cache.get(id)
      if (hit && hit.stamp === stamp) {
        out[id] = hit.data
        continue
      }
      const data = def.compute(bars, p)
      cache.set(id, { stamp, data })
      out[id] = data
    }

    for (const k of [...cache.keys()]) if (!activeIds.includes(k)) cache.delete(k)
    return out
  }
}
