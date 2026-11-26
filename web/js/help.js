// jamtis help: instant search over docs.html, a read-only Solana transaction checker that goes
// through the same-origin RPC proxy (/api/rpc), and the common-issues list. No AI, no tracking.
import { t, has, ready, lang } from './i18n.js';
import { paintGlyphs } from './glyphs.js';
import './prefs.js';

await ready;
paintGlyphs();
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const L = (k, fb, vars) => { let s = has(k) ? t(k) : fb; if (vars) s = s.replace(/\{(\w+)\}/g, (_, x) => vars[x] ?? ''); return s; };
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/* ---------------- docs index ---------------- */
let index = [];
async function buildIndex() {
  const html = await fetch('docs.html', { headers: { accept: 'text/html' } }).then((r) => (r.ok ? r.text() : ''));
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const out = [];
  for (const a of doc.querySelectorAll('article.topic')) {
    const topic = a.dataset.title || squash($('h1', a)?.textContent);
    let cur = { id: a.id, topic, head: squash($('h1', a)?.textContent), parts: [] };
    const push = () => { const text = squash(cur.parts.join(' ')); if (text || cur.head) out.push({ id: cur.id, topic, head: cur.head, text }); };
    for (const el of a.children) {
      if (el.matches('h1')) continue;
      if (el.matches('h2[id]')) { push(); cur = { id: el.id, topic, head: squash(el.textContent), parts: [] }; continue; }
      // FAQ answers and glossary terms are their own results: short, precise hits.
      if (el.matches('.faq')) { for (const d of el.querySelectorAll('details')) out.push({ id: cur.id, topic, head: squash($('summary', d)?.textContent), text: squash($('p', d)?.textContent) }); continue; }
      if (el.matches('dl.gloss')) { for (const dt of el.querySelectorAll('dt')) out.push({ id: cur.id, topic, head: squash(dt.textContent), text: squash(dt.nextElementSibling?.textContent) }); continue; }
      cur.parts.push(el.textContent);
    }
    push();
  }
  for (const e of out) {
    e.lt = e.topic.toLowerCase(); e.lh = e.head.toLowerCase(); e.lx = e.text.toLowerCase();
    e.words = [...new Set(`${e.lh} ${e.lx}`.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2))];
  }
  index = out;
}

// Levenshtein distance capped at 2 (enough for "one typo" matching).
function near(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i]; let min = i;
    for (let j = 1; j <= b.length; j++) { row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); min = Math.min(min, row[j]); }
    if (min > 1) return false;
    prev = row;
  }
  return prev[b.length] <= 1;
}

function search(q) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const res = [];
  for (const e of index) {
    let score = 0; const hits = [];
    let ok = true;
    for (const term of terms) {
      let s = 0;
      const wordStart = new RegExp(`(^|[^\\p{L}\\p{N}])${reEsc(term)}`, 'u');
      if (e.lh.includes(term)) s += 8 + (wordStart.test(e.lh) ? 4 : 0);
      if (e.lt.includes(term)) s += 5;
      if (e.lx.includes(term)) { const n = e.lx.split(term).length - 1; s += 2 + Math.min(n, 4) + (wordStart.test(e.lx) ? 1 : 0); }
      if (s) { hits.push(term); score += s; continue; }
      if (term.length >= 4) {
        const w = e.words.find((x) => near(term, x) || (x.length > term.length && near(term, x.slice(0, term.length))));
        if (w) { hits.push(w); score += 1; continue; }
      }
      ok = false; break;
    }
    if (ok) res.push({ e, score: score + (e.head ? 0 : -1), hits });
  }
  return res.sort((a, b) => b.score - a.score).slice(0, 12);
}

function mark(s, hits) {
  if (!hits.length) return esc(s);
  const re = new RegExp(`(${hits.map(reEsc).sort((a, b) => b.length - a.length).join('|')})`, 'gi');
  return s.split(re).map((p, i) => (i % 2 ? `<mark>${esc(p)}</mark>` : esc(p))).join('');
}
function snippet(text, hits) {
  if (!text) return '';
  const lx = text.toLowerCase();
  const pos = Math.min(...hits.map((h) => { const i = lx.indexOf(h); return i < 0 ? Infinity : i; }));
  if (!Number.isFinite(pos) || pos < 60) return text.slice(0, 180) + (text.length > 180 ? '…' : '');
  let start = text.lastIndexOf(' ', pos - 50); start = start < 0 ? 0 : start + 1;
  const end = Math.min(text.length, start + 180);
  return '…' + text.slice(start, end) + (end < text.length ? '…' : '');
}

