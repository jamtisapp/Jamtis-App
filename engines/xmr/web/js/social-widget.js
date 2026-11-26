// Live chat on every pad page. The server adds this script only when profiles
// and chat are switched on; off, no page loads it.
//
// The chat itself is the shared panel Monero World uses (./social/js/chat.js,
// unchanged), on the same universe server, so Global here IS the World's
// global chat. On a project page a second tab is that project's own room.
//
// Desktop: a floating Chat button bottom-right (unread count, LIVE dot) opens
// a panel above it. Phone: no floating button at all (nothing may sit over a
// Buy bar); a Chat tab joins the bottom bar and opens a full-screen sheet.
//
// Unread: messages from others newer than the last time you had that room
// open, counted from the server's own snapshot (never guessed).

import { mountChat } from './social/js/chat.js'
import { enhanceChat } from './social/js/chat-extras.js'
import { openCard, h } from './social-card.js'
import { api, authHeaders, isSignedIn, signOut } from './social-signin.js'
import { icon, lockScroll } from './shell.js'

const PHONE = matchMedia('(max-width: 760px)')
const PINNED = 'Team will never DM you first asking for seeds or funds.'
const SEEN = 'xmrpad.social.seen.'
const tg = document.querySelector('meta[name="xmrpad-social-tg"]')?.content ?? ''
const assetParam = location.pathname === '/token.html' ? new URLSearchParams(location.search).get('asset') : null
const asset = assetParam && /^[0-9a-f]{64}$/.test(assetParam) ? assetParam : null

for (const href of ['/js/social/css/social.css', '/social.css']) document.head.append(h('link', { rel: 'stylesheet', href }))

// ---------------------------------------------------------------- rooms

const rooms = [
  { id: 'global', path: 'global', label: 'Global', title: 'Global · pad + Monero World' },
  ...(asset ? [{ id: `coin:${asset}`, path: asset, label: 'Coin chat', title: 'Coin chat' }] : []),
].map((r) => ({ ...r, unread: 0, live: 'connecting', stream: null, pane: null, timer: null }))

const seenOf = (r) => Number(localStorage.getItem(SEEN + r.id)) || 0
const markSeen = (r) => {
  try {
    localStorage.setItem(SEEN + r.id, String(Date.now()))
  } catch {
    /* private mode: unread counts restart each visit */
  }
  r.unread = 0
}
const fresh = (r, list) => list.filter((m) => !m.mine && !m.deleted && Date.parse(m.createdAt) > seenOf(r)).length

let active = rooms[0]
let opened = false
let opener = null

// Before a room's pane exists: one stream per room, and the snapshot when it changes.
async function countFromSnapshot(r) {
  try {
    const res = await fetch(`/api/chat/room/${r.path}`, { headers: { accept: 'application/json', ...authHeaders() } })
    if (!res.ok) return
    const snap = await res.json()
    r.unread = fresh(r, snap.messages || [])
    paint()
  } catch {
    /* the count stays as it was */
  }
}
function watch(r) {
  if (r.pane || r.stream || !('EventSource' in window)) return
  r.stream = new EventSource(`/api/chat/stream/${r.path}`)
  r.stream.addEventListener('ready', () => setLive(r, 'live'))
  r.stream.addEventListener('update', () => {
    clearTimeout(r.timer)
    r.timer = setTimeout(() => countFromSnapshot(r), 1500)
  })
  r.stream.onerror = () => setLive(r, 'reconnecting')
}
function setLive(r, state) {
  r.live = state
  paint()
}

// Once a room's pane exists, its own stream is the source: read what it painted.
function pane(r) {
  if (r.pane) return r.pane
  r.stream?.close()
  r.stream = null
  const host = h('section', { class: 'xs-pane', 'aria-label': r.title })
  const chat = mountChat(host, { room: r.id, title: r.title })
  enhanceChat(host, { openCard })
  new MutationObserver(() => {
    const tag = host.querySelector('[data-live]')
    r.live = tag?.dataset.state === 'live' ? 'live' : tag?.dataset.state || 'connecting'
    if (visible(r)) markSeen(r)
    else {
      const seen = seenOf(r)
      r.unread = [...host.querySelectorAll('li.chat__msg:not(.is-mine):not(.is-deleted) time[datetime]')].filter((t) => Date.parse(t.getAttribute('datetime')) > seen).length
    }
    paint()
  }).observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-state'] })
  r.pane = { host, reload: chat.reload }
  return r.pane
}
const visible = (r) => panel.open && active === r && !document.hidden

// ---------------------------------------------------------------- chrome

const count = () => rooms.reduce((n, r) => n + r.unread, 0)
const badge = () => h('span', { class: 'xs-count', 'aria-hidden': 'true' })
const liveDot = () => h('span', { class: 'xs-dot', 'aria-hidden': 'true' })

const fab = h('button', { type: 'button', class: 'xs-fab', 'aria-haspopup': 'dialog', 'aria-expanded': 'false' }, icon('chat'), h('span', { class: 'xs-fab-label', text: 'Chat' }), liveDot(), badge())
fab.querySelector('svg path')?.setAttribute('d', 'M4 5h16v11H9l-5 4z')

