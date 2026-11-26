// Pure logic behind the terminal's trenches (web/js/trenches.js): which column
// a coin sits in, quick-buy amounts, the confirm rule, keyboard shortcuts and
// the moon-phase gauge. No DOM, no fetch, so node --test covers all of it
// (test/trenches.test.js).

export const ATOMIC = 1_000_000_000_000n
export const DAY_MS = 86_400_000
/** Curve progress at which a coin moves to "Close to the pool". */
export const CLOSE_BPS = 5_000
/** Default quick amounts in XMR, small on purpose: this is a one-press buy. */
export const DEFAULT_PRESETS = Object.freeze(['0.01', '0.05', '0.1', '0.25'])
/** Quick buys above this ask for a review first (also editable per browser). */
export const DEFAULT_CONFIRM_ABOVE = '0.1'
/** A quick buy can never be more than this; bigger buys belong on the trade view. */
export const MAX_QUICK_ATOMIC = 5n * ATOMIC

/** "0.05" -> 50_000_000_000n. Throws a plain-words error for anything else. */
export function parseXmr(input) {
  const raw = String(input ?? '').trim()
  const m = /^(\d{1,6})?(?:\.(\d{1,12}))?$/.exec(raw)
  if (!raw || !m || (m[1] === undefined && m[2] === undefined)) throw new Error('Type an amount in XMR, like 0.05.')
  const atomic = BigInt(m[1] ?? '0') * ATOMIC + BigInt((m[2] ?? '').padEnd(12, '0'))
  if (atomic <= 0n) throw new Error('The amount must be more than 0.')
  return atomic
}

/** atomic -> "0.05" (no trailing zeros, never exponent notation). */
export function formatXmr(atomic, digits = 6) {
  const v = BigInt(atomic ?? 0)
  const whole = v / ATOMIC
  const frac = (v % ATOMIC).toString().padStart(12, '0').slice(0, digits).replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : `${whole}`
}

/* ---------------------------------------------------------------- number style
 * One style everywhere on the terminal: the unit is always printed, digits
 * shrink as numbers grow (1,234 · 123 · 12.3 · 1.23 · 0.123), thousands and
 * millions become K and M, and a tiny price keeps its first three significant
 * digits with the run of zeros written as a subscript: 0.0₆126 is
 * 0.000000126. Nothing is cut with "…". Missing is "—", never 0. */

const SUB = '₀₁₂₃₄₅₆₇₈₉'
const trim = (s) => (s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s)

/** A plain decimal number (float) in the terminal's style, no unit. */
export function fmtNum(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—'
  const n = Number(v)
  const a = Math.abs(n)
  const sign = n < 0 ? '−' : ''
  if (a === 0) return '0'
  if (a >= 1e9) return `${sign}${trim((a / 1e9).toFixed(2))}B`
  if (a >= 1e6) return `${sign}${trim((a / 1e6).toFixed(2))}M`
  if (a >= 1e4) return `${sign}${trim((a / 1e3).toFixed(1))}K`
  if (a >= 1000) return `${sign}${Math.round(a).toLocaleString('en-US')}`
  if (a >= 100) return `${sign}${a.toFixed(0)}`
  if (a >= 10) return `${sign}${trim(a.toFixed(1))}`
  if (a >= 1) return `${sign}${trim(a.toFixed(2))}`
  if (a >= 0.001) return `${sign}${trim(a.toPrecision(3))}`
  let zeros = Math.ceil(-Math.log10(a)) - 1 // 0.000000126 -> 6 zeros after the point
  let r = Math.round(a * 10 ** (zeros + 3))
  if (r >= 1000) { zeros -= 1; r = Math.round(r / 10) }
  const digits = String(r).replace(/0+$/, '') || '1'
  return `${sign}0.0${[...String(zeros)].map((d) => SUB[d]).join('')}${digits}`
}

