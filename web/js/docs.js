// jamtis docs: one topic per page inside docs.html (hash routes like #fees or #fees-split),
// a grouped sidebar with search, an "On this page" rail with scroll-spy, and prev/next links.
// Without JavaScript every topic is shown in one long page.
import { t, has, ready, lang } from './i18n.js';
import { glyph, tileGlyph, paintGlyphs } from './glyphs.js';
import './prefs.js';

await ready;
document.documentElement.classList.add('js');
const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const GROUPS = [['start', 'dg.start', 'Start here'], ['using', 'dg.using', 'Using jamtis'], ['before', 'dg.before', 'Before you sign'], ['ref', 'dg.ref', 'Reference']];
const PILLS = { swap: ['live', 'Live'], monero: ['soon', 'Next'], rewards: ['soon', 'Coming'], pools: ['soon', 'Later'], 'privacy-rings': ['soon', 'Coming soon'], 'ai-agents': ['soon', 'Coming soon'] };
const topics = $$('article.topic');
const title = (a) => has('doc.' + a.id) ? t('doc.' + a.id) : a.dataset.title;
const groupName = (g) => { const x = GROUPS.find((y) => y[0] === g); return x ? (has(x[1]) ? t(x[1]) : x[2]) : ''; };

/* ---------- decorate each topic: breadcrumb, tile, eyebrow, anchors, prev/next ---------- */
topics.forEach((a, i) => {
  const h1 = $('h1', a);
  const head = document.createElement('div');
  head.className = 't-head';
  const icon = a.dataset.icon === 'mark' ? '<img src="mark.svg" alt="">' : tileGlyph(a.dataset.icon || 'docs');
  head.innerHTML = `<nav class="crumb" aria-label="${esc(title(a))} breadcrumb"><a href="index.html">jamtis</a><span aria-hidden="true">›</span><a href="#overview">${esc(t('nav.docs'))}</a><span aria-hidden="true">›</span><b>${esc(title(a))}</b></nav>
    <div class="ttile" aria-hidden="true" style="margin-top:24px">${icon}</div>
    <span class="eyebrow">${String(i).padStart(2, '0')} / ${esc(groupName(a.dataset.group))}</span>`;
  a.insertBefore(head, h1);
  head.append(h1);
  for (const h of $$('h2[id]', a)) h.insertAdjacentHTML('beforeend', ` <a class="anchor" href="#${h.id}" aria-label="${esc(has('dc.link') ? t('dc.link') : 'Link to this section')}">#</a>`);
  const prev = topics[i - 1], next = topics[i + 1];
  const pn = document.createElement('nav');
  pn.className = 'pn'; pn.setAttribute('aria-label', `${title(a)} previous and next`);
  pn.innerHTML = (prev ? `<a class="prev" href="#${prev.id}"><small>← ${esc(has('dc.prev') ? t('dc.prev') : 'Previous')}</small><b>${esc(title(prev))}</b></a>` : '')
    + (next ? `<a class="next" href="#${next.id}"><small>${esc(has('dc.next') ? t('dc.next') : 'Next')} →</small><b>${esc(title(next))}</b></a>` : '');
  a.append(pn);
});

/* ---------- sidebar ---------- */
const navHTML = GROUPS.map(([g]) => {
  const items = topics.filter((a) => a.dataset.group === g);
  return `<div class="navgrp" data-grp="${g}"><h3 class="eyebrow">${esc(groupName(g))}</h3><ul>${items.map((a) => {
    const p = PILLS[a.id];
    return `<li><a href="#${a.id}" data-id="${a.id}"><span>${esc(title(a))}</span>${p ? `<span class="pill ${p[0]}">${esc(p[1])}</span>` : ''}${glyph('chev')}</a></li>`;
  }).join('')}</ul></div>`;
}).join('') + `<p class="noresult" hidden>${esc(has('dc.noresult') ? t('dc.noresult') : 'No topic matches.')}</p>`;
$$('[data-topics]').forEach((n) => { n.innerHTML = navHTML; });
paintGlyphs();

