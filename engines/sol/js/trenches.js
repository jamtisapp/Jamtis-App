/* Solana side terminal (terminal.html): wXMR pairs on pump.fun in three columns,
 * a risk panel on every coin, and a quick buy that is quoted by Jupiter,
 * checked and simulated, then signed by YOUR wallet. This site never holds a
 * key and never signs for you.
 *
 * Data: /api/trenches and /api/ticker on this server (it fetches DexScreener,
 * Jupiter and Solana RPC). The page itself calls no one else, except coin
 * images, which privacy mode turns off. Rules: shared/trenches.js (tested). */

import { XMR_ORIGIN } from './shell.js';
import { DEFAULT_CONFIRM_ABOVE, FILTER_FIELDS, IMPACT, SLIP, age, buyGate, clampSlippage, cleanFilter, columnAmount, columns, decodeFilter, encodeFilter, fireAlerts, fmtDate, fmtNum, fmtPct, fmtUsd, formatUnits, keyAction, matches, moonPath, parseWxmr, passesFilter, risk, sanitizeIds, sanitizePresets, thenNow } from '../shared/trenches.js';

const WXMR = 'WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp';
// The Monero side's origin comes from one constant (js/shell.js). Empty: no link yet.
const PAD = XMR_ORIGIN;
const padTerminal = PAD ? PAD + '/terminal.html' : null;
const POLL_MS = 10_000;
const PREFS = 'moonero.sol-trenches.v1';
const COLS = [
  ['fresh', 'New pairs', 'Newest wXMR pairs on pump.fun'],
  ['close', 'Close to graduating', 'Curve half full or more, closest first'],
  ['graduated', 'Graduated', 'Left the curve for a pool in the last 24 hours'],
];
const EMPTY = {
  fresh: ['No new wXMR pair right now.', 'New launches show up here within seconds.'],
  close: ['No curve is half full yet.', 'A pump.fun curve graduates when it sells out; coins move here past 50%.'],
  graduated: ['No coin graduated in the last 24 hours.', 'Older graduates are still searchable.'],
};

const root = document.getElementById('trenches');
const S = { view: null, at: 0, ms: 0, error: '', failures: 0, query: '', mobileCol: 'fresh', col: 0, idx: 0, busy: new Set(), ticker: null, prefs: loadPrefs() };

function loadPrefs() {
  let p = {};
  try { p = JSON.parse(localStorage.getItem(PREFS) ?? '{}') ?? {}; } catch {}
  let confirmAbove = DEFAULT_CONFIRM_ABOVE;
  try { confirmAbove = formatUnits(parseWxmr(p.confirmAbove ?? DEFAULT_CONFIRM_ABOVE), 12, 12); } catch {}
  return { presets: sanitizePresets(p.presets), sel: Number.isInteger(p.sel) && p.sel >= 0 && p.sel < 4 ? p.sel : 0, slippage: clampSlippage(p.slippage ?? SLIP.DEFAULT), confirmAbove, privacy: p.privacy === true, hideRisky: p.hideRisky === true, colSel: Object.fromEntries(['fresh', 'close', 'graduated'].filter((k) => Number.isInteger(p.colSel?.[k]) && p.colSel[k] >= 0 && p.colSel[k] < 4).map((k) => [k, p.colSel[k]])), watch: sanitizeIds(p.watch), alerts: (Array.isArray(p.alerts) ? p.alerts : []).filter((a) => sanitizeIds([a?.id]).length && ['close', 'graduated', 'above', 'below', 'crash'].includes(a.kind) && (!['above', 'below'].includes(a.kind) || Number(a.level) > 0)).slice(0, 100).map((a) => ({ id: a.id, kind: a.kind, ...(a.level ? { level: Number(a.level) } : {}) })), notify: p.notify === true, filter: cleanFilter(p.filter ?? {}), saved: (Array.isArray(p.saved) ? p.saved : []).map(cleanFilter).filter((f) => f.name).slice(0, 12) };
}
const savePrefs = () => { try { localStorage.setItem(PREFS, JSON.stringify(S.prefs)); } catch {} };

/* ------------------------------------------------------------------ helpers */

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of kids.flat()) if (c != null && c !== false) n.append(c.nodeType ? c : document.createTextNode(String(c)));
  return n;
}
const $ = (s) => root.querySelector(s);
const NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}, ...kids) => { const n = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); n.append(...kids); return n; };
const ICON = { bolt: 'M13 2 4 14h7l-1 8 9-12h-7z', search: 'M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14 M20 20l-4-4', eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6', help: 'M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.8.4-1 1-1 1.7v.5 M12 17h.01', user: 'M12 12a4 4 0 1 0 0-8a4 4 0 1 0 0 8 M4 21c1-4 4-6 8-6s7 2 8 6', shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z', sliders: 'M4 6h10 M18 6h2 M4 12h4 M12 12h8 M4 18h12 M20 18h0 M14 4v4 M8 10v4 M16 16v4', filter: 'M4 5h16l-6 8v5l-4 2v-7z', bell: 'M6 16V11a6 6 0 0 1 12 0v5l2 2H4z M10 20a2 2 0 0 0 4 0', star: 'm12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z', share: 'M8 12h8 M13 7l5 5-5 5 M4 4v16' };
const icon = (k) => svg('svg', { viewBox: '0 0 24 24', class: 'tr-ic', 'aria-hidden': 'true', focusable: 'false' }, svg('path', { d: ICON[k] }));
const moon = (bps, size = 22) => svg('svg', { viewBox: '-12 -12 24 24', width: String(size), height: String(size), class: 'tr-moon', 'aria-hidden': 'true' },
  svg('circle', { r: '10', class: 'tr-moon-dark' }), svg('path', { d: moonPath((bps ?? 0) / 10_000), class: 'tr-moon-lit' }), svg('circle', { r: '10', class: 'tr-moon-rim' }));
