/* The floating chat window. One window for the whole site, opened from a bubble at the
   bottom right (desktop) or from the Chat tab in the bottom bar (phones, as a
   full-height sheet). It stays open while browsing: the site is multi-page, so the
   open/minimised state and the selected room live in sessionStorage and the window
   reopens as it was on the next page.

   Rooms: Global, the coin whose page this is (selected automatically on a coin page),
   and the coin rooms visited recently. Each tab carries an unread count. The selected
   room is live through mountChat (Server-Sent Events, polling as a backstop); the other
   tabs are polled lightly for their unread counts.

   Reading is open to everyone. Posting needs a session: a wallet signature, or a
   Telegram login when the server has a login bot configured.

   The whole thing only exists when the server's social switch is on. */
import { el } from './app.js';
import { icon, notice } from './shell.js';
import { t } from './i18n.js';
import { mountChat } from './chat.js';
import { currentWallet } from './session.js';
import { telegramWidget } from './signin-options.js';
import { shortAddress } from '../shared/chat.js';

const STATE_KEY = 'monerochan-chatdock';        // sessionStorage: { open, min, room }
const SEEN_KEY = 'monerochan-chat-seen';         // localStorage: { room: lastSeenIso }
const RECENT_KEY = 'monerochan-chat-recent';     // localStorage: [{ mint, symbol }]
const COIN_KEY = 'monerochan-chat-coin';         // localStorage: { mint: { symbol, name, image, at } }
const MAX_RECENT = 5;
const BG_POLL_MS = 30000;
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const read = (store, key, fallback) => { try { return JSON.parse(store.getItem(key) || 'null') ?? fallback; } catch { return fallback; } };
const write = (store, key, value) => { try { store.setItem(key, JSON.stringify(value)); } catch { /* private mode */ } };
const isPhone = () => window.matchMedia('(max-width: 760px)').matches;

/** The coin whose page this is, or null. */
function pageMint() {
  if (!/\/coin\.html$/.test(location.pathname)) return null;
  const q = new URLSearchParams(location.search);
  const m = q.get('mint') || q.get('ca') || q.get('address');
  return m && MINT_RE.test(m) ? m : null;
}

