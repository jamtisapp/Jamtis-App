// Platform volume strip: all-time, 7 days, 24 hours and 1 hour, from
// /api/platform (every fill in the book). Refreshes every 20 seconds.
import { $, api, el, xmr } from './core.js'

const host = $('#platstats')

async function paint() {
  if (!host) return
  let d
  try {
    d = await fetch('/api/platform').then((r) => r.json()).then((j) => j.data)
  } catch {
    return
  }
  if (!d) return
  const cell = (label, atomic, sub) =>
    el('div', { class: 'xp-platstat' }, el('span', { class: 'k', text: label }), el('b', { text: `${xmr(atomic, { digits: 4 })} XMR` }), sub ? el('small', { text: sub }) : null)
  host.replaceChildren(
    cell('Total volume', d.total.volumeAtomic, `${d.total.trades} trades`),
    cell('7 days', d['7d'].volumeAtomic, `${d['7d'].trades} trades`),
    cell('24 hours', d['24h'].volumeAtomic, `${d['24h'].buys} buys · ${d['24h'].sells} sells`),
    cell('1 hour', d['1h'].volumeAtomic, `${d['1h'].trades} trades`),
    el('div', { class: 'xp-platstat' }, el('span', { class: 'k', text: 'Live coins' }), el('b', { text: String(d.liveProjects) })),
  )
  host.hidden = false
}

void api
paint()
setInterval(() => {
  if (!document.hidden) paint()
}, 20_000)
