// jamtis terminal: pump.fun "trenches" for one pair token in three live columns (New, Graduating,
// In pools), with column filters, a pause, new-coin alerts, keyboard control and one-click Quick
// Buy. Quick Buy opens the engine's review + simulation dialog (same flow as the app's trade
// ticket); nothing is ever sent without the user pressing Sign there and approving in the wallet.
import { PAIRS, pollMs, fetchPair, fetchTicker, passes, filterOn, age } from './term-data.js';
import { wallet, quickBuy, watchDialogs } from './term-wallet.js';
import { glyph, paintGlyphs } from './glyphs.js';
import { tradeHref } from './token-links.js';
import { t, has, ready, nf } from './i18n.js';
import './prefs.js';

await ready;

const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// UI strings: app dictionary when the key exists, English otherwise (tm.* keys are not in i18n/ yet).
const L = (key, en, vars) => { let s = has(key) ? t(key) : en; if (vars) s = s.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? ''); return s; };
const COLS = ['new', 'grad', 'live'];
const COL_NAME = { new: () => L('list.new', 'New'), grad: () => L('list.grad', 'Graduating'), live: () => L('list.live', 'In pools') };
const EMPTY = {
  new: () => [L('tm.emptyNew', 'No new {q} coins right now.'), L('tm.emptyNewP', 'New launches show up here within seconds.')],
  grad: () => [L('tm.emptyGrad', 'No {q} curve is half full yet.'), L('tm.emptyGradP', 'A pump.fun curve graduates when it sells out; coins move here past 50%.')],
  live: () => [L('tm.emptyLive', 'No {q} coin is in a pool yet.'), L('tm.emptyLiveP', 'Coins land here when their curve sells out.')],
};
const DEFAULT_PRESETS = [0.05, 0.1, 0.25, 0.5];
const MAX_CARDS = 80;

/* ---------- icons not in glyphs.js ---------- */
const SV = (d, extra = '') => `<svg class="g" viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" ${extra}>${d}</svg>`;
const IC = {
  pause: SV('<path d="M9 5.5v13M15 5.5v13"/>'),
  play: SV('<path d="M8 5.5v13l10.5-6.5z"/>'),
  sound: SV('<path d="M4.5 9.5h3l4.5-4v13l-4.5-4h-3z"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>'),
  mute: SV('<path d="M4.5 9.5h3l4.5-4v13l-4.5-4h-3z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>'),
  flash: SV('<path d="M12 3.5v2.5M12 18v2.5M3.5 12H6M18 12h2.5M6 6l1.8 1.8M16.2 16.2 18 18M6 18l1.8-1.8M16.2 7.8 18 6"/><circle cx="12" cy="12" r="3"/>'),
  keys: SV('<rect x="3" y="6.5" width="18" height="11" rx="1.5"/><path d="M7 10h.01M10.5 10h.01M14 10h.01M17.5 10h.01M7.5 14h9"/>'),
  filter: SV('<path d="M4 6h16M7 12h10M10 18h4"/>'),
  edit: SV('<path d="M4.5 19.5h4l10-10-4-4-10 10z"/><path d="m13 7 4 4"/>'),
  bolt: SV('<path d="M13 3 5.5 13.5H11L10 21l7.5-10.5H12z" fill="currentColor" stroke="none"/>'),
  term: SV('<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="m7 9.5 3 2.5-3 2.5M12.5 15h4.5"/>'),
  x: SV('<path d="M5 4.5h3.2l10.8 15h-3.2zM18.6 4.5 13.5 10.4M10.5 13.6 5.4 19.5"/>'),
  tg: SV('<path d="m20.5 4.5-17 6.6 5.3 2 2 6.4 3-3.9 4.6 3.4z"/><path d="m8.8 13.1 8.2-5.6-5.9 7.1"/>'),
  web: glyph('globe'),
};

