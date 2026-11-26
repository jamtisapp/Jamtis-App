// Theme and language pickers, shared by the app, home and docs. Any element with
// data-pick="theme" | "lang" opens one; data-pick-label="theme" | "lang" shows the current choice.
import { t, LANGS, lang, setLang, ready } from './i18n.js';
import { glyph } from './glyphs.js';

export const THEMES = [['dark', '#000', '#ff6600'], ['light', '#f5f5f7', '#e05a00'], ['cyber', '#000', '#39ff88']];
export const theme = () => document.documentElement.dataset.theme || 'dark';

export function setTheme(v) {
  if (!THEMES.some(([k]) => k === v)) return;
  document.documentElement.dataset.theme = v;
  try { localStorage.setItem('jamtis.theme.v2', v); } catch {}
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', v === 'light' ? '#f5f5f7' : '#000000');
  labels();
  dispatchEvent(new CustomEvent('jamtis:theme', { detail: v }));
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function picker(title, opts, cur, onPick, note) {
  const d = document.createElement('dialog');
  d.className = 'picker';
  d.setAttribute('aria-label', title);
  d.innerHTML = `<div class="pk-h"><b>${esc(title)}</b><button type="button" data-x aria-label="${esc(t('ap.close'))}">${glyph('x')}</button></div>
    <div class="pk-list" role="radiogroup" aria-label="${esc(title)}">${opts.map((o) => `<button type="button" class="opt" role="radio" data-v="${esc(o.v)}" aria-checked="${o.v === cur}"${o.lang ? ` lang="${esc(o.v)}"` : ''}>${o.sw ? `<span class="sw" aria-hidden="true"><i style="background:${o.sw[0]}"></i><i style="background:${o.sw[1]}"></i></span>` : `<span class="n muted" style="width:24px;font-size:11px">${esc(o.v.toUpperCase())}</span>`}<span>${esc(o.label)}${o.sub ? `<small>${esc(o.sub)}</small>` : ''}</span><span class="ck">${glyph('check')}</span></button>`).join('')}</div>
    ${note ? `<p class="pk-note">${esc(note)}</p>` : ''}`;
  document.body.append(d);
  d.addEventListener('click', (e) => {
    if (e.target === d || e.target.closest('[data-x]')) { d.close(); return; }
    const b = e.target.closest('.opt'); if (!b) return;
    d.close(); onPick(b.dataset.v);
  });
  d.addEventListener('keydown', (e) => {
    if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    const list = [...d.querySelectorAll('.opt')], i = list.indexOf(document.activeElement);
    list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus(); e.preventDefault();
  });
  d.addEventListener('close', () => d.remove());
  d.showModal();
  (d.querySelector('.opt[aria-checked="true"]') || d.querySelector('.opt'))?.focus();
}

export function openTheme() {
  picker(t('pk.theme'), THEMES.map(([v, a, b]) => ({ v, label: t('theme.' + v), sub: t('theme.' + v + '.s'), sw: [a, b] })), theme(), setTheme);
}
export function openLang() {
  picker(t('pk.lang'), LANGS.map(([v, n]) => ({ v, label: n, lang: true })), lang, (v) => { if (v !== lang) setLang(v); }, t('pk.note'));
}

function labels() {
  for (const el of document.querySelectorAll('[data-pick-label="theme"]')) el.textContent = t('theme.' + theme());
  for (const el of document.querySelectorAll('[data-pick-label="lang"]')) el.textContent = LANGS.find(([c]) => c === lang)?.[1] || 'English';
}
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-pick]'); if (!b) return;
  if (b.dataset.pick === 'theme') openTheme(); else if (b.dataset.pick === 'lang') openLang();
});
ready.then(labels);