/** Atomic XMR (BigInt or string) to "12.3 XMR". Exact up to the float display. */
export function fmtXmr(atomic, unit = 'XMR') {
  if (atomic === null || atomic === undefined || atomic === '') return '—'
  const v = BigInt(atomic)
  const whole = Number(v / ATOMIC)
  const frac = Number(v % ATOMIC) / 1e12
  return `${fmtNum(whole + frac)} ${unit}`
}

/** A change in basis points: "+12.3%", "−4%", "0%", or "—" when nothing traded. */
export function fmtChange(bps) {
  if (bps === null || bps === undefined || !Number.isFinite(Number(bps))) return '—'
  const p = Number(bps) / 100
  if (p === 0) return '0%'
  const a = Math.abs(p)
  const s = a >= 100 ? a.toFixed(0) : a >= 10 ? trim(a.toFixed(1)) : trim(a.toFixed(2))
  return `${p > 0 ? '+' : '−'}${s}%`
}

/** "30 Oct 2026, 14:05 UTC": dates in the drawer are absolute, the card shows the age. */
export function fmtDate(ms) {
  if (!ms) return '—'
  const d = new Date(Number(ms))
  const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]
  return `${d.getUTCDate()} ${mon} ${d.getUTCFullYear()}, ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} UTC`
}

/** Presets read back from storage: exactly 4 valid amounts within the cap, else the defaults. */
export function sanitizePresets(list) {
  if (!Array.isArray(list) || list.length !== 4) return [...DEFAULT_PRESETS]
  try {
    const out = list.map((v) => {
      const a = parseXmr(v)
      if (a > MAX_QUICK_ATOMIC) throw new Error('over cap')
      return formatXmr(a, 12)
    })
    return out
  } catch {
    return [...DEFAULT_PRESETS]
  }
}

/**
 * What a quick buy may do before anything is signed:
 *   { ok: false, reason }                  refused, with the fix in plain words
 *   { ok: true, confirm: true|false }      allowed, with or without a review
 * Balance and policy come from the book; nothing here guesses them.
 */
export function quickBuyCheck({ amountAtomic, balanceAtomic = null, minBuyAtomic = 0n, confirmAboveAtomic = parseXmr(DEFAULT_CONFIRM_ABOVE), market = null, balancesOn = true, privacy = false }) {
  const amount = BigInt(amountAtomic)
  if (amount <= 0n) return { ok: false, reason: 'Pick an amount above 0.' }
  if (amount > MAX_QUICK_ATOMIC) return { ok: false, reason: `Quick buys stop at ${formatXmr(MAX_QUICK_ATOMIC)} XMR. Use the trade view for a bigger buy.` }
  if (market) {
    if (market.frozen) return { ok: false, reason: 'This coin is paused by the book, so it cannot be bought right now.' }
    if (market.fillMode === 'sealed') return { ok: false, reason: 'This launch takes sealed bids, which are paid per order. Open it to bid.' }
    if (market.settlementMode === 'escrow' && !market.outcome) return { ok: false, reason: 'This launch refunds everyone if it misses its goal, so it is paid per order. Open it to buy.' }
  }
  if (privacy) return { ok: false, reason: 'Max privacy mode is on: every buy gets its own one-time address. Open the coin to pay per order.' }
  if (!balancesOn) return { ok: false, reason: 'This book has no in-app balance, so buys are paid per order. Open the coin to buy.' }
  if (minBuyAtomic && amount < BigInt(minBuyAtomic)) return { ok: false, reason: `The smallest buy is ${formatXmr(minBuyAtomic)} XMR.` }
  if (balanceAtomic === null || balanceAtomic === undefined) return { ok: false, reason: 'Add XMR to your balance first. It takes one Monero payment.' }
  if (BigInt(balanceAtomic) < amount) return { ok: false, reason: `Your balance has ${formatXmr(balanceAtomic)} XMR. Add XMR or pick a smaller amount.` }
  // A crashed coin always gets the review, whatever the amount.
  if (market?.crash) return { ok: true, confirm: true, crash: true }
  return { ok: true, confirm: amount > BigInt(confirmAboveAtomic) }
}