const tabs = h('div', { class: 'xs-tabs', role: 'tablist', 'aria-label': 'Chat rooms' })
const closeBtn = h('button', { type: 'button', class: 'xs-x', 'aria-label': 'Close chat' }, icon('close'))
const body = h('div', { class: 'xs-body' })
const foot = h('div', { class: 'xs-foot' })
const panel = h('dialog', { class: 'xs-panel xs-root', 'aria-label': 'Live chat' },
  h('div', { class: 'xs-head' }, tabs, closeBtn),
  h('p', { class: 'xs-pinned', role: 'note' }, h('b', { text: 'Pinned' }), ' ', PINNED),
  body,
  foot,
)
document.body.append(fab, panel)

for (const r of rooms) {
  r.tab = h('button', { type: 'button', role: 'tab', class: 'xs-tab', 'aria-selected': 'false', 'aria-controls': 'xs-body' }, h('span', { text: r.label }), badge())
  r.tab.addEventListener('click', () => show(r))
  tabs.append(r.tab)
}
body.id = 'xs-body'
body.setAttribute('role', 'tabpanel')
tabs.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
  const i = rooms.indexOf(active)
  const next = rooms[(i + (e.key === 'ArrowRight' ? 1 : rooms.length - 1)) % rooms.length]
  show(next)
  next.tab.focus()
})

function show(r) {
  active = r
  for (const x of rooms) {
    x.tab.setAttribute('aria-selected', String(x === r))
    x.tab.tabIndex = x === r ? 0 : -1
  }
  body.setAttribute('aria-label', r.title)
  body.replaceChildren(pane(r).host)
  markSeen(r)
  paint()
}

// The phone's Chat tab, added to the pad's own bottom bar once it exists.
let phoneTab = null
function addPhoneTab() {
  const bar = document.querySelector('.xp-tabbar')
  if (!bar || bar.querySelector('.xs-phone-tab')) return
  const svg = icon('chat')
  svg.querySelector('path')?.setAttribute('d', 'M4 5h16v11H9l-5 4z')
  phoneTab = h('button', { type: 'button', class: 'xp-tab xs-phone-tab', 'aria-haspopup': 'dialog' }, svg, h('span', { text: 'Chat' }), badge())
  phoneTab.addEventListener('click', () => toggle(true, phoneTab))
  bar.insertBefore(phoneTab, bar.lastElementChild)
  paint()
}
new MutationObserver(addPhoneTab).observe(document.body, { childList: true })
addPhoneTab()

function paint() {
  const n = count()
  const text = n ? String(Math.min(n, 99)) + (n > 99 ? '+' : '') : ''
  for (const el of [fab, phoneTab].filter(Boolean)) {
    el.querySelector('.xs-count').textContent = text
    el.setAttribute('aria-label', `Live chat${n ? `, ${n} unread` : ''}`)
  }
  for (const r of rooms) {
    r.tab.querySelector('.xs-count').textContent = r !== active && r.unread ? String(Math.min(r.unread, 99)) : ''
  }
  fab.dataset.live = rooms.some((r) => r.live === 'live') ? 'live' : 'off'
}

// ---------------------------------------------------------------- footer

async function paintFoot() {
  const kids = []
  if (isSignedIn()) {
    const me = h('a', { class: 'xs-me', href: '/u.html' }, 'Your profile')
    api('/api/u/card').then((c) => /^[a-z0-9_]{3,20}$/.test(c.handle) && me.setAttribute('href', `/u/@${c.handle}`)).catch(() => {})
    kids.push(me, h('button', { type: 'button', class: 'xs-link', onclick: () => signOut() }, 'Sign out of chat'))
  }
  if (/^https:\/\/t\.me\//.test(tg)) {
    kids.push(h('p', { class: 'xs-tg' }, 'Prefer Telegram? ', h('a', { href: tg, target: '_blank', rel: 'noopener noreferrer nofollow' }, 'Join')))
  }
  foot.replaceChildren(...kids)
  foot.hidden = !kids.length
}
addEventListener('xmrpad-social-session', () => {
  paintFoot()
  for (const r of rooms) r.pane?.reload()
})
paintFoot()

// ---------------------------------------------------------------- open / close

function toggle(open, from = fab) {
  if (open === panel.open) return
  if (open) {
    opener = from
    panel.classList.toggle('xs-sheet', PHONE.matches)
    if (PHONE.matches) {
      panel.showModal()
      lockScroll(true)
    } else panel.show()
    fab.setAttribute('aria-expanded', 'true')
    if (!opened) {
      opened = true
      // the room with unread messages first, else Global
      show(rooms.find((r) => r.unread) ?? rooms[0])
    } else show(active)
    active.tab.focus()
  } else {
    panel.close()
  }
}
panel.addEventListener('close', () => {
  if (panel.classList.contains('xs-sheet')) lockScroll(false)
  fab.setAttribute('aria-expanded', 'false')
  markSeen(active)
  paint()
  opener?.focus()
})
panel.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !panel.classList.contains('xs-sheet')) {
    e.preventDefault()
    panel.close()
  }
})
fab.addEventListener('click', () => toggle(!panel.open, fab))
closeBtn.addEventListener('click', () => panel.close())
// a phone rotated to desktop width (or back) reopens in the right shape
PHONE.addEventListener('change', () => {
  if (!panel.open) return
  panel.close()
  toggle(true, PHONE.matches ? phoneTab ?? fab : fab)
})
document.addEventListener('visibilitychange', () => panel.open && !document.hidden && markSeen(active))

// ---------------------------------------------------------------- start

for (const r of rooms) watch(r)
// unread since the last visit: after the page itself has loaded
setTimeout(() => rooms.forEach(countFromSnapshot), 1200)
