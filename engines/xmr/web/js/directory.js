import { $, el, mountBanner, setStatus } from './core.js'

const list = $('#list')
const status = $('#status')
let filter = { q: '', category: '', live: false, stale: false }
let editable = []

const ago = (ts) => {
  if (!ts) return 'never'
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (s < 90) return `${s}s ago`
  if (s < 5400) return `${Math.round(s / 60)}m ago`
  if (s < 172800) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

async function get(path) {
  const res = await fetch(path, { headers: { accept: 'application/json' } })
  const body = await res.json()
  if (!res.ok || body.success === false) throw new Error(body.error ?? `HTTP ${res.status}`)
  return body.data
}

function livenessChip(entry) {
  if (!entry.liveness) {
    return el('span', { class: 'xp-live', 'data-v': 'none', text: 'never checked from here' })
  }
  const l = entry.liveness
  const verdict = l.verdict ?? (l.ok ? 'up' : 'down')
  // "blocked" is deliberately neutral. Our request was refused, which says
  // nothing about whether the business is trading.
  const text = {
    up: `responded ${l.httpStatus} in ${l.ms}ms, checked ${ago(l.checkedAt)}`,
    blocked: `could not be checked: ${l.detail}, tried ${ago(l.checkedAt)}`,
    down: `not responding (${l.detail || l.httpStatus}), checked ${ago(l.checkedAt)}`,
  }[verdict]
  return el('span', { class: 'xp-live', 'data-v': verdict, text })
}

/** The link text is the host; the link itself is the full listed URL. */
function hostOf(url) {
  try {
    return new URL(url).host.replace(/^www\./, '') || url
  } catch {
    return url
  }
}

function card(entry) {
  const node = el(
    'article',
    { class: 'market xp-listing' },
    entry.category
      ? el('p', { class: 'xp-listing-cat', text: `${entry.category}${entry.subcategory ? ` / ${entry.subcategory}` : ''}` })
      : null,
    el(
      'div',
      { class: 'xp-listing-head' },
      el('h3', { class: 'sym', text: entry.name }),
      entry.status ? el('span', { class: 'xp-badge xp-badge-wait', text: entry.status }) : null,
      entry.kycPolicy ? el('span', { class: 'xp-badge xp-badge-pool', text: entry.kycPolicy }) : null,
    ),
    entry.description ? el('div', { class: 'name', text: entry.description }) : null,
    el(
      'div',
      { class: 'meta' },
      entry.website
        ? el('a', { href: entry.website, rel: 'noopener nofollow', target: '_blank', title: entry.website, text: hostOf(entry.website) })
        : null,
      entry.onion ? el('span', { class: 'muted mono', text: entry.onion }) : null,
    ),
    el('div', { class: 'meta' }, livenessChip(entry)),
    entry.sourceUpdated || entry.pendingCorrections
      ? el(
          'div',
          { class: 'meta muted' },
          entry.sourceUpdated ? el('span', { text: `source updated ${entry.sourceUpdated}` }) : null,
          entry.pendingCorrections
            ? el('span', { text: `${entry.pendingCorrections} correction(s) awaiting review` })
            : null,
        )
      : null,
  )

  if (entry.staleness.stale) {
    node.append(
      el('div', {
        class: 'warnbox',
        text: `Treat with care: ${entry.staleness.reasons.join('; ')}.`,
      }),
    )
  }

  for (const c of entry.correctedFields) {
    node.append(
      el('div', {
        class: 'muted',
        text: `corrected ${c.field}: was "${c.was || 'empty'}", now "${c.now}" (reviewed)`,
      }),
    )
  }

  node.append(
    el(
      'div',
      { class: 'buttons' },
      el('button', {
        class: 'small',
        type: 'button',
        text: 'Suggest a correction',
        onclick: () => openFixer(entry),
      }),
      entry.sourceUrl
        ? el('a', {
            class: 'muted',
            href: entry.sourceUrl,
            target: '_blank',
            rel: 'noopener',
            style: 'align-self:center',
            text: 'source listing',
          })
        : null,
    ),
  )
  return node
}

// The directory has well over a thousand listings and the API serves them a
// page at a time (it used to stop silently at the first 60). "Show more" asks
// for the next page; a short page means there is nothing after it.
const PAGE = 48
let shown = 0
let total = null

function query(offset) {
  const params = new URLSearchParams()
  if (filter.q) params.set('q', filter.q)
  if (filter.category) params.set('category', filter.category)
  if (filter.live) params.set('live', '1')
  if (filter.stale) params.set('stale', '1')
  params.set('limit', String(PAGE))
  params.set('offset', String(offset))
  return `/api/directory?${params}`
}

function unfiltered() {
  return !filter.q && !filter.category && !filter.live && !filter.stale
}

function appendPage(entries) {
  for (const entry of entries) list.append(card(entry))
  shown += entries.length
  const more = entries.length === PAGE
  $('#shown').textContent =
    unfiltered() && total !== null
      ? `Showing ${shown} of ${total} listings`
      : `Showing ${shown} matching listing${shown === 1 ? '' : 's'}${more ? ' so far' : ''}`
  $('#morebox').hidden = !more
}

$('#more').addEventListener('click', async (event) => {
  const btn = event.currentTarget
  const first = list.children.length
  btn.disabled = true
  btn.textContent = 'Loading…'
  try {
    appendPage((await get(query(shown))).entries)
    // Move focus to the first new listing so a keyboard user keeps their place.
    list.children[first]?.querySelector('a, button')?.focus()
  } catch (err) {
    setStatus(status, 'bad', `Could not load more listings: ${err.message}`)
  } finally {
    btn.disabled = false
    btn.textContent = 'Show more'
  }
})

function markFilter(id) {
  for (const b of ['all', 'live', 'stale']) $(`#${b}`).setAttribute('aria-pressed', String(b === id))
}

async function refresh() {
  list.setAttribute('aria-busy', 'true')
  try {
    const data = await get(query(0))

    $('#attribution').textContent = data.attribution.note
    $('#footer-attr').textContent = `Source: ${data.attribution.source} — ${data.attribution.url}`
    const c = data.counts
    $('#counts').replaceChildren(
      ...[
        ['Entries mirrored', c.entries],
        ['Checked from here at least once', c.probed],
        ['Corrections awaiting review', c.pendingCorrections],
        ['Corrections accepted', c.acceptedCorrections],
      ].map(([k, v]) => el('div', {}, el('dt', { text: k }), el('dd', { text: String(v) }))),
    )

    total = c.entries
    list.setAttribute('aria-busy', 'false')
    list.replaceChildren()
    shown = 0
    if (data.entries.length === 0) {
      $('#morebox').hidden = true
      // An empty mirror is not a search miss: say which one this is.
      const empty = !total
      $('#shown').textContent = empty ? 'No listings yet.' : 'No listings match.'
      list.append(
        el(
          'div',
          { class: 'xp-empty' },
          el('strong', { text: empty ? 'The directory is empty on this server.' : 'Nothing matches that.' }),
          el('p', {
            text: empty
              ? 'It has not been loaded from Monerica here yet, so there is nothing to search.'
              : 'Try a shorter search, another category, or the All filter.',
          }),
        ),
      )
      return
    }
    appendPage(data.entries)
    setStatus(status, 'info', null)
  } catch (err) {
    list.setAttribute('aria-busy', 'false')
    list.replaceChildren()
    setStatus(status, 'bad', `Could not load the directory: ${err.message}`)
  }
}

async function loadCategories() {
  try {
    const cats = await get('/api/directory/categories')
    const select = $('#category')
    const seen = new Set()
    for (const row of cats) {
      for (const value of [row.category, row.subcategory]) {
        if (!value || seen.has(value)) continue
        seen.add(value)
        select.append(el('option', { value, text: value }))
      }
    }
  } catch {
    /* the list still works without the filter */
  }
}

// ---------- correction dialog ----------

let current = null

async function openFixer(entry) {
  current = entry
  const data = await get(`/api/directory/entry?slug=${encodeURIComponent(entry.slug)}`)
  editable = data.editableFields
  $('#fixentry').textContent = `${entry.name} — mirrored from ${entry.sourceUrl || 'the source directory'}`
  const field = $('#field')
  field.replaceChildren()
  const labels = {
    name: 'Name',
    website: 'Website',
    onion: 'Onion address',
    description: 'Description',
    category: 'Category',
    subcategory: 'Subcategory',
    kyc_policy: 'KYC policy',
    status: 'Status',
    founded: 'Founded',
  }
  for (const f of editable) field.append(el('option', { value: f, text: labels[f] ?? f }))
  syncCurrent()
  setStatus($('#fixstatus'), 'info', null)
  $('#newValue').value = ''
  $('#fixer').showModal()
}

function syncCurrent() {
  const map = { kyc_policy: 'kycPolicy' }
  const key = map[$('#field').value] ?? $('#field').value
  $('#current').value = current?.[key] ?? ''
}

$('#field').addEventListener('change', syncCurrent)

$('#send').addEventListener('click', async () => {
  const fs = $('#fixstatus')
  setStatus(fs, 'info', 'Submitting…')
  try {
    const res = await fetch('/api/directory/submission', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slug: current.slug,
        field: $('#field').value,
        newValue: $('#newValue').value,
        evidenceUrl: $('#evidenceUrl').value,
        note: $('#note').value,
        submitter: $('#submitter').value,
      }),
    })
    const body = await res.json()
    if (!res.ok || body.success === false) throw new Error(body.error ?? `HTTP ${res.status}`)
    setStatus(fs, 'good', 'Submitted. It is queued for review and is not live yet.')
    await refresh()
  } catch (err) {
    setStatus(fs, 'bad', err.message)
  }
})

// ---------- wiring ----------

let debounce = null
$('#q').addEventListener('input', (e) => {
  clearTimeout(debounce)
  filter.q = e.target.value.trim()
  debounce = setTimeout(refresh, 250)
})
$('#category').addEventListener('change', (e) => {
  filter.category = e.target.value
  refresh()
})
$('#all').addEventListener('click', () => {
  filter.live = false
  filter.stale = false
  markFilter('all')
  refresh()
})
$('#live').addEventListener('click', () => {
  filter.live = true
  filter.stale = false
  markFilter('live')
  refresh()
})
$('#stale').addEventListener('click', () => {
  filter.stale = true
  filter.live = false
  markFilter('stale')
  refresh()
})

// The world map links here with ?q=<name> when someone wants the full text of a
// listing, so honour that rather than dropping them on an unfiltered page.
const initialQuery = new URLSearchParams(window.location.search).get('q')
if (initialQuery) {
  filter.q = initialQuery.trim()
  $('#q').value = filter.q
}

await mountBanner()
await loadCategories()
await refresh()
