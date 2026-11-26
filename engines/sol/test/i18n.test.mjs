// Site translations: every key in every language, plural forms complete, generated
// dictionaries in sync with i18n/src, every key the site uses exists, and the
// translated page templates carry no hard-coded user-facing English.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildAll, CODES, DIR } from '../tools/i18n-build.mjs';

const ROOT = join(import.meta.dirname, '..');
const LOCALE = { en: 'en-US', zh: 'zh-CN', pt: 'pt-BR' };
const load = async (c) => JSON.parse(await readFile(join(DIR, `${c}.json`), 'utf8'));
const DICTS = Object.fromEntries(await Promise.all(CODES.map(async (c) => [c, await load(c)])));
const EN = DICTS.en;
const PLURAL = /\.(zero|one|two|few|many|other)$/;
const base = (k) => k.replace(PLURAL, '');
const holes = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');

// Discovered, so parallel work never edits a shared list:
//   a page is "translated" once it loads js/lang-boot.js,
//   a script is "translated" once it imports ./i18n.js.
const PAGES = (await readdir(ROOT)).filter((f) => f.endsWith('.html')).sort()
  .filter((f) => /js\/lang-boot\.js/.test(readFileSync(join(ROOT, f), 'utf8')));
const SCRIPTS = (await readdir(join(ROOT, 'js'))).filter((f) => f.endsWith('.js')).sort().map((f) => 'js/' + f)
  .filter((f) => f === 'js/i18n.js' || /from ['"]\.\/i18n\.js['"]/.test(readFileSync(join(ROOT, f), 'utf8')));

test('generated dictionaries match i18n/src (run node tools/i18n-build.mjs)', async () => {
  const built = await buildAll();
  for (const c of CODES) assert.deepEqual(DICTS[c], built[c], `i18n/${c}.json is stale`);
});

test('every English key exists in every language, with the same placeholders', () => {
  for (const c of CODES) {
    const d = DICTS[c];
    for (const k of Object.keys(EN)) {
      if (PLURAL.test(k)) continue;
      assert.ok(k in d, `${c} is missing ${k}`);
      assert.equal(holes(d[k]), holes(EN[k]), `${c}:${k} placeholders differ`);
    }
    for (const k of Object.keys(d)) assert.ok(base(k) in EN || `${base(k)}.other` in EN, `${c} has unknown key ${k}`);
  }
});

test('plural keys have every form the language uses for counts 0 to 200', () => {
  const plurals = new Set(Object.keys(EN).filter((k) => PLURAL.test(k)).map(base));
  for (const c of CODES) {
    const rules = new Intl.PluralRules(LOCALE[c] || c);
    const cats = new Set(Array.from({ length: 201 }, (_, n) => rules.select(n)));
    for (const k of plurals) {
      for (const cat of cats) assert.ok(`${k}.${cat}` in DICTS[c], `${c} is missing ${k}.${cat}`);
      assert.equal(holes(DICTS[c][`${k}.other`]), holes(EN[`${k}.other`]), `${c}:${k} placeholders differ`);
    }
  }
});

test('no translation calls holder rewards "dividends"', () => {
  const banned = /dividend|分红|股息|dividendo|дивиденд|배당|配当|temettü|cổ tức|dividen|लाभांश/i;
  for (const c of CODES) for (const [k, v] of Object.entries(DICTS[c])) assert.ok(!banned.test(v), `${c}:${k} says dividends`);
});

test('every key used by the site exists in English', async () => {
  const used = new Set();
  for (const p of PAGES) {
    const html = await readFile(join(ROOT, p), 'utf8');
    for (const m of html.matchAll(/data-i18n(?:-html)?="([^"]+)"/g)) used.add(m[1]);
    for (const m of html.matchAll(/data-i18n-attr="([^"]+)"/g)) for (const pair of m[1].split(';')) used.add(pair.split(':')[1].trim());
  }
  for (const f of [...SCRIPTS, ...PAGES]) {
    const js = await readFile(join(ROOT, f), 'utf8');
    for (const m of js.matchAll(/\bt(?:Nodes)?\(\s*['"]([a-zA-Z][\w.]+)['"]/g)) used.add(m[1]);
  }
  // Keys built from a variable in shell.js's nav table.
  for (const f of ['js/shell.js']) for (const m of (await readFile(join(ROOT, f), 'utf8')).matchAll(/'(nav\.\w+)'/g)) used.add(m[1]);
  const missing = [...used].filter((k) => !(k in EN) && !(`${k}.other` in EN));
  assert.deepEqual(missing, []);
});

/* A small HTML walk: any visible text or labelling attribute that is not inside an
 * element carrying data-i18n / data-i18n-html (or listed in data-i18n-attr) is a
 * hard-coded string the visitor would see in English. */
const VOID = new Set(['meta', 'link', 'img', 'br', 'input', 'hr', 'source', 'wbr']);
// Brand names, units and ticker-style placeholders (MCAT) are never translated.
const KEEP = /^(Monerochan|Monerochanpad|wXMR|XMR|SOL|\d+h|[A-Z0-9$]{2,10}|[·…—|/×]+)$/;
function hardCoded(html) {
  html = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<!doctype[^>]*>/i, '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
  const stack = [];
  const found = [];
  for (const m of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)([^>]*)>|([^<]+)/g)) {
    if (m[4] != null) {
      const text = m[4].replace(/&[a-z]+;/g, ' ').trim();
      if (/\p{L}{2,}/u.test(text) && !KEEP.test(text) && !stack.some((s) => s.covered)) found.push(text.slice(0, 60));
      continue;
    }
    const [, close, tag, attrs] = m;
    const name = tag.toLowerCase();
    if (close) { const i = stack.map((s) => s.tag).lastIndexOf(name); if (i >= 0) stack.length = i; continue; }
    const keyed = (a) => new RegExp(`data-i18n-attr="[^"]*\\b${a}:`).test(attrs);
    for (const a of ['aria-label', 'alt', 'placeholder', 'title']) {
      const v = attrs.match(new RegExp(`\\s${a}="([^"]*)"`))?.[1];
      if (v && /\p{L}{2,}/u.test(v) && !KEEP.test(v) && !keyed(a)) found.push(`${a}="${v.slice(0, 50)}"`);
    }
    if (name === 'meta' && /name="description"/.test(attrs) && !keyed('content')) found.push('meta description');
    if (!VOID.has(name) && !attrs.trim().endsWith('/')) stack.push({ tag: name, covered: /\sdata-i18n(-html)?="/.test(attrs) });
  }
  return found;
}

test('translated page templates have no hard-coded user-facing strings', async () => {
  for (const p of PAGES) assert.deepEqual(hardCoded(await readFile(join(ROOT, p), 'utf8')), [], p);
});

test('translated scripts no longer carry the English strings they moved to the dictionary', async () => {
  // Sample check: long English phrases from the dictionary must not appear verbatim in code.
  const phrases = Object.values(EN).filter((v) => v.length >= 24 && !/[{<]/.test(v));
  for (const f of SCRIPTS) {
    // Comments may quote the English; only code counts.
    // A line marked i18n-allow may quote English on purpose (e.g. matching another module's text).
    const js = (await readFile(join(ROOT, f), 'utf8')).replace(/^.*i18n-allow.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
    const left = phrases.filter((v) => js.includes(v));
    assert.deepEqual(left, [], f);
  }
});

test('the dictionary list in i18n/ matches the supported languages', async () => {
  const files = (await readdir(DIR)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
  assert.deepEqual(files, [...CODES].sort());
});