/* ---------- state + prefs ---------- */
const PREFS = 'jamtis.terminal.v1';
const saved = (() => { try { return JSON.parse(localStorage.getItem(PREFS) || '{}') || {}; } catch { return {}; } })();
const okPreset = (v) => Number.isFinite(+v) && +v > 0 && +v <= 100;
const cleanF = (f) => ({ minMcap: Math.max(0, +f?.minMcap || 0), minHolders: Math.max(0, Math.round(+f?.minHolders || 0)), socials: f?.socials === true });
const st = {
  pair: PAIRS[new URLSearchParams(location.search).get('quote')] ? new URLSearchParams(location.search).get('quote') : PAIRS[saved.pair] ? saved.pair : 'wxmr',
  presets: Array.isArray(saved.presets) && saved.presets.length === 4 && saved.presets.every(okPreset) ? saved.presets.map(Number) : DEFAULT_PRESETS.slice(),
  sel: Number.isInteger(saved.sel) && saved.sel >= 0 && saved.sel < 4 ? saved.sel : 1,
  filters: Object.fromEntries(COLS.map((c) => [c, cleanF(saved.filters?.[c])])),
  sound: saved.sound === true, flash: saved.flash === true,
  show: Array.isArray(saved.show) && saved.show.length === 2 && saved.show.every((c) => COLS.includes(c)) && saved.show[0] !== saved.show[1] ? saved.show : ['new', 'grad'],
  tab: COLS.includes(saved.tab) ? saved.tab : 'new',
  paused: false, q: '',
  data: {}, // pair -> { cards, cols, at, stale, error, source } (last applied)
  pending: null, pendingNew: 0,
  errors: {}, // pair -> Error from the last poll
  seen: {}, // pair -> Set of mints seen
  cur: null, // { col, mint } hovered / focused card
  ticker: null,
};
const save = () => { try { localStorage.setItem(PREFS, JSON.stringify({ pair: st.pair, presets: st.presets, sel: st.sel, filters: st.filters, sound: st.sound, flash: st.flash, show: st.show, tab: st.tab })); } catch {} };
const pair = () => PAIRS[st.pair];
const mqTab = matchMedia('(max-width: 1180px) and (min-width: 768px)');
const mqMob = matchMedia('(max-width: 767px)');
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const priv = () => document.body.classList.contains('priv-on');

