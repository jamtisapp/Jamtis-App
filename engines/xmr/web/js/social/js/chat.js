/* Chat panel. One component for the global room (chat.html) and each coin's room
   (coin.html).

   The panel never trusts itself with state it could get wrong: it renders the
   server's snapshot, and when the server says the room changed (Server-Sent
   Events) it fetches the snapshot again. If the stream is unavailable it polls.
   Posting needs a session; reading does not. */
import { el } from './app.js';
import { notice } from './shell.js';
import { signIn, isSignedIn, currentWallet, authHeaders, canSign } from './session.js';
import { emojiSetFor, levelFromXp } from '../shared/xp.js';
import { checkText, MAX_CHAT_CHARS } from '../shared/chat.js';

const POLL_MS = 20000;
const FLAIR = { 'flair-rainbow': '🌈', 'flair-guardian': '🛡️', 'flair-orange': '🟠', 'flair-hood': '🧥', 'flair-gold': '🥇' };

/**
 * Mounts a chat panel into `host`.
 * @param {HTMLElement} host
 * @param {{ room: string, title?: string }} options  room is 'global' or 'coin:<mint>'
 */
export function mountChat(host, { room, title = 'Chat' }) {
  const pathName = room === 'global' ? 'global' : room.slice(5);
  const roomMint = room === 'global' ? null : room.slice(5);
  let snap = null;
  let loadError = null;
  let sending = false;
  let stream = null;
  let pollTimer = null;
  let myLevel = 1;

  host.classList.add('chat');
  const list = el('ol', { class: 'chat__list', 'aria-live': 'polite', 'aria-label': `${title} messages` });
  const status = el('p', { class: 'chat__status', role: 'status' });
  const form = el('form', { class: 'chat__form' });
  host.replaceChildren(
    el('div', { class: 'chat__head' }, el('h2', {}, title), el('span', { class: 'chat__live', 'data-live': '' }, 'connecting…')),
    list, status, form,
  );

  async function load() {
    try {
      const res = await fetch(`/api/chat/room/${pathName}`, { headers: { accept: 'application/json', ...authHeaders() } });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || `Chat is unavailable (${res.status}).`);
      snap = data;
      loadError = null;
      if (snap.accent) host.style.setProperty('--chat-accent', snap.accent);
    } catch (e) {
      loadError = e.message;
    }
    paint();
  }

  async function loadMyLevel() {
    if (!isSignedIn()) return;
    try {
      const p = await (await fetch(`/api/xp/me/${currentWallet()}`)).json();
      myLevel = levelFromXp(p.total || 0);
    } catch { /* the default emoji set still works */ }
  }

  function connect() {
    clearInterval(pollTimer);
    pollTimer = setInterval(load, POLL_MS); // backstop even while the stream is up
    if (!('EventSource' in window)) return setLive('polling');
    stream?.close();
    stream = new EventSource(`/api/chat/stream/${pathName}`);
    stream.addEventListener('ready', () => setLive('live'));
    stream.addEventListener('update', load);
    stream.onerror = () => setLive('reconnecting…');
  }

  function setLive(text) {
    const tag = host.querySelector('[data-live]');
    if (tag) { tag.textContent = text; tag.dataset.state = text; }
  }

  /* ---------- rendering ---------- */

  function paint() {
    paintList();
    paintForm();
  }

  function paintList() {
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    list.replaceChildren();
    if (loadError) {
      list.append(el('li', { class: 'chat__empty' }, loadError));
      return;
    }
    if (!snap) {
      list.append(el('li', { class: 'chat__empty' }, 'Loading…'));
      return;
    }
    if (!snap.messages.length) {
      list.append(el('li', { class: 'chat__empty' }, room === 'global'
        ? 'No messages yet. Say hello.'
        : 'No messages in this coin\'s room yet.'));
    }
    for (const m of snap.messages) list.append(row(m));
    if (atBottom || !list.dataset.scrolled) { list.scrollTop = list.scrollHeight; list.dataset.scrolled = '1'; }
  }

  function row(m) {
    const time = new Date(m.createdAt);
    const actions = el('span', { class: 'chat__actions' });
    if (!m.deleted && isSignedIn()) {
      if (m.mine || snap.canModerate) {
        actions.append(el('button', { type: 'button', class: 'chat__act', 'aria-label': 'Remove this message', onClick: () => act('delete', m) }, 'Remove'));
      }
      if (!m.mine) {
        actions.append(el('button', { type: 'button', class: 'chat__act', 'aria-label': 'Report this message', onClick: () => act('report', m) }, 'Report'));
      }
    }
    return el('li', { class: `chat__msg${m.mine ? ' is-mine' : ''}${m.deleted ? ' is-deleted' : ''}` },
      el('div', { class: 'chat__meta' },
        el('a', { class: 'chat__who', href: `checkin.html?w=${m.wallet}` },
          FLAIR[m.flair] ? el('span', { 'aria-hidden': 'true' }, `${FLAIR[m.flair]} `) : null,
          m.display),
        el('span', { class: 'chat__lvl', title: `Level ${m.level}` }, `L${m.level}`),
        el('time', { datetime: m.createdAt, title: time.toISOString() }, time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })),
        actions,
      ),
      el('p', { class: 'chat__body' }, m.deleted ? 'Message removed.' : m.body),
    );
  }

  function paintForm() {
    form.replaceChildren();
    if (snap?.readOnly) {
      form.append(el('p', { class: 'chat__note' }, 'This room is read-only.'));
      return;
    }
    if (!isSignedIn()) {
      // Native append() would print a literal "null", so only real nodes go in.
      form.append(el('p', { class: 'chat__note' }, canSign()
        ? 'Sign in to post. One signature for this visit; it does not authorize spending.'
        : 'Open this page in a Solana wallet browser to post. Anyone can read.'));
      if (canSign()) form.append(el('button', { type: 'button', class: 'xp-btn', onClick: doSignIn }, 'Sign in to chat'));
      return;
    }
    const input = el('textarea', {
      class: 'chat__input', name: 'text', rows: '2', maxlength: String(MAX_CHAT_CHARS),
      placeholder: roomMint ? 'Say something. Only this coin\'s address can be posted here.' : 'Say something. No links or addresses.',
      'aria-label': 'Message',
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
    const emoji = el('div', { class: 'chat__emoji', role: 'group', 'aria-label': 'Insert emoji' },
      ...emojiSetFor(myLevel).map((g) => el('button', { type: 'button', class: 'chat__emo', 'aria-label': `Insert ${g}`, onClick: () => { input.value += g; input.focus(); } }, g)));
    form.append(input, el('div', { class: 'chat__row' }, emoji,
      el('button', { type: 'submit', class: 'xp-btn chat__send', disabled: sending }, sending ? 'Sending…' : 'Send')));
  }

  /* ---------- actions ---------- */

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = form.querySelector('textarea');
    const text = input?.value || '';
    // Same rules as the server, checked first so a refusal is instant. The server
    // still decides; this only saves a round trip.
    const local = checkText(text, { roomMint });
    if (!local.ok && local.reason !== 'promo') { status.textContent = local.message; return; }
    sending = true; paintForm();
    try {
      const res = await fetch('/api/chat/post', {
        method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ room, text }),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 202) { status.textContent = data?.error || 'Held for a moderator.'; }
      else if (!res.ok) {
        status.textContent = data?.retryMs ? `${data.error} Try again in ${Math.ceil(data.retryMs / 1000)}s.` : (data?.error || 'Not sent.');
        if (res.status === 401) notice('Your session ended. Sign in again.');
      } else {
        status.textContent = data.gained ? `Sent. +${data.gained} XP for showing up today.` : '';
        await load();
        return;
      }
    } catch { status.textContent = 'Not sent: the network dropped. Your text is still in the box.'; }
    finally { sending = false; if (!snap) paint(); else paintForm(); }
  });

  async function act(kind, m) {
    try {
      const res = await fetch(`/api/chat/${kind}`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ room, id: m.id, reason: kind === 'report' ? 'reported from chat' : undefined }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error || 'That did not work.');
      notice(kind === 'report' ? 'Reported. A moderator will look at it.' : 'Removed.');
      if (kind === 'delete') load();
    } catch (e) { notice(e.message); }
  }

  async function doSignIn() {
    try { await signIn(); await loadMyLevel(); await load(); }
    catch (e) { notice(e.message || 'Sign-in was not completed.'); }
  }

  load().then(connect);
  return { reload: load };
}
