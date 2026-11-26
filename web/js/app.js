// jamtis app: Markets, Trade ticket, Launch, Portfolio, Proof, Docs. Live data and transactions come
// from the Solana engine (engines/sol) when served by it at /app; opened any other way the page
// falls back to sample markets and says so.
import { MARKETS, TIMEFRAMES, pollMarkets, fetchMarkets, fetchCensus, fetchTicker, fetchCandles, getJson, loadWatch, saveWatch, loadPads, age } from './data.js';
import { glyph, paintGlyphs } from './glyphs.js';
import { tokenIconSrc, tradeHref } from './token-links.js';
import { t, ready, lang, nf, decimal } from './i18n.js';
import './prefs.js';

await ready;

// Engine modules, served from the engine root. Loaded lazily so the design build still opens standalone.
const engine = {
  ui: () => import('/js/transactions-ui.js'),
  builder: () => import('/shared/builder.js'),
  fees: () => import('/shared/fees.js'),
  split: () => import('/shared/fee-split.js'),
};

// Fallback only: shown for Monero when /api/trenches cannot be reached, with the SAMPLE banner.
const SAMPLE = [
  ['Sample Alpha', 'SALP', 41200, 4.2, 18400, 62, 4, 'grad'],
  ['Sample Beta', 'SBET', 96100, -1.8, 41200, 88, 31, 'grad'],
  ['Sample Delta', 'SDEL', 22900, -0.4, 3100, 45, 12, 'new'],
  ['Sample Kappa', 'SKAP', 6800, 1.1, 900, 4, 1, 'new'],
  ['Sample Eta', 'SETA', 182000, 6.4, 35600, 100, 2880, 'live'],
  ['Sample Iota', 'SIOT', 74500, 18.0, 19400, 77, 22, 'grad'],
].map(([name, symbol, mcap, ch5, vol, bonded, minsAgo, list]) => ({ name, symbol, mint: 'sample-' + symbol, pair: null, icon: null, mcap, ch5, vol, bonded, createdAt: Date.now() - minsAgo * 60e3, list, stage: list === 'live' ? 'pool' : 'curve', ours: false, sample: true, priceUsd: mcap / 1e9, ch1h: null, ch24: null, liq: null, holders: null, buys24: null, sells24: null }));
const SAMPLE_WXMR_USD = 162;
const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
const VIEW_HASH = { trade: 'markets', launch: 'launch', swap: 'swap', portfolio: 'portfolio', proof: 'proof', learn: 'docs' };