/* ---------- formatting (same rules as js/app.js) ---------- */
const fin = (v) => v != null && Number.isFinite(+v);
function compact(v, base = {}) {
  const f = nf({ ...base, notation: 'compact', maximumFractionDigits: v >= 1e6 ? 2 : 1 });
  return f.formatToParts(v).some((p) => p.type === 'compact') ? f.format(v) : nf({ ...base, maximumFractionDigits: 0 }).format(v);
}
const usd = (v) => {
  if (!fin(v)) return '—';
  v = +v;
  if (v >= 1000) return compact(v, { style: 'currency', currency: 'USD' });
  const d = v < 10 ? 2 : 0;
  return nf({ style: 'currency', currency: 'USD', minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
};
const cint = (v) => !fin(v) ? '—' : +v >= 10_000 ? compact(+v) : nf({ maximumFractionDigits: 0 }).format(Math.round(+v));
const pct = (v) => !fin(v) ? '—' : nf({ style: 'percent', signDisplay: 'exceptZero', minimumFractionDigits: Math.abs(v) >= 100 ? 0 : 1, maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 1 }).format(v / 100);
const cls = (v) => !fin(v) || +v === 0 ? '' : v < 0 ? 'down' : 'up';
const sol = (v) => nf({ maximumFractionDigits: 4 }).format(v);
const initials = (c) => esc(String(c.symbol || c.name || '?').slice(0, 2).toUpperCase());
const short = (a) => a ? a.slice(0, 4) + '…' + a.slice(-4) : '';
// Some icon hosts refuse cross-origin loads; fall back to the ticker initials.
document.addEventListener('error', (e) => { const img = e.target; if (img.tagName === 'IMG' && img.dataset.i != null) img.replaceWith(document.createTextNode(img.dataset.i)); }, true);

/* ---------- toast ---------- */
function toast(msg) {
  let n = $('#toast');
  if (!n) { n = document.createElement('p'); n.id = 'toast'; n.className = 'toast'; n.setAttribute('role', 'status'); document.body.append(n); }
  n.textContent = msg; clearTimeout(toast.t); toast.t = setTimeout(() => n.remove(), 5000);
}

/* ---------- static chrome ---------- */
$('#pre-edit').innerHTML = IC.edit;
$('#keys').innerHTML = IC.keys;
$('#tb-term').innerHTML = IC.term;
$$('.fbtn').forEach((b) => { b.innerHTML = IC.filter; });
paintGlyphs();

function paintPair() {
  document.body.dataset.m = pair().m;
  document.body.dataset.q = st.pair;
  $$('.tpair button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.q === st.pair)));
}
function paintPresets() {
  $('#presets').innerHTML = st.presets.map((v, i) => `<button type="button" class="chip n" data-i="${i}" aria-pressed="${i === st.sel}" title="${esc(L('tm.presetKey', 'Key {k}', { k: i + 1 }))}" aria-keyshortcuts="${i + 1}"><span class="priv">${esc(sol(v))}</span></button>`).join('') + '<span class="unit muted">SOL</span>';
}
function paintToggles() {
  const p = $('#pause');
  p.innerHTML = st.paused ? IC.play : IC.pause;
  p.setAttribute('aria-pressed', String(st.paused));
  p.setAttribute('aria-label', st.paused ? L('tm.resume', 'Resume live updates') : L('tm.pause', 'Pause live updates'));
  p.title = p.getAttribute('aria-label') + ' (P)';
  $('#sound').innerHTML = st.sound ? IC.sound : IC.mute;
  $('#sound').setAttribute('aria-pressed', String(st.sound));
  $('#flash').innerHTML = IC.flash;
  $('#flash').setAttribute('aria-pressed', String(st.flash));
}

/* ---------- columns visible per layout ---------- */
const layout = () => mqMob.matches ? 'mob' : mqTab.matches ? 'tab' : 'desk';
function paintLayout() {
  const lay = layout();
  document.body.dataset.lay = lay;
  const vis = lay === 'mob' ? [st.tab] : lay === 'tab' ? st.show : COLS;
  for (const s of $$('.col')) s.hidden = !vis.includes(s.dataset.col);
  $$('#ttabs button').forEach((b) => b.setAttribute('aria-pressed', String(vis.includes(b.dataset.col))));
}
mqTab.addEventListener('change', paintLayout);
mqMob.addEventListener('change', paintLayout);
$('#ttabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-col]'); if (!b) return;
  const c = b.dataset.col;
  if (layout() === 'mob') st.tab = c;
  // Tablet shows two columns: tapping a hidden one swaps out the one shown longest.
  else if (!st.show.includes(c)) st.show = [st.show[1], c];
  save(); paintLayout();
  $(`.col[data-col="${c}"] .list`)?.scrollTo({ top: 0 });
});

/* ---------- banner ---------- */
function banner() {
  const b = $('#banner'), d = st.data[st.pair], err = st.errors[st.pair], q = pair().label;
  if (!d) {
    if (err) { b.className = 'status warn'; b.textContent = L('status.unavailable', '{m} market data unavailable · retrying', { m: pair().name }); }
    else { b.className = 'status'; b.textContent = L('status.loading', 'Loading {m} markets…', { m: pair().name }); }
    return;
  }
  if (st.paused) { b.className = 'status warn'; b.textContent = L('tm.paused', 'Paused · live updates on hold') + (st.pendingNew ? ' · ' + L('tm.pendingNew', '{n} new', { n: st.pendingNew }) : '') + ' · ' + L('tm.resumeHint', 'press P to resume'); return; }
  b.className = 'status live';
  b.textContent = L('status.live', 'Live · Solana mainnet · {q} pairs', { q }) + (d.stale || err ? ' · ' + L('status.stale', 'stale, retrying') : '');
}

/* ---------- cards ---------- */
const matchQ = (c) => {
  if (!st.q) return true;
  const q = st.q.toLowerCase();
  return c.symbol.toLowerCase().includes(q) || c.name.toLowerCase().includes(q) || (q.length >= 4 && c.mint.toLowerCase().startsWith(q));
};
function av(c) {
  return !priv() && c.icon ? `<img src="${esc(c.icon)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-i="${initials(c)}">` : initials(c);
}
function tags(c) {
  let s = '';
  if (c.ours) s += '<span class="tag ours">JAMTIS</span>';
  const pad = c.pad || (c.stage === 'curve' ? 'pump.fun' : c.dex);
  if (pad) s += `<span class="tag">${esc(String(pad).toUpperCase().slice(0, 12))}</span>`;
  if (c.crash) s += `<span class="tag down" title="${esc(c.crash)}">CRASH</span>`;
  return s;
}
function socials(c) {
  const out = [];
  if (c.links.x) out.push(`<a href="${esc(c.links.x)}" target="_blank" rel="noopener noreferrer" aria-label="${esc(c.symbol)} on X" title="X">${IC.x}</a>`);
  if (c.links.telegram) out.push(`<a href="${esc(c.links.telegram)}" target="_blank" rel="noopener noreferrer" aria-label="${esc(c.symbol)} on Telegram" title="Telegram">${IC.tg}</a>`);
  if (c.links.website) out.push(`<a href="${esc(c.links.website)}" target="_blank" rel="noopener noreferrer" aria-label="${esc(c.symbol)} website" title="Website">${IC.web}</a>`);
  if (c.url) out.push(`<a href="${esc(c.url)}" target="_blank" rel="noopener noreferrer" aria-label="${esc(c.symbol)} on DexScreener" title="DexScreener">${glyph('ext')}</a>`);
  return out.join('');
}
function card(c, col) {
  const amt = st.presets[st.sel];
  const bonded = c.stage === 'pool' ? `<span class="bond pool"><span class="bar"><i style="width:100%"></i></span><span class="n">${esc(L('row.pool', 'Pool'))}</span></span>`
    : c.bonded == null ? `<span class="bond"><span class="bar"><i style="width:0"></i></span><span class="n muted">—</span></span>`
    : `<span class="bond"><span class="bar"><i style="width:${c.bonded.toFixed(1)}%"></i></span><span class="n">${esc(nf({ maximumFractionDigits: c.bonded >= 10 ? 0 : 1 }).format(c.bonded))}%</span></span>`;
  return `<span class="av">${av(c)}</span>
    <div class="cm">
      <div class="r1"><a class="nm" href="${esc(tradeHref(c.mint, st.pair))}" title="Open ${esc(c.name)} chart and trading">${esc(c.name)}</a><span class="tk">${esc(c.symbol)}</span><span class="age n" title="${esc(L('th.age', 'Age'))}">${esc(age(c.createdAt))}</span></div>
      <div class="r2">${tags(c)}<span class="soc">${socials(c)}</span></div>
      <div class="r3"><span class="kv"><small>MC</small><b class="n">${usd(c.mcap)}</b></span><span class="chg ${cls(c.ch5)}" title="5m"><small>5m</small>${pct(c.ch5)}</span>${fin(c.holders) ? `<span class="kv" title="${esc(L('th.holders', 'Holders'))}"><small>H</small><b class="n">${cint(c.holders)}</b></span>` : ''}${fin(c.txns) ? `<span class="kv" title="${esc(L('tm.txns', 'Transactions, 24h'))}"><small>TX</small><b class="n">${cint(c.txns)}</b></span>` : ''}</div>
      ${bonded}
    </div>
    <button class="qb" type="button" data-buy aria-label="${esc(L('tm.qbAria', 'Quick buy {s} for {a} SOL: opens a review', { s: c.symbol, a: sol(amt) }))}">${IC.bolt}<span class="priv n">${esc(sol(amt))}</span></button>`;
}
const skeleton = () => Array.from({ length: 6 }, () => `<div class="card sk" aria-hidden="true"><span class="av"></span><div class="cm"><span class="skel" style="width:60%"></span><span class="skel" style="width:40%;margin-top:8px"></span><span class="skel" style="width:80%;margin-top:8px"></span></div></div>`).join('');
const emptyBox = (gl, title, p, btn = '') => `<div class="empty-state"><span class="gl">${gl}</span><b>${esc(title)}</b><p>${esc(p)}</p>${btn}</div>`;

const nodes = { new: new Map(), grad: new Map(), live: new Map() }; // mint -> { el, html }
function renderCol(col, fresh) {
  const sec = $(`.col[data-col="${col}"]`), list = $('.list', sec), d = st.data[st.pair], err = st.errors[st.pair];
  const f = st.filters[col], fon = filterOn(f);
  $('.fon', sec).hidden = !fon;
  $('.fbtn', sec).classList.toggle('on', fon);
  const all = d ? d.cols[col] : [];
  const rows = all.filter((c) => matchQ(c) && passes(c, f)).slice(0, MAX_CARDS);
  $$(`[data-ct="${col}"]`).forEach((x) => { x.textContent = d ? (rows.length < all.length ? `${rows.length}/${all.length}` : String(all.length)) : ''; });
  list.setAttribute('aria-busy', String(!d && !err));
  const clear = () => { nodes[col].clear(); };
  if (!d) { clear(); list.innerHTML = err ? emptyBox(glyph('refresh'), L('empty.unavailable', '{m} market data is unavailable right now.', { m: pair().name }), L('empty.unavailableP', 'Retrying every few seconds. Nothing is wrong with your funds.')) : skeleton(); return; }
  if (!rows.length) {
    clear();
    if (all.length) list.innerHTML = emptyBox(glyph('search'), L('tm.hidden', '{n} coins hidden', { n: all.length }), st.q ? L('tm.hiddenQ', 'Nothing here matches “{q}”.', { q: st.q }) : L('tm.hiddenF', 'Your filters for this column hide every coin.'), `<button class="btn ghost sm" type="button" data-reset="${col}">${esc(st.q ? L('tm.clearSearch', 'Clear search') : L('tm.resetF', 'Reset filters'))}</button>`);
    else { const [a, b] = EMPTY[col](); list.innerHTML = emptyBox(glyph('launch'), a.replace('{q}', pair().label), b, `<a class="btn ghost sm" href="app.html#launch">${esc(L('empty.launch', 'Launch a coin'))}</a>`); }
    return;
  }
  // Keyed update: keep each card's element so focus and hover survive a refresh.
  const act = document.activeElement, focusMint = act?.closest?.('.card')?.dataset.mint, focusBuy = !!act?.matches?.('[data-buy]');
  if (list.querySelector('.empty-state, .sk')) list.textContent = '';
  const keep = new Set();
  let prev = null;
  for (const c of rows) {
    keep.add(c.mint);
    let n = nodes[col].get(c.mint);
    const html = card(c, col);
    if (!n) {
      const el = document.createElement('article');
      el.className = 'card'; el.tabIndex = 0; el.dataset.mint = c.mint; el.dataset.col = col; el.setAttribute('role', 'listitem');
      n = { el, html: '' }; nodes[col].set(c.mint, n);
      if (fresh?.has(c.mint) && st.flash && !reduced()) { el.classList.add('fresh'); setTimeout(() => el.classList.remove('fresh'), 2400); }
    }
    if (n.html !== html) { n.el.innerHTML = html; n.html = html; }
    n.el.setAttribute('aria-label', `${c.name} ${c.symbol}`);
    n.el.classList.toggle('cur', st.cur?.mint === c.mint && st.cur?.col === col);
    const want = prev ? prev.nextSibling : list.firstChild;
    if (want !== n.el) list.insertBefore(n.el, want);
    prev = n.el;
  }
  for (const [m, n] of nodes[col]) if (!keep.has(m)) { n.el.remove(); nodes[col].delete(m); }
  if (focusMint && nodes[col].has(focusMint) && !list.contains(document.activeElement)) {
    const el = nodes[col].get(focusMint).el; (focusBuy ? $('[data-buy]', el) : el).focus({ preventScroll: true });
  }
}
function render(fresh) {
  banner();
  for (const col of COLS) renderCol(col, fresh);
}

/* ---------- live data ---------- */
let audio = null;
function beep() {
  try {
    audio ||= new AudioContext();
    const o = audio.createOscillator(), g = audio.createGain(), t0 = audio.currentTime;
    o.type = 'sine'; o.frequency.setValueAtTime(880, t0); o.frequency.exponentialRampToValueAtTime(1320, t0 + .08);
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(0.08, t0 + .01); g.gain.exponentialRampToValueAtTime(0.0001, t0 + .18);
    o.connect(g).connect(audio.destination); o.start(t0); o.stop(t0 + .2);
  } catch {}
}
function newMints(key, cards) {
  const seen = st.seen[key], fresh = new Set();
  if (!seen) { st.seen[key] = new Set(cards.map((c) => c.mint)); return fresh; }
  for (const c of cards) if (!seen.has(c.mint)) { fresh.add(c.mint); seen.add(c.mint); }
  return fresh;
}
function apply(key, d) {
  const fresh = newMints(key, d.cards);
  st.data[key] = d;
  if (key !== st.pair) return;
  if (fresh.size && st.sound) beep();
  render(fresh);
}

let timer = 0, gen = 0;
async function tick() {
  clearTimeout(timer);
  const mine = ++gen, key = st.pair;
  try {
    const d = await fetchPair(key);
    if (d.fixture) throw new Error('Offline snapshot, not live data.');
    delete st.errors[key];
    if (mine === gen || key !== st.pair) {
      if (st.paused && st.data[key]) { st.pending = { key, d }; st.pendingNew = d.cards.filter((c) => !st.seen[key]?.has(c.mint)).length; banner(); }
      else apply(key, d);
    }
  } catch (e) {
    st.errors[key] = e;
    if (key === st.pair) render();
  }
  if (mine === gen) timer = setTimeout(tick, document.hidden ? pollMs() * 4 : pollMs());
}

document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });

