import { $, el } from './core.js'

const TYPES = { feature: 'Feature', fix: 'Fix', security: 'Security', rules: 'Rules' }

function when(date) {
  const d = new Date(`${date}T00:00:00Z`)
  return Number.isNaN(d.getTime()) ? date : d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })
}

async function render() {
  const host = $('#changelog')
  try {
    const res = await fetch('/changelog.json', { cache: 'no-cache' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const { entries } = await res.json()
    host.replaceChildren(
      ...entries.map((e) =>
        el(
          'li',
          { class: 'cl-entry' },
          el(
            'div',
            { class: 'cl-meta' },
            el('time', { datetime: e.date, text: when(e.date) }),
            el('span', { class: `cl-tag cl-tag-${e.type}`, text: TYPES[e.type] ?? e.type }),
            e.release && e.release !== 'next' ? el('code', { class: 'cl-release', title: 'Release id', text: e.release }) : null,
          ),
          el('h2', { text: e.title }),
          el('ul', {}, ...e.changes.map((c) => el('li', { text: c }))),
          e.why ? el('p', { class: 'cl-why' }, el('strong', { text: 'Why: ' }), e.why) : null,
        ),
      ),
    )
  } catch (err) {
    host.replaceChildren(el('li', { class: 'muted', text: `Updates could not load: ${err.message}` }))
  }
}

render()