const hue = (id) => [...String(id)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
const usd = (v) => (v == null ? '—' : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}K` : `$${v.toFixed(v >= 10 ? 0 : 2)}`);
const short = (m) => `${m.slice(0, 4)}…${m.slice(-4)}`;

function toast(kind, text, action = null) {
  const t = el('div', { class: `tr-toast tr-toast-${kind}`, role: kind === 'bad' ? 'alert' : 'status' }, el('p', { text }), action);
  t.append(el('button', { type: 'button', class: 'tr-toast-x', 'aria-label': 'Dismiss', text: '×', onclick: () => t.remove() }));
  $('#tr-toasts').append(t);
  setTimeout(() => t.remove(), kind === 'bad' ? 14_000 : 8_000);
  return t;
}

/* ------------------------------------------------------------------ shell */

function build() {
  root.replaceChildren(
    el('header', { class: 'tr-head' },
      el('div', { class: 'tr-title' }, el('h1', { id: 'tr-title', text: 'Terminal' }),
        el('p', { class: 'tr-chainnote' }, el('b', { text: 'Solana side' }), ' · wXMR is bridged, not Monero. For real XMR, ', el('a', { href: padTerminal, text: 'use the Monero side →' }))),
      el('div', { class: 'tr-search' }, icon('search'), el('label', { class: 'sr-only', for: 'tr-q', text: 'Search coins' }),
        el('input', { id: 'tr-q', type: 'search', autocomplete: 'off', spellcheck: 'false', placeholder: 'Search a coin, ticker or mint', 'aria-keyshortcuts': '/' }), el('kbd', { 'aria-hidden': 'true', text: '/' })),
      el('div', { class: 'tr-tools' },
        el('button', { type: 'button', class: 'tr-iconbtn', id: 'tr-risky', 'aria-pressed': String(S.prefs.hideRisky), onclick: toggleRisky }, icon('shield'), el('span', { class: 'tr-iconlabel', text: 'Hide risky' })),
        el('button', { type: 'button', class: 'tr-iconbtn', id: 'tr-filterbtn', 'aria-pressed': String(Object.keys(S.prefs.filter).filter((k) => k !== 'name').length > 0), onclick: openFilters }, icon('filter'), el('span', { class: 'tr-iconlabel', text: 'Filters' })),
        el('button', { type: 'button', class: 'tr-iconbtn', id: 'tr-alertbtn', 'aria-pressed': String(S.prefs.alerts.length > 0), onclick: openAlerts }, icon('bell'), el('span', { class: 'tr-iconlabel', text: 'Alerts' })),
        el('button', { type: 'button', class: 'tr-iconbtn', id: 'tr-privacy', 'aria-pressed': String(S.prefs.privacy), onclick: openPrivacy }, icon('eye'), el('span', { class: 'tr-iconlabel', text: S.prefs.privacy ? 'Privacy on' : 'Privacy' })),
        el('button', { type: 'button', class: 'tr-iconbtn', 'aria-label': 'Help and shortcuts', 'aria-keyshortcuts': '?', onclick: openHelp }, icon('help')))),
    el('div', { class: 'tr-bar' },
      el('div', { class: 'tr-quick', role: 'group', 'aria-label': 'Quick buy amount, wXMR' }, el('span', { class: 'tr-lab', text: 'Quick buy' }),
        S.prefs.presets.map((v, i) => el('button', { type: 'button', class: 'tr-preset', 'data-i': String(i), 'aria-pressed': String(i === S.prefs.sel), onclick: () => pickPreset(i) }, el('span', { class: 'tr-key', 'aria-hidden': 'true', text: String(i + 1) }), v)),
        el('span', { class: 'tr-unit', text: 'wXMR' }), el('button', { type: 'button', class: 'tr-edit', text: 'Edit', onclick: editSettings })),
      el('p', { class: 'tr-rules', id: 'tr-rules' }),
      el('button', { type: 'button', class: 'tr-mine', id: 'tr-mine', onclick: openMine }, el('span', { class: 'tr-lab', text: 'My coins' }), el('b', { text: 'wallet not connected' })),
      el('p', { class: 'tr-live', id: 'tr-live' }, el('i', { class: 'tr-dot', 'aria-hidden': 'true' }), el('span', { text: 'Loading…' }))),
    el('div', { class: 'tr-coltabs', role: 'tablist', 'aria-label': 'Columns' },
      COLS.map(([k, t]) => el('button', { type: 'button', role: 'tab', class: 'tr-coltab', 'data-col': k, 'aria-selected': String(k === S.mobileCol), 'aria-controls': `tr-col-${k}`, onclick: () => showCol(k) }, t, el('span', { class: 'tr-count', 'data-count': k })))),
    el('div', { class: 'tr-cols', 'data-active': S.mobileCol },
      COLS.map(([k, t, sub]) => el('section', { class: 'tr-col', id: `tr-col-${k}`, 'data-col': k, 'aria-labelledby': `tr-h-${k}` },
        el('div', { class: 'tr-colhead' }, el('h2', { id: `tr-h-${k}` }, t, el('span', { class: 'tr-count', 'data-count': k })), el('p', { text: sub }), colAmounts(k)),
        el('ol', { class: 'tr-list', 'data-list': k, 'aria-busy': 'true', 'aria-label': t }, [0, 1, 2].map(() => el('li', { class: 'tr-card tr-skel', 'aria-hidden': 'true' }, el('i'), el('i'), el('i'))))))),
    el('footer', { class: 'tr-ticker', id: 'tr-ticker', 'aria-label': 'Prices' }, el('span', { class: 'tr-tk-wait', text: 'Prices loading…' })),
    el('div', { class: 'tr-toasts', id: 'tr-toasts', 'aria-live': 'polite' }),
  );
  $('#tr-q').addEventListener('input', (e) => { S.query = e.target.value; render(); });
  paintRules();
  paintColAmounts();
}
function colAmounts(key) {
  return el('div', { class: 'tr-colamt', role: 'group', 'aria-label': 'Quick-buy amount for this column, wXMR', 'data-colamt': key },
    el('button', { type: 'button', 'data-i': 'auto', onclick: () => setColAmount(key, null) }, 'Auto'),
    S.prefs.presets.map((v, i) => el('button', { type: 'button', 'data-i': String(i), onclick: () => setColAmount(key, i) }, v)));
}
function setColAmount(key, i) {
  if (i === null) delete S.prefs.colSel[key]; else S.prefs.colSel[key] = i;
  savePrefs(); paintColAmounts(); render();
}
function paintColAmounts() {
  for (const g of root.querySelectorAll('[data-colamt]')) {
    const own = S.prefs.colSel[g.dataset.colamt];
    for (const b of g.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.i === 'auto' ? own === undefined : Number(b.dataset.i) === own));
  }
}

function paintRules() {
  const s = S.prefs.slippage;
  $('#tr-rules').replaceChildren(
    el('span', { class: s > SLIP.WARN_ABOVE ? 'tr-warn' : '' }, 'Slippage ', el('b', { text: `${s / 100}%` })), ' · ',
    el('span', {}, 'Review above ', el('b', { text: `${S.prefs.confirmAbove} wXMR` })), ' · ',
    el('span', { text: 'every buy simulated before you sign' }), ' · ',
    el('span', { class: 'tr-srcnote', title: 'Market cap, price and 24h change from DexScreener; curve liquidity from Solana RPC × the Jupiter wXMR price.' }, 'Prices in ', el('b', { text: 'USD' }), ' from DexScreener'));
}
function showCol(k) {
  S.mobileCol = k;
  $('.tr-cols').dataset.active = k;
  for (const t of root.querySelectorAll('.tr-coltab')) t.setAttribute('aria-selected', String(t.dataset.col === k));
  S.col = COLS.findIndex(([x]) => x === k);
}
function pickPreset(i) {
  S.prefs.sel = i; savePrefs();
  for (const b of root.querySelectorAll('.tr-preset')) b.setAttribute('aria-pressed', String(Number(b.dataset.i) === i));
  paintColAmounts(); render();
}
function toggleRisky() {
  S.prefs.hideRisky = !S.prefs.hideRisky; savePrefs();
  $('#tr-risky').setAttribute('aria-pressed', String(S.prefs.hideRisky));
  render();
}

/* ------------------------------------------------------------------ data */

async function getJson(path) {
  const t0 = performance.now();
  let r;
  try { r = await fetch(path, { cache: 'no-store', headers: { accept: 'application/json' } }); }
  catch { throw new Error('This site cannot be reached. Check your connection; the page retries on its own.'); }
  const body = await r.json().catch(() => null);
  if (!r.ok || !body) throw new Error(body?.error ?? `The server answered ${r.status}. The page retries on its own.`);
  return { data: body, ms: Math.round(performance.now() - t0) };
}
let timer = null;
async function poll() {
  clearTimeout(timer);
  if (!document.hidden) {
    try {
      const { data, ms } = await getJson('/api/trenches');
      const prev = S.view ? new Map(S.view.coins.map((c) => [c.mint, c])) : null;
      S.view = data; S.at = data.generatedAt ?? Date.now(); S.ms = ms; S.error = data.stale ? data.error : ''; S.failures = 0;
      if (prev) for (const a of fireAlerts(S.prefs.alerts, prev, new Map(data.coins.map((c) => [c.mint, c])))) notify(a.text, a.id);
      setTimeout(() => { paintTicker(); paintMine(); openFromHash(); }, 0);
    } catch (e) { S.error = e.message; S.failures++; }
    render();
  }
  timer = setTimeout(poll, S.failures ? Math.min(60_000, POLL_MS * 2 ** S.failures) : POLL_MS);
}
async function pollTicker() {
  try { S.ticker = (await getJson('/api/ticker')).data; } catch { S.ticker = null; }
  paintTicker();
  setTimeout(pollTicker, 60_000);
}
function paintTicker() {
  const t = S.ticker;
  const item = (label, q, src) => !q || q.usd == null
    ? el('span', { class: 'tr-tk' }, el('b', { text: label }), el('span', { class: 'tr-tk-na', text: 'unavailable' }))
    : el('span', { class: 'tr-tk', title: `${label} in USD from ${q.sources.join(', ')}` }, el('b', { text: label }), el('span', { class: 'tr-tk-v', text: q.usd >= 1 ? `$${q.usd.toFixed(2)}` : `$${q.usd.toPrecision(3)}` }), el('small', { text: q.sources.join(' + ') }));
  const peg = t?.xmr?.usd && t?.wxmr?.usd ? ((t.wxmr.usd / t.xmr.usd - 1) * 100) : null;
  const byId = new Map(S.view?.coins.map((c) => [c.mint, c]) ?? []);
  const watched = S.prefs.watch.map((id) => byId.get(id)).filter(Boolean).map((c) => el('button', { type: 'button', class: 'tr-tk tr-tk-watch', title: `Open $${c.symbol}`, onclick: () => openDrawer(c) }, el('b', { text: `$${c.symbol}` }), el('span', { class: 'tr-tk-v', text: fmtUsd(c.priceUsd) }), el('small', { class: c.change24Pct > 0 ? 'tr-up' : c.change24Pct < 0 ? 'tr-down' : '', text: fmtPct(c.change24Pct) })));
  $('#tr-ticker').replaceChildren(
    el('div', { class: 'tr-tk-row' }, watched.length ? [...watched, el('span', { class: 'tr-tk-sep', 'aria-hidden': 'true', text: '|' })] : el('span', { class: 'tr-tk tr-tk-na', title: 'Star a coin to keep it here' }, '☆ watchlist empty'), item('XMR', t?.xmr), item('wXMR', t?.wxmr), peg == null ? null : el('span', { class: 'tr-tk', title: 'wXMR price against real XMR. A gap means the bridge token trades away from Monero.' }, el('b', { text: 'gap' }), el('span', { class: 'tr-tk-v', text: `${peg >= 0 ? '+' : ''}${peg.toFixed(2)}%` })), item('SOL', t?.sol), item('$MOONERO', t?.moonero)),
    el('p', { class: 'tr-keys', 'aria-hidden': 'true' }, ['/ search', 'j k move', 'h l column', '1–4 amount', 'b buy', 'r risk', 'o details', '? help'].map((s) => el('span', { text: s }))));
}

/* ------------------------------------------------------------------ render */

function render() {
  const live = $('#tr-live');
  if (S.view) {
    live.dataset.state = S.error ? 'stale' : 'live';
    live.replaceChildren(el('i', { class: 'tr-dot', 'aria-hidden': 'true' }), el('span', { text: S.view.fixture ? 'Recorded snapshot (offline mode)' : S.error ? `Stale · from ${age(S.at)} ago` : `Live · ${age(S.at)} ago · ${S.ms} ms` }));
  } else if (S.error) { live.dataset.state = 'down'; live.replaceChildren(el('i', { class: 'tr-dot', 'aria-hidden': 'true' }), el('span', { text: 'Offline' })); }

  root.querySelector('.tr-stale')?.remove();
  if (S.view && (S.error || S.view.notes?.length)) {
    $('.tr-bar').after(el('p', { class: 'tr-stale', role: 'status', text: S.error ? `${S.error} Showing the last good data.` : `Some figures are unknown right now: ${S.view.notes.join('; ')}.` }));
  }
  for (const [k] of COLS) {
    const list = root.querySelector(`[data-list="${k}"]`);
    if (!S.view) {
      if (S.error) { list.setAttribute('aria-busy', 'false'); list.replaceChildren(stateCard('The market feed is not reachable right now.', 'This page tries again on its own. Nothing is shown rather than guessed.', el('button', { type: 'button', class: 'tr-ghost', text: 'Try now', onclick: () => poll() }), true)); }
      continue;
    }
    let coins = S.view.coins.filter((c) => matches(c, S.query));
    if (S.prefs.hideRisky) coins = coins.filter((c) => risk(c).worst !== 'bad');
    const before = columns(coins)[k].length;
    coins = coins.filter((c) => passesFilter(c, S.prefs.filter));
    const rows = columns(coins)[k];
    const hidden = before - rows.length;
    for (const c of root.querySelectorAll(`[data-count="${k}"]`)) c.textContent = String(rows.length);
    list.setAttribute('aria-busy', 'false');
    const items = rows.length ? rows.map((c) => card(c, k)) : hidden ? [el('li', { class: 'tr-empty tr-empty-sm' }, el('p', { text: `Your filters hide ${hidden} coin${hidden === 1 ? '' : 's'} here.` }), el('button', { type: 'button', class: 'tr-ghost', text: 'Show all', onclick: () => setFilter({}) }))] : [S.query ? el('li', { class: 'tr-empty tr-empty-sm' }, el('p', {}, 'No coin here matches ', el('b', { text: `“${S.query.trim()}”` }), '.')) : stateCard(...EMPTY[k])];
    // A quiet day still has graduates worth seeing: list the older ones under a label.
    if (k === 'graduated' && rows.length < 3) {
      const older = coins.filter((c) => c.stage === 'pool' && !rows.includes(c)).sort((a, b) => (b.graduatedAt ?? 0) - (a.graduatedAt ?? 0)).slice(0, 10);
      if (older.length) items.push(el('li', { class: 'tr-sub', 'aria-hidden': 'true', text: 'Graduated earlier' }), ...older.map((c) => { const n = card(c, k); n.classList.add('is-older'); return n; }));
    }
    if (rows.length && hidden) items.push(el('li', { class: 'tr-sub', text: `${hidden} hidden by your filters` }));
    list.replaceChildren(...items);
  }
  restoreSel();
}
function stateCard(head, body, action = null, bad = false) {
  return el('li', { class: `tr-empty${bad ? ' tr-error' : ''}` },
    el('div', {}, el('p', { class: 'tr-empty-h', text: head }), el('p', { text: body }), action));
}

function card(c, key = 'fresh') {
  c.colKey = key;
  const r = risk(c);
  const grad = c.stage === 'pool';
  const amount = columnAmount(S.prefs, key);
  const flag = (cls, text, title) => el('span', { class: `tr-badge ${cls}`, title }, text);
  const badges = [];
  if (c.ours) badges.push(flag('tr-badge-ours', 'jamtis launch', 'Launched through the Solana side of jamtis'));
  if (c.devPct != null) badges.push(flag(c.devPct >= 20 ? 'tr-badge-bad' : c.devPct >= 5 ? 'tr-badge-warn' : '', `Dev ${fmtNum(c.devPct)}%`, 'Share of supply in the creator wallet (Jupiter)'));
  if (c.top10Pct != null) badges.push(flag(c.top10Pct >= 50 ? 'tr-badge-bad' : c.top10Pct >= 30 ? 'tr-badge-warn' : '', `Top 10 ${Math.round(c.top10Pct)}%`, 'Share of supply in the 10 biggest wallets (Jupiter)'));
  if (c.liqUsd != null && c.liqUsd < 5000) badges.push(flag(c.liqUsd < 1000 ? 'tr-badge-bad' : 'tr-badge-warn', 'Low liquidity', `${fmtUsd(c.liqUsd)} ${grad ? 'in the pool' : 'of wXMR in the curve'}`));
  if (c.mintAuthorityDisabled === false) badges.push(flag('tr-badge-bad', 'Mint on', 'The creator can still mint more tokens'));
  if (c.freezeAuthorityDisabled === false) badges.push(flag('tr-badge-bad', 'Freeze on', 'The creator can freeze holders'));
  const fs = c.firstSeen;
  if (fs && fs.top10Pct != null && c.top10Pct != null && Math.abs(fs.top10Pct - c.top10Pct) >= 1) badges.push(flag(fs.top10Pct >= 30 && c.top10Pct >= 30 ? 'tr-badge-warn' : '', thenNow('Top 10', fs.top10Pct, c.top10Pct), `Top-10 share when this server first saw the coin${fs.afterLaunchMin != null ? ` (${fs.afterLaunchMin} min after launch)` : ''}, then now. Launch-block bundles are not indexed.`));
  if (fs && fs.devPct != null && c.devPct != null && Math.abs(fs.devPct - c.devPct) >= 0.5) badges.push(flag('', thenNow('Dev', fs.devPct, c.devPct), 'Creator wallet share when this server first saw the coin, then now (Jupiter).'));
  if (c.reuse?.image) badges.push(flag('tr-badge-warn', `Image reused ×${c.reuse.image + 1}`, 'The same image URL is used by other wXMR pairs listed here.'));
  for (const l of c.reuse?.links ?? []) badges.push(flag('tr-badge-warn', `${l.kind === 'x' ? 'X' : l.kind === 'telegram' ? 'Telegram' : 'Website'} link used by ${l.others} other${l.others === 1 ? '' : 's'}`, 'Another wXMR pair listed here publishes the same link.'));
  return el('li', { class: `tr-card${grad ? ' is-grad' : ''}${c.ours ? ' is-ours' : ''}${c.crash ? ' is-crashed' : ''}`, tabindex: '-1', 'data-mint': c.mint, 'aria-label': `$${c.symbol}, ${c.name}.${c.crash ? ` ${c.crash.label}.` : ''} Press o for details.` },
    c.crash ? el('p', { class: `tr-crash tr-crash-${c.crash.level}`, role: 'note', title: `Source: ${c.crash.source}. Quick buy asks for a review while this shows.` }, el('b', { text: c.crash.label }), ' · quick buy asks first') : null,
    avatar(c, 44),
    el('div', { class: 'tr-main' },
      el('p', { class: 'tr-name' },
        el('a', { class: 'tr-sym', href: `coin.html?mint=${encodeURIComponent(c.mint)}`, text: `$${c.symbol}`, onclick: (e) => { e.preventDefault(); openDrawer(c); } }),
        el('span', { class: 'tr-age', title: grad && c.graduatedAt ? 'Time since it graduated' : 'Time since the pair was created' }, age(grad && c.graduatedAt ? c.graduatedAt : c.createdAt ?? Date.now()))),
      el('p', { class: 'tr-full', text: c.name }),
      el('p', { class: 'tr-stats' },
        el('span', { title: 'Holders (Jupiter)' }, icon('user'), c.holders == null ? '—' : fmtNum(c.holders)),
        el('span', { title: 'Volume, 24 hours (DexScreener)' }, el('i', { class: 'tr-k', text: 'Vol' }), fmtUsd(c.vol24Usd)),
        el('span', { class: 'tr-bs', title: `${c.buys24 ?? '?'} buys and ${c.sells24 ?? '?'} sells in 24 hours` }, el('b', { class: 'tr-up', text: c.buys24 == null ? '—' : fmtNum(c.buys24) }), el('i', { class: 'tr-k', text: 'buys' }), el('b', { class: 'tr-down', text: c.sells24 == null ? '—' : fmtNum(c.sells24) }), el('i', { class: 'tr-k', text: 'sells' })))),
    el('div', { class: 'tr-side' },
      el('div', { class: 'tr-btns' },
        el('button', { type: 'button', class: `tr-riskbtn tr-risk-${r.worst}`, 'aria-label': `Risk checks for $${c.symbol}: ${r.worst === 'bad' ? 'red flags' : r.worst === 'warn' ? 'warnings' : 'no red flags found'}`, onclick: (e) => { e.stopPropagation(); openRisk(c); } }, el('i', { 'aria-hidden': 'true' }), el('span', { 'aria-hidden': 'true', text: 'Risk' })),
        starBtn(c),
        el('button', { type: 'button', class: 'tr-buy', 'aria-label': `Buy ${amount} wXMR of $${c.symbol}`, 'aria-busy': S.busy.has(c.mint) ? 'true' : 'false', onclick: (e) => { e.stopPropagation(); quickBuy(c); } }, icon('bolt'), el('span', { class: 'tr-buyamt', text: amount }))),
      el('button', { type: 'button', class: 'tr-setline', title: 'What is checked before this buy', onclick: (e) => { e.stopPropagation(); openHelp(); } }, `${S.prefs.slippage / 100}% slippage · simulated · impact shown`)),
    marketGrid(c),
    el('p', { class: 'tr-creator', title: 'Coins made by the creator wallet: all of them per Jupiter, and how many are wXMR pairs listed here.' }, creatorLine(c)),
    badges.length ? el('p', { class: 'tr-badges' }, badges) : null,
    el('div', { class: 'tr-prog', title: grad ? 'Graduated to a pool' : c.progressBps == null ? 'Curve progress unknown right now' : `${(c.progressBps / 100).toFixed(1)}% of the curve sold` },
      moon(c.progressBps ?? 0),
      el('span', { class: 'tr-bar-track', 'aria-hidden': 'true' }, el('i', { style: `width:${Math.min(100, (c.progressBps ?? 0) / 100)}%` })),
      el('span', { class: 'tr-pct', text: grad ? (c.dexId ?? 'pool') : c.progressBps == null ? '—' : `${fmtNum(c.progressBps / 100)}%` })));
}
const mono = (c, cls = 'tr-av') => el('span', { class: cls, style: `--h:${hue(c.mint)}`, 'aria-hidden': 'true', text: (c.symbol || '?').slice(0, 1) });
function avatar(c, size) {
  const cls = size > 50 ? 'tr-av tr-av-big' : 'tr-av';
  return !S.prefs.privacy && c.icon && /^https:\/\//.test(c.icon)
    ? el('img', { class: cls, src: c.icon, alt: '', width: String(size), height: String(size), loading: 'lazy', referrerpolicy: 'no-referrer', onerror: (e) => e.target.replaceWith(mono(c, cls)) })
    : mono(c, cls);
}

/** The four market figures, the same order and style on every card and in the drawer. USD, from DexScreener. */
function marketGrid(c, big = false) {
  const cell = (k, v, title, cls = '') => el('div', { class: `tr-cell ${cls}`, title }, el('dt', { text: k }), el('dd', { text: v }));
  const ch = c.change24Pct;
  return el('dl', { class: `tr-mkt${big ? ' tr-mkt-big' : ''}` },
    cell('Market cap', fmtUsd(c.mcUsd), 'Market cap in USD. Source: DexScreener.'),
    cell('Price', fmtUsd(c.priceUsd), 'Price in USD. Source: DexScreener.'),
    cell('24h', fmtPct(ch), 'Price change over 24 hours. Source: DexScreener.', ch == null ? '' : ch > 0 ? 'is-up' : ch < 0 ? 'is-down' : ''),
    cell('Liquidity', fmtUsd(c.liqUsd), c.stage === 'curve' ? 'wXMR in the pump.fun curve (Solana RPC) × wXMR price (Jupiter).' : 'Pool liquidity in USD. Source: DexScreener.'));
}

/* ------------------------------------------------------------------ details drawer */

async function copyText(text, btn) {
  try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied'; } catch { btn.textContent = 'Select and copy'; }
  setTimeout(() => { btn.textContent = 'Copy'; }, 1800);
}
function openDrawer(c) {
  const sym = `$${c.symbol}`;
  const row = (k, ...v) => [el('dt', { text: k }), el('dd', {}, ...v)];
  const copyable = (v) => [el('code', { class: 'tr-mono', text: v }), el('button', { type: 'button', class: 'tr-copy', text: 'Copy', onclick: (e) => copyText(v, e.currentTarget) })];
  const about = el('div', { class: 'tr-about', 'aria-busy': 'true' }, el('p', { class: 'tr-dim', text: 'Reading the token’s own metadata…' }));
  const auth = (v) => (v == null ? 'unknown' : v ? 'revoked' : 'ACTIVE: the creator still holds it');
  const buyBtn = el('button', { type: 'button', class: 'tr-primary', onclick: () => { d.close(); quickBuy(c); } }, `Buy ${columnAmount(S.prefs, c.colKey)} wXMR of ${sym}`);
  const tabs = [['over', 'Overview'], ['trades', 'Trades'], ['holders', 'Holders']];
  const panes = { trades: el('div', { role: 'tabpanel', hidden: true }), holders: el('div', { role: 'tabpanel', hidden: true }) };
  const tabBtns = tabs.map(([k, t]) => el('button', { type: 'button', role: 'tab', 'aria-selected': String(k === 'over'), onclick: () => showTab(k) }, t));
  function showTab(k) {
    tabBtns.forEach((b, i) => b.setAttribute('aria-selected', String(tabs[i][0] === k)));
    for (const [key, pane] of Object.entries(panes)) pane.hidden = key !== k;
    if (k === 'trades' && !panes.trades.dataset.done) { panes.trades.dataset.done = '1'; paintTrades(c, panes.trades); }
    if (k === 'holders' && !panes.holders.dataset.done) { panes.holders.dataset.done = '1'; paintHolders(c, panes.holders); }
  }
  const alertBox = (kind, label) => el('label', { class: 'tr-check' }, el('input', { type: 'checkbox', checked: hasAlert(c.mint, kind), onchange: (e) => setAlert(c.mint, kind, null, e.target.checked) }), label);
  const priceIn = el('input', { inputmode: 'decimal', placeholder: 'USD price', autocomplete: 'off', 'aria-label': 'Price level in USD' });
  const fsn = c.firstSeen;
  const d = el('dialog', { class: 'tr-drawer', 'aria-labelledby': 'tr-dr-h' },
    el('div', { class: 'tr-dr-head' }, avatar(c, 72),
      el('div', {}, el('h2', { id: 'tr-dr-h', text: sym }), el('p', { class: 'tr-dr-name', text: c.name }), c.ours ? el('span', { class: 'tr-badge tr-badge-ours', text: 'jamtis launch' }) : null),
      el('button', { type: 'button', class: 'tr-iconbtn tr-dr-x', 'aria-label': 'Close details', text: '×', onclick: () => d.close() })),
    el('p', { class: 'tr-dr-mc' }, el('span', { class: 'tr-k', text: 'MC ' }), el('b', { text: fmtUsd(c.mcUsd) }), el('span', { class: 'tr-dim', text: ` · ${fmtUsd(c.priceUsd)} · ${c.holders == null ? '—' : fmtNum(c.holders)} holders · ${c.createdAt ? age(c.createdAt) + ' old' : 'age unknown'}` })),
    c.crash ? el('p', { class: `tr-crash tr-crash-${c.crash.level}`, role: 'note' }, el('b', { text: c.crash.label }), ` (${c.crash.source}). Quick buy asks for a review; the trades tab shows who sold.`) : null,
    el('div', { class: 'tr-dr-tools' }, starBtn(c), el('button', { type: 'button', class: 'tr-ghost', onclick: (e) => copyText(shareUrl(c), e.currentTarget) }, icon('share'), 'Copy link')),
    el('div', { class: 'tr-tabs', role: 'tablist', 'aria-label': 'Coin details' }, tabBtns),
    (panes.over = el('div', { role: 'tabpanel' },
    el('p', { class: 'tr-src', text: 'Market data: DexScreener, in USD · wXMR pair on pump.fun' }),
    marketGrid(c, true),
    el('h3', { text: 'About' }),
    about,
    el('h3', { text: 'First sight → now' }),
    el('dl', { class: 'tr-rows' },
      el('dt', { text: 'Top 10' }), el('dd', { text: fsn ? thenNow('', fsn.top10Pct, c.top10Pct).trim() : 'unknown' }),
      el('dt', { text: 'Dev wallet' }), el('dd', { text: fsn ? thenNow('', fsn.devPct, c.devPct).trim() : 'unknown' }),
      el('dt', { text: 'Seen' }), el('dd', { text: fsn ? `${fmtDate(fsn.at)}${fsn.afterLaunchMin != null ? `, ${fsn.afterLaunchMin} min after launch` : ''}` : 'unknown' })),
    el('p', { class: 'tr-dim', text: 'Shares from Jupiter when this server first saw the coin, then now. Launch-block bundles and snipers are not indexed here: that needs a per-block holder index we do not run.' }),
    el('h3', { text: 'Safety' }),
    el('dl', { class: 'tr-rows' },
      row('Mint authority', auth(c.mintAuthorityDisabled)),
      row('Freeze authority', auth(c.freezeAuthorityDisabled)),
      row('LP status', c.stage === 'curve' ? 'No pool yet: the pump.fun curve holds the liquidity' : `In a ${c.dexId ?? ''} pool; LP lock or burn not checked here`),
      row('Holders', c.holders == null ? 'unknown' : `${fmtNum(c.holders)} wallets`, c.top10Pct == null ? null : el('span', { class: 'tr-dim', text: ` · top 10 hold ${Math.round(c.top10Pct)}%` }), c.devPct == null ? null : el('span', { class: 'tr-dim', text: ` · dev ${fmtNum(c.devPct)}%` }))),
    el('h3', { text: 'Details' }),
    el('dl', { class: 'tr-rows' },
      row('Creator', ...(c.dev ? copyable(c.dev) : ['unknown'])),
      row('Created', fmtDate(c.createdAt), c.createdAt ? el('span', { class: 'tr-dim', text: ` · ${age(c.createdAt)} ago` }) : null),
      row('Stage', c.stage === 'curve' ? `${c.progressBps == null ? '—' : fmtNum(c.progressBps / 100) + '%'} of the curve sold${c.curveWxmr != null ? ` · ${fmtNum(c.curveWxmr)} wXMR in it` : ''}` : `Graduated${c.graduatedAt ? ` ${fmtDate(c.graduatedAt)}` : ''}`),
      row('24h', `${fmtUsd(c.vol24Usd)} traded · ${c.buys24 ?? '—'} buys · ${c.sells24 ?? '—'} sells`),
      row('Mint', ...copyable(c.mint)),
      row('Creator history', creatorLine(c)),
      row('Reused', c.reuse ? [c.reuse.image ? `image used by ${c.reuse.image} other pair(s)` : null, ...c.reuse.links.map((x) => `${x.kind} link used by ${x.others} other pair(s)`)].filter(Boolean).join(' · ') : 'no image or link shared with another pair listed here')),
    el('h3', { text: 'Tell me when' }),
    el('div', { class: 'tr-checks2' }, alertBox('close', 'it has sold 80% of its curve'), alertBox('graduated', 'it graduates'), alertBox('crash', 'it crashes')),
    el('div', { class: 'tr-pricealert' }, priceIn, el('button', { type: 'button', class: 'tr-ghost', onclick: () => { const v = Number(priceIn.value); if (!(v > 0)) return toast('bad', 'Type a USD price, like 0.000005.'); setAlert(c.mint, (c.priceUsd ?? 0) < v ? 'above' : 'below', v, true); toast('good', 'Price alert saved in this browser.'); } }, 'Alert at this price')),
    el('p', { class: 'tr-links' },
      el('a', { href: c.url, target: '_blank', rel: 'noopener noreferrer', text: 'Chart on DexScreener ↗' }), ' ',
      el('a', { href: `https://solscan.io/token/${c.mint}`, target: '_blank', rel: 'noopener noreferrer', text: 'Mint on Solscan ↗' })),
    el('p', { class: 'tr-dim', text: 'wXMR is a bridged token on Solana, not Monero. Every trade here is public.' }))),
    panes.trades, panes.holders,
    el('div', { class: 'tr-actions' }, el('a', { class: 'tr-ghost', href: `coin.html?mint=${encodeURIComponent(c.mint)}`, text: 'Open coin page' }), buyBtn));
  d.addEventListener('close', () => { d.remove(); if (location.hash.includes('coin=')) history.replaceState(null, '', location.pathname + location.search); });
  d.addEventListener('click', (e) => e.target === d && d.close());
  document.body.append(d);
  d.showModal();
  if (c.crash) showTab('trades');
  // Description and socials: the token's own metadata, fetched by this server (not your browser).
  getJson(`/api/coin-meta?mint=${encodeURIComponent(c.mint)}`).then(({ data }) => {
    const links = { ...data.links, ...c.links };
    const list = [['x', 'X'], ['telegram', 'Telegram'], ['website', 'Website']].filter(([k]) => links[k]);
    about.setAttribute('aria-busy', 'false');
    about.replaceChildren(
      el('p', { class: data.description ? 'tr-desc' : 'tr-dim', text: data.description || 'The creator wrote no description.' }),
      el('p', { class: 'tr-socials' }, list.length ? list.map(([k, label]) => el('a', { class: 'tr-ghost', href: links[k], target: '_blank', rel: 'noopener noreferrer nofollow' }, `${label} ↗`)) : el('span', { class: 'tr-dim', text: 'No links published.' })),
      el('p', { class: 'tr-src', text: `Source: ${data.source}${Object.keys(c.links ?? {}).length ? ' and DexScreener' : ''}` }));
  }).catch((e) => { about.setAttribute('aria-busy', 'false'); about.replaceChildren(el('p', { class: 'tr-dim', text: `Description unavailable right now (${e.message})` })); });
}