async function tickTicker() {
  try { st.ticker = await fetchTicker(); paintWallet(); } catch {}
  setTimeout(tickTicker, 30_000);
}

function setPaused(on) {
  st.paused = on;
  if (!on && st.pending) { const { key, d } = st.pending; st.pending = null; apply(key, d); }
  st.pendingNew = 0;
  paintToggles(); banner();
}

/* ---------- wallet ---------- */
let W = { address: null, sol: null };
function paintWallet() {
  const btn = $('#connect');
  btn.textContent = W.address ? short(W.address) : L('wallet.connect', 'Connect');
  btn.classList.toggle('primary', !W.address); btn.classList.toggle('ghost', !!W.address);
  btn.title = L(W.address ? 'wallet.connectedTitle' : 'wallet.connectTitle', W.address ? 'Connected. Click to disconnect.' : 'Connect Phantom or Solflare');
  const bal = $('.bal');
  bal.hidden = !W.address;
  if (W.address) {
    $('#bal-sol').textContent = W.sol == null ? '— SOL' : nf({ minimumFractionDigits: 4, maximumFractionDigits: 4 }).format(W.sol) + ' SOL';
    const su = st.ticker?.sol;
    $('#bal-usd').textContent = W.sol != null && su ? usd(W.sol * su) : '';
  }
}
const wal = wallet({ onChange: (w) => { W = w; paintWallet(); }, toast, t: (k) => L(k, k === 'toast.noWallet' ? 'No Solana wallet found. Install Phantom or Solflare, or open this page in its browser.' : 'Wallet connection was cancelled.') });
$('#connect').addEventListener('click', () => wal.toggle($('#connect')));
$('#privbtn').addEventListener('click', () => {
  const on = !priv();
  document.body.classList.toggle('priv-on', on);
  $('#privbtn').setAttribute('aria-pressed', String(on));
  for (const col of COLS) for (const n of nodes[col].values()) n.html = ''; // re-render icons (privacy mode loads no coin images)
  render();
});
watchDialogs();

