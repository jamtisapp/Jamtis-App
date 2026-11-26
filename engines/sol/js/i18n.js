/* Site translations. No framework, no build step at runtime.
 *
 *   i18n/<code>.json   one flat dictionary per language (generated from i18n/src by
 *                      tools/i18n-build.mjs; edit the sources, not these files)
 *   data-i18n="key"            sets textContent
 *   data-i18n-html="key"       sets innerHTML (our own dictionary only, never user data)
 *   data-i18n-attr="attr:key;attr2:key2"
 *   t(key, vars)               for strings built in code
 *
 * English is the fallback for every key, so a missing translation shows English,
 * never a raw key. Addresses, mints, tickers and signatures are never passed
 * through t(): they stay exactly as they are copied into a wallet.
 */

// [code, native name, Intl locale]. Order is the order shown in the picker.
export const LANGS = [
  ['en', 'English', 'en-US'],
  ['zh', '中文（简体）', 'zh-CN'],
  ['es', 'Español', 'es'],
  ['pt', 'Português (Brasil)', 'pt-BR'],
  ['ru', 'Русский', 'ru'],
  ['ko', '한국어', 'ko'],
  ['ja', '日本語', 'ja'],
  ['tr', 'Türkçe', 'tr'],
  ['vi', 'Tiếng Việt', 'vi'],
  ['id', 'Bahasa Indonesia', 'id'],
  ['fr', 'Français', 'fr'],
  ['de', 'Deutsch', 'de'],
  ['hi', 'हिन्दी', 'hi'],
];
// None of the 13 is right-to-left. Adding Arabic, Persian or Hebrew only needs the code here.
const RTL = new Set(['ar', 'fa', 'he', 'ur']);
const STORE = 'monerochan.lang.v1';
const CODES = new Set(LANGS.map((l) => l[0]));
// The bot and the tests import shared formatters from js/ under Node: English, read from disk.
const BROWSER = typeof document !== 'undefined';

/** ?lang=xx (saved), then the saved choice, then the browser's languages, then English. */
export function pickLang() {
  if (!BROWSER) return 'en';
  const q = new URLSearchParams(location.search).get('lang');
  if (q && CODES.has(q)) { try { localStorage.setItem(STORE, q); } catch {} return q; }
  try { const s = localStorage.getItem(STORE); if (s && CODES.has(s)) return s; } catch {}
  for (const l of navigator.languages || [navigator.language]) {
    const base = String(l || '').toLowerCase().split('-')[0];
    if (CODES.has(base)) return base;
  }
  return 'en';
}

export const lang = pickLang();
export const locale = LANGS.find((l) => l[0] === lang)[2];

async function load(code) {
  if (!BROWSER) {
    const { readFile } = await import('node:fs/promises');
    return JSON.parse(await readFile(new URL(`../i18n/${code}.json`, import.meta.url), 'utf8'));
  }
  try {
    const r = await fetch(`i18n/${code}.json`, { signal: AbortSignal.timeout(8000) });
    if (r.ok) return await r.json();
  } catch {}
  return {};
}
const [EN, CUR] = await Promise.all([load('en'), lang === 'en' ? null : load(lang)]);
const DICT = CUR ? { ...EN, ...CUR } : EN;
const plural = new Intl.PluralRules(locale);

const fill = (s, vars) => (vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s);
const pick = (key, count) => {
  if (count == null) return DICT[key];
  return DICT[`${key}.${plural.select(count)}`] ?? DICT[`${key}.other`];
};

/** Translate a key. `vars` fills {name} placeholders. A `count` var selects the plural form. */
export function t(key, vars) {
  const s = pick(key, vars?.count);
  return s == null ? key : fill(s, vars);
}
export const has = (key) => key in DICT || `${key}.other` in DICT;

/** Like t(), but placeholders may be DOM nodes (a bold number, a link), so word order
 *  follows the language instead of the English sentence. Returns an array for append(). */