const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => r.querySelectorAll(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// data: per market tab { rows, quoteUsd, stale, sample, error }; null until the first answer.
const st = { m: 'xmr', pair: 'xmr', list: 'new', unit: 'usd', side: 'buy', sel: null, tf: '15m', view: 'trade', data: { xmr: null, near: null, zec: null }, ticker: null, wallet: null, sol: null, tokenBal: null };
const watch = new Set(loadWatch());
// Launchpad filter ([] = every pad), pad counts per market from /api/census, and every mint seen per market (watch counts).
st.pads = loadPads(); st.padCounts = { xmr: null, near: null, zec: null }; st.seen = { xmr: new Set(), near: new Set(), zec: new Set() };
const mk = () => MARKETS[st.m];
const md = () => st.data[st.m];
const rowsNow = () => md()?.rows || [];
const mq = matchMedia('(max-width: 980px)');
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ---------- formatting (locale-aware, tabular via .n) ---------- */
const fin = (v) => v != null && Number.isFinite(+v);
const usd = (v) => {
  if (!fin(v)) return '—';
  v = +v;
  if (v >= 1000) return compact(v, { style: 'currency', currency: 'USD' });
  const d = v < 10 ? 2 : 0;
  return nf({ style: 'currency', currency: 'USD', minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
};
// Compact where the locale abbreviates (4.2K, 4,2 mil, 4.2万); whole numbers where it does not (de 4174 $).
function compact(v, base = {}) {
  const f = nf({ ...base, notation: 'compact', maximumFractionDigits: v >= 1e6 ? 2 : 1 });
  return f.formatToParts(v).some((p) => p.type === 'compact') ? f.format(v) : nf({ ...base, maximumFractionDigits: 0 }).format(v);
}
const cnum = (v) => !fin(v) ? '—' : +v >= 1000 ? compact(+v) : +v >= 1 ? nf({ minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v) : +v > 0 ? nf({ maximumSignificantDigits: 3 }).format(v) : '0';
const cint = (v) => !fin(v) ? '0' : nf({ maximumFractionDigits: 0 }).format(Math.round(+v));
const SUB = '₀₁₂₃₄₅₆₇₈₉';
// Tiny prices the way traders read them: $0.0₄3939 = $0.00003939.
function price(v) {
  if (!fin(v)) return '—';
  v = +v;
  if (v >= 0.01) { const d = v >= 1000 ? 0 : v >= 1 ? 2 : 4; return nf({ style: 'currency', currency: 'USD', minimumFractionDigits: d, maximumFractionDigits: d }).format(v); }
  if (v <= 0) return '$0';
  const m = v.toFixed(20).match(/^0\.(0+)(\d{1,4})/);
  if (!m) return '$' + v.toPrecision(3);
  const z = m[1].length, dec = decimal();
  if (z < 3) return '$0' + dec + v.toFixed(z + 4).slice(2);
  return '$0' + dec + '0' + [...String(z)].map((d) => SUB[d]).join('') + m[2].replace(/0+$/, '');
}
const quoteUsd = () => md()?.sample ? SAMPLE_WXMR_USD : (st.ticker?.[mk().quote] ?? md()?.quoteUsd ?? null);
const qv = (v) => { const p = quoteUsd(); if (!fin(v) || !p) return '—'; const q = v / p; return nf({ maximumFractionDigits: q >= 100 ? 0 : 2, minimumFractionDigits: q >= 100 ? 0 : 2 }).format(q) + ' ' + mk().label; };
const money = (v) => st.unit === 'usd' ? usd(v) : qv(v);
const pct = (v) => !fin(v) ? '—' : nf({ style: 'percent', signDisplay: 'exceptZero', minimumFractionDigits: Math.abs(v) >= 100 ? 0 : 1, maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 1 }).format(v / 100);
const pctPlain = (v) => nf({ style: 'percent', maximumFractionDigits: 2 }).format(v / 100);
const cls = (v) => !fin(v) || +v === 0 ? '' : v < 0 ? 'down' : 'up';
const chg = (v, label = '', id = '') => `<span${id ? ` id="${id}"` : ''} class="chg ${cls(v)}">${label ? `<small>${label}</small>` : ''}${pct(v)}</span>`;
const initials = (c) => esc(String(c.symbol || c.name || '?').slice(0, 2).toUpperCase());
// Resolve missing/stale census artwork lazily from this exact mint's metadata.
const av = (c) => {
  const src = tokenIconSrc(c); if (!src) return initials(c);
  return `<img src="${esc(src)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-i="${initials(c)}">`;
};
// Some icon hosts refuse cross-origin loads; fall back to the ticker initials.
document.addEventListener('error', (e) => { const img = e.target; if (img.tagName === 'IMG' && img.dataset.i != null) img.replaceWith(document.createTextNode(img.dataset.i)); }, true);
document.addEventListener('load', (e) => { const img = e.target; if (img.tagName === 'IMG' && img.dataset.i != null && img.naturalWidth <= 1) img.replaceWith(document.createTextNode(img.dataset.i)); }, true);
const short = (a) => a ? a.slice(0, 4) + '…' + a.slice(-4) : '';
const current = () => rowsNow().find((r) => r.mint === st.sel) || null;
const solscan = (kind, id) => `https://solscan.io/${kind}/${encodeURIComponent(id)}`;
const ext = (href, label, cls = 'lnk') => `<a class="${cls}" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}${glyph('ext')}</a>`;
const ago = (x) => { const ms = typeof x === 'number' ? x : Date.parse(x); return fin(ms) ? t('ago', { t: age(ms) }) : '—'; };
const stageName = (c) => t(c.stage === 'pool' ? 'stage.pool' : 'stage.curve');

/* ---------- banner ---------- */
function banner() {
  const b = $('#banner'), d = md();
  if (!d) { b.className = 'status'; b.textContent = t('status.loading', { m: mk().name }); return; }
  if (d.sample) { b.className = 'status warn'; b.textContent = t('status.sample') + (d.error ? ' · ' + t('status.sampleApi') : ''); return; }
  if (d.error && !d.rows.length) { b.className = 'status warn'; b.textContent = t('status.unavailable', { m: mk().name }); return; }
  b.className = 'status live';
  b.textContent = t('status.live', { q: mk().label }) + (d.stale ? ' · ' + t('status.stale') : '');
}

/* ---------- markets ---------- */
const COLS = 11;
const listName = (l) => t(l === 'watch' ? 'list.watchIn' : 'list.' + l);
// The server filters (pads, list) and sorts; sample data is split here.
function visibleRows() {
  const all = rowsNow();
  if (!md()?.sample) return all;
  const key = st.list === 'new' ? (c) => c.createdAt ?? 0 : st.list === 'grad' ? (c) => c.bonded ?? 0 : (c) => c.vol ?? 0;
  return (st.list === 'watch' ? all.filter((c) => watch.has(c.mint)) : all.filter((c) => c.list === st.list)).sort((a, b) => key(b) - key(a));
}
const watchCount = () => [...watch].filter((x) => st.seen[st.m].has(x)).length;
function listCount(l) {
  const d = md(); if (!d) return '';
  if (l === 'watch') return watchCount() || '';
  if (d.sample) return d.rows.filter((c) => c.list === l).length;
  return d.listCounts ? d.listCounts[l] ?? '' : '';
}

/* ---------- launchpad filter ---------- */
const PAGE = 100;
const qkey = () => `${st.m}|${st.list}|${st.list === 'watch' ? [...watch].sort().join(',') : st.pads.join(',')}`;
// One /api/census page for the open list. A poll refetches everything loaded so far (up to 500 rows).
async function fetchPage(m, cursor = null) {
  const key = qkey(), loaded = md()?.key === key ? md().rows.length : 0;
  const d = await fetchCensus(m, { pads: st.pads, list: st.list, mints: [...watch], cursor, limit: cursor ? PAGE : Math.min(500, Math.max(PAGE, loaded)) });
  d.key = key;
  return d;
}
function setData(m, d) {
  const old = st.data[m];
  let rows = d.rows, next = d.nextCursor;
  if (old?.key === d.key && !old.sample && old.rows.length > rows.length) {
    const have = new Set(rows.map((r) => r.mint));
    rows = rows.concat(old.rows.filter((r) => !have.has(r.mint)));
    next = old.nextCursor;
  }
  for (const r of rows) st.seen[m].add(r.mint);
  if (d.pads?.length) st.padCounts[m] = d.pads;
  st.data[m] = { rows, quoteUsd: d.quoteUsd ?? old?.quoteUsd ?? null, stale: d.stale, sample: false, error: '', key: d.key, nextCursor: next, listCounts: d.listCounts, total: d.total, censusAt: d.censusAt };
}
// A filter or list change: drop the rows for the old query and fetch now.
function requery() {
  const old = md();
  st.data[st.m] = old && !old.sample ? { ...old, rows: [], key: null, nextCursor: null, loading: true } : old;
  st.sel = null; render(); poller?.now();
}
let moreBusy = false;
async function loadMore() {
  const d = md(); if (moreBusy || !d?.nextCursor || d.sample || d.key !== qkey()) return;
  moreBusy = true;
  try {
    const n = await fetchPage(st.m, d.nextCursor);
    if (md() !== d || n.key !== qkey()) return;
    const have = new Set(d.rows.map((r) => r.mint));
    d.rows = d.rows.concat(n.rows.filter((r) => !have.has(r.mint)));
    for (const r of n.rows) st.seen[st.m].add(r.mint);
    d.nextCursor = n.nextCursor;
    render();
  } catch { /* the next scroll retries */ } finally { moreBusy = false; }
}
const moreObs = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) loadMore(); }, { rootMargin: '600px 0px' });

function emptyRow() {
  const d = md(), m = esc(mk().name), q = esc(mk().label);
  if (!d || d.loading) return Array.from({ length: 6 }, () => `<tr aria-hidden="true"><td><span class="coin"><span class="av"></span><span style="width:120px"><span class="skel"></span></span></span></td>${'<td><span class="skel" style="width:48px;margin-left:auto"></span></td>'.repeat(2)}${'<td class="h"><span class="skel" style="width:48px;margin-left:auto"></span></td>'.repeat(5)}<td class="h"></td><td class="h"></td><td></td></tr>`).join('');
  const wrap = (inner) => `<tr><td colspan="${COLS}" class="empty"><div class="empty-state">${inner}</div></td></tr>`;
  if (d.error && !d.rows.length) return wrap(`<span class="gl">${glyph('refresh')}</span><b>${esc(t('empty.unavailable', { m: mk().name }))}</b><p>${esc(t('empty.unavailableP'))}</p>`);
  const inMarket = d.sample ? d.rows.length : (st.padCounts[st.m] || []).reduce((s, p) => s + (p.within ? 0 : p.count), 0);
  if (!inMarket) return wrap(`<span class="gl">${glyph('launch')}</span><b>${esc(t('empty.none', { m: mk().name }))}</b><p>${esc(t('empty.noneP', { q: mk().label }))}</p><button class="btn primary" data-launch="${st.m}">${esc(t('empty.launchM', { m: mk().name }))}</button>`);
  if (st.list === 'watch') return wrap(`<span class="gl">${glyph('star')}</span><b>${esc(t('empty.watch', { m: mk().name }))}</b><p>${esc(t('empty.watchP'))}</p>`);
  void m; void q;
  return wrap(`<b>${esc(t('empty.list', { l: listName(st.list) }))}</b><p>${esc(t('empty.listP'))}</p><button class="btn ghost sm" data-launch="${st.m}">${esc(t('empty.launch'))}</button>`);
}

function row(c) {
  const tag = c.ours ? '<span class="tag ours">JAMTIS</span>' : `<span class="tag">${c.stage === 'pool' ? 'POOL' : 'CURVE'}</span>`;
  const bonded = c.stage === 'pool' ? `<span class="muted">${esc(t('row.pool'))}</span>` : c.bonded == null ? '—' : `${pctPlain(c.bonded)}<span class="bar"><i style="width:${Math.min(100, c.bonded)}%"></i></span>`;
  const pad = c.pad ? `<span class="tag pad" title="${esc(c.pad.label)}">${esc(c.pad.label)}</span>` : '';
  return `<tr data-mint="${esc(c.mint)}" tabindex="0" aria-selected="${c.mint === st.sel}">
    <td><span class="coin"><span class="av">${av(c)}</span><span><b>${esc(c.name)}</b><small>${esc(c.symbol)}${tag}${pad}${c.crash ? `<span class="tag down" title="${esc(c.crash)}">CRASH</span>` : ''}</small></span></span></td>
    <td class="n">${money(c.mcap)}</td><td class="n ${cls(c.ch5)}">${pct(c.ch5)}</td><td class="n h ${cls(c.ch1h)}">${pct(c.ch1h)}</td><td class="n h ${cls(c.ch24)}">${pct(c.ch24)}</td>
    <td class="n h">${money(c.vol)}</td><td class="n h h2">${money(c.liq)}</td><td class="n h h2">${fin(c.holders) ? cint(c.holders) : '—'}</td>
    <td class="n h">${bonded}</td><td class="n h muted">${age(c.createdAt)}</td>
    <td><button class="buy" data-buy="${esc(c.mint)}" aria-label="${esc(t('row.buyAria', { s: c.symbol }))}">${esc(t('bs.buy'))}</button></td></tr>`;
}

function render() {
  document.body.dataset.m = st.view === 'launch' ? st.pair : st.m;
  $$('.bar2 .mkt button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.m === st.m)));
  $('#qbtn').textContent = mk().label;
  banner();
  for (const l of ['new', 'grad', 'live', 'watch']) { const n = listCount(l); $(`[data-ct="${l}"]`).textContent = n === '' || !n && l === 'watch' ? '' : n; }
  const rows = visibleRows();
  $('#ticket').hidden = !rowsNow().length;
  let html = rows.map(row).join('') || emptyRow();
  const next = md()?.nextCursor;
  if (rows.length && next) html += `<tr class="more" id="more" aria-hidden="true"><td colspan="${COLS}">${esc(t('pad.more2'))}</td></tr>`;
  else if (rows.length && rows.length < 12) html += `<tr class="tail"><td colspan="${COLS}">${esc(t('tail', { l: listName(st.list), m: mk().name, n: rows.length }))} <button data-launch="${st.m}">${esc(t('tail.launch'))}</button></td></tr>`;
  $('#rows').innerHTML = html;
  moreObs.disconnect(); if ($('#more')) moreObs.observe($('#more'));
  const pickFrom = rows.length ? rows : rowsNow();
  if (pickFrom[0] && !pickFrom.some((r) => r.mint === st.sel)) pick(pickFrom[0].mint, false);
  else if (st.sel) pick(st.sel, false, true);
  if ($('#csheet').open && !current()) $('#csheet').close();
}

$('#rows').addEventListener('click', (e) => {
  const launchBtn = e.target.closest('[data-launch]');
  if (launchBtn) { setPair(launchBtn.dataset.launch); go('launch'); return; }
  const buy = e.target.closest('[data-buy]');
  const tr = e.target.closest('tr[data-mint]');
  if (!tr) return;
  if (buy) setSide('buy');
  pick(tr.dataset.mint, true);
});
$('#rows').addEventListener('keydown', (e) => {
  const tr = e.target.closest('tr[data-mint]');
  if (tr && e.target === tr && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); pick(tr.dataset.mint, true); }
});

/* ---------- candlestick chart ---------- */
function sampleCandles(seed) {
  const out = []; let v = 46; const t0 = Date.now() - 96 * 15 * 60e3;
  for (let i = 0; i < 96; i++) { const o = v; v += Math.sin(i * .4 + seed) * 1.6 + Math.cos(i * .13 + seed * 2) * 1.2 - .1; const c = v; out.push({ t: t0 + i * 15 * 60e3, o, c, h: Math.max(o, c) + Math.abs(Math.sin(i + seed)) * .9, l: Math.min(o, c) - Math.abs(Math.cos(i * 1.3 + seed)) * .9, v: 200 + Math.abs(Math.sin(i * .7 + seed)) * 900 }); }
  return out;
}
function tlabel(ts, tf) {
  const d = new Date(ts);
  return tf === '5m' || tf === '15m' ? d.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit', hour12: false }) : d.toLocaleDateString(lang, { month: 'short', day: 'numeric' });
}
function drawCandles(svg, cs, { note, axis = false } = {}) {
  const box = svg.getBoundingClientRect();
  const W = Math.max(160, Math.round(box.width || 340)), H = Math.max(80, Math.round(box.height || 140));
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg._geo = null; svg._cs = cs; svg._opt = { note, axis };
  if (!cs || cs.length < 2) {
    svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" dominant-baseline="middle" class="cv-note">${esc(note || t('ch.none'))}</text>`;
    return;
  }
  const padL = 4, padR = axis ? 76 : 6, padT = 10, padB = axis ? 22 : 4;
  const volH = Math.round((H - padT - padB) * .2), gap = 6, pH = H - padT - padB - volH - gap;
  let lo = Infinity, hi = -Infinity, vmax = 0;
  for (const k of cs) { lo = Math.min(lo, k.l); hi = Math.max(hi, k.h); vmax = Math.max(vmax, k.v); }
  if (!(hi > lo)) { hi = hi * 1.01 || 1; lo = lo * .99; }
  const span = hi - lo, y = (p) => padT + (hi - p) / span * pH;
  const n = cs.length, cw = (W - padL - padR) / n, bw = Math.max(1, Math.min(14, cw * .66)), vy0 = H - padB;
  let grid = '', vols = '', wicks = '', bodies = '', labels = '';
  for (let i = 0; i <= 4; i++) {
    const gy = Math.round(padT + pH * i / 4) + .5;
    grid += `<line x1="${padL}" x2="${W - padR}" y1="${gy}" y2="${gy}"/>`;
    if (axis) labels += `<text x="${W - padR + 8}" y="${gy}" dominant-baseline="middle" class="cv-ax">${esc(price(hi - span * i / 4))}</text>`;
  }
  for (let i = 0; i < n; i++) {
    const k = cs[i], x = padL + cw * i + cw / 2, u = k.c >= k.o ? 'u' : 'd';
    const yo = y(k.o), yc = y(k.c), top = Math.min(yo, yc), hgt = Math.max(1, Math.abs(yo - yc));
    wicks += `<line class="w${u}" x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${y(k.h).toFixed(1)}" y2="${y(k.l).toFixed(1)}"/>`;
    bodies += `<rect class="b${u}" x="${(x - bw / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${bw.toFixed(1)}" height="${hgt.toFixed(1)}"/>`;
    const vh = vmax ? Math.max(.5, k.v / vmax * volH) : 0;
    vols += `<rect class="v${u}" x="${(x - bw / 2).toFixed(1)}" y="${(vy0 - vh).toFixed(1)}" width="${bw.toFixed(1)}" height="${vh.toFixed(1)}"/>`;
  }
  const last = cs[n - 1], yl = y(last.c), lu = last.c >= last.o ? 'u' : 'd';
  let lastLine = `<line class="cv-last" x1="${padL}" x2="${W - padR}" y1="${yl.toFixed(1)}" y2="${yl.toFixed(1)}"/>`;
  if (axis) {
    lastLine += `<rect class="tag${lu}" x="${W - padR + 2}" y="${(yl - 10).toFixed(1)}" width="${padR - 4}" height="20" rx="2"/><text x="${W - padR + 8}" y="${yl.toFixed(1)}" dominant-baseline="middle" class="cv-tag">${esc(price(last.c))}</text>`;
    const steps = Math.max(2, Math.min(6, Math.floor((W - padR) / 140)));
    for (let s = 0; s <= steps; s++) { const i = Math.min(n - 1, Math.round((n - 1) * s / steps)); const x = padL + cw * i + cw / 2; labels += `<text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="${s === 0 ? 'start' : s === steps ? 'end' : 'middle'}" class="cv-ax">${esc(tlabel(cs[i].t, st.tf))}</text>`; }
  }
  svg.innerHTML = `<g class="cv-grid">${grid}</g><g shape-rendering="crispEdges">${vols}</g><g>${wicks}</g><g shape-rendering="crispEdges">${bodies}</g>${lastLine}${labels}<g class="cv-x"></g>`;
  svg._geo = { cw, padL, padR, padT, pH, W, H, y, n };
}
const chartReq = { ticket: 0, sheet: 0 };
async function loadChart(c, target) {
  const svg = target === 'ticket' ? $('#spark') : $('#cs-chart'), axis = target === 'sheet';
  const id = ++chartReq[target];
  const show = (cs) => {
    const list = target === 'ticket' ? cs.slice(-64) : cs;
    drawCandles(svg, list, { axis, note: t('ch.none') });
    if (target === 'sheet') ohlc(list[list.length - 1]);
  };
  if (c.sample) { show(sampleCandles(c.symbol.charCodeAt(1))); return; }
  if (!c.pair) { drawCandles(svg, null, { axis, note: t('ch.nopool') }); return; }
  drawCandles(svg, null, { axis, note: t('ch.loading') });
  try {
    const cs = await fetchCandles(c.pair, c.mint, st.tf);
    if (id === chartReq[target]) show(cs);
  } catch (e) {
    if (id !== chartReq[target]) return;
    const busy = /429|rate|busy/i.test(e.message || '');
    drawCandles(svg, null, { axis, note: t(busy ? 'ch.busy' : 'ch.unavail') });
    setTimeout(() => { if (id === chartReq[target] && current()?.mint === c.mint) loadChart(c, target); }, busy ? 15_000 : 30_000);
  }
}
new ResizeObserver((es) => { for (const e of es) { const s = e.target; if (s._opt) drawCandles(s, s._cs, s._opt); } }).observe($('#spark'));
new ResizeObserver((es) => { for (const e of es) { const s = e.target; if (s._opt && $('#csheet').open) drawCandles(s, s._cs, s._opt); } }).observe($('#cs-chart'));

function paintTf() {
  $$('[data-tf]').forEach((g) => { g.innerHTML = Object.keys(TIMEFRAMES).map((k) => `<button class="chip" data-t="${k}" aria-pressed="${k === st.tf}">${k}</button>`).join(''); });
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-tf] .chip'); if (!b || b.dataset.t === st.tf) return;
  st.tf = b.dataset.t; paintTf();
  const c = current(); if (!c) return;
  loadChart(c, 'ticket'); if ($('#csheet').open) loadChart(c, 'sheet');
});