/* ---------- routing ---------- */
let current = null;
function show(hash, { scroll = true } = {}) {
  const id = decodeURIComponent((hash || '').replace(/^#/, ''));
  const target = id ? document.getElementById(id) : null;
  const topic = target?.closest('article.topic') || topics[0];
  if (topic !== current) {
    topics.forEach((a) => a.classList.toggle('on', a === topic));
    current = topic;
    $$('[data-topics] a[data-id]').forEach((l) => { if (l.dataset.id === topic.id) l.setAttribute('aria-current', 'page'); else l.removeAttribute('aria-current'); });
    document.title = `${title(topic)} · jamtis docs`;
    $('#drawer-now').textContent = title(topic);
    buildToc();
  }
  if (!scroll) return;
  if (target && target !== topic) requestAnimationFrame(() => target.scrollIntoView({ block: 'start' }));
  else window.scrollTo(0, 0);
  spy();
}
addEventListener('hashchange', () => show(location.hash));
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[href^="#"]'); if (!a) return;
  const d = $('details.drawer'); if (d?.open && a.closest('.drawer')) d.open = false;
  if (a.getAttribute('href') === location.hash) { e.preventDefault(); show(location.hash); }
});

/* ---------- on this page + scroll spy ---------- */
let heads = [];
function buildToc() {
  heads = $$('h2[id]', current);
  $('#toc').innerHTML = heads.map((h) => `<li><a href="#${h.id}" data-h="${h.id}">${esc(h.firstChild.textContent.trim())}</a></li>`).join('');
}
function spy() {
  if (!heads.length) return;
  const line = innerHeight * 0.28;
  let cur = heads[0].id;
  for (const h of heads) if (h.getBoundingClientRect().top <= line) cur = h.id;
  if (innerHeight + scrollY >= document.documentElement.scrollHeight - 4) cur = heads[heads.length - 1].id;
  $$('#toc a').forEach((a) => a.setAttribute('aria-current', String(a.dataset.h === cur)));
}
let tick = false;
addEventListener('scroll', () => { if (!tick) { tick = true; requestAnimationFrame(() => { spy(); tick = false; }); } }, { passive: true });

/* ---------- search ---------- */
const text = Object.fromEntries(topics.map((a) => [a.id, a.textContent.toLowerCase()]));
const inputs = $$('[data-search]');
function filter(q) {
  q = q.trim().toLowerCase();
  for (const nav of $$('[data-topics]')) {
    let any = false;
    for (const grp of $$('.navgrp', nav)) {
      let shown = 0;
      for (const li of $$('li', grp)) { const id = li.firstElementChild.dataset.id; const ok = !q || li.textContent.toLowerCase().includes(q) || text[id].includes(q); li.hidden = !ok; if (ok) shown++; }
      grp.hidden = !shown; if (shown) any = true;
    }
    $('.noresult', nav).hidden = any;
  }
}
inputs.forEach((i) => {
  i.addEventListener('input', () => { inputs.forEach((o) => { if (o !== i) o.value = i.value; }); filter(i.value); });
   i.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const first = $('[data-topics] li:not([hidden]) a', i.closest('aside, .drawer-body') || document); if (first) first.click(); } else if (e.key === 'Escape') { i.value = ''; filter(''); i.blur(); } });
});
addEventListener('keydown', (e) => { if (e.key === '/' && !/input|textarea/i.test(document.activeElement.tagName)) { e.preventDefault(); $('#q').focus(); } });

/* ---------- copy ---------- */
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-copy]'); if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = 'Copied'; } catch { b.textContent = 'Select'; }
  setTimeout(() => { b.textContent = 'Copy'; }, 1500);
});

document.querySelectorAll('.en-only').forEach((el) => { el.hidden = lang === 'en'; });
show(location.hash, { scroll: !!location.hash });