/* ------------------------------------------------------------------ r6: watchlist, creator line, filters, alerts, my coins, share, trades/holders */

function starBtn(c) {
  const on = S.prefs.watch.includes(c.mint);
  return el('button', { type: 'button', class: 'tr-star', 'aria-pressed': String(on), 'aria-label': on ? `Remove $${c.symbol} from your watchlist` : `Watch $${c.symbol}`, onclick: (e) => { e.stopPropagation(); toggleWatch(c.mint); } }, icon('star'));
}
function toggleWatch(id) {
  S.prefs.watch = S.prefs.watch.includes(id) ? S.prefs.watch.filter((x) => x !== id) : sanitizeIds([...S.prefs.watch, id]);
  savePrefs(); render(); paintTicker();
}
function creatorLine(c) {
  const h = c.creatorHistory;
  if (!h) return el('span', { class: 'tr-dim', text: 'Creator: unknown' });
  return [el('i', { class: 'tr-k', text: 'Creator' }), ` ${h.launched == null ? 'unknown number of' : fmtNum(h.launched)} coin${h.launched === 1 ? '' : 's'} made · ${h.inList} here · ${h.graduatedInList} graduated here`];
}

function setFilter(f) {
  S.prefs.filter = cleanFilter(f); savePrefs();
  $('#tr-filterbtn')?.setAttribute('aria-pressed', String(Object.keys(S.prefs.filter).filter((k) => k !== 'name').length > 0));
  render();
}
function openFilters() {
  const f = S.prefs.filter;
  const LABELS = { minLiqUsd: 'Min liquidity (USD)', maxTop10: 'Max top 10 (%)', maxDevPct: 'Max dev wallet (%)', maxAgeMin: 'Max age (minutes)', minHolders: 'Min holders' };
  const nums = Object.keys(FILTER_FIELDS).map((k) => el('label', {}, LABELS[k], el('input', { inputmode: 'decimal', name: k, value: f[k] ?? '', autocomplete: 'off' })));
  const checks = [['hasSocials', 'Has at least one link'], ['hideCrashed', 'Hide crashed coins'], ['hideReused', 'Hide reused image or links'], ['hideRisky', 'Hide coins with red flags']]
    .map(([k, t]) => el('label', { class: 'tr-check' }, el('input', { type: 'checkbox', name: k, checked: f[k] === true }), t));
  const name = el('input', { name: 'name', placeholder: 'Name to save as', value: f.name ?? '', autocomplete: 'off' });
  const read = () => { const out = {}; for (const i of d.querySelectorAll('input')) out[i.name] = i.type === 'checkbox' ? i.checked : i.value; return cleanFilter(out); };
  const d = dialog('tr-filt', 'Filters',
    el('p', { class: 'tr-dim', text: 'Applied to all three columns. Saved in this browser only.' }),
    el('div', { class: 'tr-grid2' }, nums), el('div', { class: 'tr-checks2' }, checks),
    S.prefs.saved.length ? [el('h3', { text: 'Saved sets' }), el('p', { class: 'tr-saved' }, S.prefs.saved.map((x) => el('button', { type: 'button', class: 'tr-chip', onclick: () => { setFilter(x); d.close(); } }, x.name)))] : null,
    el('label', {}, 'Save as', name),
    el('div', { class: 'tr-actions' },
      el('button', { type: 'button', class: 'tr-ghost', onclick: () => { setFilter({}); d.close(); } }, 'Clear'),
      el('button', { type: 'button', class: 'tr-ghost', onclick: (e) => copyText(`${location.origin}/terminal.html#f=${encodeFilter(read())}`, e.currentTarget) }, 'Copy link'),
      el('button', { type: 'button', class: 'tr-ghost', onclick: () => { const r = read(); if (r.name) { S.prefs.saved = [...S.prefs.saved.filter((x) => x.name !== r.name), r].slice(-12); savePrefs(); } setFilter(r); d.close(); } }, 'Save'),
      el('button', { type: 'button', class: 'tr-primary', onclick: () => { setFilter(read()); d.close(); } }, 'Apply')));
}

