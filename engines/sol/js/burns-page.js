/* burns.html: every $MONEROCHAN burn from /api/burns (server/burns.mjs), checked
 * against the supply drop from /api/pad/stats. Values come only from those reads. */
import { el } from './app.js';
import { t, ago, number, dateText } from './i18n.js';

const short = (a) => a.slice(0, 4) + '…' + a.slice(-4);
const tok = (n) => (n > 0 && n < 0.01 ? '<' + number(0.01) : number(n, { maximumFractionDigits: n < 100 ? 2 : 0 }));
const money = (n, d) => number(n, { style: 'currency', currency: 'USD', maximumFractionDigits: d });
const usd = (n) => (n == null ? '—' : n > 0 && n < 0.0001 ? '<' + money(0.0001, 4) : money(n, n < 1 ? 4 : 2));
const CATS = ['graduation', 'buyback', 'holder', 'pull'];
// Literal keys (not built from strings) so the i18n test can see every key in use.
const label = (c) => ({ graduation: t('burns.cat.graduation'), buyback: t('burns.cat.buyback'), holder: t('burns.cat.holder'), pull: t('burns.cat.pull') })[c];
const emptyNote = (c) => ({ graduation: t('burns.cat.graduation.empty'), buyback: t('burns.cat.buyback.empty'), holder: t('burns.cat.holder.empty'), pull: t('burns.cat.pull.empty') })[c];

async function getJson(path) {
  const r = await fetch(path, { signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
  return j;
}

function summary(h) {
  const host = document.querySelector('[data-summary]');
  const card = (cat) => {
    const s = h.totals[cat];
    const empty = s.count === 0;
    return el('div', { class: 'lg-stat bn-cat bn-cat--' + cat },
      el('small', {}, label(cat)),
      el('b', {}, empty ? t('burns.none') : tok(s.amount)),
      el('span', {}, empty ? emptyNote(cat) : t('burns.count', { count: s.count }) + (s.usd ? ' · ' + t('burns.worth', { usd: usd(s.usd) }) : '')),
    );
  };
  host.replaceChildren(...CATS.map(card));
}

function reconcile(h, pad) {
  const host = document.querySelector('[data-check]');
  const sum = CATS.reduce((n, c) => n + h.totals[c].amount, 0);
  if (!pad || pad.burned == null) { host.replaceChildren(el('p', { class: 'lg-src' }, t('burns.check.noSupply'))); return; }
  const diff = pad.burned - sum;
  const match = Math.abs(diff) < 1; // under one token: rounding of the decimal display
  host.replaceChildren(el('p', {},
    el('span', { class: 'badge ' + (match ? 'badge--live' : 'badge--sim') }, match ? t('burns.check.match') : t('burns.check.gap')),
    ' ', t('burns.check.body', { receipts: tok(sum), supply: tok(pad.burned) }),
    match ? '' : ' ' + (h.complete ? t('burns.check.gapNote', { diff: tok(diff) }) : t('burns.check.indexing')),
  ));
}

function list(h) {
  const host = document.querySelector('[data-list]');
  if (!h.burns.length) { host.replaceChildren(el('div', { class: 'lg-none' }, el('strong', {}, t('burns.empty')))); return; }
  const rows = h.burns.map((b) => el('li', { class: 'bn-row' },
    el('span', { class: 'bn-tag bn-tag--' + b.category }, label(b.category)),
    el('b', { class: 'bn-amt' }, tok(b.amount), el('small', {}, ' $MONEROCHAN')),
    el('span', { class: 'bn-usd', title: b.price ? `${b.price.source} · ${b.price.label} · ${b.price.interval} ${b.price.candle}` : (b.priceNote || '') }, usd(b.usd)),
    el('time', { class: 'bn-time', datetime: b.time }, b.time ? dateText(new Date(b.time), { dateStyle: 'medium', timeStyle: 'short' }) : '—'),
    el('a', { class: 'bn-tx', href: 'https://solscan.io/tx/' + b.signature, target: '_blank', rel: 'noopener noreferrer' }, el('code', {}, short(b.signature)), ' ', t('status.open')),
  ));
  host.replaceChildren(el('ol', { class: 'bn-list' }, ...rows));
}

async function boot() {
  const read = document.querySelector('[data-read]');
  const [hr, pr] = await Promise.allSettled([getJson('/api/burns'), getJson('/api/pad/stats')]);
  if (hr.status !== 'fulfilled') {
    read.replaceChildren(el('span', { class: 'badge badge--dead' }, t('status.read.partial')), el('span', {}, t('status.read.down')));
    for (const s of ['[data-summary]', '[data-list]']) document.querySelector(s).replaceChildren(el('div', { class: 'lg-fail' }, t('status.fail'), ' ', el('code', {}, hr.reason?.message || '')));
    return;
  }
  const h = hr.value;
  read.replaceChildren(
    el('span', { class: 'badge ' + (h.complete && !h.error ? 'badge--live' : 'badge--sim') }, h.complete ? t('burns.read.done') : t('burns.read.indexing')),
    el('b', {}, h.scannedAt ? t('status.read.at', { ago: ago(new Date(h.scannedAt)) }) : t('burns.read.never')),
    el('span', {}, t('burns.read.scanned', { count: h.transactionsScanned }) + (h.error ? ' · ' + t('burns.read.error', { reason: h.error }) : '')),
  );
  summary(h);
  reconcile(h, pr.status === 'fulfilled' ? pr.value : null);
  list(h);
  const bb = document.querySelector('[data-buyback]');
  if (bb) bb.replaceChildren(el('a', { href: 'https://solscan.io/account/' + h.buybackWallet, target: '_blank', rel: 'noopener noreferrer' }, el('code', {}, short(h.buybackWallet)), ' ', t('status.open')));
}

boot();