/** Why a quick buy cannot go now and the fund-to-buy sheet should open instead. */
export const needsFunding = (check) => !check.ok && /Add XMR|balance has/.test(check.reason)

/* ---------------------------------------------------------------- fund to buy: the pending order
 * The buy someone pressed before they had XMR here waits as a pending order:
 * coin, amount and the quote they saw. It is only ever executed from a tap on
 * "Confirm", after a fresh quote. Nothing in this file or the page sends it on
 * a timer. */
export const PENDING_TTL_MS = 24 * 3_600_000

export function makePending({ assetId, symbol, amountAtomic, quote, now = Date.now() }) {
  const amount = BigInt(amountAtomic)
  if (amount <= 0n || amount > MAX_QUICK_ATOMIC) throw new Error('A pending buy must be above 0 and at most 5 XMR.')
  if (!/^[0-9a-f]{16,128}$/i.test(String(assetId))) throw new Error('Unknown coin.')
  return { assetId: String(assetId), symbol: String(symbol ?? '').slice(0, 16), amountAtomic: amount.toString(), quotedUnits: quote ? String(quote.unitsOut) : null, quotedSpent: quote ? String(quote.spentAtomic) : null, createdAt: now }
}

/** Read back from storage: anything malformed or expired is dropped. */
export function readPending(raw, now = Date.now()) {
  try {
    const p = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!p || now - Number(p.createdAt) > PENDING_TTL_MS || Number(p.createdAt) > now + 60_000) return null
    return makePending({ ...p, quote: p.quotedUnits ? { unitsOut: p.quotedUnits, spentAtomic: p.quotedSpent } : null, now: Number(p.createdAt) })
  } catch {
    return null
  }
}

/**
 * Where the funding stands, from the book's balance view:
 *   key        no browser key / account yet
 *   deposit    nothing seen at the deposit address
 *   confirming a payment is seen, n of `need` confirmations
 *   ready      the balance covers the buy (it still needs a tap)
 */
export function fundingStage({ hasKey, view, amountAtomic }) {
  if (!hasKey || !view) return { stage: 'key' }
  const amount = BigInt(amountAtomic)
  const balance = BigInt(view.balanceAtomic ?? 0)
  const need = Number(view.confirmations?.credit ?? 0) || 1
  if (balance >= amount) return { stage: 'ready', balanceAtomic: balance }
  const seen = (view.pending ?? []).filter((p) => BigInt(p.amountAtomic ?? 0) > 0n)
  if (seen.length) {
    const confs = Math.min(...seen.map((p) => Number(p.confirmations ?? 0)))
    const incoming = seen.reduce((s, p) => s + BigInt(p.amountAtomic), 0n)
    return { stage: 'confirming', confs: Math.min(confs, need), need, incomingAtomic: incoming, shortAtomic: balance + incoming >= amount ? 0n : amount - balance - incoming }
  }
  return { stage: 'deposit', shortAtomic: amount - balance }
}

/**
 * The fresh quote against the one the pending order was made with. Units per
 * XMR falling more than `toleranceBps` means the price rose: show it before
 * the confirm tap. The signed price protection still applies on top.
 */
export function requote(pending, fresh, toleranceBps = 100) {
  const before = pending?.quotedUnits ? BigInt(pending.quotedUnits) : null
  const after = BigInt(fresh.unitsOut)
  if (after <= 0n) return { ok: false, reason: 'At this price the amount buys no units.' }
  if (!before || before <= 0n) return { ok: true, movedBps: null, review: true }
  const movedBps = Number(((before - after) * 10_000n) / before) // + = fewer units = dearer
  return { ok: true, movedBps, review: movedBps > toleranceBps }
}

/* ---------------------------------------------------------------- per-column amount */
export function columnAmount(prefs, col) {
  const i = prefs?.colSel?.[col]
  return prefs.presets[Number.isInteger(i) && i >= 0 && i < 4 ? i : prefs.sel ?? 0]
}

/* ---------------------------------------------------------------- filters
 * One saved filter set. Every field is optional; numbers are clamped and
 * unknown keys dropped, so a shared link cannot inject anything. */