function notify(text, tag) {
  toast('info', text);
  if (S.prefs.notify && 'Notification' in globalThis && Notification.permission === 'granted') { try { new Notification('jamtis Terminal', { body: text, tag, silent: true }); } catch {} }
}
function setAlert(id, kind, level, on) {
  S.prefs.alerts = S.prefs.alerts.filter((a) => !(a.id === id && a.kind === kind));
  if (on) S.prefs.alerts.push({ id, kind, ...(level ? { level } : {}) });
  savePrefs();
  $('#tr-alertbtn')?.setAttribute('aria-pressed', String(S.prefs.alerts.length > 0));
}
const hasAlert = (id, kind) => S.prefs.alerts.some((a) => a.id === id && a.kind === kind);
function openAlerts() {
  const byId = new Map(S.view?.coins.map((c) => [c.mint, c]) ?? []);
  const NAMES = { close: 'sells 80% of its curve', graduated: 'graduates', crash: 'crashes', above: 'goes above', below: 'goes below' };
  const perm = 'Notification' in globalThis ? Notification.permission : 'unsupported';
  const sw = el('button', { type: 'button', class: 'tr-switch', 'aria-pressed': String(S.prefs.notify && perm === 'granted'), onclick: async () => {
    if (!('Notification' in globalThis)) return toast('bad', 'This browser has no notifications. Alerts still show here on the page.');
    if (!S.prefs.notify) {
      const r = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
      S.prefs.notify = r === 'granted';
      if (r !== 'granted') toast('info', 'Notifications are blocked for this site. Alerts still show here on the page.');
    } else S.prefs.notify = false;
    savePrefs(); sw.setAttribute('aria-pressed', String(S.prefs.notify)); sw.querySelector('b').textContent = S.prefs.notify ? 'On' : 'Off';
  } }, el('i', { 'aria-hidden': 'true' }), 'Browser notifications ', el('b', { text: S.prefs.notify && perm === 'granted' ? 'On' : 'Off' }));
  dialog('tr-alerts', 'Alerts',
    el('p', { class: 'tr-dim', text: 'Alerts live in this browser only and fire while this page is open. Nothing is sent to us or anyone else; no sound.' }),
    el('div', { class: 'tr-switches' }, sw),
    el('h3', { text: 'Your alerts' }),
    S.prefs.alerts.length ? el('ul', { class: 'tr-minelist' }, S.prefs.alerts.map((a) => el('li', {}, el('span', { text: `$${byId.get(a.id)?.symbol ?? short(a.id)} ${NAMES[a.kind]}${a.level ? ` ${fmtUsd(a.level)}` : ''}` }),
      el('button', { type: 'button', class: 'tr-ghost', onclick: (e) => { setAlert(a.id, a.kind, a.level, false); e.currentTarget.closest('li').remove(); } }, 'Remove')))) : el('p', { class: 'tr-dim', text: 'None yet. Open a coin and choose what to be told about.' }));
}

