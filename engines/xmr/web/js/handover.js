// Words for a creator-role handover, from GET /api/creator/transfers.
// No DOM and no imports, so the server tests can check the wording.

const short = (pk) => (pk ? `${pk.slice(0, 8)}…${pk.slice(-4)}` : '')

/** "1d 23h 59m", "4m 10s": a countdown that never shows a negative. */
export function countdown(ms) {
  let s = Math.max(0, Math.floor(Number(ms) / 1000))
  const d = Math.floor(s / 86_400)
  s -= d * 86_400
  const h = Math.floor(s / 3_600)
  s -= h * 3_600
  const m = Math.floor(s / 60)
  s -= m * 60
  if (d > 0) return `${d}d ${h}h ${m}m`
  if (h > 0) return `${h}h ${m}m`
  return `${m}m ${s}s`
}

/** The banner line for a pending handover, or null when there is none. */
export function handoverBanner(view, nowMs = Date.now()) {
  const p = view?.pending
  if (!p) return null
  const left = Number(p.effectiveAt) - Number(nowMs)
  return {
    from: p.fromPk,
    to: p.toPk,
    effectiveAt: Number(p.effectiveAt),
    text:
      `Creator role handover pending: ${short(p.fromPk)} → ${short(p.toPk)}. ` +
      (left > 0
        ? `Takes effect in ${countdown(left)} unless the current creator cancels it. `
        : 'Taking effect now. ') +
      'Fees and their split do not change; earnings credited before then stay with the current creator.',
  }
}

const STATUS = {
  open: 'offered, waiting for the new key to accept',
  pending: 'accepted, waiting out the public delay',
  effective: 'completed',
  cancelled: 'cancelled by the creator',
  expired: 'offer expired unaccepted',
}

/** One line per handover, newest first, for the history list. */
export function historyLines(view) {
  return [...(view?.transfers ?? [])].reverse().map((t) => ({
    offerId: t.offerId,
    status: t.status,
    text: `${short(t.fromPk)} → ${short(t.toPk)}: ${STATUS[t.status] ?? t.status}` +
      (t.effectiveAt && t.status !== 'cancelled' ? ` (effective ${new Date(Number(t.effectiveAt)).toISOString()})` : ''),
  }))
}
