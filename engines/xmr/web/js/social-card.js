// A public profile card, the same profile as in Monero World. Shown in the chat
// (tap an author) and on /u/@handle.
//
// What a card can show: @handle, display name, bio, X /
// Telegram / GitHub usernames, level, staff-assigned badges, the world the
// profile started in (if they chose to show it), and projects or Liquid NFTs
// only when the profile opted in and the server sends them. Nothing else is
// read from the card: never a wallet address, balance, position or PnL.
//
// Everything is text nodes. Links are shown as plain text with their real
// domain (x.com, t.me, github.com) and are never clickable.

const WORLDS = { monero: 'Monero World', solana: 'Solana World', pad: 'jamtis' }
const LINK_TEXT = /^(x\.com|t\.me|github\.com)\/[A-Za-z0-9_-]{1,39}$/
const LINK_LABEL = { x: 'X', tg: 'Telegram', gh: 'GitHub' }
const BADGES = new Set(['TEAM', 'MOD', 'VERIFIED'])

export const h = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue
    if (k === 'class') e.className = v
    else if (k === 'text') e.textContent = v
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v)
    else e.setAttribute(k, v === true ? '' : String(v))
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)))
  return e
}

export const handleOk = (s) => /^@?[a-z0-9_]{3,20}$/.test(String(s))

export async function fetchCard(key) {
  const r = await fetch(`/api/u/card/${encodeURIComponent(key)}`, { headers: { accept: 'application/json' } })
  const j = await r.json().catch(() => ({}))
  if (r.status === 404) throw new Error('Nobody has that handle.')
  if (!r.ok) throw new Error(j.error || 'That profile could not be loaded. Chat and profiles may be down; trading is not affected.')
  return j
}

const listOf = (v) => (Array.isArray(v) ? v.map((x) => String(x?.name ?? x?.symbol ?? x ?? '').slice(0, 40)).filter(Boolean) : [])

/** The card's body: the same fields in the chat dialog and on the profile page. */
export async function cardBody(card, { full = false } = {}) {
  const badges = (card.badges || []).filter((b) => BADGES.has(b))
  const links = Object.entries(card.links || {}).filter(([k, v]) => LINK_LABEL[k] && LINK_TEXT.test(String(v)))
  const projects = listOf(card.projects)
  const nfts = listOf(card.liquidNfts)
  return h('div', { class: `sc${full ? ' sc-full' : ''}` },
    h('div', { class: 'sc-top' },
      h('div', { class: 'sc-id' },
        h(full ? 'h1' : 'p', { class: 'sc-name' }, card.name || `@${card.handle}`),
        badges.length ? h('p', { class: 'sc-badges', 'aria-label': 'Staff badges' }, ...badges.map((b) => h('span', { class: `sc-badge sc-${b.toLowerCase()}`, text: b }))) : null,
        h('p', { class: 'sc-handle' }, `@${card.handle}`),
        h('p', { class: 'sc-meta' }, `Level ${Number(card.level) || 1}`, card.from && WORLDS[card.from] ? ` · started in ${WORLDS[card.from]}` : ''),
      ),
    ),
    card.bio ? h('p', { class: 'sc-bio', text: card.bio }) : null,
    links.length
      ? h('dl', { class: 'sc-links' }, ...links.flatMap(([k, v]) => [h('dt', { text: LINK_LABEL[k] }), h('dd', { text: String(v) })]))
      : null,
    projects.length ? h('div', { class: 'sc-list' }, h('h2', { text: 'Coins created' }), h('ul', {}, ...projects.map((p) => h('li', { text: p })))) : null,
    nfts.length ? h('div', { class: 'sc-list' }, h('h2', { text: 'Liquid NFTs' }), h('ul', {}, ...nfts.map((p) => h('li', { text: p })))) : null,
    h('p', { class: 'sc-note', text: 'Profiles never show a wallet, balance or position. Links are shown as text: type them yourself if you want to visit.' }),
  )
}

/** The card as a dialog, from a chat author's name. */
export async function openCard(key) {
  const d = h('dialog', { class: 'sc-dialog', 'aria-label': 'Profile' })
  document.body.append(d)
  d.addEventListener('close', () => d.remove())
  d.addEventListener('click', (e) => e.target === d && d.close())
  d.showModal()
  d.append(h('p', { text: 'Loading…' }))
  const close = h('button', { type: 'button', onclick: () => d.close() }, 'Close')
  try {
    const card = await fetchCard(key)
    d.replaceChildren(await cardBody(card), h('div', { class: 'sc-row' }, h('a', { class: 'xp-btn xp-btn-primary', href: `/u/@${card.handle}` }, 'Open profile'), close))
  } catch (e) {
    d.replaceChildren(h('p', { text: e.message }), h('div', { class: 'sc-row' }, close))
  }
  close.focus()
}