const qi = $('#hq'), list = $('#hres'), hint = $('#hhint'), quick = $('#hquick');
let results = [], sel = -1;
function render() {
  const q = qi.value.trim();
  quick.hidden = !!q;
  if (!q) { list.innerHTML = ''; results = []; sel = -1; qi.setAttribute('aria-expanded', 'false'); qi.removeAttribute('aria-activedescendant'); hint.textContent = L('hp.hint', 'Type to search every docs page. ↑ ↓ to move, Enter to open.'); return; }
  if (!index.length) { hint.textContent = L('hp.loading', 'Loading the docs…'); return; }
  results = search(q); sel = results.length ? 0 : -1;
  qi.setAttribute('aria-expanded', String(!!results.length));
  hint.textContent = results.length ? L('hp.count', '{n} results. ↑ ↓ to move, Enter to open.', { n: results.length }) : '';
  list.innerHTML = results.length
    ? results.map(({ e, hits }, i) => `<li role="option" id="hr-${i}" aria-selected="${i === sel}"><a href="docs.html#${encodeURIComponent(e.id)}" tabindex="-1"><span class="t"><span>${mark(e.head || e.topic, hits)}</span><small>${esc(e.topic)}</small></span><span class="s">${mark(snippet(e.text, hits), hits)}</span></a></li>`).join('')
    : `<li class="none">${esc(L('hp.none', 'No match. Try fewer or simpler words, or see Common issues.'))}</li>`;
  syncSel();
}
function syncSel() {
  $$('li[role="option"]', list).forEach((li, i) => li.setAttribute('aria-selected', String(i === sel)));
  if (sel >= 0) { qi.setAttribute('aria-activedescendant', `hr-${sel}`); $(`#hr-${sel}`)?.scrollIntoView({ block: 'nearest' }); } else qi.removeAttribute('aria-activedescendant');
}
qi.addEventListener('input', render);
qi.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!results.length) return;
    e.preventDefault();
    sel = (sel + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length; syncSel();
  } else if (e.key === 'Enter') {
    const a = $(`#hr-${Math.max(sel, 0)} a`); if (a) { e.preventDefault(); location.href = a.href; }
  } else if (e.key === 'Escape') { qi.value = ''; render(); }
});
quick.addEventListener('click', (e) => { const b = e.target.closest('[data-q]'); if (!b) return; qi.value = b.dataset.q; render(); qi.focus(); });
addEventListener('keydown', (e) => {
  if (e.key === '/' && !e.ctrlKey && !e.metaKey && !/^(input|textarea|select)$/i.test(document.activeElement?.tagName || '') && !document.activeElement?.isContentEditable) { e.preventDefault(); qi.focus(); qi.select(); }
});
buildIndex().then(render).catch(() => { hint.textContent = L('hp.idxErr', 'Could not load the docs. Open them directly at docs.html.'); });

/* ---------------- transaction checker ---------------- */
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58len(s) {
  const bytes = [0];
  for (const c of s) {
    let carry = B58.indexOf(c); if (carry < 0) return -1;
    for (let i = 0; i < bytes.length; i++) { carry += bytes[i] * 58; bytes[i] = carry & 255; carry >>= 8; }
    while (carry) { bytes.push(carry & 255); carry >>= 8; }
  }
  let lead = 0; for (const c of s) { if (c === '1') lead++; else break; }
  while (bytes.length > 1 && bytes[bytes.length - 1] === 0) bytes.pop();
  return lead + (bytes.length === 1 && bytes[0] === 0 ? 0 : bytes.length);
}
function parseInput(raw) {
  let s = raw.trim();
  const m = s.match(/(?:\/tx\/|[?&]tx=)([1-9A-HJ-NP-Za-km-z]{80,90})/); if (m) s = m[1];
  const x = s.match(/(?:\/tx\/)([0-9a-fA-F]{64})/); if (x) s = x[1];
  if (/^[0-9a-fA-F]{64}$/.test(s)) return { kind: 'xmr', id: s.toLowerCase() };
  if (/^[1-9A-HJ-NP-Za-km-z]{86,88}$/.test(s) && b58len(s) === 64) return { kind: 'sol', id: s };
  return { kind: 'bad' };
}
// The proxy rotates through a pool of public RPCs and one can drop a request, so retry a few times.
async function rpc(method, params, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch('/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok && !j.error) return j.result;
      last = new Error(j.error?.message || j.error || `HTTP ${r.status}`);
      // Newer transaction versions: the node names the version it needs.
      const v = String(last.message).match(/maxSupportedTransactionVersion\W+(\d+)/)?.[1];
      if (v && params[1]) params = [params[0], { ...params[1], maxSupportedTransactionVersion: Number(v) }];
      if (r.status === 403 || r.status === 429) break;
    } catch (e) { last = e; }
    await new Promise((res) => setTimeout(res, 250 * (i + 1)));
  }
  throw last;
}