/* ---------- ticket ---------- */
function pick(mint, open, refreshOnly = false) {
  const c = rowsNow().find((x) => x.mint === mint); if (!c) return;
  const changed = st.sel !== mint;
  st.sel = mint;
  $$('#rows tr[data-mint]').forEach((tr) => tr.setAttribute('aria-selected', String(tr.dataset.mint === mint)));
  $('#t-av').innerHTML = av(c);
  $('#t-name').textContent = c.name;
  $('#t-sub').textContent = `${c.symbol} · ${t('tk.pair', { q: mk().label })} · ${stageName(c)}`;
  $('#t-px').textContent = price(c.priceUsd);
  $('#t-c5').outerHTML = chg(c.ch5, '5m', 't-c5');
  $('#t-c1').outerHTML = chg(c.ch1h, '1h', 't-c1');
  $('#t-c24').outerHTML = chg(c.ch24, '24h', 't-c24');
  $('#t-mc').textContent = money(c.mcap);
  $('#t-liq').textContent = money(c.liq);
  $('#t-vol').textContent = money(c.vol);
  $('#t-hold').textContent = fin(c.holders) ? cint(c.holders) : '—';
  $('#t-tx').innerHTML = fin(c.buys24) || fin(c.sells24) ? `<span class="up">${cint(c.buys24)}</span> <span class="muted">/</span> <span class="down">${cint(c.sells24)}</span>` : '—';
  if (c.stage === 'pool') { $('#t-bdl').textContent = t('st.stage'); $('#t-bd').textContent = t('st.graduated'); }
  else { $('#t-bdl').textContent = t('th.bonded'); $('#t-bd').innerHTML = c.bonded == null ? '—' : `${pctPlain(c.bonded)}<span class="bar"><i style="width:${Math.min(100, c.bonded)}%"></i></span>`; }
  paintStar(c);
  paintFee(c);
  if (changed || !refreshOnly) { loadChart(c, 'ticket'); st.tokenBal = null; paintSide(); }
  if (open) openSheet();
}
// One all-in figure everywhere: pump's fee plus the highest creator fee pump allows (the real
// creator fee of a coin not launched here is not known), from the engine's own constants.
function paintFee(c) {
  const el = $('#t-fee'), pop = $('#t-feeb');
  if (!B || !c) { el.textContent = t('fee.title') + ' —'; pop.textContent = t('fee.na'); return; }
  const P = B.PUMP_FEES, max = P.legacyCreatorFeeCeilingBps, venue = c.stage === 'pool' ? 'amm' : 'curve';
  const cost = B.tradeCost(mk().quote, max, venue), x = (n) => pctPlain(n / 100);
  el.textContent = t('fee.allin', { p: x(cost.totalBps) });
  pop.innerHTML = `<b>${esc(t('fee.title'))} · ${esc(x(cost.totalBps))}</b><span>${esc(venue === 'curve' ? t('fee.curve', { a: x(P.curveProtocolBps), b: x(max) }) : t('fee.pool', { a: x(P.ammExotic.lpBps), b: x(P.ammExotic.protocolBps), c: x(max) }))}</span><span>${esc(t('fee.split'))}</span><span>${esc(t('fee.hop', { q: mk().label }))}</span>`;
  paintFsLine(c);
}
function paintStar(c) {
  const on = watch.has(c.mint), b = $('#t-watch');
  b.setAttribute('aria-pressed', String(on));
  b.setAttribute('aria-label', t(on ? 'tk.unwatch' : 'tk.watch', { s: c.symbol }));
  b.innerHTML = glyph('star', on ? 'f' : 'o');
}

$('#t-watch').addEventListener('click', () => {
  const c = current(); if (!c) return;
  if (watch.has(c.mint)) watch.delete(c.mint); else watch.add(c.mint);
  if (!saveWatch(watch)) toast(t('toast.watchSave'));
  if (st.list === 'watch') { md().rows = rowsNow().filter((r) => watch.has(r.mint)); md().key = qkey(); render(); } else { paintStar(c); $('[data-ct="watch"]').textContent = watchCount() || ''; }
});

/* mobile bottom sheet: inert while closed so it is out of the tab order */
let sheetReturn = null;
function syncInert() { const tk = $('#ticket'); tk.inert = mq.matches && !tk.classList.contains('open'); }
function openSheet() {
  if (!mq.matches) return;
  const tk = $('#ticket');
  if (!tk.classList.contains('open')) sheetReturn = document.activeElement;
  tk.classList.add('open'); $('#scrim').classList.add('on'); syncInert();
  requestAnimationFrame(() => $('#close').focus({ preventScroll: true }));
}
function closeSheet() {
  const tk = $('#ticket'), was = tk.classList.contains('open');
  tk.classList.remove('open'); $('#scrim').classList.remove('on'); syncInert();
  if (was && sheetReturn && document.contains(sheetReturn)) sheetReturn.focus({ preventScroll: true });
}
mq.addEventListener('change', () => { if (!mq.matches) closeSheet(); syncInert(); });
$('#scrim').addEventListener('click', closeSheet);
$('#close').addEventListener('click', closeSheet);
// Drag the sheet down by its handle or header to dismiss.
{
  const tk = $('#ticket'); let y0 = null, dy = 0;
  tk.addEventListener('pointerdown', (e) => { if (!mq.matches || !e.target.closest('.grab, .th') || e.target.closest('button')) return; y0 = e.clientY; dy = 0; tk.style.transition = 'none'; });
  tk.addEventListener('pointermove', (e) => { if (y0 == null) return; dy = Math.max(0, e.clientY - y0); tk.style.transform = `translateY(${dy}px)`; });
  const end = () => { if (y0 == null) return; y0 = null; tk.style.transition = ''; tk.style.transform = ''; if (dy > 90) closeSheet(); };
  tk.addEventListener('pointerup', end); tk.addEventListener('pointercancel', end);
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !document.querySelector('dialog[open]')) closeSheet(); });

/* ---------- expanded chart sheet ---------- */
const csheet = $('#csheet');
function ohlc(k) {
  const o = $('#cs-ohlc');
  if (!k) { o.innerHTML = ''; return; }
  const u = k.c >= k.o ? 'up' : 'down';
  o.innerHTML = `<span>${esc(new Date(k.t).toLocaleString(lang, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }))}</span><span>O<b>${esc(price(k.o))}</b></span><span>H<b>${esc(price(k.h))}</b></span><span>L<b>${esc(price(k.l))}</b></span><span>C<b class="${u}">${esc(price(k.c))}</b></span><span>Vol<b>${usd(k.v)}</b></span>`;
}
function openChart() {
  const c = current();
  if (!c) { toast(t('toast.pick')); return; }
  $('#cs-av').innerHTML = av(c);
  $('#cs-name').textContent = `${c.name} · ${c.symbol}`;
  $('#cs-sub').textContent = `${t('tk.pair', { q: mk().label })} · ${stageName(c)} · USD`;
  $('#cs-px').textContent = price(c.priceUsd);
  $('#cs-chg').outerHTML = chg(c.ch24, '24h', 'cs-chg');
  const links = [];
  if (!c.sample) {
    links.push(`<a class="btn primary sm" href="${esc(tradeHref(c.mint, mk().quote))}">Open trading terminal</a>`);
    if (c.url) links.push(ext(c.url, 'DexScreener', 'btn ghost sm'));
    if (c.pair) links.push(ext(`https://www.geckoterminal.com/solana/pools/${c.pair}`, 'GeckoTerminal', 'btn ghost sm'));
    links.push(ext(solscan('token', c.mint), 'Solscan', 'btn ghost sm'));
  }
  $('#cs-links').innerHTML = links.join('') + `<span class="src">${esc(t(c.sample ? 'cs.sample' : 'cs.src'))}</span>`;
  csheet.showModal();
  requestAnimationFrame(() => loadChart(c, 'sheet'));
}
$('#chart').addEventListener('click', openChart);
$('#cs-x').addEventListener('click', () => csheet.close());
csheet.addEventListener('click', (e) => { if (e.target === csheet) csheet.close(); });
{
  const svg = $('#cs-chart');
  const at = (e) => {
    const g = svg._geo; if (!g) return null;
    const r = svg.getBoundingClientRect(), x = (e.clientX - r.left) * (g.W / r.width);
    return Math.max(0, Math.min(g.n - 1, Math.floor((x - g.padL) / g.cw)));
  };
  svg.addEventListener('pointermove', (e) => {
    const i = at(e); if (i == null) return;
    const g = svg._geo, k = svg._cs[i], x = g.padL + g.cw * i + g.cw / 2, yy = g.y(k.c);
    svg.querySelector('.cv-x').innerHTML = `<line x1="${x}" x2="${x}" y1="${g.padT}" y2="${g.H - 22}"/><line x1="${g.padL}" x2="${g.W - g.padR}" y1="${yy}" y2="${yy}"/>`;
    ohlc(k);
  });
  svg.addEventListener('pointerleave', () => { const x = svg.querySelector('.cv-x'); if (x) x.innerHTML = ''; ohlc(svg._cs?.[svg._cs.length - 1]); });
}

/* ---------- side + amount ---------- */
const PRE_BUY = ['0.1', '0.5', '1', 'max'], PRE_SELL = ['25%', '50%', '75%', 'max'];
function paintSide() {
  const c = current();
  const buy = st.side === 'buy', q = mk().label, sym = c?.symbol || t('tk.coin');
  $('#t-unit').textContent = buy ? 'SOL' : (c?.symbol || t('tk.tokens'));
  $('#t-pay').textContent = buy ? `SOL · ${st.wallet ? short(st.wallet) : t('ln.connect')}` : `${sym} → ${q} → SOL`;
  $('#t-route').textContent = buy ? `SOL → ${q} → ${sym} · ${t('ln.approvals')}` : `${sym} → ${q} → SOL · ${t('ln.approvals')}`;
  $('#t-bal').textContent = buy ? (st.sol == null ? '—' : nf({ minimumFractionDigits: 4, maximumFractionDigits: 4 }).format(st.sol)) : (st.tokenBal == null ? '—' : cnum(st.tokenBal));
  $$('.pre button').forEach((b, i) => { const v = (buy ? PRE_BUY : PRE_SELL)[i]; b.dataset.v = v; b.textContent = v === 'max' ? t('amt.max') : v; });
  $('#slide').setAttribute('aria-label', t('slide.' + st.side));
  if (!buy && st.wallet && c && !c.sample && st.tokenBal == null) loadTokenBal(c);
}