/* ---------- quick buy ---------- */
function findCard(col, mint) { return st.data[st.pair]?.cols[col]?.find((c) => c.mint === mint) || null; }
let buying = false;
function buy(col, mint, btn) {
  const c = findCard(col, mint);
  if (!c || buying) return;
  if (document.querySelector('dialog.lp-dialog[open]')) return;
  const amt = st.presets[st.sel];
  buying = true; btn?.setAttribute('aria-busy', 'true');
  quickBuy(c, pair(), amt)
    .catch(() => toast(L('tr.engine', 'The trade engine is not available on this server.')))
    .finally(() => { buying = false; btn?.removeAttribute('aria-busy'); });
}

/* ---------- events ---------- */
$('.tpair').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-q]'); if (!b || b.dataset.q === st.pair) return;
  st.pair = b.dataset.q; st.cur = null; st.pending = null; st.pendingNew = 0;
  for (const col of COLS) { nodes[col].clear(); $(`.col[data-col="${col}"] .list`).textContent = ''; }
  save(); paintPair(); render(); tick();
});
$('#presets').addEventListener('click', (e) => { const b = e.target.closest('button[data-i]'); if (b) selPreset(+b.dataset.i); });
function selPreset(i) {
  if (!(i >= 0 && i < 4)) return;
  st.sel = i; save(); paintPresets();
  for (const col of COLS) for (const n of nodes[col].values()) n.html = '';
  render();
}
$('#pause').addEventListener('click', () => setPaused(!st.paused));
$('#sound').addEventListener('click', () => { st.sound = !st.sound; save(); paintToggles(); if (st.sound) beep(); });
$('#flash').addEventListener('click', () => { st.flash = !st.flash; save(); paintToggles(); });