export function tNodes(key, vars = {}) {
  const s = pick(key, vars.count) ?? key;
  const out = [];
  let last = 0;
  for (const m of s.matchAll(/\{(\w+)\}/g)) {
    if (m.index > last) out.push(s.slice(last, m.index));
    const v = vars[m[1]];
    out.push(v == null ? m[0] : v.nodeType ? v : String(v));
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

/* ---------- numbers, money and time, all in the chosen locale ---------- */
const nf = (o) => new Intl.NumberFormat(locale, o);
const UNIT = {};
const unit = (u) => (UNIT[u] ??= nf({ style: 'unit', unit: u, unitDisplay: 'narrow' }));
/** Elapsed time, short: "5m", "5分钟", "5 ч". */
export function span(date) {
  const s = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (s < 60) return unit('second').format(s);
  if (s < 3600) return unit('minute').format(Math.floor(s / 60));
  if (s < 172800) return unit('hour').format(Math.floor(s / 3600));
  return unit('day').format(Math.floor(s / 86400));
}
export const ago = (date) => t('time.ago', { t: span(date) });
export const time = (date) => date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
export const dateText = (date, o = { dateStyle: 'medium' }) => new Intl.DateTimeFormat(locale, o).format(date);
export const number = (n, o) => nf(o).format(n);

/* ---------- static markup ---------- */
export function apply(root = document) {
  for (const n of root.querySelectorAll('[data-i18n]')) if (has(n.dataset.i18n)) n.textContent = t(n.dataset.i18n);
  for (const n of root.querySelectorAll('[data-i18n-html]')) if (has(n.dataset.i18nHtml)) n.innerHTML = t(n.dataset.i18nHtml);
  for (const n of root.querySelectorAll('[data-i18n-attr]')) {
    for (const pair of n.dataset.i18nAttr.split(';')) {
      const [attr, key] = pair.split(':').map((x) => x.trim());
      if (attr && key && has(key)) n.setAttribute(attr, t(key));
    }
  }
}

if (BROWSER) {
  const html = document.documentElement;
  html.lang = locale;
  html.dir = RTL.has(lang) ? 'rtl' : 'ltr';
  html.dataset.lang = lang;
  apply();
  // Release the first-paint hold set by js/lang-boot.js (non-English visitors only).
  document.getElementById('i18n-wait')?.remove();
}

/* ---------- picker ---------- */
export function setLang(code) {
  if (!CODES.has(code)) return;
  try { localStorage.setItem(STORE, code); } catch {}
  const url = new URL(location.href);
  url.searchParams.delete('lang');
  // A full reload keeps every page simple: everything renders once, in one language.
  if (url.href === location.href) location.reload(); else location.replace(url.href);
}

let dialog = null;
function openPicker() {
  if (!dialog) {
    dialog = document.createElement('dialog');
    dialog.className = 'lp-dialog lp-lang-dialog';
    dialog.setAttribute('aria-labelledby', 'lp-lang-title');
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'lp-icon-button lp-lang-x';
    close.setAttribute('aria-label', t('ui.close'));
    close.textContent = '×';
    close.addEventListener('click', () => dialog.close());
    const h = document.createElement('h2');
    h.id = 'lp-lang-title';
    h.textContent = t('lang.choose');
    const list = document.createElement('div');
    list.className = 'lp-lang-list';
    for (const [code, name, loc] of LANGS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'lp-lang-option';
      b.lang = loc;
      b.textContent = name;
      if (code === lang) b.setAttribute('aria-current', 'true');
      b.addEventListener('click', () => (code === lang ? dialog.close() : setLang(code)));
      list.append(b);
    }
    const note = document.createElement('p');
    note.className = 'lp-subtle';
    note.textContent = t('lang.note');
    dialog.append(close, h, list, note);
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
    document.body.append(dialog);
  }
  dialog.showModal();
  dialog.querySelector('[aria-current]')?.focus();
}

/** The top-bar language button: globe + short code, opens the picker. */
export function langButton() {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'lp-button lp-button-soft lp-lang-button';
  b.setAttribute('aria-label', t('lang.label') + ': ' + LANGS.find((l) => l[0] === lang)[1]);
  b.setAttribute('aria-haspopup', 'dialog');
  b.innerHTML = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"/></svg>';
  const code = document.createElement('span');
  code.textContent = lang.toUpperCase();
  b.append(code);
  b.addEventListener('click', openPicker);
  return b;
}
