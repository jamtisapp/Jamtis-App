// Page notices (the #banner stack): pure helpers, no DOM, so they can be
// tested in Node. core.js builds the nodes.

// Most serious first. An alert outranks a test-money note, which outranks
// practice mode and the plain network line.
const TONE_RANK = { bad: 0, test: 1, sim: 2, net: 3 }

/**
 * The one line that stands for every notice when they are folded on a phone:
 * the most serious notice's headline and how many more there are.
 * @param {{ tone: string, headline: string }[]} notices in page order
 */
export function noticeSummary(notices) {
  if (!notices?.length) return null
  let lead = notices[0]
  for (const n of notices) if ((TONE_RANK[n.tone] ?? 9) < (TONE_RANK[lead.tone] ?? 9)) lead = n
  return { tone: lead.tone, headline: String(lead.headline).trim(), more: notices.length - 1, count: notices.length }
}

const pctOf = (bps) => (/^\d+$/.test(String(bps ?? '0')) ? Number(bps ?? 0) / 100 : null)

function terminalFeeSentence([c]) {
  const from = pctOf(c.from)
  const to = pctOf(c.to)
  if (from === null || to === null) return 'the terminal fee changes'
  if (to === 0) return 'the terminal fee ends'
  if (from === 0) return `a ${to}% fee starts on trades placed from the terminal`
  return `the terminal fee goes from ${from}% to ${to}%`
}

// One plain sentence per section of the signed rules. A field no group knows
// is counted under "other rule changes"; its name never reaches the banner.
const RULE_GROUPS = [
  {
    match: (f) => f.startsWith('characters.'),
    say: (cs) =>
      cs.some((c) => c.field === 'characters.mode' && c.to === 'off')
        ? 'Liquid NFTs close to new mints'
        : cs.some((c) => c.from === null || c.from === undefined)
          ? 'Liquid NFTs open with new limits'
          : 'Liquid NFT limits change',
  },
  { match: (f) => f === 'fees.terminalBps', say: terminalFeeSentence },
  { match: (f) => f.startsWith('pairs.lpFee.'), say: () => 'liquidity pool fee rules change' },
  { match: (f) => f.startsWith('balances.'), say: () => 'in-app balance rules change' },
  {
    match: (f) => f === 'trading.priceLimitRequired',
    say: ([c]) => (c.to === 'on' ? 'every trade needs a price limit' : 'trades no longer need a price limit'),
  },
]

const joinAnd = (parts) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`)

/** "23 Oct 21:27" in the viewer's own time zone (or the one given). */
export function ruleTimeText(ms, { timeZone } = {}) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone,
  }).formatToParts(new Date(Number(ms)))
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]))
  return `${p.day} ${p.month} ${p.hour}:${p.minute}`
}

/** "in 2d 23h", "in 5h 4m", or "now". */
export function countdownText(ms) {
  const left = Math.max(0, Number(ms) || 0)
  if (left === 0) return 'now'
  const d = Math.floor(left / 86_400_000)
  const h = Math.floor((left % 86_400_000) / 3_600_000)
  const m = Math.floor((left % 3_600_000) / 60_000)
  return d ? `in ${d}d ${h}h` : `in ${h}h ${m}m`
}

/**
 * A pending rules change as one or two plain sentences for the page banner:
 * what changes, grouped by section, and how many changes there are. The full
 * list (labels, old and new values) lives on /rules.html.
 * @returns {{ when: string, text: string, total: number } | null}
 */
export function rulesChangeSummary(pending, { timeZone } = {}) {
  const changes = pending?.changes ?? []
  if (!changes.length) return null
  const groups = RULE_GROUPS.map(() => [])
  let other = 0
  for (const c of changes) {
    const i = RULE_GROUPS.findIndex((g) => g.match(String(c.field ?? '')))
    if (i < 0) other++
    else groups[i].push(c)
  }
  const parts = RULE_GROUPS.flatMap((g, i) => (groups[i].length ? [g.say(groups[i])] : []))
  if (other) parts.push(`${other} ${parts.length ? 'other ' : ''}rule change${other === 1 ? '' : 's'}`)
  const sentence = joinAnd(parts)
  const total = changes.length
  const count = total > 1 ? ` ${total} changes in total.` : ''
  const effectiveAt = Number(pending.effectiveAt)
  return {
    when: Number.isFinite(effectiveAt) && effectiveAt > 0 ? ruleTimeText(effectiveAt, { timeZone }) : '',
    text: `${sentence[0].toUpperCase()}${sentence.slice(1)}.${count}`,
    total,
  }
}

/** A rules-change label without the auditor's units in brackets. */
export function plainRuleLabel(change) {
  return String(change.label ?? change.field).replace(/\s*\((?:bps|atomic)[^)]*\)/g, '').trim()
}

/** A rules-change value in the unit people read: percent for bps, XMR for atomic. */
export function plainRuleValue(field, value) {
  if (value === null || value === undefined || value === '') return '(none)'
  const name = String(field)
  if (/Bps$/.test(name) && /^\d+$/.test(String(value))) {
    const pct = Number(value) / 100
    // A share of a fee, not of the trade: say so, or 2500 bps of a 1% fee reads like 25% of the trade.
    return /referral/i.test(name) ? `${pct}% of that fee` : `${pct}%`
  }
  if (/Atomic$/.test(name) && /^\d+$/.test(String(value))) {
    return `${(Number(BigInt(value)) / 1e12).toString()} XMR`
  }
  return String(value)
}