export const FILTER_FIELDS = Object.freeze({ minLiqXmr: [0, 1e6], maxTop10: [0, 100], maxCreatorPct: [0, 100], maxAgeMin: [0, 525_600], minHolders: [0, 1e9] })
export function cleanFilter(f) {
  const out = {}
  for (const [k, [lo, hi]] of Object.entries(FILTER_FIELDS)) {
    const v = Number(f?.[k])
    if (f?.[k] !== undefined && f?.[k] !== '' && f?.[k] !== null && Number.isFinite(v)) out[k] = Math.min(hi, Math.max(lo, v))
  }
  for (const k of ['hasSocials', 'hideLookalikes', 'hideCrashed', 'hideReused']) if (f?.[k] === true) out[k] = true
  if (typeof f?.name === 'string') out.name = f.name.replace(/[^\w .-]/g, '').slice(0, 24)
  return out
}
export function passesFilter(m, f, now = Date.now()) {
  if (!f) return true
  if (f.minLiqXmr !== undefined && Number(BigInt(m.liquidityAtomic ?? 0) / 1_000_000n) / 1e6 < f.minLiqXmr) return false
  if (f.maxTop10 !== undefined && m.top10Bps != null && m.top10Bps / 100 > f.maxTop10) return false
  if (f.maxCreatorPct !== undefined && Number(m.creatorBps ?? 0) / 100 > f.maxCreatorPct) return false
  if (f.maxAgeMin !== undefined && (now - Number(m.createdAt)) / 60_000 > f.maxAgeMin) return false
  if (f.minHolders !== undefined && Number(m.holderKeys ?? 0) < f.minHolders) return false
  if (f.hasSocials && !Object.keys(m.links ?? {}).length) return false
  if (f.hideLookalikes && Number(m.symbolClashCount ?? 0) > 0) return false
  if (f.hideCrashed && m.crash) return false
  if (f.hideReused && m.reuse) return false
  return true
}
export const encodeFilter = (f) => btoa(JSON.stringify(cleanFilter(f))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
export function decodeFilter(s) {
  try {
    return cleanFilter(JSON.parse(atob(String(s).replace(/-/g, '+').replace(/_/g, '/'))))
  } catch {
    return null
  }
}

/* ---------------------------------------------------------------- watchlist + alerts (this browser only) */
export const sanitizeIds = (list, max = 50) => (Array.isArray(list) ? [...new Set(list.filter((x) => typeof x === 'string' && /^[0-9A-Za-z]{16,128}$/.test(x)))].slice(0, max) : [])

/**
 * Alerts fire on a crossing only (it was not true at the last refresh and is
 * now), so a coin sitting at 85% does not ping every five seconds.
 * rules: [{ id, kind: 'close' | 'graduated' | 'above' | 'below', level? }] (level in XMR per unit)
 */
export function fireAlerts(rules, prev, next) {
  const out = []
  const price = (m) => Number(BigInt(m.spotAtomic ?? 0)) / 1e12
  for (const r of rules ?? []) {
    const a = prev?.get(r.id)
    const b = next?.get(r.id)
    if (!a || !b) continue
    const sym = `$${b.symbol}`
    if (r.kind === 'close' && Number(a.progressBps) < 8_000 && Number(b.progressBps) >= 8_000 && !b.graduated) out.push({ id: r.id, kind: r.kind, text: `${sym} is 80% of the way to its pool.` })
    if (r.kind === 'graduated' && !a.graduated && b.graduated) out.push({ id: r.id, kind: r.kind, text: `${sym} reached its pool.` })
    if (r.kind === 'above' && price(a) < r.level && price(b) >= r.level) out.push({ id: r.id, kind: r.kind, text: `${sym} is above ${fmtNum(r.level)} XMR.` })
    if (r.kind === 'below' && price(a) > r.level && price(b) <= r.level) out.push({ id: r.id, kind: r.kind, text: `${sym} is below ${fmtNum(r.level)} XMR.` })
    if (r.kind === 'crash' && !a.crash && b.crash) out.push({ id: r.id, kind: r.kind, text: `${sym}: fell ${Math.floor(b.crash.dropBps / 100)}% in ${b.crash.minutes} min.` })
  }
  return out
}

/** "Fell 98% in 3 min" from the server's crash object. */
export const crashText = (c) => (c ? `Fell ${Math.floor(Number(c.dropBps) / 100)}% in ${c.minutes} min` : '')

/** "Early 41% → 9% left" from shares of supply in bps. */
export const launchChip = (label, boughtBps, leftBps) => `${label} ${fmtNum(boughtBps / 100)}% → ${fmtNum(leftBps / 100)}% left`

/** Live markets into the three columns. Older graduates drop out; search still finds them. */
export function columns(markets, now = Date.now()) {
  const out = { fresh: [], close: [], graduated: [] }
  for (const m of markets ?? []) {
    if (m.graduated) {
      if (m.graduatedAt !== null && m.graduatedAt !== undefined && now - Number(m.graduatedAt) <= DAY_MS) out.graduated.push(m)
      continue
    }
    if (m.outcome === 'failed' || m.outcome === 'refunded') continue
    if (Number(m.progressBps) >= CLOSE_BPS) out.close.push(m)
    else out.fresh.push(m)
  }
  out.fresh.sort((a, b) => Number(b.createdAt) - Number(a.createdAt))
  out.close.sort((a, b) => Number(b.progressBps) - Number(a.progressBps))
  out.graduated.sort((a, b) => Number(b.graduatedAt) - Number(a.graduatedAt))
  return out
}

/** Symbol, name or asset id; case-insensitive; empty query keeps everything. */
export function matches(market, query) {
  const q = String(query ?? '').trim().toLowerCase().replace(/^\$/, '')
  if (!q) return true
  return [market.symbol, market.name, market.assetId].some((v) => String(v ?? '').toLowerCase().includes(q))
}

/** "12s", "4m", "3h", "2d". */
export function age(ms, now = Date.now()) {
  const s = Math.max(0, Math.floor((now - Number(ms)) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

/**
 * Keyboard: one key, one action, never while typing and never with a modifier
 * (so browser and screen-reader shortcuts keep working).
 */
export function keyAction(e) {
  if (!e || e.ctrlKey || e.metaKey || e.altKey) return null
  const tag = String(e.targetTag ?? '').toUpperCase()
  const typing = e.editable || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
  if (e.key === 'Escape') return { type: 'escape' }
  if (typing) return null
  switch (e.key) {
    case '/': return { type: 'search' }
    case '?': return { type: 'help' }
    case 'b': return { type: 'buy' }
    case 'o': return { type: 'open' }
    case 'p': return { type: 'privacy' }
    case 'j': case 'ArrowDown': return { type: 'move', dy: 1 }
    case 'k': case 'ArrowUp': return { type: 'move', dy: -1 }
    case 'h': case 'ArrowLeft': return { type: 'column', dx: -1 }
    case 'l': case 'ArrowRight': return { type: 'column', dx: 1 }
    case '1': case '2': case '3': case '4': return { type: 'preset', index: Number(e.key) - 1 }
    default: return null
  }
}

/**
 * The moon gauge: curve progress as a waxing moon, full at graduation. Returns
 * the SVG path of the lit part of a moon of radius r centred on (0,0).
 */
export function moonPath(progress, r = 10) {
  const p = Math.min(1, Math.max(0, Number(progress) || 0))
  if (p <= 0.001) return ''
  if (p >= 0.999) return `M0,${-r}A${r},${r} 0 1 1 0,${r}A${r},${r} 0 1 1 0,${-r}Z`
  const rx = Math.abs(1 - 2 * p) * r
  const sweep = p < 0.5 ? 0 : 1
  return `M0,${-r}A${r},${r} 0 0 1 0,${r}A${rx.toFixed(3)},${r} 0 0 ${sweep} 0,${-r}Z`
}