function setSide(side) {
  st.side = side; $('#bs').dataset.v = side;
  $$('#bs button').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.v === side)));
  $('#amt').value = side === 'buy' ? '0.1' : '';
  paintSide(); resetTrade();
}
$$('#bs button').forEach((b) => b.addEventListener('click', () => { if (st.side !== b.dataset.v) setSide(b.dataset.v); }));
$$('.pre button').forEach((b) => b.addEventListener('click', () => {
  const v = b.dataset.v;
  if (st.side === 'buy') {
    if (v !== 'max') { $('#amt').value = v; return; }
    if (st.sol == null) { toast(t('toast.max')); return; }
    $('#amt').value = Math.max(0, st.sol - 0.02).toFixed(4); // keep SOL for fees and rent
  } else {
    if (st.tokenBal == null) { toast(t(st.wallet ? 'toast.noTok' : 'toast.sellConnect')); return; }
    const f = v === 'max' ? 1 : parseInt(v, 10) / 100;
    $('#amt').value = String(+(st.tokenBal * f).toFixed(6));
  }
}));

/* ---------- wallet ---------- */
function provider() { return window.phantom?.solana || window.solana || window.solflare || null; }
async function rpc(method, params) {
  const r = await fetch('/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method, params }) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.error) throw new Error(j?.error?.message || j?.error || 'RPC failed');
  return j.result;
}
async function refreshBalances() {
  if (!st.wallet) { st.sol = null; paintWallet(); return; }
  try { st.sol = (await rpc('getBalance', [st.wallet, { commitment: 'confirmed' }])).value / 1e9; } catch { st.sol = null; }
  paintWallet();
}
async function loadTokenBal(c) {
  try {
    const res = await rpc('getTokenAccountsByOwner', [st.wallet, { mint: c.mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    st.tokenBal = res.value.reduce((s, a) => s + (Number(a.account.data.parsed?.info?.tokenAmount?.uiAmount) || 0), 0);
  } catch { st.tokenBal = null; return; }
  if (current()?.mint === c.mint && st.side === 'sell') paintSide();
}
let walletWas;
function paintWallet() {
  const btn = $('#connect');
  btn.textContent = st.wallet ? short(st.wallet) : t('wallet.connect');
  btn.classList.toggle('primary', !st.wallet); btn.classList.toggle('ghost', !!st.wallet);
  btn.title = t(st.wallet ? 'wallet.connectedTitle' : 'wallet.connectTitle');
  const bal = $('.bal');
  bal.hidden = !st.wallet;
  if (st.wallet) {
    $('#bal-sol').textContent = st.sol == null ? '— SOL' : nf({ minimumFractionDigits: 4, maximumFractionDigits: 4 }).format(st.sol) + ' SOL';
    const solUsd = st.ticker?.sol;
    $('#bal-usd').textContent = st.sol != null && solUsd ? usd(st.sol * solUsd) : '';
  }
  paintSide();
  if (walletWas !== st.wallet) { walletWas = st.wallet; drawFs(); paintFsBanner(); if (st.view === 'portfolio') renderPortfolio(); }
}
async function connect({ silent = false } = {}) {
  const p = provider();
  if (silent && !window.phantom?.solana?.isPhantom) return; // only Phantom reconnects without a prompt
  if (!p) { if (!silent) toast(t('toast.noWallet')); return; }
  // The engine's signer looks at window.phantom.solana / window.solana; point Solflare there when it is the only wallet.
  if (!window.phantom?.solana && !window.solana && window.solflare) window.solana = window.solflare;
  const btn = $('#connect');
  if (!silent) btn.setAttribute('aria-busy', 'true');
  try {
    const r = await p.connect(silent ? { onlyIfTrusted: true } : undefined);
    const key = r?.publicKey || p.publicKey;
    st.wallet = key ? key.toString() : null;
  } catch (e) { if (!silent) toast(e?.message || t('toast.cancel')); return; } finally { btn.removeAttribute('aria-busy'); }
  if (!p._jamtisBound && p.on) { p._jamtisBound = true; p.on('accountChanged', (k) => { st.wallet = k ? k.toString() : null; st.tokenBal = null; refreshBalances(); }); p.on('disconnect', () => { st.wallet = null; refreshBalances(); }); }
  refreshBalances();
}
async function toggleWallet() {
  if (st.wallet) { try { await provider()?.disconnect?.(); } catch {} st.wallet = null; st.tokenBal = null; refreshBalances(); return; }
  connect();
}
$('#connect').addEventListener('click', toggleWallet);

/* ---------- toast ---------- */
function toast(msg) {
  let n = $('#toast');
  if (!n) { n = document.createElement('p'); n.id = 'toast'; n.className = 'toast'; n.setAttribute('role', 'status'); document.body.append(n); }
  n.textContent = msg; clearTimeout(toast.t); toast.t = setTimeout(() => n.remove(), 5000);
}

/* ---------- slide to confirm ---------- */
function slider(el, label, onDone) {
  const knob = el.querySelector('.knob'), lbl = el.querySelector('.lbl');
  let x0 = 0, dx = 0, drag = false, timer = 0;
  const max = () => el.clientWidth - knob.offsetWidth - 6;
  const done = () => { clearTimeout(timer); knob.classList.add('anim'); knob.style.transform = `translateX(${max()}px)`; el.classList.add('done'); lbl.textContent = onDone(); timer = setTimeout(reset, 2200); };
  const reset = () => { clearTimeout(timer); knob.classList.add('anim'); knob.style.transform = 'translateX(0)'; el.classList.remove('done'); lbl.textContent = label(); };
  knob.addEventListener('pointerdown', (e) => { drag = true; dx = 0; x0 = e.clientX; knob.classList.remove('anim'); knob.setPointerCapture(e.pointerId); });
  knob.addEventListener('pointermove', (e) => { if (!drag) return; dx = Math.max(0, Math.min(max(), e.clientX - x0)); knob.style.transform = `translateX(${dx}px)`; });
  const up = () => { if (!drag) return; drag = false; if (dx > max() * .85) done(); else reset(); dx = 0; };
  knob.addEventListener('pointerup', up); knob.addEventListener('pointercancel', up);
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); done(); } });
  lbl.textContent = label();
  return reset;
}

// Opens the engine's existing trade dialog (js/transactions-ui.js) with the amount filled in and
// starts its build + simulation. Nothing is sent until the user presses Sign there and approves in the wallet.
function trade() {
  const c = current();
  if (!c) return t('tr.pick');
  if (c.sample) return t('tr.sample');
  const amount = $('#amt').value.trim();
  if (!(Number(amount) > 0)) { $('#amt').focus(); return t('tr.amount'); }
  const q = mk();
  $('#slide').setAttribute('aria-busy', 'true');
  engine.ui().finally(() => $('#slide').removeAttribute('aria-busy')).then((ui) => {
    ui.openTrade({ mint: c.mint, symbol: c.symbol, side: st.side, amount, quoteMint: c.quoteMint || q.mint, quoteLabel: q.label });
    setTimeout(() => document.querySelector('dialog.lp-dialog form')?.requestSubmit(), 0);
  }).catch(() => toast(t('tr.engine')));
  return t('tr.review');
}
const sideLabel = () => t('slide.' + st.side);
const resetTrade = slider($('#slide'), sideLabel, trade);

