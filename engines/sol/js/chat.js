/* Chat panel. One component for the global room (chat.html) and each coin's room
   (coin.html).

   The panel never trusts itself with state it could get wrong: it renders the
   server's snapshot, and when the server says the room changed (Server-Sent
   Events) it fetches the snapshot again. If the stream is unavailable it polls.
   Posting needs a session; reading does not. */
import { el } from './app.js';
import { notice } from './shell.js';
import { t, time } from './i18n.js';
import { signIn, signOut, isSignedIn, currentWallet, authHeaders, canSign } from './session.js';
import { checkText, MAX_CHAT_CHARS, shortAddress } from '../shared/chat.js';

const POLL_MS = 20000;
const MUTE_KEY = 'monerochan-chat-muted';
export function mutedWallets() {
  try { return new Set(JSON.parse(localStorage.getItem(MUTE_KEY) || '[]')); } catch { return new Set(); }
}
function setMuted(wallet, on) {
  const s = mutedWallets();
  if (on) s.add(wallet); else s.delete(wallet);
  try { localStorage.setItem(MUTE_KEY, JSON.stringify([...s].slice(-500))); } catch { /* private mode */ }
}

/** A stable colour and letter per sender, so a face is recognisable without any upload. */
export function avatar(wallet, display) {
  let h = 0;
  for (const ch of String(wallet)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const letter = (String(display || wallet).replace(/^@/, '').match(/[\p{L}\p{N}]/u) || ['?'])[0].toUpperCase();
  const tg = String(display || '').startsWith('@') || String(wallet).startsWith('tg:');
  return el('span', { class: 'chat__avatar' + (tg ? ' is-handle' : ''), style: `--av:${h % 360}`, 'aria-hidden': 'true' }, letter);
}

/** The social layer is behind a server switch. Anything but 200 + enabled:true means off.
 *  Chat also needs sessions: without SESSION_SECRET even a room read answers 503. */
export async function socialEnabled() {
  try {
    const res = await fetch('/api/social/status', { cache: 'no-store', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) { res.body?.cancel().catch(() => {}); return false; }
    const data = await res.json().catch(() => null);
    return data?.enabled === true && data?.sessions !== false;
  } catch { return false; }
}

/* Refusal reasons from shared/chat.js and server/chat.mjs, shown in the visitor's
   language. Literal keys so the i18n test can see each one. Unknown reasons fall
   back to the server's own text. */
function reasonText(reason, data = null) {
  switch (reason) {
    case 'empty': return t('chat.hold.empty');
    case 'too_long': return t('chat.hold.tooLong', { max: MAX_CHAT_CHARS });
    case 'invisible': return t('chat.hold.invisible');
    case 'foreign_mint': return t('chat.hold.foreignMint');
    case 'link': return t('chat.hold.link');
    case 'promo': return t('chat.hold.promo');
    case 'read_only': return t('chat.readOnly');
    case 'muted': return t('chat.err.muted');
    case 'rate': return data?.retryMs ? t('chat.err.rateWait', { s: Math.ceil(data.retryMs / 1000) }) : t('chat.err.rate');
    default: return data?.error || null;
  }
}

/**
 * Mounts a chat panel into `host`.
 * @param {HTMLElement} host
 * @param {{ room: string, title?: string }} options  room is 'global' or 'coin:<mint>'
 */
export function mountChat(host, { room, title = t('chat.coinTitle'), compact = false, header = null, signInExtra = null, onUpdate = null, limit = 100 }) {
  const pathName = room === 'global' ? 'global' : room.slice(5);
  const roomMint = room === 'global' ? null : room.slice(5);
  let snap = null;
  let loadError = null;
  let sending = false;
  let stream = null;
  let pollTimer = null;

  host.classList.add('chat');
  if (compact) host.classList.add('chat--compact');
  let destroyed = false;
  const list = el('ol', { class: 'chat__list', 'aria-live': 'polite', 'aria-label': t('chat.messagesLabel', { title }) });
  const status = el('p', { class: 'chat__status', role: 'status' });
  const form = el('form', { class: 'chat__form' });
  const mod = el('div', { class: 'chat__mod', hidden: true });
  host.replaceChildren(
    compact
      ? el('div', { class: 'chat__head' }, header, el('span', { class: 'chat__live', 'data-live': '' }, t('chat.live.connecting')))
      : el('div', { class: 'chat__head' }, el('h2', {}, title), el('span', { class: 'chat__live', 'data-live': '' }, t('chat.live.connecting'))),
    list, status, form, mod,
  );

  async function load() {
    try {
      if (destroyed) return;
      const res = await fetch(`/api/chat/room/${pathName}?limit=${limit}`, { headers: { accept: 'application/json', ...authHeaders() } });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || t('chat.err.unavailable', { status: res.status }));
      snap = data;
      loadError = null;
      if (snap.accent) host.style.setProperty('--chat-accent', snap.accent);
    } catch (e) {
      loadError = e instanceof TypeError ? t('chat.err.offline') : e.message;
    }
    if (destroyed) return;
    paint();
    if (snap && onUpdate) onUpdate(snap);
  }

  function connect() {
    clearInterval(pollTimer);
    pollTimer = setInterval(load, POLL_MS); // backstop even while the stream is up
    if (!('EventSource' in window)) return setLive('polling');
    stream?.close();
    stream = new EventSource(`/api/chat/stream/${pathName}`);
    stream.addEventListener('ready', () => setLive('live'));
    stream.addEventListener('update', load);
    stream.onerror = () => setLive('reconnecting');
  }

  function setLive(state) {
    const tag = host.querySelector('[data-live]');
    if (!tag) return;
    tag.dataset.state = state;
    tag.textContent = state === 'live' ? t('chat.live.live') : state === 'polling' ? t('chat.live.polling') : t('chat.live.reconnecting');
  }

  /* ---------- rendering ---------- */

  function paint() {
    paintList();
    paintForm();
    paintMod();
  }

  function paintList() {
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    list.replaceChildren();
    if (loadError) {
      list.append(el('li', { class: 'chat__empty' }, loadError));
      return;
    }
    if (!snap) {
      list.append(el('li', { class: 'chat__empty' }, t('chat.loading')));
      return;
    }
    if (!snap.messages.length) {
      list.append(el('li', { class: 'chat__empty' }, room === 'global' ? t('chat.empty.global') : t('chat.empty.coin')));
    }
    const muted = mutedWallets();
    let hidden = 0;
    for (const m of snap.messages) { if (!m.mine && muted.has(m.wallet)) { hidden++; continue; } list.append(row(m)); }
    if (hidden) list.append(el('li', { class: 'chat__empty' }, t('dock.mutedHidden', { n: hidden }), ' ',
      el('button', { type: 'button', class: 'chat__act', onClick: () => { try { localStorage.removeItem(MUTE_KEY); } catch { /* ignore */ } paintList(); } }, t('dock.unmuteAll'))));
    if (atBottom || !list.dataset.scrolled) { list.scrollTop = list.scrollHeight; list.dataset.scrolled = '1'; }
  }

  function row(m) {
    const at = new Date(m.createdAt);
    const actions = el('span', { class: 'chat__actions' });
    if (!m.deleted && isSignedIn()) {
      if (m.mine || snap.canModerate) {
        actions.append(el('button', { type: 'button', class: 'chat__act', 'aria-label': t('chat.removeAria'), onClick: () => act('delete', m) }, t('chat.remove')));
      }
      if (!m.mine) {
        actions.append(el('button', { type: 'button', class: 'chat__act', 'aria-label': t('chat.reportAria'), onClick: () => act('report', m) }, t('chat.report')));
      }
    }
    if (!m.mine && !m.deleted) {
      actions.append(el('button', { type: 'button', class: 'chat__act', 'aria-label': t('dock.muteAria', { who: m.display }), onClick: () => { setMuted(m.wallet, true); notice(t('dock.mutedToast', { who: m.display })); paintList(); } }, t('dock.mute')));
    }
    return el('li', { class: `chat__msg${m.mine ? ' is-mine' : ''}${m.deleted ? ' is-deleted' : ''}` },
      el('div', { class: 'chat__meta' },
        avatar(m.wallet, m.display),
        el('span', { class: 'chat__who' }, m.display),
        el('time', { datetime: m.createdAt, title: at.toISOString() }, time(at)),
        actions,
      ),
      el('p', { class: 'chat__body' }, m.deleted ? t('chat.removed') : m.body),
    );
  }

  function paintForm() {
    form.replaceChildren();
    if (snap?.readOnly) {
      form.append(el('p', { class: 'chat__note' }, t('chat.readOnly')));
      return;
    }
    if (!isSignedIn()) {
      form.append(el('p', { class: 'chat__note' }, canSign() ? t('chat.signNote') : t('chat.walletNote')));
      if (canSign()) form.append(el('button', { type: 'button', class: 'xp-btn', onClick: doSignIn }, t('chat.signIn')));
      const extra = signInExtra?.(() => { load(); });
      if (extra) form.append(extra);
      return;
    }
    const input = el('textarea', {
      class: 'chat__input', name: 'text', rows: '2', maxlength: String(MAX_CHAT_CHARS),
      placeholder: roomMint ? t('chat.placeholder.coin') : t('chat.placeholder.global'),
      'aria-label': t('chat.inputAria'),
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
    form.append(input, el('div', { class: 'chat__row' },
      el('button', { type: 'submit', class: 'xp-btn chat__send', disabled: sending }, sending ? t('chat.sending') : t('chat.send'))));
  }

  /* ---------- moderator view: held posts and open reports for this room ---------- */

  let queue = null;
  let queueError = null;
  let queueOpen = false;

  async function loadQueue() {
    try {
      const res = await fetch(`/api/chat/queue?room=${encodeURIComponent(room)}`, { headers: { accept: 'application/json', ...authHeaders() } });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || t('chat.mod.fail'));
      queue = data;
      queueError = null;
    } catch (e) {
      queueError = e instanceof TypeError ? t('chat.mod.fail') : e.message;
    }
    paintMod();
  }

  function paintMod() {
    if (!snap?.canModerate || !isSignedIn()) { mod.hidden = true; mod.replaceChildren(); return; }
    mod.hidden = false;
    const body = el('div', { class: 'chat__modbody' });
    if (queueError) body.append(el('p', { class: 'chat__note' }, queueError));
    else if (!queue) body.append(el('p', { class: 'chat__note' }, t('chat.loading')));
    else {
      const holds = queue.holds || [];
      const reports = queue.reports || [];
      if (!holds.length && !reports.length) body.append(el('p', { class: 'chat__note' }, t('chat.mod.empty')));
      if (holds.length) {
        body.append(el('h3', {}, t('chat.mod.held', { n: holds.length })),
          el('p', { class: 'chat__note' }, t('chat.mod.heldNote')),
          el('ul', { class: 'chat__modlist' }, ...holds.map((h) => el('li', {},
            el('div', { class: 'chat__meta' },
              el('span', { class: 'chat__who' }, shortAddress(h.wallet)),
              el('span', {}, reasonText(h.reason) || h.reason),
              el('time', { datetime: h.at }, time(new Date(h.at)))),
            el('p', { class: 'chat__body' }, h.body)))));
      }
      if (reports.length) {
        body.append(el('h3', {}, t('chat.mod.reports', { n: reports.length })),
          el('ul', { class: 'chat__modlist' }, ...reports.map((r) => {
            const m = snap.messages.find((x) => x.id === r.message);
            return el('li', {},
              el('div', { class: 'chat__meta' },
                el('span', {}, t('chat.mod.by', { who: shortAddress(r.wallet) })),
                el('time', { datetime: r.at }, time(new Date(r.at))),
                m && !m.deleted ? el('span', { class: 'chat__actions' }, el('button', { type: 'button', class: 'chat__act', 'aria-label': t('chat.removeAria'), onClick: () => act('delete', m) }, t('chat.remove'))) : null),
              el('p', { class: 'chat__body' }, m ? (m.deleted ? t('chat.removed') : m.body) : t('chat.mod.gone')));
          })));
      }
      body.append(el('button', { type: 'button', class: 'xp-btn xp-btn--ghost', onClick: loadQueue }, t('chat.mod.refresh')));
    }
    const details = el('details', { class: 'chat__modbox' }, el('summary', {}, t('chat.mod.title')), body);
    details.open = queueOpen;
    details.addEventListener('toggle', () => {
      queueOpen = details.open;
      if (queueOpen && !queue && !queueError) loadQueue();
    });
    mod.replaceChildren(details);
  }

  /* ---------- actions ---------- */

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = form.querySelector('textarea');
    const text = input?.value || '';
    // Same rules as the server, checked first so a refusal is instant. The server
    // still decides; this only saves a round trip. Promotion is held, not refused,
    // so that one goes to the server.
    const local = checkText(text, { roomMint });
    if (!local.ok && local.reason !== 'promo') { status.textContent = reasonText(local.reason); return; }
    sending = true; paintForm();
    // Keep what was typed when a post is refused: it is usually one edit away from fine.
    // A held post was taken for review and a sent one is in the list, so those clear.
    let keep = text;
    try {
      const res = await fetch('/api/chat/post', {
        method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ room, text }),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 202) {
        status.textContent = reasonText(data?.reason, data) || t('chat.hold.promo');
        keep = '';
      } else if (!res.ok) {
        status.textContent = res.status === 401 ? t('chat.err.session') : (reasonText(data?.reason, data) || t('chat.err.notSent'));
        if (res.status === 401) { notice(t('chat.err.session')); signOut(); keep = ''; paint(); }
      } else {
        status.textContent = '';
        keep = '';
        sending = false;
        await load();
        return;
      }
    } catch { status.textContent = t('chat.err.network'); }
    finally { sending = false; }
    paintForm();
    const fresh = form.querySelector('textarea');
    if (fresh) { fresh.value = keep; fresh.focus(); }
  });

  async function act(kind, m) {
    try {
      const res = await fetch(`/api/chat/${kind}`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ room, id: m.id, reason: kind === 'report' ? 'reported from chat' : undefined }),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 401) throw new Error(t('chat.err.session'));
      if (!res.ok) throw new Error(data?.error || t('chat.err.action'));
      notice(kind === 'report' ? t('chat.reported') : t('chat.removedToast'));
      if (kind === 'delete') { await load(); if (queue) loadQueue(); }
    } catch (e) { notice(e instanceof TypeError ? t('chat.err.action') : e.message); }
  }

  async function doSignIn() {
    try { await signIn(); await load(); }
    catch (e) { notice(e?.message || t('chat.err.signIn')); }
  }

  load().then(() => { if (!destroyed) connect(); });
  const onSession = () => { load(); };
  window.addEventListener('monerochan:session', onSession);
  return {
    reload: load,
    destroy() { destroyed = true; clearInterval(pollTimer); stream?.close(); window.removeEventListener('monerochan:session', onSession); },
  };
}