// Plain-words reasons for the failures people actually hit; anything else shows the program's own message.
function reason(err, logs = []) {
  const log = logs.join('\n');
  const msg = log.match(/Error Message: ([^\n]+)/)?.[1];
  if (/insufficient lamports|insufficient funds for (fee|rent)/i.test(log) || err === 'InsufficientFundsForFee' || err === 'InsufficientFundsForRent' || JSON.stringify(err).includes('InsufficientFundsForRent')) return L('hp.eSol', 'Not enough SOL to cover the trade, rent or network fee.');
  if (/TooMuchSolRequired|TooLittleSolReceived|slippage|ExceededSlippage|0x1771/i.test(log)) return L('hp.eSlip', 'The price moved past your slippage limit, so the trade was refused. Nothing was bought or sold; only the network fee was charged.');
  if (/Error: insufficient funds/i.test(log)) return L('hp.eTok', 'Not enough of the token to send or sell.');
  if (err === 'BlockhashNotFound') return L('hp.eHash', 'It expired before it reached the network. Nothing was charged; try again.');
  if (err === 'AccountNotFound') return L('hp.eAcct', 'The paying wallet has no SOL on mainnet.');
  if (msg) return msg;
  const ie = err?.InstructionError;
  if (ie) return L('hp.eIx', 'Step {i} of the transaction was refused by the program (error {e}).', { i: ie[0] + 1, e: typeof ie[1] === 'string' ? ie[1] : ie[1]?.Custom ?? JSON.stringify(ie[1]) });
  return typeof err === 'string' ? err : JSON.stringify(err);
}

const form = $('#txf'), ti = $('#txi'), tb = $('#txb'), out = $('#txo');
const solscan = (sig) => `https://solscan.io/tx/${sig}`;
const extLink = (href, label) => `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer"><span class="k">${esc(label)}</span><span class="v">${esc(L('hp.open', 'Open ↗'))}</span></a>`;
const fmtTime = (sec) => {
  const d = new Date(sec * 1000), ago = Math.max(0, Math.round(Date.now() / 1000 - sec));
  const rel = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' });
  const r = ago < 60 ? rel.format(-ago, 'second') : ago < 3600 ? rel.format(-Math.round(ago / 60), 'minute') : ago < 86400 ? rel.format(-Math.round(ago / 3600), 'hour') : rel.format(-Math.round(ago / 86400), 'day');
  return `${d.toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' })} · ${r}`;
};
function state(k, title, sub) { return `<div class="hp-st" data-k="${k}"><i class="dot" aria-hidden="true"></i><div><b>${esc(title)}</b>${sub ? `<br><span>${esc(sub)}</span>` : ''}</div></div>`; }