// Give the engine dialog's result line a state so ui.css can show an error / busy / done mark.
// The engine sets plain English text only; we classify it by what the dialog shows next to it.
const BUSY = [/^Building and simulating/, /^Approve in your wallet/];
const OK = [/^Fees sent/, /^Your token is created/, /^The fee split is set/, /^Preparation confirmed/, /^First swap confirmed/, /^Swap confirmed/, /^Your first conversion was confirmed/];
const INFO = [/^No transaction is pending/];
function classify(r) {
  const s0 = r.textContent.trim(), sign = r.closest('dialog')?.querySelector('[data-sign]');
  const s = !s0 || INFO.some((x) => x.test(s0)) ? '' : BUSY.some((x) => x.test(s0)) ? 'busy' : OK.some((x) => x.test(s0)) ? 'ok' : sign && !sign.hidden ? '' : 'error';
  if (s) r.dataset.state = s; else delete r.dataset.state;
}
new MutationObserver((ms) => {
  for (const m of ms) for (const n of m.addedNodes) {
    if (n.nodeType !== 1 || !n.matches('dialog.lp-dialog')) continue;
    const r = n.querySelector('[data-result]'); if (!r) continue;
    new MutationObserver(() => classify(r)).observe(n, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
  }
}).observe(document.body, { childList: true });

/* ---------- controls + routing ---------- */
let poller = null;
$$('.bar2 .mkt button').forEach((b) => b.addEventListener('click', () => {
  if (st.m === b.dataset.m) return;
  st.m = b.dataset.m; st.sel = null;
  if (md() && !md().sample && md().key !== qkey()) requery(); else { render(); poller?.now(); }
}));
$$('.lists button').forEach((b) => b.addEventListener('click', () => { if (st.list === b.dataset.l) return; st.list = b.dataset.l; $$('.lists button').forEach((x) => x.setAttribute('aria-selected', String(x === b))); if (md()?.sample) render(); else requery(); }));
$$('.unit button').forEach((b) => b.addEventListener('click', () => { st.unit = b.dataset.u; $$('.unit button').forEach((x) => x.setAttribute('aria-pressed', String(x === b))); render(); }));
$('#privbtn').addEventListener('click', () => { const on = !document.body.classList.contains('priv-on'); document.body.classList.toggle('priv-on', on); $('#privbtn').setAttribute('aria-pressed', String(on)); });

function go(v, { push = true } = {}) {
  // Docs live in docs.html (sidebar, topics, on-this-page rail); the app's Docs tab opens it.
  if (v === 'learn') { if (push) location.assign('docs.html'); else location.replace('docs.html'); return; }
  if (!VIEW_HASH[v]) v = 'trade';
  st.view = v;
  $$('.view').forEach((x) => x.hidden = x.dataset.view !== v);
  $$('.tabs button, .tabbar button[data-v]').forEach((b) => { if (b.dataset.v === v) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  document.body.dataset.m = v === 'launch' ? st.pair : st.m;
  document.body.dataset.view = v;
  if (v === 'swap') mountSwapView();
  closeSheet();
  if (push) history.replaceState(null, '', location.pathname + location.search + '#' + VIEW_HASH[v]);
  window.scrollTo(0, 0);
  if (v === 'portfolio') { renderPortfolio(); paintFsBanner(); }
  if (v === 'proof') renderProof();
}
const fromHash = () => Object.keys(VIEW_HASH).find((k) => '#' + VIEW_HASH[k] === location.hash) || 'trade';
addEventListener('hashchange', () => go(fromHash(), { push: false }));
$$('.tabs button, .tabbar button[data-v]').forEach((b) => b.addEventListener('click', () => {
  // Tapping Markets again while on Markets scrolls the list back to the top (iOS tab pattern).
  if (b.dataset.v === 'trade' && st.view === 'trade') {
    $$('.main .pane').forEach((p) => p.scrollTo({ top: 0, behavior: reduced() ? 'auto' : 'smooth' }));
    window.scrollTo({ top: 0, behavior: reduced() ? 'auto' : 'smooth' });
    return;
  }
  go(b.dataset.v);
}));
document.addEventListener('click', (e) => { const g = e.target.closest('[data-goto]'); if (g) go(g.dataset.goto); });
// The apps sheet (js/shell.js) navigates through this event.
addEventListener('jamtis:go', (e) => { go(e.detail.view); if (e.detail.list) $(`.lists button[data-l="${e.detail.list}"]`)?.click(); });

/* ---------- launch ---------- */
let artwork = '', B = null, LAUNCH_FEE = null;
const sp = { me: 100, h: 0, f: 0 };
const feeBps = () => Math.round(+$('#fee').value * 100);
const pairQuote = () => MARKETS[st.pair].quote;
const isDirect = () => B ? B.feeRoute(pairQuote()) === 'direct' : st.pair !== 'xmr';
function splitNow() {
  if (!B) return null;
  try { return isDirect() ? B.directSplit(feeBps()) : B.launchSplit(feeBps(), { program: B.PROGRAM_VERSION }); } catch { return null; }
}
function setPair(m) {
  st.pair = m;
  $$('.mkt.pair button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.m === m)));
  if (st.view === 'launch') document.body.dataset.m = m;
  drawFee();
}
$$('.mkt.pair button').forEach((b) => b.addEventListener('click', () => setPair(b.dataset.m)));
const bp = (n) => nf({ style: 'percent', maximumFractionDigits: 4 }).format(n / 10000);
function drawFee() {
  const bps = feeBps(), mode = B?.TAX_MODES.find((m) => m.creatorFeeBps === bps);
  const s = splitNow(), direct = isDirect(), label = MARKETS[st.pair].label;
  $('#feev').textContent = pctPlain(bps / 100);
  $$('.feeseg button').forEach((x) => { x.textContent = bp(+x.dataset.fee * 100); x.setAttribute('aria-pressed', String(+x.dataset.fee * 100 === bps)); });
  $('#feemode').textContent = mode ? '· ' + t(mode.id === 'fee50' ? 'la.lowerFee' : 'la.standard') : '';
  $('#yours').textContent = s ? bp(s.deployer) : '—';
  $('#splitnote').textContent = !s ? t('la.needServer')
    : direct ? t('la.direct', { q: label })
    : t('la.splitter', { v: B.PROGRAM_VERSION, a: bp(s.deployer), b: bp(s.liquidity), c: bp(s.buyback), d: bp(s.platform) });
  $('#allin').textContent = B ? t('la.allin', { p: bp(B.tradeCost(pairQuote(), bps, 'curve').totalBps), a: bp(B.PUMP_FEES.curveProtocolBps), b: bp(bps) }) : '';
  $('#direct-note').hidden = !direct;
  $('#split-note').hidden = direct;
  $('.split').classList.toggle('off', direct);
  $$('.split input, .split .hd, .presets2 button').forEach((x) => { x.disabled = direct; });
  if (direct) { sp.me = 100; sp.h = 0; sp.f = 0; }
  drawSplit();
  drawFs({ rows: false });
}
function drawSplit() {
  const s = splitNow(), share = s ? s.deployer / 100 : 0;
  for (const k of ['me', 'h', 'f']) { $(`.split input[data-k=${k}]`).value = sp[k]; $('#pv-' + k).textContent = pctPlain(sp[k]); $('#sb-' + k).style.width = sp[k] + '%'; }
  const b1 = sp.me, b2 = sp.me + sp.h;
  $('#hd1').style.left = b1 + '%'; $('#hd1').setAttribute('aria-valuenow', b1); $('#hd1').setAttribute('aria-valuetext', `${pctPlain(sp.me)} / ${pctPlain(sp.h)}`);
  $('#hd2').style.left = b2 + '%'; $('#hd2').setAttribute('aria-valuenow', b2); $('#hd2').setAttribute('aria-valuetext', `${pctPlain(sp.h)} / ${pctPlain(sp.f)}`);
  const per = (k) => s ? usd(1000 * share / 100 * sp[k] / 100) : '—';
  $('#per').textContent = t('la.per', { a: per('me'), b: per('h'), c: per('f') });
}
$$('.split input').forEach((inp) => inp.addEventListener('input', () => {
  const k = inp.dataset.k, v = +inp.value, others = ['me', 'h', 'f'].filter((x) => x !== k);
  const rest = 100 - v, cur = sp[others[0]] + sp[others[1]];
  sp[k] = v;
  if (cur === 0) { sp[others[0]] = rest; sp[others[1]] = 0; }
  else { sp[others[0]] = Math.round(rest * sp[others[0]] / cur / 5) * 5; sp[others[1]] = rest - sp[others[0]]; }
  drawSplit();
}));
$$('.presets2 button').forEach((b) => b.addEventListener('click', () => { const [a, c, d] = b.dataset.p.split(',').map(Number); sp.me = a; sp.h = c; sp.f = d; drawSplit(); }));
$('#fee').addEventListener('input', drawFee);
$$('.feeseg button').forEach((b) => b.addEventListener('click', () => {
  $('#fee').value = b.dataset.fee;
  $$('.feeseg button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
  drawFee();
}));
// Split: one bar, two handles. Handle 1 is the me|holders boundary, handle 2 the holders|fund boundary. Steps of 5%.
{
  const bar = $('#sbar');
  const set = (which, p) => {
    p = Math.max(0, Math.min(100, Math.round(p / 5) * 5));
    if (which === 1) { const b2 = sp.me + sp.h; const me = Math.min(p, b2); sp.me = me; sp.h = b2 - me; }
    else { const b2 = Math.max(p, sp.me); sp.h = b2 - sp.me; sp.f = 100 - b2; }
    drawSplit();
  };
  for (const [id, which] of [['#hd1', 1], ['#hd2', 2]]) {
    const h = $(id);
    h.addEventListener('pointerdown', (e) => {
      if (h.disabled) return;
      h.setPointerCapture(e.pointerId);
      const move = (ev) => { const r = bar.getBoundingClientRect(); set(which, (ev.clientX - r.left) / r.width * 100); };
      const up = () => { h.removeEventListener('pointermove', move); h.removeEventListener('pointerup', up); h.removeEventListener('pointercancel', up); };
      h.addEventListener('pointermove', move); h.addEventListener('pointerup', up); h.addEventListener('pointercancel', up);
    });
    h.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 5 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -5 : 0;
      if (!d) return; e.preventDefault();
      set(which, (which === 1 ? sp.me : sp.me + sp.h) + d);
    });
  }
}

// Same processing as the old create page (js/create.js): PNG/JPEG/WebP up to 5 MB, scaled to 512 px WebP.
async function takeImage(file) {
  if (!file) return;
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024) { launchErr(t('la.eType')); return; }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image(); img.src = url; await img.decode();
    const canvas = document.createElement('canvas'), scale = Math.min(1, 512 / Math.max(img.width, img.height));
    canvas.width = Math.max(1, Math.round(img.width * scale)); canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    artwork = canvas.toDataURL('image/webp', .85);
    $('#limg-prev').innerHTML = `<img src="${artwork}" alt="">`;
    $('#drop-t').textContent = file.name || t('la.imgAdded');
    drawPreview();
    launchErr('');
  } catch { launchErr(t('la.eRead')); } finally { URL.revokeObjectURL(url); }
}
$('#limg').addEventListener('change', () => takeImage($('#limg').files[0]));
{
  const d = $('#drop');
  d.addEventListener('dragover', (e) => { e.preventDefault(); d.classList.add('over'); });
  d.addEventListener('dragleave', () => d.classList.remove('over'));
  d.addEventListener('drop', (e) => { e.preventDefault(); d.classList.remove('over'); takeImage(e.dataTransfer?.files?.[0]); });
}
function launchErr(msg) { $('#lerr').textContent = msg; $('#lerr').hidden = !msg; }

/* ---------- launch: split creator fees (pump.fun fee sharing, docs/PUMPFUN-INTEGRATION.md) ---------- */
// Off by default: the launch is unchanged. On: prepareLaunch({feeShares}) launches with the wallet as
// pump's creator, then the same dialog offers step 2 (prepareFeeSharing), which pump locks once set.
let FS = null;
const fsSt = { on: false, tried: false, rows: [{ self: true, address: '', percent: '100' }] };
const fsOk = () => st.pair === 'xmr';
const fsActive = () => fsSt.on && fsOk() && !!FS;
const fsCheck = () => FS ? FS.checkSplit(fsSt.rows, { wallet: st.wallet }) : null;
const fsBps = (r) => FS?.percentToBps(r.percent) ?? 0;
const FS_ERR = { address: 'fs.eAddr', refused: 'fs.eRefused', duplicate: 'fs.eDup', percent: 'fs.ePct', total: 'fs.eTotal', max: 'fs.eMax', none: 'fs.eNone' };
function fsRowsHtml() {
  const x = glyph('x');
  return fsSt.rows.map((r, i) => {
    const n = i + 1;
    const who = r.self
      ? `<span class="me" title="${esc(st.wallet || '')}">${esc(t('fs.you'))}<small>${esc(st.wallet ? short(st.wallet) : t('fs.youConn'))}</small></span>`
      : `<input class="inp" data-f="address" placeholder="${esc(t('fs.addrPh'))}" aria-label="${esc(t('fs.addrA', { n }))}" aria-describedby="fs-e-${i}" spellcheck="false" autocomplete="off" autocapitalize="off" maxlength="44">`;
    return `<div class="fs-row" data-i="${i}">${who}<span class="pct"><input class="inp n" data-f="percent" inputmode="decimal" autocomplete="off" maxlength="6" aria-label="${esc(t('fs.pctA', { n }))}" aria-describedby="fs-e-${i}"></span><button type="button" class="ibtn" data-rm aria-label="${esc(t('fs.rm', { n }))}"${fsSt.rows.length === 1 ? ' disabled' : ''}>${x}</button><p class="err" id="fs-e-${i}" hidden></p></div>`;
  }).join('');
}
function drawFs({ rows = true } = {}) {
  const box = $('#fsplit'), ok = fsOk();
  if (rows) {
    $('#fs-rows').innerHTML = fsRowsHtml();
    $$('#fs-rows .fs-row').forEach((el) => { const r = fsSt.rows[+el.dataset.i]; const a = el.querySelector('[data-f=address]'); if (a) a.value = r.address; el.querySelector('[data-f=percent]').value = r.percent; });
  }
  const on = fsSt.on && ok;
  $('#fs-on').checked = fsSt.on; $('#fs-on').disabled = !ok;
  box.classList.toggle('na', !ok); box.classList.toggle('on', on);
  $('#fs-rows').hidden = $('.fs-foot').hidden = $('#fs-warn').hidden = !on;
  $('#fs-about').textContent = ok ? t('fs.about') : t('fs.na');
  $('#fs-add').disabled = fsSt.rows.length >= (FS?.MAX_RECIPIENTS ?? 10);
  const c = fsCheck();
  // Row errors show once a field has text, or after a launch attempt.
  $$('#fs-rows .fs-row').forEach((el) => {
    const i = +el.dataset.i, r = fsSt.rows[i], mine = c ? c.errors.filter((e) => e.row === i) : [];
    const shown = mine.filter((e) => fsSt.tried || (e.field === 'address' ? r.address.trim() : r.percent.trim()));
    for (const f of ['address', 'percent']) el.querySelector(`[data-f=${f}]`)?.setAttribute('aria-invalid', String(shown.some((e) => e.field === f)));
    const p = el.querySelector('.err'); p.textContent = shown.length ? t(FS_ERR[shown[0].code]) : ''; p.hidden = !shown.length;
  });
  const total = c ? c.totalBps : 0, good = total === 10000;
  const tl = $('#fs-total');
  tl.textContent = t(good ? 'fs.total' : 'fs.totalBad', { p: FS ? FS.bpsToPercent(total) : '0' });
  tl.className = 'fs-total n ' + (good ? 'ok' : 'bad');
  const general = c?.errors.find((e) => e.row == null && e.code !== 'total');
  if (general && on) { tl.textContent += ' · ' + t(FS_ERR[general.code]); tl.className = 'fs-total n bad'; }
  $('#fs-state').textContent = !ok ? t('fs.naState') : !fsSt.on ? t('fs.off') : c?.ok ? t('fs.onState', { n: fsSt.rows.length }) : t('fs.fix');
  drawFeeShare();
  drawPreview();
}
// "Your share" line under the creator fee follows the split when it is on.
function drawFeeShare() {
  if (!fsActive()) return;
  const me = fsSt.rows.find((r) => r.self);
  $('#yours').textContent = bp(Math.round(feeBps() * (me ? fsBps(me) : 0) / 10000));
  $('#splitnote').textContent = t('fs.splitNote');
}
$('#fs-on').addEventListener('change', () => { fsSt.on = $('#fs-on').checked; fsSt.tried = false; drawFee(); });
$('#fs-rows').addEventListener('input', (e) => {
  const f = e.target.dataset.f, row = e.target.closest('.fs-row'); if (!f || !row) return;
  fsSt.rows[+row.dataset.i][f] = e.target.value;
  drawFs({ rows: false });
});
$('#fs-rows').addEventListener('click', (e) => {
  const b = e.target.closest('[data-rm]'); if (!b || fsSt.rows.length === 1) return;
  const i = +b.closest('.fs-row').dataset.i;
  fsSt.rows.splice(i, 1);
  drawFs();
  ($$('#fs-rows .fs-row')[Math.min(i, fsSt.rows.length - 1)]?.querySelector('input'))?.focus();
});
$('#fs-add').addEventListener('click', () => {
  if (fsSt.rows.length >= (FS?.MAX_RECIPIENTS ?? 10)) return;
  // The new row takes whatever is left to reach 100%, so the total stays visible and honest.
  const used = fsSt.rows.reduce((s, r) => s + fsBps(r), 0), left = Math.max(0, 10000 - used);
  fsSt.rows.push({ self: false, address: '', percent: left > 0 && FS ? FS.bpsToPercent(left) : '' });
  drawFs();
  $('#fs-rows .fs-row:last-child [data-f=address]')?.focus();
});
$('#fs-me').addEventListener('click', () => { fsSt.rows = FS ? FS.defaultRows() : [{ self: true, address: '', percent: '100' }]; fsSt.tried = false; drawFs(); });

// The split saved by the engine when a fee-sharing launch confirms (client/transactions.js finalize()).
const FS_PENDING = 'monerochan.fee-sharing-pending.v1';
const fsPending = () => { try { const p = JSON.parse(localStorage.getItem(FS_PENDING) || 'null'); return p?.mint ? p : null; } catch { return null; } };
const fsCache = new Map();
function sharingStatus(mint, fresh = false) {
  const hit = fsCache.get(mint);
  if (hit && !fresh && Date.now() - hit.at < 60_000) return hit.p;
  const p = getJson('/api/fees/sharing?mint=' + encodeURIComponent(mint)).catch((e) => { fsCache.delete(mint); throw e; });
  fsCache.set(mint, { at: Date.now(), p });
  return p;
}
function openFeeSharing() { engine.ui().then((ui) => ui.openFeeSharing()).catch(() => toast(t('tr.engine'))); }
function forgetFeeSharing() { if (!confirm(t('fs.forgetQ'))) return; localStorage.removeItem(FS_PENDING); paintFsBanner(); paintFsLine(current()); }
document.addEventListener('click', (e) => {
  if (e.target.closest('[data-fs-resume]')) openFeeSharing();
  else if (e.target.closest('[data-fs-forget]')) forgetFeeSharing();
});
document.addEventListener('monerochan:fee-sharing', (e) => { fsCache.delete(e.detail?.mint); paintFsBanner(); paintFsLine(current()); });
async function paintFsBanner() {
  const b = $('#fs-banner'), p = fsPending();
  if (!p) { b.hidden = true; b.replaceChildren(); return; }
  // Already set on chain (here or elsewhere): nothing left to resume.
  const s = await sharingStatus(p.mint).catch(() => null);
  if (fsPending()?.mint !== p.mint) return;
  if (s?.locked) { localStorage.removeItem(FS_PENDING); b.hidden = true; return; }
  const wrong = st.wallet && p.wallet && st.wallet !== p.wallet;
  b.innerHTML = `<p>${esc(t('fs.pending', { m: short(p.mint) }))}${wrong ? ' ' + esc(t('fs.pendingW', { w: short(p.wallet) })) : ''}</p><button type="button" class="btn primary sm" data-fs-resume>${esc(t('fs.resume'))}</button><button type="button" class="btn quiet sm" data-fs-forget>${esc(t('fs.forget'))}</button>`;
  b.hidden = false;
}
// Coin detail: the coin's current pump.fun fee split, read when the fee details open.
async function paintFsLine(c) {
  const pop = $('#t-feeb');
  pop.querySelector('.fs-line')?.remove();
  if (!c || c.sample || !$('#t-feed').open) return;
  const line = document.createElement('span'); line.className = 'fs-line'; line.textContent = t('fs.reading'); pop.append(line);
  let s;
  try { s = await sharingStatus(c.mint); } catch { if (line.isConnected) line.textContent = t('fs.unavail'); return; }
  if (!line.isConnected || current()?.mint !== c.mint) return;
  const pend = fsPending()?.mint === c.mint;
  const who = (a) => a === s.creator ? t('fs.creator') : short(a);
  if (!s.curve) { line.textContent = t('fs.noCurve'); return; }
  const head = `<b>${esc(t('fs.cur'))} · ${esc(s.sharing ? t(s.locked ? 'fs.locked' : 'fs.unlocked') : t('fs.none'))}</b>`;
  const body = s.sharing
    ? s.shareholders.map((h) => `<span><span class="n">${esc(FS ? FS.bpsToPercent(h.shareBps) : h.shareBps / 100)}%</span> <span class="addr" title="${esc(h.address)}">${esc(who(h.address))}</span></span>`).join('')
    : `<span>${esc(t('fs.all', { w: short(s.creator) }))}</span>`;
  line.innerHTML = head + body + (pend && !s.locked ? `<span>${esc(t('fs.pendingHere'))}</span><button type="button" class="btn ghost sm" data-fs-resume>${esc(t('fs.resume'))}</button>` : '');
}
$('#t-feed').addEventListener('toggle', () => paintFsLine(current()));

function launch() {
  const name = $('#lname').value.trim(), symbol = $('#lsym').value.trim().toUpperCase();
  if (!name || new TextEncoder().encode(name).length > 32) { launchErr(t('la.eName')); $('#lname').focus(); return t('la.rName'); }
  if (!/^[A-Z0-9]{1,10}$/.test(symbol)) { launchErr(t('la.eTicker')); $('#lsym').focus(); return t('la.rTicker'); }
  if (!artwork) { launchErr(t('la.eImage')); return t('la.rImage'); }
  if (!B) { launchErr(t('la.eServer')); return t('la.rNA'); }
  const mode = B.TAX_MODES.find((m) => m.creatorFeeBps === feeBps());
  if (!mode) { launchErr(t('la.eFee')); return t('la.rFee'); }
  const pair = pairQuote();
  if (!B.quoteAvailability(pair, { mode: mode.id }).ok) { launchErr(t('la.ePair', { q: MARKETS[st.pair].label })); return t('la.rNot'); }
  let feeShares;
  if (fsSt.on && fsOk()) {
    const c = fsCheck();
    if (!c?.ok) { fsSt.tried = true; $('#fsplit').open = true; drawFs({ rows: false }); launchErr(t('fs.eInvalid')); return t('fs.rFix'); }
    feeShares = FS.toFeeShares(fsSt.rows, { wallet: st.wallet });
  }
  launchErr('');
  // Same draft shape as js/create.js values(); the engine validates it again before simulating.
  const input = { version: 1, name, symbol, description: $('#ldesc').value.trim(), image: artwork, pair, taxMode: mode.id, holdersPct: 0, devBuy: '', payee: { kind: 'self', address: null, fund: null }, padToken: false, creatorFeeBps: mode.creatorFeeBps, launchFeeLamports: LAUNCH_FEE, status: 'draft', savedAt: new Date().toISOString(), ...(feeShares ? { feeShares } : {}) };
  engine.ui().then((ui) => ui.openLaunch(input)).catch(() => launchErr(t('la.eEngine')));
  return t('tr.review');
}
slider($('#lslide'), () => t('slide.launch'), launch);

/* ---------- portfolio ---------- */
// Every market's rows, so held coins and watched coins can be named. Fetches markets not loaded yet.
// The live /api/trenches list per market (it carries `ours`), plus the watched coins from /api/census.
const knownCache = {};
async function knownCoins() {
  await Promise.all(Object.keys(MARKETS).map(async (m) => {
    const old = knownCache[m];
    if (old && Date.now() - old.at < 60_000) return;
    const [tr, wl] = await Promise.allSettled([fetchMarkets(m), watch.size ? fetchCensus(m, { list: 'watch', mints: [...watch], limit: 200 }) : Promise.resolve({ rows: [] })]);
    knownCache[m] = { at: Date.now(), rows: [...(wl.status === 'fulfilled' ? wl.value.rows : []), ...(tr.status === 'fulfilled' ? tr.value.rows : [])] };
    if (tr.status === 'rejected' && wl.status === 'rejected') knownCache[m].at = 0;
  }));
  const map = new Map();
  for (const m of Object.keys(MARKETS)) for (const r of [...(st.data[m]?.rows || []), ...(knownCache[m]?.rows || [])]) if (!r.sample) map.set(r.mint, { r, m });
  return map;
}
const coinCell = (r, m) => `<span class="cell-coin"><span class="av">${av(r)}</span><span><b>${esc(r.name)}</b><small>${esc(r.symbol)} · ${esc(MARKETS[m].label)}</small></span></span>`;
const pcard = (cls, inner) => `<div class="surface pcard ${cls}">${inner}</div>`;
const cardH = (title, right = '') => `<div class="card-h"><h2>${esc(title)}</h2>${right}</div>`;
const emptyCard = (g, title, body, btn = '') => `<div class="surface ec"><div class="empty-state"><span class="gl">${glyph(g)}</span><b>${esc(title)}</b><p>${esc(body)}</p>${btn}</div></div>`;
// Watchlist as a table with the same live numbers as Markets.
function watchSection(known) {
  const head = cardH(t('list.watch'), `<small>${esc(t('wl.saved', { n: watch.size }))}</small>`);
  if (!watch.size) return head + emptyCard('star', t('wl.emptyT'), t('wl.emptyP'), `<button class="btn ghost sm" data-goto="trade">${esc(t('pf.browse'))}</button>`);
  const rows = [...watch].map((mint) => {
    const k = known.get(mint);
    if (!k) return `<tr><td><span class="cell-coin"><span class="av">?</span><span><b class="addr">${esc(short(mint))}</b><small>${esc(t('wl.notIn'))}</small></span></span></td><td colspan="3">${ext(solscan('token', mint), 'Solscan')}</td></tr>`;
    const { r, m } = k;
    return `<tr data-open="${esc(r.mint)}" data-m="${m}"><td>${coinCell(r, m)}</td><td class="n">${price(r.priceUsd)}</td><td class="n ${cls(r.ch5)}">${pct(r.ch5)}</td><td class="n h ${cls(r.ch24)}">${pct(r.ch24)}</td></tr>`;
  }).join('');
  return head + `<div class="tw"><table class="dtable"><thead><tr><th>${esc(t('th.coin'))}</th><th>${esc(t('pr.price'))}</th><th>5m</th><th class="h">24h</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}
// Coins in jamtis markets whose creator is this wallet (the `dev` field from /api/trenches).
function launchedSection(known, wallet) {
  const head = cardH(t('pf.launched'));
  if (!wallet) return head + emptyCard('launch', t('pf.launchedConn'), t('pf.launchedConnP'));
  const mine = [...known.values()].filter(({ r }) => r.dev && r.dev === wallet);
  if (!mine.length) return head + emptyCard('launch', t('pf.launchedNone'), t('pf.launchedNoneP'), `<button class="btn ghost sm" data-goto="launch">${esc(t('empty.launch'))}</button>`);
  return head + `<div class="tw"><table class="dtable"><thead><tr><th>${esc(t('th.coin'))}</th><th>${esc(t('th.mcap'))}</th></tr></thead><tbody>${mine.map(({ r, m }) => `<tr data-open="${esc(r.mint)}" data-m="${m}"><td>${coinCell(r, m)}</td><td class="n">${usd(r.mcap)}</td></tr>`).join('')}</tbody></table></div>`;
}
let pfGen = 0;
async function renderPortfolio() {
  const root = $('#pf'), gen = ++pfGen;
  $('#pf-pill').textContent = st.wallet ? short(st.wallet) : t('pf.notConn');
  $('#pf-pill').className = st.wallet ? 'pill live' : 'pill';
  if (!st.wallet) {
    const see = [['portfolio', 'pf.see1', 'pf.see1d'], ['markets', 'pf.see2', 'pf.see2d'], ['launch', 'pf.see3', 'pf.see3d'], ['star', 'pf.see4', 'pf.see4d']];
    root.innerHTML = `<div class="pf3">
      <div class="col">
        ${pcard('', `<div class="empty-state"><span class="gl">${glyph('portfolio')}</span><b>${esc(t('pf.connectT'))}</b><p>${esc(t('pf.connectP'))}</p><button class="btn primary" id="pf-connect">${esc(t('wallet.connectWallet'))}</button></div>`)}
        ${pcard('grow', launchedSection(new Map(), null))}
      </div>
      <div class="col">${pcard('grow', `<div class="card-h"><h2>${esc(t('pf.see'))}</h2></div><ul class="seelist">${see.map(([g, a, b]) => `<li><span class="ic">${glyph(g)}</span><span><b>${esc(t(a))}</b>${esc(t(b))}</span></li>`).join('')}</ul>`)}</div>
      <div class="col"><div class="surface pcard grow" id="pf-watch"><div class="empty-state"><span class="skel" style="width:160px"></span></div></div></div>
    </div>`;
    $('#pf-connect').addEventListener('click', () => connect());
    const known = await knownCoins(); if (gen !== pfGen) return;
    $('#pf-watch').innerHTML = watchSection(known);
    return;
  }
  root.innerHTML = `<div class="surface"><div class="empty-state"><span class="skel" style="width:160px"></span><p>${esc(t('pf.reading'))}</p></div></div>`;
  const wallet = st.wallet;
  const [solR, ...progs] = await Promise.allSettled([
    rpc('getBalance', [wallet, { commitment: 'confirmed' }]),
    ...TOKEN_PROGRAMS.map((programId) => rpc('getTokenAccountsByOwner', [wallet, { programId }, { encoding: 'jsonParsed', commitment: 'confirmed' }])),
  ]);
  const known = await knownCoins();
  if (gen !== pfGen || wallet !== st.wallet) return;
  const held = new Map();
  for (const p of progs) if (p.status === 'fulfilled') for (const a of p.value?.value || []) {
    const info = a.account?.data?.parsed?.info, amt = Number(info?.tokenAmount?.uiAmount) || 0;
    if (info?.mint && amt > 0) held.set(info.mint, (held.get(info.mint) || 0) + amt);
  }
  const tokensOk = progs.some((p) => p.status === 'fulfilled');
  const tk = st.ticker || {};
  const sol = solR.status === 'fulfilled' ? solR.value.value / 1e9 : null;
  if (sol != null) st.sol = sol;
  const quotes = Object.values(MARKETS).map((q) => ({ label: q.label, name: q.name, amt: held.get(q.mint) || 0, px: tk[q.quote] ?? null }));
  const coins = [...held].filter(([mint]) => known.has(mint)).map(([mint, amt]) => ({ ...known.get(mint), amt, val: fin(known.get(mint).r.priceUsd) ? amt * known.get(mint).r.priceUsd : null })).sort((a, b) => (b.val ?? -1) - (a.val ?? -1));
  const quoteMints = new Set(Object.values(MARKETS).map((q) => q.mint));
  const other = [...held.keys()].filter((m) => !known.has(m) && !quoteMints.has(m)).length;
  const total = (sol != null && tk.sol ? sol * tk.sol : 0) + quotes.reduce((s, q) => s + (q.px ? q.amt * q.px : 0), 0) + coins.reduce((s, c) => s + (c.val || 0), 0);
  const f4 = (v) => nf({ minimumFractionDigits: 4, maximumFractionDigits: 4 }).format(v);
  const assetRow = (badge, name, sub, amt, px, val) => `<tr><td><span class="cell-coin"><span class="av"><b class="n" style="font-size:10px">${esc(badge)}</b></span><span><b>${esc(name)}</b><small>${esc(sub)}</small></span></span></td><td class="n"><span class="priv">${amt}</span></td><td class="n h">${px}</td><td class="n"><span class="priv">${val}</span></td></tr>`;
  const balRows = assetRow('SOL', 'SOL', 'Solana', sol == null ? '—' : f4(sol), tk.sol ? usd(tk.sol) : '—', sol != null && tk.sol ? usd(sol * tk.sol) : '—')
    + quotes.map((q) => assetRow(q.label.replace(/^w/, ''), q.label, t('pf.onSol', { n: q.name }), tokensOk ? cnum(q.amt) : '—', q.px ? usd(q.px) : '—', q.px ? usd(q.amt * q.px) : '—')).join('')
    + coins.map((c) => `<tr data-open="${esc(c.r.mint)}" data-m="${c.m}"><td>${coinCell(c.r, c.m)}</td><td class="n"><span class="priv">${cnum(c.amt)}</span></td><td class="n h">${price(c.r.priceUsd)}</td><td class="n"><span class="priv">${usd(c.val)}</span></td></tr>`).join('');
  root.innerHTML = `<div class="pf3">
    <div class="col">
    <div class="surface pf-sum">
      <div class="pv-h"><span class="eyebrow">${esc(t('pf.wallet'))}</span>${ext(solscan('account', wallet), short(wallet))}</div>
      <div><span class="eyebrow">${esc(t('pf.est'))}</span><div class="big priv" style="margin-top:8px">${usd(total)}</div><small class="muted">${esc(t('pf.estS'))}</small></div>
      <div class="row2"><div><small>SOL</small><b class="priv">${sol == null ? '—' : f4(sol)}</b></div><div><small>${esc(t('pf.coinsHeld'))}</small><b>${tokensOk ? coins.length : '—'}</b></div></div>
      <small class="muted">${esc(tokensOk ? (other ? t('pf.other', { n: other }) : t('pf.fromLists')) : t('pf.tokFail'))}</small>
    </div>
    ${pcard('grow', launchedSection(known, wallet))}
    </div>
    <div class="col">${pcard('grow', cardH(t('pf.balances'), `<small>${esc(t('pf.live'))}</small>`) + (tokensOk || sol != null ? `<div class="tw"><table class="dtable"><thead><tr><th>${esc(t('pf.asset'))}</th><th>${esc(t('pf.balance'))}</th><th class="h">${esc(t('pr.price'))}</th><th>${esc(t('pf.value'))}</th></tr></thead><tbody>${balRows}</tbody></table></div>` : `<div class="note-box err">${esc(t('pf.tokErr'))}</div>`))}</div>
    <div class="col">${pcard('grow', watchSection(known))}</div>
  </div>`;
  paintWallet();
}
$('#pf').addEventListener('click', (e) => {
  const b = e.target.closest('[data-open]'); if (!b) return;
  st.m = b.dataset.m; st.list = (st.data[st.m]?.rows || []).find((r) => r.mint === b.dataset.open)?.list || st.list;
  $$('.lists button').forEach((x) => x.setAttribute('aria-selected', String(x.dataset.l === st.list)));
  st.sel = b.dataset.open; go('trade'); render(); pick(b.dataset.open, true); poller?.now();
});

/* ---------- proof ---------- */
// A dashboard of jamtis-scoped facts: coins launched through jamtis (the `ours` flag from /api/trenches),
// the fee route from the engine's constants, and the addresses to check it all on Solscan. The server's
// pad endpoints describe the older MONEROCHAN pad, so they sit collapsed as "Inherited pad data".
let proofAt = 0, proofGen = 0;
const CAT = ['graduation', 'buyback', 'pull', 'holder'];
const VERIFY = [
  ['pr.v1', 'pr.v1d', 'WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp', 'token'],
  ['pr.v2', 'pr.v2d', '3zRgReVhKv6VwUjZi45ubHQ68YtnUREWpohvKDumNWR4', 'account'],
  ['pr.v3', 'pr.v3d', 'Euo2zD9hAbKcPZPDzLkeLYpo9oWbj5A9tTxDmZS8gK17', 'account'],
  ['pr.v4', 'pr.v4d', null, null],
];
async function renderProof(force = false) {
  if (!force && Date.now() - proofAt < 60_000 && $('#pr').children.length) return;
  const root = $('#pr'), gen = ++proofGen;
  $('#pr-pill').className = 'pill'; $('#pr-pill').textContent = t('pr.loading');
  if (!root.children.length) root.innerHTML = `<div class="surface"><div class="empty-state"><span class="skel" style="width:160px"></span><p>${esc(t('pr.reading'))}</p></div></div>`;
  const [ks, fs, bs] = await Promise.allSettled([knownCoins(), getJson('/api/fees/status', 20_000), getJson('/api/burns', 30_000)]);
  if (gen !== proofGen) return;
  proofAt = Date.now();
  const asOf = new Date(proofAt).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' });
  const okAll = [ks, fs, bs].every((x) => x.status === 'fulfilled');
  $('#pr-pill').className = okAll ? 'pill live' : 'pill warn'; $('#pr-pill').textContent = t(okAll ? 'pr.live' : 'pr.partial');
  const fail = (what, r) => `<div class="note-box err">${esc(t('pr.fail', { w: t(what), e: r.reason?.message || 'unavailable' }))}</div>`;
  const ours = ks.status === 'fulfilled' ? [...ks.value.values()].filter(({ r }) => r.ours) : [];
  const route = (m) => B && B.feeRoute(MARKETS[m].quote) === 'vault' ? t('pr.rVault') : t('pr.rDirect');
  const bpx = bp;
  const ceiling = B ? bpx(B.tradeCost('wxmr', B.PUMP_FEES.maxConfigurableCreatorFeeBps, 'curve').totalBps) : '—';
  const kpi = (label, value, sub) => `<div class="surface kpi"><span class="eyebrow">${esc(label)}</span><b>${value}</b><small>${esc(sub)}</small></div>`;

  const coins = cardH(t('pr.ours'), `<small>${esc(t('pr.oursN', { n: ours.length }))}</small>`) + (ks.status === 'rejected' ? fail('pr.wCoins', ks)
    : ours.length ? `<div class="tw"><table class="dtable"><thead><tr><th>${esc(t('th.coin'))}</th><th>${esc(t('st.stage'))}</th><th class="h">${esc(t('pr.route'))}</th><th>${esc(t('th.mcap'))}</th><th></th></tr></thead><tbody>${ours.map(({ r, m }) => `<tr><td>${coinCell(r, m)}</td><td>${esc(stageName(r))}</td><td class="h">${esc(route(m))}</td><td class="n">${usd(r.mcap)}</td><td>${ext(solscan('token', r.mint), 'Solscan')}</td></tr>`).join('')}</tbody></table></div>`
    : emptyCard('proof', t('pr.oursEmpty'), t('pr.oursEmptyP'), `<button class="btn ghost sm" data-goto="launch">${esc(t('empty.launch'))}</button>`));

  let feeRoute = cardH(t('pr.route'), `<small>${esc(t('pr.fromCode'))}</small>`);
  if (B) {
    const s = B.launchSplit(50, { program: B.PROGRAM_VERSION }), s3 = B.launchSplit(100, { program: B.PROGRAM_VERSION });
    feeRoute += `<div class="tw"><table class="dtable"><thead><tr><th>${esc(t('pr.bucket'))}</th><th>0.5%</th><th>1%</th></tr></thead><tbody>
      ${[['lp.bCreator', 'deployer'], ['lp.bLiq', 'liquidity'], ['lp.bBuy', 'buyback'], ['lp.bPad', 'platform']].map(([k, f]) => `<tr><td>${esc(t(k))}</td><td class="n">${bpx(s[f])}</td><td class="n">${bpx(s3[f])}</td></tr>`).join('')}
    </tbody></table></div><p class="note" style="margin:0">${esc(t('pr.splitNote', { v: B.PROGRAM_VERSION }))} ${esc(t('pr.rDirectLong'))}</p>`;
  } else feeRoute += `<div class="note-box">${esc(t('fee.na'))}</div>`;

  const verify = cardH(t('pr.how')) + `<ol class="vlist scroll">${VERIFY.map(([a, b, addr, kind]) => `<li title="${esc(t(b))}"><b>${esc(t(a))}</b><span class="note clip">${esc(t(b))}</span>${addr ? `<span class="addr"><code class="n">${esc(short(addr))}</code><button class="copy" type="button" data-copy="${addr}">${esc(t('pr.copy'))}</button>${ext(solscan(kind, addr), 'Solscan')}</span>` : ''}</li>`).join('')}</ol>`;

  let inh = '';
  if (fs.status === 'fulfilled') {
    const f = fs.value;
    inh += `<div class="rows" style="margin-bottom:12px">
      <div><span class="k">${esc(t('pr.treasury'))}</span><span class="v">${f.treasury ? ext(solscan('account', f.treasury), short(f.treasury)) : '—'}</span></div>
      <div><span class="k">${esc(t('pr.sharing'))}</span><span class="v">${esc(t(f.sharing ? 'pr.on' : 'pr.off'))}</span></div>
      <div><span class="k">${esc(t('pr.push'))}</span><span class="v">${esc(t(f.canPush ? 'yes' : 'no'))}</span></div>
      <div><span class="k">${esc(t('pr.checked', { t: '' }).trim())}</span><span class="v">${esc(ago(f.checkedAt))}</span></div>
    </div>`;
  } else inh += fail('pr.wFees', fs);
  if (bs.status === 'fulfilled') {
    const b = bs.value, tot = b.totals || {};
    inh += `<div class="g12" style="margin-bottom:12px">${CAT.map((k) => `<div class="c-3 t-6 m-6 surface big-n"><span class="eyebrow">${esc(t('cat.' + k))}</span><b>${cint(tot[k]?.count || 0)}</b><small>${esc(t('pr.burnsC'))}</small></div>`).join('')}</div>
      ${b.burns?.length ? `<div class="list">${b.burns.slice(0, 5).map((x) => `<div class="li"><span class="ic">${glyph('proof')}</span><span><b>${esc(CAT.includes(x.category) ? t('cat.' + x.category) : x.category)}</b><small>${esc(ago(x.time))}</small></span>${ext(solscan('tx', x.signature), 'Tx')}</div>`).join('')}</div>` : ''}`;
  } else inh += fail('pr.wBurns', bs);

  root.innerHTML = `<div class="prf">
    <p class="asof">${esc(t('pr.asOf', { t: asOf }))} · <button class="lnk" id="pr-refresh" style="border:0;background:none;padding:0">${esc(t('pr.refresh'))}</button> · <button class="lnk" id="pr-inh" style="border:0;background:none;padding:0" aria-haspopup="dialog">${esc(t('pr.inherited'))}</button></p>
    <div class="kpis">
      ${kpi(t('pr.kOurs'), cint(ours.length), t(ours.length ? 'pr.kOursS' : 'pr.kOursNone'))}
      ${kpi(t('pr.kFees'), '—', t('pr.kFeesS'))}
      ${kpi(t('pr.kCeil'), esc(ceiling), t('pr.kCeilS'))}
      ${kpi(t('pr.kUpd'), esc(new Date(proofAt).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })), t('pr.kUpdS'))}
    </div>
    <div class="pr3">
      <div class="surface pcard grow">${coins.replace('<div class="tw">', '<div class="tw scroll">')}</div>
      <div class="surface pcard grow">${feeRoute}</div>
      <div class="surface pcard grow">${verify}</div>
    </div>
  </div>`;
  // The old MONEROCHAN pad's records: available, but out of the way.
  let dlg = $('#pr-inh-dlg');
  if (!dlg) { dlg = document.createElement('dialog'); dlg.id = 'pr-inh-dlg'; dlg.className = 'picker inhd'; document.body.append(dlg); dlg.addEventListener('click', (e) => { if (e.target === dlg || e.target.closest('[data-x]')) dlg.close(); }); }
  dlg.setAttribute('aria-label', t('pr.inherited'));
  dlg.innerHTML = `<div class="pk-h"><b>${esc(t('pr.inherited'))}</b><button type="button" data-x aria-label="${esc(t('ap.close'))}">${glyph('x')}</button></div><div class="pk-list" style="padding:14px;display:grid;gap:12px"><p class="muted" style="margin:0;font-size:13px">${esc(t('pr.inheritedP'))}</p>${inh}</div>`;
  $('#pr-inh').addEventListener('click', () => dlg.showModal());
  $('#pr-refresh').addEventListener('click', () => renderProof(true));
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('#pr [data-copy]'); if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = t('pr.copied'); } catch { b.textContent = t('pr.select'); }
  setTimeout(() => { b.textContent = t('pr.copy'); }, 1500);
});

/* ---------- swap: our own aggregator card (js/swap.js, docs/SWAP-BACKEND.md) ---------- */
let swapCtl = null;
function mountSwapView() {
  if (swapCtl) { swapCtl.resume?.(); return; }
  swapCtl = import('./swap.js').then((m) => (swapCtl = m.mountSwap($('#swap-host'), { toast }) || null)).catch(() => { swapCtl = null; });
}

/* ---------- launch preview ---------- */
const SPLIT_COLORS = ['var(--ink)', 'var(--acc)', 'color-mix(in srgb, var(--acc) 45%, var(--l4))', 'var(--ink-3)'];
function drawPreview() {
  const m = MARKETS[st.pair], bps = feeBps();
  $('#pv-name').textContent = $('#lname').value.trim() || t('la.namePh');
  $('#pv-sym').textContent = $('#lsym').value.trim().toUpperCase() || 'MYC';
  $('#pv-pair').textContent = t('tk.pair', { q: m.label });
  $('#pv-av').innerHTML = artwork ? `<img src="${artwork}" alt="">` : glyph('image');
  $('#pv-s3').textContent = t('lp.s3', { q: m.label });
  if (!B) { $('#pv-fee').innerHTML = `<tr><td>${esc(t('fee.na'))}</td></tr>`; $('#pv-split').innerHTML = ''; $('#pv-legend').innerHTML = ''; $('#pv-route').textContent = ''; return; }
  const curve = B.tradeCost(pairQuote(), bps, 'curve'), amm = B.tradeCost(pairQuote(), bps, 'amm');
  const row = (k, v, c = '') => `<tr class="${c}"><td>${esc(k)}</td><td class="n">${esc(v)}</td></tr>`;
  $('#pv-fee').innerHTML = row(t('lp.pump'), bp(curve.protocolBps)) + row(t('lp.creator'), bp(curve.creatorBps)) + row(t('lp.allinCurve'), bp(curve.totalBps), 'total') + row(t('lp.allinPool'), bp(amm.totalBps), 'sub') + row(t('lp.hop', { q: m.label }), t('lp.hopV'), 'sub');
  if (fsActive()) {
    // pump.fun fee sharing: the whole creator fee, split between the wallets typed in the form.
    const col = (i) => i === 0 ? 'var(--ink)' : `color-mix(in srgb, var(--acc) ${Math.max(30, 100 - (i - 1) * 8)}%, var(--l4))`;
    const rows = fsSt.rows.map((r) => ({ label: r.self ? t('fs.you') : (FS.isSolanaAddress(r.address) ? short(r.address.trim()) : t('fs.wallet')), v: Math.round(bps * fsBps(r) / 10000) }));
    $('#pv-split').innerHTML = rows.map((r, i) => `<i style="width:${bps ? (r.v / bps * 100).toFixed(2) : 0}%;background:${col(i)}"></i>`).join('');
    $('#pv-legend').innerHTML = rows.map((r, i) => `<li><i style="background:${col(i)}"></i>${esc(r.label)}<b>${bp(r.v)}</b></li>`).join('');
    $('#pv-route').textContent = t('fs.route');
    return;
  }
  const s = splitNow(), direct = isDirect();
  const parts = !s ? [] : direct ? [['lp.bCreator', s.deployer]] : [['lp.bCreator', s.deployer], ['lp.bLiq', s.liquidity], ['lp.bBuy', s.buyback], ['lp.bPad', s.platform]];
  $('#pv-split').innerHTML = parts.map(([, v], i) => `<i style="width:${(v / bps * 100).toFixed(2)}%;background:${SPLIT_COLORS[i]}"></i>`).join('');
  $('#pv-legend').innerHTML = parts.map(([k, v], i) => `<li><i style="background:${SPLIT_COLORS[i]}"></i>${esc(t(k))}<b>${bp(v)}</b></li>`).join('');
  $('#pv-route').textContent = direct ? t('lp.direct') : t('lp.vault', { v: B.PROGRAM_VERSION });
}
['#lname', '#lsym'].forEach((s) => $(s).addEventListener('input', drawPreview));

/* ---------- boot ---------- */
paintGlyphs();
paintTf();
Promise.all([engine.builder(), engine.fees()]).then(([b, f]) => { B = b; LAUNCH_FEE = f.LAUNCH_FEE_LAMPORTS; drawFee(); paintFee(current()); }).catch(() => drawFee());
engine.split().then((m) => { FS = m; drawFs(); }).catch(() => drawFs());
drawFee();
paintWallet();
paintFsBanner();
render();
syncInert();
go(fromHash(), { push: false });

poller = pollMarkets(() => st.m, (m, d) => {
  if (m !== st.m || d.key !== qkey()) return; // an answer for a list or filter that is no longer open
  setData(m, d);
  if (st.sel?.startsWith('sample-')) st.sel = null;
  render();
}, (m, e) => {
  const old = st.data[m];
  if (old && !old.sample && (old.rows.length || old.loading)) st.data[m] = { ...old, loading: false, stale: true, error: old.rows.length ? '' : e.message };
  else st.data[m] = m === 'xmr' ? { rows: SAMPLE, quoteUsd: SAMPLE_WXMR_USD, stale: false, sample: true, error: e.message } : { rows: [], quoteUsd: null, stale: false, sample: false, error: e.message };
  if (m === st.m) render();
}, fetchPage);
const tick = () => fetchTicker().then((x) => { st.ticker = x; if (st.unit !== 'usd') render(); paintWallet(); }).catch(() => {});
tick(); setInterval(tick, 60_000);
setInterval(() => { if (st.wallet && !document.hidden) refreshBalances(); }, 30_000);
connect({ silent: true });
