// Home: reveal only actions this book reports as available, then list the
// crowdfunds that are raising right now. No price or market cap is drawn here.

import { $, api, el, health, mountBanner, xmr } from './core.js'
import { fundProgress, fundState, isCrowdfund } from './fund.js'

const info = await mountBanner()

function showAvailableActions(h) {
  const available = {
    launch: h?.safety?.newMoneyIn === 'open' && Boolean(h?.modes?.venue && h?.modes?.settlement && h?.modes?.fill),
    trade: h?.terminalBps !== undefined && h?.terminalBps !== null,
  }
  for (const action of document.querySelectorAll('[data-capability]')) action.hidden = available[action.dataset.capability] !== true
}

function raisingCard(m, height) {
  const f = fundProgress(m)
  const state = fundState(m, height)
  const who = m.identity?.creator?.label
  return el(
    'a',
    { class: 'hm-fund', href: `/token.html?asset=${m.assetId}` },
    el(
      'span',
      { class: 'hm-fund-id' },
      el('strong', { text: m.name }),
      el('small', { text: who ? `by ${who}` : `$${m.symbol}` }),
    ),
    m.identity?.tagline ? el('span', { class: 'hm-fund-tag', text: m.identity.tagline }) : null,
    el(
      'span',
      { class: 'hm-fund-bar', role: 'progressbar', 'aria-label': `${m.name}: progress to its goal`, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': f.pct.toFixed(0) },
      el('i', { style: `width:${f.pct}%` }),
    ),
    el(
      'span',
      { class: 'hm-fund-nums' },
      el('span', {}, el('b', { text: `${xmr(f.raised, { digits: 3 })} XMR` }), ` of ${xmr(f.goal, { digits: 3 })}`),
      el('span', { text: state.text }),
    ),
  )
}

async function paintRaising(h) {
  const host = $('#raising')
  let markets
  try {
    markets = await api.tokens()
  } catch (err) {
    host.setAttribute('aria-busy', 'false')
    host.replaceChildren(el('p', { class: 'status status-bad', text: `Could not read the book: ${err.message}` }))
    return
  }
  const height = h?.wallet?.height
  const open = markets
    .filter((m) => m.status === 'active' && isCrowdfund(m) && m.outcome === '')
    .sort((a, b) => Number(a.deadlineHeight ?? 0) - Number(b.deadlineHeight ?? 0))
    .slice(0, 6)
  host.setAttribute('aria-busy', 'false')
  if (open.length === 0) {
    host.replaceChildren(
      el(
        'div',
        { class: 'hm-empty xp-emptybox' },
        el(
          'div',
          {},
          el('strong', { text: 'No coin is raising right now.' }),
          el('p', { text: 'Start one: set a goal and a deadline. If it falls short, everyone gets their money back.' }),
          el('a', { class: 'xp-btn xp-btn-primary', href: '/create.html?type=crowdfund', text: 'Start a crowdfund' }),
        ),
      ),
    )
    return
  }
  host.replaceChildren(...open.map((m) => raisingCard(m, height)))
}

let h = info
if (!h) {
  try {
    h = await health()
  } catch {
    h = null
  }
}
showAvailableActions(h)
await paintRaising(h)