let qT = 0;
$('#q').addEventListener('input', (e) => { clearTimeout(qT); qT = setTimeout(() => { st.q = e.target.value.trim(); render(); }, 120); });

$('#main').addEventListener('click', (e) => {
  const r = e.target.closest('[data-reset]');
  if (r) { if (st.q) { st.q = ''; $('#q').value = ''; } else { st.filters[r.dataset.reset] = cleanF({}); save(); fillFilter(r.dataset.reset); } render(); return; }
  const b = e.target.closest('[data-buy]');
  if (b) { const el = b.closest('.card'); buy(el.dataset.col, el.dataset.mint, b); return; }
  const card = e.target.closest('.card[data-mint]');
  if (card && !e.target.closest('a,button,input,select') && !getSelection()?.toString()) location.href = tradeHref(card.dataset.mint, st.pair);
});
const setCur = (el) => {
  if (!el) return;
  const next = { col: el.dataset.col, mint: el.dataset.mint };
  if (st.cur?.mint === next.mint && st.cur?.col === next.col) return;
  $$('.card.cur').forEach((x) => x.classList.remove('cur'));
  st.cur = next; el.classList.add('cur');
};
$('#main').addEventListener('mouseover', (e) => setCur(e.target.closest('.card[data-mint]')));
$('#main').addEventListener('focusin', (e) => setCur(e.target.closest('.card[data-mint]')));