/** Coin name, ticker and image for a room header. DexScreener, cached for a day. */
async function coinInfo(mint) {
  const cache = read(localStorage, COIN_KEY, {});
  const hit = cache[mint];
  if (hit && Date.now() - hit.at < 86400000) return hit;
  try {
    const res = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${mint}`, { signal: AbortSignal.timeout(8000) });
    const pairs = res.ok ? await res.json() : [];
    const p = (Array.isArray(pairs) ? pairs : []).find((x) => x.baseToken?.address === mint);
    const info = { symbol: p?.baseToken?.symbol || null, name: p?.baseToken?.name || null, image: p?.info?.imageUrl || null, at: Date.now() };
    const next = { ...cache, [mint]: info };
    const keys = Object.keys(next);
    if (keys.length > 40) delete next[keys[0]];
    write(localStorage, COIN_KEY, next);
    return info;
  } catch { return hit || { symbol: null, name: null, image: null, at: 0 }; }
}

let telegramBot = null;

/** Telegram sign-in under the wallet button, when the server has a login bot. */
function telegramButton(done) {
  const w = telegramWidget(telegramBot, { done });
  return w ? el('div', { class: 'chatdock__tg' }, el('span', { class: 'chatdock__or' }, t('dock.orTelegram')), w) : null;
}

export function mountChatDock({ telegram = null } = {}) {
  if (document.querySelector('.chatdock')) return;
  telegramBot = telegram;
  for (const href of ['css/xp.css', 'css/chat-dock.css']) {
    if (!document.querySelector(`link[href="${href}"]`)) document.head.append(el('link', { rel: 'stylesheet', href }));
  }
  const state = { open: false, min: false, room: 'global', ...read(sessionStorage, STATE_KEY, {}) };
  const seen = read(localStorage, SEEN_KEY, {});
  const unread = new Map();
  const here = pageMint();

  // Recent coin rooms: this page's coin goes to the front.
  let recent = read(localStorage, RECENT_KEY, []).filter((r) => r && MINT_RE.test(r.mint));
  if (here) {
    recent = [{ mint: here }, ...recent.filter((r) => r.mint !== here)].slice(0, MAX_RECENT);
    write(localStorage, RECENT_KEY, recent);
    // On a coin page its room is the one that opens.
    state.room = `coin:${here}`;
  }
  const rooms = () => ['global', ...recent.map((r) => `coin:${r.mint}`)];
  if (!rooms().includes(state.room)) state.room = 'global';

  const save = () => write(sessionStorage, STATE_KEY, { open: state.open, min: state.min, room: state.room });
  const label = (room) => {
    if (room === 'global') return t('dock.global');
    const mint = room.slice(5);
    const sym = read(localStorage, COIN_KEY, {})[mint]?.symbol;
    return sym ? '$' + String(sym).replace(/^\$/, '') : shortAddress(mint);
  };

  /* ---------- DOM ---------- */

  const badge = el('span', { class: 'chatdock__badge', hidden: true });
  const bubble = el('button', { type: 'button', class: 'chatdock__bubble', 'aria-label': t('dock.open'), 'aria-expanded': 'false' }, icon('chat'), badge);
  const tabs = el('div', { class: 'chatdock__tabs', role: 'tablist', 'aria-label': t('dock.rooms') });
  const body = el('div', { class: 'chatdock__body' });
  const titleEl = el('strong', { class: 'chatdock__title' }, t('nav.chat'));
  const minBtn = el('button', { type: 'button', class: 'chatdock__icon', 'aria-label': t('dock.minimize'), title: t('dock.minimize') }, '–');
  const closeBtn = el('button', { type: 'button', class: 'chatdock__icon', 'aria-label': t('dock.close'), title: t('dock.close') }, '×');
  const bar = el('div', { class: 'chatdock__bar' }, titleEl, el('span', { class: 'chatdock__barbtns' }, minBtn, closeBtn));
  const panel = el('section', { class: 'chatdock', role: 'dialog', 'aria-label': t('nav.chat'), hidden: true }, bar, tabs, body);
  document.body.append(panel, bubble);

  /* ---------- open / minimise / close ---------- */

  // On phones the open window is a full-height sheet over the page, so it is modal:
  // focus moves in, Tab stays inside, Escape closes and focus goes back. On desktop it
  // is a floating window beside the page: focus still moves in and back, but Tab may
  // leave it.
  const isModal = () => state.open && !state.min && isPhone();
  const chatLinks = () => document.querySelectorAll('a[href="chat.html"]');
  let opener = null;
  function paintShell() {
    panel.hidden = !state.open;
    panel.classList.toggle('is-min', state.min);
    bubble.hidden = state.open && !state.min ? true : isPhone();
    bubble.setAttribute('aria-expanded', String(state.open && !state.min));
    if (isModal()) panel.setAttribute('aria-modal', 'true'); else panel.removeAttribute('aria-modal');
    for (const a of chatLinks()) { a.setAttribute('aria-haspopup', 'dialog'); a.setAttribute('aria-expanded', String(state.open && !state.min)); }
    document.documentElement.classList.toggle('chatdock-sheet-open', isModal());
    document.documentElement.classList.toggle('chatdock-min-phone', state.open && state.min && isPhone());
    minBtn.textContent = state.min ? '▴' : '–';
    minBtn.setAttribute('aria-label', state.min ? t('dock.restore') : t('dock.minimize'));
    paintBadges();
  }
  const focusables = () => [...panel.querySelectorAll('button, a[href], input, textarea, select, iframe, [tabindex]:not([tabindex="-1"])')]
    .filter((n) => !n.disabled && n.getClientRects().length);
  const focusInside = () => (tabs.querySelector('[aria-selected="true"]') || closeBtn).focus();
  function open() {
    const a = document.activeElement;
    opener = a && a !== document.body && !panel.contains(a) ? a : null;
    state.open = true; state.min = false; save(); paintShell();
    if (!chat) select(state.room);
    else markSeen(state.room);
    focusInside();
  }
  function close() {
    const hadFocus = panel.contains(document.activeElement);
    state.open = false; state.min = false; save(); paintShell();
    if (!hadFocus) return;
    const back = opener?.isConnected && opener.getClientRects().length ? opener
      : isPhone() ? document.querySelector('.lp-tabbar a[href="chat.html"]') : bubble;
    back?.focus();
  }
  function toggleMin() {
    state.min = !state.min; save(); paintShell();
    if (!state.min) { markSeen(state.room); focusInside(); }
  }
  bubble.addEventListener('click', open);
  closeBtn.addEventListener('click', close);
  minBtn.addEventListener('click', toggleMin);
  bar.addEventListener('dblclick', toggleMin);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.open && !state.min) { close(); return; }
    if (e.key !== 'Tab' || !isModal()) return;
    const f = focusables();
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (!panel.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
    else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
  window.matchMedia('(max-width: 760px)').addEventListener('change', paintShell);

  // The bottom-bar Chat tab opens the sheet instead of leaving the page.
  document.addEventListener('click', (e) => {
    const a = e.target.closest?.('a[href="chat.html"]');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    if (state.open && !state.min) close(); else open();
  });

  /* ---------- rooms ---------- */

  let chat = null;
  function paintTabs() {
    // Tabs are rebuilt on every unread update; keep keyboard focus on the same room.
    const focused = tabs.contains(document.activeElement) ? document.activeElement.dataset.room : null;
    tabs.replaceChildren(...rooms().map((room) => {
      const n = unread.get(room) || 0;
      const b = el('button', { type: 'button', role: 'tab', class: 'chatdock__tab', 'data-room': room, 'aria-selected': String(room === state.room) },
        label(room), n ? el('span', { class: 'chatdock__count', 'aria-label': t('dock.unread', { n }) }, n > 99 ? '99+' : String(n)) : null);
      if (room === `coin:${here}`) b.classList.add('is-here');
      b.addEventListener('click', () => select(room));
      return b;
    }));
    if (focused) [...tabs.children].find((b) => b.dataset.room === focused)?.focus();
  }
  function paintBadges() {
    const total = [...unread.values()].reduce((a, b) => a + b, 0);
    badge.hidden = !total;
    badge.textContent = total > 99 ? '99+' : String(total);
    bubble.setAttribute('aria-label', total ? t('dock.openUnread', { n: total }) : t('dock.open'));
    titleEl.textContent = state.min && total ? `${t('nav.chat')} · ${total}` : t('nav.chat');
    paintTabs();
  }
  function markSeen(room, iso = new Date().toISOString()) {
    seen[room] = iso;
    write(localStorage, SEEN_KEY, seen);
    unread.set(room, 0);
    paintBadges();
  }
  const countNew = (snap, room) => {
    const since = seen[room] || '';
    const me = currentWallet();
    return (snap.messages || []).filter((m) => !m.deleted && !m.mine && m.wallet !== me && m.createdAt > since).length;
  };

  function coinHeader(mint) {
    const img = el('span', { class: 'chatdock__coinimg', 'aria-hidden': 'true' });
    const name = el('a', { class: 'chatdock__coinname', href: `coin.html?mint=${encodeURIComponent(mint)}` }, shortAddress(mint));
    const copy = el('button', { type: 'button', class: 'chatdock__copy', 'aria-label': t('dock.copyCa') }, `${t('dock.ca')} ${shortAddress(mint)}`);
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(mint); notice(t('dock.copied')); } catch { notice(mint); }
    });
    coinInfo(mint).then((c) => {
      if (c.symbol) name.textContent = '$' + String(c.symbol).replace(/^\$/, '') + (c.name ? ` · ${c.name}` : '');
      if (c.image) img.append(el('img', { src: c.image, alt: '', width: '28', height: '28', loading: 'lazy', referrerpolicy: 'no-referrer' }));
      paintTabs();
    });
    return el('div', { class: 'chatdock__coin' }, img, name, copy);
  }

  function select(room) {
    state.room = room; save();
    chat?.destroy();
    const host = el('div', { class: 'chatdock__room' });
    body.replaceChildren(host);
    const mint = room === 'global' ? null : room.slice(5);
    chat = mountChat(host, {
      room, compact: true, limit: 200,
      title: mint ? label(room) : t('dock.global'),
      header: mint ? coinHeader(mint) : el('span', { class: 'chatdock__roomname' }, t('dock.globalLong')),
      signInExtra: telegramButton,
      onUpdate: (snap) => {
        if (state.open && !state.min && state.room === room) {
          const last = snap.messages?.[snap.messages.length - 1]?.createdAt;
          markSeen(room, last && last > new Date().toISOString() ? last : new Date().toISOString());
        } else { unread.set(room, countNew(snap, room)); paintBadges(); }
      },
    });
    paintTabs();
    if (state.open && !state.min) markSeen(room);
  }

  /* Background rooms: a small read every 30 s, for the counts only. */
  async function pollOthers() {
    if (document.hidden) return;
    for (const room of rooms()) {
      if (chat && room === state.room) continue;
      try {
        const path = room === 'global' ? 'global' : room.slice(5);
        const res = await fetch(`/api/chat/room/${path}?limit=50`, { headers: { accept: 'application/json' } });
        if (!res.ok) { res.body?.cancel().catch(() => {}); continue; }
        unread.set(room, countNew(await res.json(), room));
      } catch { /* the next round tries again */ }
    }
    paintBadges();
  }

  for (const r of recent) coinInfo(r.mint).then(paintTabs);
  paintShell();
  if (state.open) select(state.room);
  pollOthers();
  setInterval(pollOthers, BG_POLL_MS);
}