/* My coins: read-only, and only if your wallet is already connected here. Never prompts. */
async function rpc(method, params) {
  const r = await fetch('/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.error) throw new Error(j?.error?.message ?? j?.error ?? 'Solana RPC is unavailable right now.');
  return j.result;
}
let mineCache = null;
async function myCoins() {
  const owner = window.phantom?.solana?.publicKey?.toBase58?.() || window.solana?.publicKey?.toBase58?.();
  if (!owner) return null;
  if (mineCache && mineCache.owner === owner && Date.now() - mineCache.at < 30_000) return mineCache.list;
  const byMint = new Map(S.view?.coins.map((c) => [c.mint, c]) ?? []);
  const list = [];
  for (const programId of ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']) {
    const res = await rpc('getTokenAccountsByOwner', [owner, { programId }, { encoding: 'jsonParsed' }]);
    for (const a of res?.value ?? []) {
      const info = a.account?.data?.parsed?.info; const c = byMint.get(info?.mint); const ui = Number(info?.tokenAmount?.uiAmount ?? 0);
      if (c && ui > 0) list.push({ c, amount: ui, usd: c.priceUsd != null ? ui * c.priceUsd : null });
    }
  }
  mineCache = { owner, at: Date.now(), list };
  return list;
}
async function paintMine() {
  const b = $('#tr-mine b'); if (!b) return;
  try {
    const list = await myCoins();
    if (!list) { b.textContent = 'wallet not connected'; return; }
    const usdSum = list.reduce((s, x) => s + (x.usd ?? 0), 0);
    b.textContent = list.length ? `${list.length} · ${fmtUsd(usdSum)}` : 'none of these';
  } catch { b.textContent = 'unavailable'; }
}
async function openMine() {
  let list = null, err = '';
  try { list = await myCoins(); } catch (e) { err = e.message; }
  dialog('tr-mine', 'My coins',
    el('p', { class: 'tr-dim', text: 'Read from your connected wallet’s token accounts (public on Solana), valued at DexScreener’s price. Change since buy is not shown: this page keeps no record of your Solana buys.' }),
    err ? el('p', { class: 'tr-formerr', text: err }) : !list ? el('p', { text: 'Connect your wallet with the button at the top to see your coins. Nothing is asked from it here.' }) : list.length ? el('ul', { class: 'tr-minelist' }, list.map((x) => el('li', {},
      el('button', { type: 'button', class: 'tr-linkbtn', onclick: () => { document.querySelector('dialog[open]')?.close(); openDrawer(x.c); } }, `$${x.c.symbol}`), el('span', { text: `${fmtNum(x.amount)} tokens` }), el('b', { text: fmtUsd(x.usd) })))) : el('p', { text: 'Your wallet holds none of the wXMR pairs listed here.' }));
}

const shareUrl = (c) => `${location.origin}/terminal.html#coin=${c.mint}`;
let hashDone = false;
function openFromHash() {
  if (hashDone || !S.view) return;
  hashDone = true;
  const h = new URLSearchParams(location.hash.slice(1));
  const f = h.get('f');
  if (f) { const dec = decodeFilter(f); if (dec) { setFilter(dec); toast('info', 'Filters from the link are on. Clear them in Filters.'); } }
  const c = h.get('coin') && S.view.coins.find((x) => x.mint === h.get('coin'));
  if (c) openDrawer(c);
}

async function paintTrades(c, host, filter = 'all') {
  host.replaceChildren(el('p', { class: 'tr-dim', text: 'Loading trades…' }));
  let rows = [];
  try { rows = ((await getJson(`/api/gt/pools/${encodeURIComponent(c.pair)}/trades`)).data.data ?? []).map((d) => d.attributes ?? {}); }
  catch (e) { host.replaceChildren(el('p', { class: 'tr-formerr', text: `Trades unavailable right now (${e.message}).` })); return; }
  const me = window.phantom?.solana?.publicKey?.toBase58?.() || null;
  const shown = rows.filter((t) => filter === 'all' || t.kind === filter || (filter === 'dev' && c.dev && t.tx_from_address === c.dev) || (filter === 'mine' && me && t.tx_from_address === me));
  const seg = el('div', { class: 'tr-seg', role: 'group', 'aria-label': 'Show trades' }, [['all', 'All'], ['buy', 'Buys'], ['sell', 'Sells'], ['dev', 'Creator'], ['mine', 'Mine']].map(([k, t]) => el('button', { type: 'button', 'aria-pressed': String(k === filter), onclick: () => paintTrades(c, host, k) }, t)));
  host.replaceChildren(seg,
    shown.length ? el('table', { class: 'tr-table' }, el('thead', {}, el('tr', {}, ['When', 'Side', 'USD', 'Wallet'].map((h) => el('th', { text: h })))),
      el('tbody', {}, shown.slice(0, 60).map((t) => el('tr', { class: me && t.tx_from_address === me ? 'is-mine' : '' }, el('td', { text: `${age(Date.parse(t.block_timestamp))} ago` }), el('td', { class: t.kind === 'buy' ? 'tr-up' : 'tr-down', text: t.kind }), el('td', { text: fmtUsd(Number(t.volume_in_usd)) }), el('td', { text: t.tx_from_address === c.dev ? 'creator' : short(String(t.tx_from_address ?? '?')) }))))) : el('p', { class: 'tr-dim', text: filter === 'mine' ? (me ? 'No trades from your connected wallet in the latest trades.' : 'Connect your wallet to mark your trades.') : 'No trades in the latest window.' }),
    el('p', { class: 'tr-dim', text: 'Latest trades from GeckoTerminal, through this server. "Creator" is the wallet that made the coin (Jupiter).' }));
}
async function paintHolders(c, host) {
  host.replaceChildren(el('p', { class: 'tr-dim', text: 'Loading holders…' }));
  try {
    const [largest, supply] = await Promise.all([rpc('getTokenLargestAccounts', [c.mint]), rpc('getTokenSupply', [c.mint])]);
    const total = Number(supply?.value?.uiAmount ?? 0);
    const accts = (largest?.value ?? []).slice(0, 20);
    const owners = await rpc('getMultipleAccounts', [accts.map((a) => a.address), { encoding: 'jsonParsed' }]).catch(() => null);
    const label = (i) => { const o = owners?.value?.[i]?.data?.parsed?.info?.owner; return o === c.dev ? 'creator' : o === c.pair ? 'curve / pool' : o ? short(o) : short(accts[i].address); };
    host.replaceChildren(el('ul', { class: 'tr-holders' }, accts.map((a, i) => { const pct = total ? (Number(a.uiAmount ?? 0) / total) * 100 : 0; return el('li', {}, el('span', { text: label(i) }), el('span', { text: fmtNum(Number(a.uiAmount ?? 0)) }), el('b', { text: `${fmtNum(pct)}%` }), el('span', { class: 'tr-hbar', 'aria-hidden': 'true' }, el('i', { style: `width:${Math.min(100, pct)}%` }))); })),
      el('p', { class: 'tr-dim', text: 'The 20 largest token accounts (Solana RPC, through this server), as a share of supply. The curve or pool account holds the unsold supply.' }));
  } catch (e) { host.replaceChildren(el('p', { class: 'tr-formerr', text: `Holders unavailable right now (${e.message}).` })); }
}

/* ------------------------------------------------------------------ dialogs */

function dialog(id, title, ...body) {
  const d = el('dialog', { class: 'tr-dialog tr-dialog-wide', 'aria-labelledby': `${id}-h` },
    el('div', { class: 'tr-dhead' }, el('h2', { id: `${id}-h`, text: title }), el('button', { type: 'button', class: 'tr-iconbtn', 'aria-label': 'Close', text: '×', onclick: () => d.close() })), ...body);
  d.addEventListener('close', () => d.remove());
  d.addEventListener('click', (e) => e.target === d && d.close());
  document.body.append(d);
  d.showModal();
  return d;
}
function riskList(c) {
  const r = risk(c);
  return el('ul', { class: 'tr-risk' }, r.checks.map((x) => el('li', { class: `tr-risk-${x.level}` }, el('i', { 'aria-hidden': 'true' }), el('span', { text: x.label }), el('b', { text: x.value }), el('span', { class: 'sr-only', text: ` (${x.level})` }))));
}
function openRisk(c) {
  dialog('tr-r', `$${c.symbol} risk checks`,
    el('p', { class: 'tr-dim' }, c.name, ' · ', el('code', { text: short(c.mint) }), c.ours ? ' · launched through jamtis' : ''),
    riskList(c),
    el('p', { class: 'tr-dim', text: 'Sources: Jupiter Tokens API (holders, dev and top-10 share, authorities), DexScreener (pairs, liquidity), Solana RPC (curve). A check that could not be read says unknown; it never shows as safe.' }),
    el('p', { class: 'tr-links' },
      el('a', { href: c.url, target: '_blank', rel: 'noopener noreferrer', text: 'Chart on DexScreener ↗' }), ' ',
      el('a', { href: `https://solscan.io/token/${c.mint}`, target: '_blank', rel: 'noopener noreferrer', text: 'Mint on Solscan ↗' })),
    el('p', { class: 'tr-dim', text: 'No check makes a coin safe. Coins can lose all of their value.' }));
}
function openHelp() {
  const keys = [['/', 'Search'], ['j  k', 'Move in a column'], ['h  l', 'Move between columns'], ['1–4', 'Pick a quick-buy amount'], ['b', 'Buy the selected coin'], ['r', 'Risk checks of the selected coin'], ['o', 'Details of the selected coin (or click it)'], ['Esc', 'Close or clear']];
  dialog('tr-help', 'How the Solana terminal works',
    el('div', { class: 'tr-guide' },
      el('p', {}, 'These are pump.fun coins paired with ', el('b', { text: 'wXMR' }), ', a bridged token on Solana. It is not Monero and it is public. For real XMR on Monero mainnet, use the ', el('a', { href: padTerminal, text: 'Monero side' }), '.')),
    el('h3', { text: 'What happens when you press buy' }),
    el('ol', { class: 'tr-checks' },
      el('li', { text: 'Jupiter quotes a route from your wXMR to the coin. This server checks the quote matches what you asked: same tokens, same amount, your slippage, no added fee.' }),
      el('li', { text: 'Your browser checks the transaction: only the Jupiter swap, no other signer, no token approvals or authority changes.' }),
      el('li', { text: 'It is simulated against the chain: your wXMR goes down by at most the amount, the coin goes up by at least the minimum, and the SOL cost stays under a cap.' }),
      el('li', { text: `Bigger buys (over ${S.prefs.confirmAbove} wXMR), slippage over ${SLIP.WARN_ABOVE / 100}%, price impact over ${IMPACT.WARN}% or a red flag show a review first. Impact over ${IMPACT.BLOCK}% is refused.` }),
      el('li', { text: 'Your wallet asks you to sign. Right before that it is simulated again. This site never sees or holds your key.' })),
    el('h3', { text: 'Keyboard' }),
    el('dl', { class: 'tr-keylist' }, keys.flatMap(([k, v]) => [el('dt', {}, el('kbd', { text: k })), el('dd', { text: v })])));
}
function openPrivacy() {
  const sw = el('button', { type: 'button', class: 'tr-switch', 'aria-pressed': String(S.prefs.privacy), onclick: () => {
    S.prefs.privacy = !S.prefs.privacy; savePrefs();
    sw.setAttribute('aria-pressed', String(S.prefs.privacy)); sw.querySelector('b').textContent = S.prefs.privacy ? 'On' : 'Off';
    $('#tr-privacy').setAttribute('aria-pressed', String(S.prefs.privacy)); $('#tr-privacy .tr-iconlabel').textContent = S.prefs.privacy ? 'Privacy on' : 'Privacy';
    render();
  } }, el('i', { 'aria-hidden': 'true' }), 'Privacy mode ', el('b', { text: S.prefs.privacy ? 'On' : 'Off' }));
  dialog('tr-priv', 'Privacy on the Solana side',
    el('p', { class: 'tr-dim', text: 'This changes what this page does. It cannot change what Solana shows: every wXMR trade is public, forever.' }),
    el('h3', { text: 'Always' }),
    el('ul', { class: 'tr-checks' },
      el('li', { text: 'Prices, coins, quotes and Solana reads go through this server; your browser does not call DexScreener, Jupiter or an RPC itself. No analytics.' }),
      el('li', { text: 'Your wallet is only asked when you press buy. Nothing reconnects it in the background.' })),
    el('div', { class: 'tr-switches' }, sw, el('p', { class: 'tr-dim', text: 'Also stops coin images, which load from their own hosts (IPFS and others) and would see your IP address.' })),
    el('h3', { text: 'What it cannot hide' }),
    el('ul', { class: 'tr-checks' },
      el('li', { text: 'Your wallet address, balances and trades are public on Solana and in every explorer.' }),
      el('li', { text: 'This server and your wallet app see your IP address. Use Tor Browser to hide it.' }),
      el('li', {}, 'For private trading, use real Monero on the ', el('a', { href: padTerminal, text: 'Monero side' }), '.')));
}
function editSettings() {
  const f = S.prefs.presets.map((v, i) => el('label', {}, `Amount ${i + 1}`, el('input', { inputmode: 'decimal', value: v, autocomplete: 'off' })));
  const slip = el('label', {}, 'Slippage (%)', el('input', { inputmode: 'decimal', value: String(S.prefs.slippage / 100), autocomplete: 'off' }));
  const conf = el('label', {}, 'Review above (wXMR)', el('input', { inputmode: 'decimal', value: S.prefs.confirmAbove, autocomplete: 'off' }));
  const warn = el('p', { class: 'tr-dim', text: `Default 2%. Above ${SLIP.WARN_ABOVE / 100}% every buy asks you to confirm the risk first; the most is ${SLIP.MAX / 100}%. Higher slippage lets bots take more of your buy.` });
  const msg = el('p', { class: 'tr-formerr', role: 'alert' });
  const d = el('dialog', { class: 'tr-dialog', 'aria-labelledby': 'tr-ed-h' }, el('form', { method: 'dialog' },
    el('h2', { id: 'tr-ed-h', text: 'Quick-buy settings' }), el('div', { class: 'tr-grid4' }, f), slip, warn, conf, msg,
    el('div', { class: 'tr-actions' }, el('button', { value: 'cancel', class: 'tr-ghost', text: 'Cancel' }), el('button', { value: 'save', class: 'tr-primary', text: 'Save' }))));
  d.querySelector('form').addEventListener('submit', (e) => {
    if (e.submitter?.value !== 'save') return;
    const vals = f.map((x) => x.querySelector('input').value.trim());
    const clean = sanitizePresets(vals);
    const same = vals.every((v, i) => { try { return formatUnits(parseWxmr(v), 12, 12) === clean[i]; } catch { return false; } });
    const pct = Number(slip.querySelector('input').value);
    let confirmAbove;
    try { confirmAbove = formatUnits(parseWxmr(conf.querySelector('input').value), 12, 12); } catch { confirmAbove = null; }
    if (!same) { e.preventDefault(); msg.textContent = 'Each amount must be above 0 and at most 1 wXMR, like 0.025.'; return; }
    if (!Number.isFinite(pct) || pct * 100 < SLIP.MIN || pct * 100 > SLIP.MAX) { e.preventDefault(); msg.textContent = `Slippage must be between ${SLIP.MIN / 100}% and ${SLIP.MAX / 100}%.`; return; }
    if (!confirmAbove) { e.preventDefault(); msg.textContent = 'The review limit must be a number above 0.'; return; }
    Object.assign(S.prefs, { presets: clean, slippage: clampSlippage(pct * 100), confirmAbove }); savePrefs();
    build(); render(); paintTicker();
  });
  d.addEventListener('close', () => d.remove());
  document.body.append(d); d.showModal();
}

/* ------------------------------------------------------------------ quick buy */

function plainError(e) {
  const m = String(e?.message ?? e);
  if (/compatible Solana wallet|extension/i.test(m)) return 'No Solana wallet found in this browser. Install Phantom or Solflare, or open this page in your wallet app.';
  if (/User rejected|rejected the request|declined/i.test(m)) return 'You declined in your wallet. Nothing was sent.';
  if (/insufficient|InsufficientFunds|0x1\b/i.test(m)) return 'Your wallet does not hold enough wXMR (or SOL for the fee). Get wXMR first, or pick a smaller amount.';
  if (/No route|could not find any route|COULD_NOT_FIND/i.test(m)) return 'Jupiter found no route for this coin right now. Nothing was sent.';
  if (/could not build a valid swap/i.test(m)) return 'Jupiter could not build this swap. Most often the wallet does not hold enough wXMR, or SOL for the fee. Nothing was signed.';
  return m;
}

async function quickBuy(c) {
  if (S.busy.has(c.mint)) return;
  let amount;
  try { amount = parseWxmr(columnAmount(S.prefs, c.colKey)); } catch (e) { toast('bad', e.message); return; }
  const pre = buyGate({ amount, slippageBps: S.prefs.slippage, confirmAbove: parseWxmr(S.prefs.confirmAbove) });
  if (!pre.ok) { toast('bad', pre.reason); return; }
  S.busy.add(c.mint); render();
  const working = toast('info', `Quoting and simulating ${formatUnits(amount)} wXMR → $${c.symbol}…`);
  try {
    const tx = await import('../dist/transactions.js');
    const plan = await tx.prepareSwap({ inputMint: WXMR, outputMint: c.mint, amount: amount.toString(), slippageBps: S.prefs.slippage, profile: 'trench' });
    working.remove();
    const r = risk(c);
    // Jupiter reports 0% impact on some pump.fun routes, so also measure it: the
    // quoted output against the market price before the buy. The larger one counts.
    const wx = S.view?.wxmrUsd, px = c.priceUsd;
    const fair = wx && px ? (Number(amount) / 1e12) * wx / px : null;
    const got = Number(plan.quote.outAmount) / 10 ** plan.outputDecimals;
    const measured = fair ? Math.max(0, (1 - got / fair) * 100) : null;
    plan.impactPct = Math.max(plan.quote.priceImpactPct * 100 || 0, measured ?? 0);
    plan.impactSource = measured != null && measured > (plan.quote.priceImpactPct * 100 || 0) ? 'measured against the market price, fees included' : 'Jupiter quote';
    const gate = buyGate({ amount, slippageBps: S.prefs.slippage, confirmAbove: parseWxmr(S.prefs.confirmAbove), priceImpactPct: plan.impactPct, riskWorst: r.worst, crash: c.crash });
    if (!gate.ok) { toast('bad', gate.reason); return; }
    if (gate.review && !(await review(c, plan, amount, gate, r))) { toast('info', 'Cancelled. Nothing was signed.'); return; }
    toast('info', 'Check your wallet to sign.');
    const done = await tx.execute(plan);
    toast('good', `Bought $${c.symbol} with ${formatUnits(amount)} wXMR.`, el('a', { class: 'tr-ghost', href: `https://solscan.io/tx/${done.signature}`, target: '_blank', rel: 'noopener noreferrer', text: 'View on Solscan ↗' }));
  } catch (e) {
    working.remove();
    toast('bad', plainError(e), e?.signature ? el('a', { class: 'tr-ghost', href: `https://solscan.io/tx/${e.signature}`, target: '_blank', rel: 'noopener noreferrer', text: 'Check on Solscan ↗' }) : null);
  } finally { S.busy.delete(c.mint); render(); }
}

function review(c, plan, amount, gate, r) {
  return new Promise((resolve) => {
    const impact = plan.impactPct;
    const ack = gate.ack ? el('label', { class: 'tr-ack' }, el('input', { type: 'checkbox', required: true }), ` I understand: ${S.prefs.slippage > SLIP.WARN_ABOVE ? `slippage is ${S.prefs.slippage / 100}%` : ''}${S.prefs.slippage > SLIP.WARN_ABOVE && impact >= IMPACT.WARN ? ' and ' : ''}${impact >= IMPACT.WARN ? `this buy moves the price ${impact.toFixed(1)}%` : ''}, so I may get much less.`) : null;
    const rows = [
      ['You spend', `${formatUnits(amount, 12, 12)} wXMR`],
      ['You get at least', `${formatUnits(plan.minimum, plan.outputDecimals, 2).replace(/^\d+/, (w) => Number(w).toLocaleString('en-US'))} $${c.symbol}`],
      ['Price impact', `${impact.toFixed(2)}% (${plan.impactSource})`],
      ['Slippage', `${S.prefs.slippage / 100}%`],
      ['Route', plan.quote.route.join(' → ') || 'Jupiter'],
      ['Simulated SOL cost', `${formatUnits(plan.simulatedCost ?? 0n, 9)} SOL (network fee and accounts)`],
    ];
    const d = el('dialog', { class: 'tr-dialog', 'aria-labelledby': 'tr-rv-h' }, el('form', { method: 'dialog' },
      el('h2', { id: 'tr-rv-h', text: `Review: buy $${c.symbol}` }),
      el('p', { class: 'tr-dim', text: `Simulated just now against Solana: the checks passed. It is simulated again right before your wallet asks you to sign. Shown because: ${gate.reasons.map((x) => ({ amount: 'bigger than your review limit', slippage: 'high slippage', impact: 'high price impact', risk: 'red flags on this coin', crash: `it just crashed (${c.crash?.label})` })[x]).join(', ')}.` }),
      el('dl', { class: 'tr-rows' }, rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })])),
      r.worst !== 'good' ? riskList(c) : null,
      ack,
      el('div', { class: 'tr-actions' }, el('button', { value: 'cancel', class: 'tr-ghost', text: 'Go back' }), el('button', { value: 'ok', class: 'tr-primary', text: `Continue to wallet` }))));
    d.addEventListener('close', () => { resolve(d.returnValue === 'ok'); d.remove(); });
    document.body.append(d); d.showModal();
  });
}