/* ---------- column filters ---------- */
function fillFilter(col) {
  const f = st.filters[col], form = $(`#f-${col}`);
  form.innerHTML = `<label class="fl"><span>${esc(L('tm.minMcap', 'Min market cap (USD)'))}</span><input name="minMcap" type="number" min="0" step="1000" inputmode="numeric" value="${f.minMcap || ''}" placeholder="0"></label>
    <label class="fl"><span>${esc(L('tm.minHolders', 'Min holders'))}</span><input name="minHolders" type="number" min="0" step="1" inputmode="numeric" value="${f.minHolders || ''}" placeholder="0"></label>
    <label class="ck"><input name="socials" type="checkbox"${f.socials ? ' checked' : ''}><span>${esc(L('tm.socials', 'Hide coins with no socials'))}</span></label>
    <div class="fa"><button class="btn ghost sm" type="button" data-freset>${esc(L('tm.reset', 'Reset'))}</button><button class="btn primary sm" type="submit">${esc(L('tm.done', 'Done'))}</button></div>`;
}
function closeFilters(except) {
  for (const form of $$('.fpop')) if (form !== except && !form.hidden) { form.hidden = true; $(`.fbtn[aria-controls="${form.id}"]`).setAttribute('aria-expanded', 'false'); }
}
COLS.forEach((col) => {
  fillFilter(col);
  const form = $(`#f-${col}`), btn = $(`.fbtn[aria-controls="f-${col}"]`);
  btn.addEventListener('click', () => {
    const open = form.hidden;
    closeFilters(form);
    form.hidden = !open; btn.setAttribute('aria-expanded', String(open));
    if (open) form.querySelector('input')?.focus();
  });
  const read = () => { st.filters[col] = cleanF({ minMcap: form.elements.minMcap.value, minHolders: form.elements.minHolders.value, socials: form.elements.socials.checked }); save(); renderCol(col); };
  form.addEventListener('input', read);
  form.addEventListener('submit', (e) => { e.preventDefault(); read(); form.hidden = true; btn.setAttribute('aria-expanded', 'false'); btn.focus(); });
  form.addEventListener('click', (e) => { if (e.target.closest('[data-freset]')) { st.filters[col] = cleanF({}); save(); fillFilter(col); renderCol(col); } });
});
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.fpop, .fbtn')) closeFilters(); });

/* ---------- presets editor ---------- */
function editPresets() {
  const d = document.createElement('dialog');
  d.className = 'picker tm-pre';
  d.setAttribute('aria-label', L('tm.editPre', 'Quick buy amounts'));
  d.innerHTML = `<form method="dialog"><div class="pk-h"><b>${esc(L('tm.editPre', 'Quick buy amounts'))}</b><button type="button" data-x aria-label="${esc(L('ap.close', 'Close'))}">${glyph('x')}</button></div>
    <div class="pre-grid">${st.presets.map((v, i) => `<label><span class="eyebrow">${i + 1}</span><input class="n" name="p${i}" type="number" min="0.001" max="100" step="any" inputmode="decimal" required value="${v}" aria-label="${esc(L('tm.preN', 'Preset {n} in SOL', { n: i + 1 }))}"><span class="muted">SOL</span></label>`).join('')}</div>
    <p class="pk-note">${esc(L('tm.preNote', 'Quick Buy spends this much SOL. It always opens a review with a simulation first; nothing is sent until you sign in your wallet.'))}</p>
    <div class="fa"><button class="btn ghost sm" type="button" data-def>${esc(L('tm.defaults', 'Defaults'))}</button><button class="btn primary sm" type="submit">${esc(L('tm.save', 'Save'))}</button></div></form>`;
  document.body.append(d);
  const form = $('form', d);
  d.addEventListener('click', (e) => {
    if (e.target === d || e.target.closest('[data-x]')) d.close();
    if (e.target.closest('[data-def]')) DEFAULT_PRESETS.forEach((v, i) => { form.elements['p' + i].value = v; });
  });
  form.addEventListener('submit', (e) => {
    const vals = [0, 1, 2, 3].map((i) => +form.elements['p' + i].value);
    if (!vals.every(okPreset)) { e.preventDefault(); toast(L('tm.preBad', 'Each amount must be above 0 and at most 100 SOL.')); return; }
    st.presets = vals; save(); paintPresets(); for (const col of COLS) for (const n of nodes[col].values()) n.html = ''; render();
  });
  d.addEventListener('close', () => { d.remove(); $('#pre-edit').focus(); });
  d.showModal();
  form.elements.p0.focus(); form.elements.p0.select();
}
$('#pre-edit').addEventListener('click', editPresets);

