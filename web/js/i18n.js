// jamtis UI strings. Dictionaries live in web/i18n/<lang>.json; English is the fallback for any
// missing key. Static HTML uses data-i18n (text), data-i18n-html (our own markup) and
// data-i18n-attr="attr:key;attr:key". Token names, tickers and addresses are never translated.
export const LANGS = [
  ['en', 'English'], ['es', 'Español'], ['zh', '中文'], ['ja', '日本語'], ['ko', '한국어'], ['ru', 'Русский'], ['pt', 'Português'],
  ['fr', 'Français'], ['de', 'Deutsch'], ['tr', 'Türkçe'], ['vi', 'Tiếng Việt'], ['id', 'Bahasa Indonesia'], ['hi', 'हिन्दी'],
];
const KEY = 'jamtis.lang', CODES = LANGS.map((l) => l[0]), RTL = new Set([]);
function pick() {
  try { const s = localStorage.getItem(KEY); if (CODES.includes(s)) return s; } catch {}
  for (const n of navigator.languages || [navigator.language || 'en']) { const b = String(n).toLowerCase().split('-')[0]; if (CODES.includes(b)) return b; }
  return 'en';
}
export const lang = pick();
let en = {}, dict = {};
// The double slash is deliberate: engines/sol/tools/serve.mjs maps /jamtis/i18n/<xx>.json to the
// engine's own dictionaries, so the app's files are requested by a path that route does not match.
const url = (l) => new URL(`../i18n//${l}.json`, import.meta.url);
const get = (l) => fetch(url(l), { headers: { accept: 'application/json' } }).then((r) => r.ok ? r.json() : {}).catch(() => ({}));

export function t(key, vars) {
  let s = dict[key] ?? en[key] ?? key;
  if (vars) s = s.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
  return s;
}
export const has = (key) => key in dict || key in en;

export function apply(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) { const k = el.dataset.i18n; if (has(k)) el.textContent = t(k); }
  for (const el of root.querySelectorAll('[data-i18n-html]')) { const k = el.dataset.i18nHtml; if (has(k)) el.innerHTML = t(k); }
  for (const el of root.querySelectorAll('[data-i18n-attr]')) {
    for (const pair of el.dataset.i18nAttr.split(';')) { const [a, k] = pair.split(':'); if (a && k && has(k)) el.setAttribute(a, t(k)); }
  }
}

export const ready = (async () => {
  [en, dict] = await Promise.all([get('en'), lang === 'en' ? Promise.resolve(null) : get(lang)]);
  dict = dict || en;
  document.documentElement.lang = lang;
  document.documentElement.dir = RTL.has(lang) ? 'rtl' : 'ltr';
  apply();
})();

export function setLang(l) {
  if (!CODES.includes(l)) return;
  try { localStorage.setItem(KEY, l); } catch {}
  location.reload();
}

// Locale number formatting (tabular figures come from the .n class).
const nfCache = new Map();
export function nf(opts = {}) {
  const k = JSON.stringify(opts);
  if (!nfCache.has(k)) nfCache.set(k, new Intl.NumberFormat(lang, opts));
  return nfCache.get(k);
}
export const decimal = () => nf().formatToParts(1.5).find((p) => p.type === 'decimal')?.value || '.';