/* ------------------------------------------------------------------ keyboard */

const cardsIn = (i) => [...root.querySelectorAll(`[data-list="${COLS[i][0]}"] .tr-card:not(.tr-skel)`)];
let sel = null;
function focusCard() {
  const list = cardsIn(S.col);
  if (!list.length) return;
  S.idx = Math.max(0, Math.min(S.idx, list.length - 1));
  for (const x of root.querySelectorAll('.tr-card.is-sel')) x.classList.remove('is-sel');
  const c = list[S.idx]; c.classList.add('is-sel'); c.focus(); c.scrollIntoView({ block: 'nearest' });
}
function restoreSel() {
  if (!sel) return;
  const c = root.querySelector(`.tr-card[data-mint="${CSS.escape(sel)}"]`);
  if (c) { c.classList.add('is-sel'); if (document.activeElement === document.body) c.focus({ preventScroll: true }); }
}
root.addEventListener('focusin', (e) => {
  const c = e.target.closest?.('.tr-card'); if (!c) return;
  sel = c.dataset.mint; S.col = COLS.findIndex(([k]) => k === c.closest('[data-list]').dataset.list); S.idx = cardsIn(S.col).indexOf(c);
});
root.addEventListener('click', (e) => { const c = e.target.closest?.('.tr-card'); if (c && !e.target.closest('a,button')) { c.focus(); const x = S.view?.coins.find((y) => y.mint === c.dataset.mint); if (x) openDrawer(x); } });
document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open]') && e.key !== 'Escape') return;
  const a = keyAction({ key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, targetTag: e.target?.tagName, editable: e.target?.isContentEditable });
  if (!a) return;
  const coin = () => { const c = root.querySelector('.tr-card.is-sel'); return c && S.view?.coins.find((x) => x.mint === c.dataset.mint); };
  if (a.type === 'search') { e.preventDefault(); $('#tr-q').focus(); }
  else if (a.type === 'escape' && document.activeElement === $('#tr-q')) { $('#tr-q').value = ''; S.query = ''; render(); $('#tr-q').blur(); }
  else if (a.type === 'help') openHelp();
  else if (a.type === 'preset') pickPreset(a.index);
  else if (a.type === 'move') { e.preventDefault(); if (root.querySelector('.tr-card.is-sel')) S.idx += a.dy; focusCard(); }
  else if (a.type === 'column') { e.preventDefault(); S.col = (S.col + a.dx + 3) % 3; if (matchMedia('(max-width: 900px)').matches) showCol(COLS[S.col][0]); S.idx = 0; focusCard(); }
  else if (a.type === 'buy') { const c = coin(); if (c) quickBuy(c); else toast('info', 'Pick a coin first: j and k move through a column.'); }
  else if (a.type === 'risk') { const c = coin(); if (c) openRisk(c); }
  else if (a.type === 'open') { const c = coin(); if (c) openDrawer(c); }
});
setInterval(() => { if (S.view && !S.error && !S.view.fixture && !document.hidden) { const s = $('#tr-live span'); if (s) s.textContent = `Live · ${age(S.at)} ago · ${S.ms} ms`; } }, 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

build();
poll();
pollTicker();