/* ---------- keyboard ---------- */
const KEYS = [['/', () => L('tm.kSearch', 'Search')], ['1–4', () => L('tm.kPreset', 'Pick a quick buy amount')], ['B', () => L('tm.kBuy', 'Quick buy the hovered coin (opens a review)')], ['J / K', () => L('tm.kMove', 'Next / previous coin')], ['H / L', () => L('tm.kCol', 'Previous / next column')], ['P', () => L('tm.kPause', 'Pause or resume live updates')], ['Esc', () => L('tm.kEsc', 'Close, clear search, deselect')], ['?', () => L('tm.kHelp', 'This list')]];
function openKeys() {
  const d = document.createElement('dialog');
  d.className = 'picker';
  d.setAttribute('aria-label', L('tm.keys', 'Keyboard shortcuts'));
  d.innerHTML = `<div class="pk-h"><b>${esc(L('tm.keys', 'Keyboard shortcuts'))}</b><button type="button" data-x aria-label="${esc(L('ap.close', 'Close'))}">${glyph('x')}</button></div><dl class="keys">${KEYS.map(([k, v]) => `<dt><kbd>${esc(k)}</kbd></dt><dd>${esc(v())}</dd>`).join('')}</dl>`;
  document.body.append(d);
  d.addEventListener('click', (e) => { if (e.target === d || e.target.closest('[data-x]')) d.close(); });
  d.addEventListener('close', () => { d.remove(); $('#keys').focus(); });
  d.showModal();
  $('[data-x]', d).focus();
}
$('#keys').addEventListener('click', openKeys);

const visibleCols = () => COLS.filter((c) => !$(`.col[data-col="${c}"]`).hidden);
const cardsIn = (col) => $$(`.col[data-col="${col}"] .card[data-mint]`);
const goTo = (el) => { el.focus({ preventScroll: true }); el.scrollIntoView({ block: 'nearest', behavior: reduced() ? 'auto' : 'smooth' }); setCur(el); };
function move(dir) {
  const cols = visibleCols();
  const col = st.cur && cols.includes(st.cur.col) ? st.cur.col : cols.find((c) => cardsIn(c).length);
  if (!col) return;
  const list = cardsIn(col);
  if (!list.length) return;
  const i = list.findIndex((el) => el.dataset.mint === st.cur?.mint && st.cur?.col === col);
  goTo(list[i < 0 ? 0 : Math.max(0, Math.min(list.length - 1, i + dir))]);
}
// h / l: the nearest visible column in that direction that has coins.
function moveCol(dir) {
  const cols = visibleCols();
  let i = st.cur ? cols.indexOf(st.cur.col) : dir > 0 ? -1 : cols.length;
  for (i += dir; i >= 0 && i < cols.length; i += dir) { const first = cardsIn(cols[i])[0]; if (first) { goTo(first); return; } }
}
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (document.querySelector('dialog[open]')) return; // dialogs handle their own keys
  const tag = e.target.tagName, typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable;
  if (e.key === 'Escape') {
    const open = $$('.fpop').find((f) => !f.hidden);
    if (open) { closeFilters(); $(`.fbtn[aria-controls="${open.id}"]`).focus(); return; }
    if (e.target.id === 'q') { if (e.target.value) { e.target.value = ''; st.q = ''; render(); } else e.target.blur(); return; }
    if (st.cur) { $$('.card.cur').forEach((x) => x.classList.remove('cur')); st.cur = null; document.activeElement?.blur?.(); }
    return;
  }
  if (typing) return;
  const k = e.key;
  if (k === '/') { e.preventDefault(); $('#q').focus(); $('#q').select(); return; }
  if (k === '?') { e.preventDefault(); openKeys(); return; }
  if (/^[1-4]$/.test(k)) { selPreset(+k - 1); toast(L('tm.preSel', 'Quick buy: {a} SOL', { a: sol(st.presets[st.sel]) })); return; }
  if (k === 'j' || (k === 'ArrowDown' && e.target.closest?.('.card'))) { e.preventDefault(); move(1); return; }
  if (k === 'k' || (k === 'ArrowUp' && e.target.closest?.('.card'))) { e.preventDefault(); move(-1); return; }
  if (k === 'h') { moveCol(-1); return; }
  if (k === 'l') { moveCol(1); return; }
  if (k === 'p') { setPaused(!st.paused); return; }
  if (k === 'b') {
    if (!st.cur) { toast(L('tm.hoverFirst', 'Hover or select a coin first (J / K).')); return; }
    const el = nodes[st.cur.col].get(st.cur.mint)?.el;
    buy(st.cur.col, st.cur.mint, el && $('[data-buy]', el));
    return;
  }
  if (k === 'Enter' && e.target.matches?.('.card')) { e.preventDefault(); location.href = tradeHref(e.target.dataset.mint, st.pair); }
});

/* ---------- boot ---------- */
paintPair(); paintPresets(); paintToggles(); paintLayout(); paintWallet(); render();
tick(); tickTicker();
wal.connect({ silent: true });
// Ages tick between polls.
setInterval(() => { if (!document.hidden && !st.paused) { for (const col of COLS) for (const n of nodes[col].values()) n.html = ''; render(); } }, 15_000);
