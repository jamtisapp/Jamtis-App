// The terminal's "trenches" read: every live market with what a trader scans
// before a one-press buy, in one request. Read-only; it moves no money and
// signs nothing. Every figure is a read of this book's own SQLite.
//
// Two figures need care, and both say how they were measured:
//   - holders and top-10 share are counted per KEY. Every buy here gets a fresh
//     note key, so one person can be several "holders" and the top-10 share is
//     a floor on concentration, not an exact figure.
//   - the graduation time is not stored by the book. A curve market graduates
//     on the buy that crosses its target, which is its last curve fill, so that
//     fill's time is reported ('last-curve-fill'). A pool launch is in its pool
//     from birth ('created').
//
// Who created a coin cannot be tied to the notes it holds (creator keys and
// note keys are unrelated by design), so there is no "dev holds X%" figure on
// this side, and the response says so instead of guessing.

import { creatorBpsFor, platformBpsFor } from './curve.js'

export const TRENCH_WINDOW_MS = 86_400_000

/** Only the three socials the terminal shows, and only https links (already canonical in the book). */
function pickLinks(links) {
  const out = {}
  for (const k of ['x', 'telegram', 'website']) {
    const v = links?.[k]
    if (typeof v === 'string' && /^https:\/\//.test(v)) out[k] = v
  }
  return out
}

/**
 * The crashed state. A coin is "crashed" when its price now is at least 50%
 * below its highest price in the last 15 minutes, and "severe" at 90%.
 *
 * Why these numbers: a 15-minute window is about seven Monero blocks, long
 * enough that one big sell cannot hide behind a later small buy, short enough
 * that "it fell an hour ago and recovered" is not flagged. On a bonding curve
 * the price only falls when units are sold back, so a 50% fall inside that
 * window means sellers took out most of what buyers put in: far beyond the
 * normal swing of a young coin (the demo and test books move 5–30% per trade).
 * 90% is what a rug or a creator dump looks like. The state only adds a
 * review step before buying; it never blocks a sale.
 */
export const CRASH = Object.freeze({ WINDOW_MS: 15 * 60_000, DROP_BPS: 5_000, SEVERE_BPS: 9_000 })

/** points: [{ price, at }] (price BigInt-able) from the window plus the last one before it; spot: price now. */
export function crashFrom(points, spot, now = Date.now()) {
  const s = BigInt(spot ?? 0)
  let peak = null
  for (const p of points ?? []) {
    const v = BigInt(p.price)
    if (peak === null || v > peak.price) peak = { price: v, at: Number(p.at) }
  }
  if (!peak || peak.price <= 0n || s >= peak.price) return null
  const dropBps = Number(((peak.price - s) * 10_000n) / peak.price)
  if (dropBps < CRASH.DROP_BPS) return null
  return { dropBps, peakAt: peak.at, minutes: Math.max(1, Math.round((now - peak.at) / 60_000)), level: dropBps >= CRASH.SEVERE_BPS ? 'severe' : 'crashed' }
}

/** "Fell 98% in 3 min". */
export function crashLabel(c) {
  return c ? `Fell ${Math.floor(c.dropBps / 100)}% in ${c.minutes} min` : ''
}

export const EARLY = Object.freeze({ HOUR_MS: 3_600_000, BLOCK_MS: 120_000 })

export function trenchesView(book, { now = Date.now(), windowMs = TRENCH_WINDOW_MS } = {}) {
  const db = book.db
  const from = now - windowMs
  const markets = book.markets()

  // Crash window: fills in the last 15 minutes plus the last fill before it.
  const crashFrom_ = now - CRASH.WINDOW_MS
  const windowFills = db.prepare('SELECT price_per_unit AS price, created_at AS at FROM fills WHERE asset_id = ? AND created_at >= ?')
  const beforeWindow = db.prepare('SELECT price_per_unit AS price, created_at AS at FROM fills WHERE asset_id = ? AND created_at < ? ORDER BY created_at DESC, id DESC LIMIT 1')

  // At launch → now: notes bought in the first hour / first two minutes after
  // a coin's first fill, as a share of its supply then and still held now.
  const firstFill = new Map(db.prepare('SELECT asset_id, MIN(created_at) AS at FROM fills GROUP BY asset_id').all().map((r) => [r.asset_id, Number(r.at)]))
  const early = new Map()
  for (const n of db.prepare('SELECT asset_id, units, spent, created_at FROM notes').all()) {
    const f = firstFill.get(n.asset_id)
    if (f === undefined) continue
    const e = early.get(n.asset_id) ?? { hourBought: 0n, hourLeft: 0n, blockBought: 0n, blockLeft: 0n }
    const age = Number(n.created_at) - f
    const u = BigInt(n.units)
    if (age <= EARLY.HOUR_MS) { e.hourBought += u; if (!n.spent) e.hourLeft += u }
    if (age <= EARLY.BLOCK_MS) { e.blockBought += u; if (!n.spent) e.blockLeft += u }
    early.set(n.asset_id, e)
  }

  // Creator history (only for creators who published a key) and reused art/links.
  const byCreator = new Map()
  const logoUse = new Map()
  const linkUse = new Map()
  for (const m of markets) {
    const pk = m.identity?.creator?.pubkey
    if (pk) byCreator.set(pk, [...(byCreator.get(pk) ?? []), m])
    const logo = m.identity?.logo?.sha256
    if (logo) logoUse.set(logo, (logoUse.get(logo) ?? 0) + 1)
    for (const v of Object.values(pickLinks(m.links ?? m.identity?.links))) linkUse.set(v, (linkUse.get(v) ?? 0) + 1)
  }

  const holderRows = db
    .prepare('SELECT asset_id, owner_pk, units FROM notes WHERE spent = 0')
    .all()
  const held = new Map()
  for (const r of holderRows) {
    let m = held.get(r.asset_id)
    if (!m) held.set(r.asset_id, (m = new Map()))
    m.set(r.owner_pk, (m.get(r.owner_pk) ?? 0n) + BigInt(r.units))
  }

  const flow = new Map()
  for (const r of db
    .prepare('SELECT asset_id, kind, COUNT(*) AS n FROM fills WHERE created_at >= ? GROUP BY asset_id, kind')
    .all(from)) {
    const f = flow.get(r.asset_id) ?? { buys: 0, sells: 0 }
    if (r.kind === 'buy') f.buys = Number(r.n)
    else if (r.kind === 'sell') f.sells = Number(r.n)
    flow.set(r.asset_id, f)
  }
  const volumeRows = db.prepare('SELECT asset_id, atomic FROM fills WHERE created_at >= ?').all(from)
  const volume = new Map()
  for (const r of volumeRows) volume.set(r.asset_id, (volume.get(r.asset_id) ?? 0n) + BigInt(r.atomic))

  // 24h change: the last price now against the last price before the window
  // (or, for a coin born inside it, its first fill). No fill in the window: null.
  const priorPrice = db.prepare('SELECT price_per_unit FROM fills WHERE asset_id = ? AND created_at < ? ORDER BY created_at DESC, id DESC LIMIT 1')
  const firstInWindow = db.prepare('SELECT price_per_unit FROM fills WHERE asset_id = ? AND created_at >= ? ORDER BY created_at ASC, id ASC LIMIT 1')
  const lastPrice = db.prepare('SELECT price_per_unit, created_at FROM fills WHERE asset_id = ? ORDER BY id DESC LIMIT 1')
  const change = (assetId) => {
    const first = firstInWindow.get(assetId, from)
    if (!first) return null
    const ref = BigInt((priorPrice.get(assetId, from) ?? first).price_per_unit)
    const now = BigInt(lastPrice.get(assetId).price_per_unit)
    return ref > 0n ? Number(((now - ref) * 10_000n) / ref) : null
  }

  const lastCurveFill = db.prepare(
    "SELECT created_at FROM fills WHERE asset_id = ? AND venue = 'curve' AND kind = 'buy' ORDER BY id DESC LIMIT 1",
  )
  const lastFill = db.prepare('SELECT created_at FROM fills WHERE asset_id = ? ORDER BY id DESC LIMIT 1')

  const rows = markets.map((m) => {
    const owners = held.get(m.assetId) ?? new Map()
    const amounts = [...owners.values()].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
    const total = amounts.reduce((s, v) => s + v, 0n)
    const top10 = amounts.slice(0, 10).reduce((s, v) => s + v, 0n)
    const f = flow.get(m.assetId) ?? { buys: 0, sells: 0 }

    let graduatedAt = null
    let graduatedAtSource = null
    if (m.graduated) {
      if (m.venueMode === 'pool') {
        graduatedAt = m.createdAt
        graduatedAtSource = 'created'
      } else {
        const crossing = lastCurveFill.get(m.assetId)
        graduatedAt = crossing ? Number(crossing.created_at) : null
        graduatedAtSource = crossing ? 'last-curve-fill' : null
      }
    }
    const logo = typeof m.identity?.logo?.url === 'string' && m.identity.logo.url.startsWith('/media/') ? m.identity.logo.url : null

    return {
      assetId: m.assetId,
      symbol: m.symbol,
      name: m.name,
      logo,
      createdAt: m.createdAt,
      status: m.status,
      frozen: Boolean(m.frozen),
      venueMode: m.venueMode,
      settlementMode: m.settlementMode,
      fillMode: m.fillMode,
      outcome: m.outcome,
      graduated: Boolean(m.graduated),
      graduatedAt,
      graduatedAtSource,
      progressBps: m.graduated ? 10_000 : Number(m.graduationProgressBps ?? 0n),
      reserveAtomic: m.reserveAtomic,
      escrowAtomic: m.escrowAtomic,
      spotAtomic: m.spotAtomic,
      marketCapAtomic: m.marketCapAtomic,
      changeBps: change(m.assetId),
      // What a seller could actually reach: the XMR in the curve, or in the pool once graduated.
      liquidityAtomic: m.settlementMode === 'escrow' && !m.outcome ? m.escrowAtomic : m.reserveAtomic,
      liquidityVenue: m.graduated ? 'pool' : 'curve',
      tagline: m.identity?.tagline ?? '',
      description: m.identity?.description ?? '',
      links: pickLinks(m.links ?? m.identity?.links),
      creatorLabel: m.identity?.creator?.label ?? '',
      creatorPk: m.identity?.creator?.pubkey ?? '',
      creatorHistory: (() => {
        const pk = m.identity?.creator?.pubkey
        if (!pk) return null
        const coins = byCreator.get(pk) ?? []
        return { coins: coins.length, graduated: coins.filter((c) => c.graduated).length, lastAt: Math.max(...coins.map((c) => Number(c.createdAt))) }
      })(),
      crash: (() => {
        const pts = windowFills.all(m.assetId, crashFrom_)
        if (!pts.length) return null
        const before = beforeWindow.get(m.assetId, crashFrom_)
        return crashFrom(before ? [before, ...pts] : pts, m.spotAtomic, now)
      })(),
      launch: (() => {
        const e = early.get(m.assetId)
        const supply = BigInt(m.supply ?? 0)
        if (!e || supply <= 0n) return null
        const bps = (v) => Number((v * 10_000n) / supply)
        return { hourBoughtBps: bps(e.hourBought), hourLeftBps: bps(e.hourLeft), blockBoughtBps: bps(e.blockBought), blockLeftBps: bps(e.blockLeft), firstFillAt: firstFill.get(m.assetId) }
      })(),
      reuse: (() => {
        const logo = m.identity?.logo?.sha256
        const links = Object.entries(pickLinks(m.links ?? m.identity?.links)).filter(([, v]) => (linkUse.get(v) ?? 0) > 1).map(([k, v]) => ({ kind: k, others: linkUse.get(v) - 1 }))
        const image = logo && (logoUse.get(logo) ?? 0) > 1 ? logoUse.get(logo) - 1 : 0
        return image || links.length ? { image, links } : null
      })(),
      holderKeys: owners.size,
      top10Bps: total > 0n ? Number((top10 * 10_000n) / total) : null,
      buys: f.buys,
      sells: f.sells,
      volumeAtomic: volume.get(m.assetId) ?? 0n,
      creatorBps: Number(creatorBpsFor(m)),
      platformBps: Number(platformBpsFor(m)),
      feeSentence: m.feeSentence ?? '',
      symbolClashCount: (m.symbolClashes ?? []).length,
      lastTradeAt: lastFill.get(m.assetId)?.created_at ?? null,
    }
  })

  return {
    generatedAt: now,
    windowMs,
    counting: {
      holders: 'per note key; one person can hold several keys',
      top10: 'share of units held in notes by the 10 largest keys',
      dev: 'not shown: creator keys are not linked to note keys on this book',
      creatorHistory: 'coins launched under the same published creator key; null when the creator published none',
      launch: 'units bought in the first hour / first 2 minutes after the first fill, and the part of those notes still unspent, as a share of supply. A partly sold note counts as sold.',
      crash: `price now vs the highest price in the last ${CRASH.WINDOW_MS / 60_000} min; flagged at ${CRASH.DROP_BPS / 100}% down`,
    },
    markets: rows,
  }
}