let run = 0, poll = 0;
async function check(sig, again = 0) {
  const my = ++run; clearTimeout(poll);
  if (!again) { tb.setAttribute('aria-busy', 'true'); out.innerHTML = state('busy', L('hp.sBusy', 'Checking Solana mainnet…')); }
  try {
    const [st, tx] = await Promise.all([
      rpc('getSignatureStatuses', [[sig], { searchTransactionHistory: true }]),
      rpc('getTransaction', [sig, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 1 }]),
    ]);
    if (my !== run) return;
    const s = st?.value?.[0] || null;
    if (!s && !tx) {
      out.innerHTML = state('none', L('hp.sNone', 'Not found yet'), L('hp.sNoneP', 'If you just sent it, wait 30 seconds and check again. If it is older than a couple of minutes, it probably expired before landing (nothing was charged), or it is from devnet or another network.'))
        + `<div class="rows">${extLink(solscan(sig), L('hp.solscan', 'View on Solscan'))}</div>`;
      return;
    }
    const err = tx?.meta?.err ?? s?.err ?? null;
    const level = s?.confirmationStatus || (tx ? 'confirmed' : 'processed');
    const slot = tx?.slot ?? s?.slot, time = tx?.blockTime, fee = tx?.meta?.fee;
    let head;
    if (err) head = state('fail', L('hp.sFail', 'Failed'), L('hp.sFailP', 'It landed on chain but did not go through. Only the network fee was charged.'));
    else if (level === 'finalized') head = state('ok', L('hp.sFin', 'Finalized'), L('hp.sFinP', 'Done. It went through and can no longer be rolled back.'));
    else head = state('conf', L('hp.sConf', 'Confirmed'), L('hp.sConfP', 'It went through. Finalizing takes about 15 seconds more; this updates by itself.'));
    const rows = [];
    if (err) rows.push(`<div><span class="k">${esc(L('hp.rWhy', 'Why'))}</span><span class="v">${esc(reason(err, tx?.meta?.logMessages || []))}</span></div>`);
    if (slot != null) rows.push(`<div><span class="k">${esc(L('hp.rSlot', 'Slot'))}</span><span class="v">${Number(slot).toLocaleString(lang)}</span></div>`);
    if (time) rows.push(`<div><span class="k">${esc(L('hp.rTime', 'Time'))}</span><span class="v">${esc(fmtTime(time))}</span></div>`);
    if (fee != null) rows.push(`<div><span class="k">${esc(L('hp.rFee', 'Network fee'))}</span><span class="v">${(fee / 1e9).toLocaleString(lang, { maximumFractionDigits: 9 })} SOL</span></div>`);
    if (s?.confirmations != null && level !== 'finalized') rows.push(`<div><span class="k">${esc(L('hp.rConf', 'Confirmations'))}</span><span class="v">${s.confirmations}</span></div>`);
    rows.push(extLink(solscan(sig), L('hp.solscan', 'View on Solscan')));
    out.innerHTML = head + `<div class="rows">${rows.join('')}</div>`;
    if (!err && level !== 'finalized' && again < 8) poll = setTimeout(() => check(sig, again + 1), 5000);
  } catch (e) {
    if (my !== run) return;
    out.innerHTML = state('fail', L('hp.sErr', 'Could not reach Solana right now'), L('hp.sErrP', 'Try again in a moment, or open it on Solscan.'))
      + `<div class="rows">${extLink(solscan(sig), L('hp.solscan', 'View on Solscan'))}</div>`;
  } finally { if (my === run) tb.removeAttribute('aria-busy'); }
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const p = parseInput(ti.value);
  const u = new URL(location.href);
  if (p.kind === 'sol') { u.searchParams.set('tx', p.id); history.replaceState(null, '', u); check(p.id); return; }
  run++; clearTimeout(poll); tb.removeAttribute('aria-busy');
  if (p.kind === 'xmr') {
    out.innerHTML = state('none', L('hp.sXmr', 'This looks like a Monero transaction'), L('hp.sXmrP', 'Monero transactions are private, so we cannot read them for you. Check it on a Monero block explorer; it shows confirmations, never amounts or addresses.'))
      + `<div class="rows">${extLink(`https://xmrchain.net/tx/${p.id}`, 'xmrchain.net')}</div>`;
    return;
  }
  out.innerHTML = ti.value.trim()
    ? state('fail', L('hp.sBad', 'That is not a transaction signature'), L('hp.sBadP', 'A Solana signature is 87 or 88 letters and numbers (no 0, O, I or l). A Monero tx id is 64 hex characters. A wallet address will not work here.'))
    : '';
  ti.focus();
});
const pre = new URLSearchParams(location.search).get('tx');
if (pre) { ti.value = pre; form.requestSubmit(); }

/* ---------------- ChangeNOW status ---------------- */
$('#cnf').addEventListener('submit', (e) => {
  e.preventDefault();
  const i = $('#cni'), v = i.value.trim(), id = v.match(/txs\/([A-Za-z0-9]{8,40})/)?.[1] || v.match(/^[A-Za-z0-9]{8,40}$/)?.[0];
  if (!id) { i.focus(); i.setAttribute('aria-invalid', 'true'); return; }
  i.removeAttribute('aria-invalid');
  window.open(`https://changenow.io/exchange/txs/${encodeURIComponent(id)}`, '_blank', 'noopener');
});
