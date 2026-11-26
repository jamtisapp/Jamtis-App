// Words for a project's links, from GET /api/token/links or /api/token.
// No DOM and no imports, so the server tests can check the wording.

export const LABELS = { website: 'Website', x: 'X', telegram: 'Telegram', github: 'GitHub' }
export const ORDER = ['website', 'x', 'telegram', 'github']

/** The host a link really goes to, shown in bold next to it. */
export function hostOf(url) {
  const m = /^https?:\/\/([^/?#]+)/i.exec(String(url ?? ''))
  return m ? m[1].toLowerCase() : ''
}

/** "just now", "5 minutes ago", "3 hours ago", "2 days ago". */
export function ago(ms) {
  const s = Math.max(0, Math.floor(Number(ms) / 1000))
  if (s < 60) return 'just now'
  const unit = (n, w) => `${n} ${w}${n === 1 ? '' : 's'} ago`
  if (s < 3600) return unit(Math.floor(s / 60), 'minute')
  if (s < 86_400) return unit(Math.floor(s / 3600), 'hour')
  return unit(Math.floor(s / 86_400), 'day')
}

/** The line under the links: when they last changed, and a warning if recently. */
export function changedLine(view, nowMs = Date.now()) {
  if (!view?.linksChangedAt) return { text: 'These links are the ones published at launch and have never been changed.', recent: false }
  const age = Number(nowMs) - Number(view.linksChangedAt)
  const n = Number(view.linksChanges ?? 1)
  const recent = age < 72 * 3_600_000
  return {
    recent,
    text:
      `Links changed ${ago(age)} (${n} change${n === 1 ? '' : 's'} since launch).` +
      (recent ? ' A recent change is how a stolen creator key would redirect buyers: check the history below before you trust them.' : ''),
  }
}

const show = (url) => String(url ?? '').replace(/^https:\/\//, '') || '(none)'

/** One line per change, newest first: what changed from what to what. */
export function historyLines(view) {
  return [...(view?.linkHistory ?? [])].reverse().map((h) => {
    const changes = ORDER.filter((k) => (h.old?.[k] ?? '') !== (h.new?.[k] ?? '')).map(
      (k) => `${LABELS[k]}: ${show(h.old?.[k])} → ${show(h.new?.[k])}`,
    )
    return {
      at: Number(h.at),
      opDigest: h.opDigest,
      text: `${new Date(Number(h.at)).toISOString().replace('T', ' ').slice(0, 16)} UTC — ${changes.join('; ') || 'no visible change'}`,
    }
  })
}
