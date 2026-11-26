// Builds i18n/<code>.json from i18n/src/*.json.
//
// Each source key holds all 13 languages side by side, so one phrase is reviewed in
// every language at once. A plural value is an object of Intl.PluralRules categories
// ({"one": "...", "other": "..."}) and becomes "key.one", "key.other" in the output.
// Edit the sources, then run: node tools/i18n-build.mjs
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const CODES = ['en', 'zh', 'es', 'pt', 'ru', 'ko', 'ja', 'tr', 'vi', 'id', 'fr', 'de', 'hi'];
export const DIR = join(import.meta.dirname, '..', 'i18n');

export async function buildAll() {
  const out = Object.fromEntries(CODES.map((c) => [c, {}]));
  const seen = new Map();
  const files = (await readdir(join(DIR, 'src'))).filter((f) => f.endsWith('.json')).sort();
  for (const f of files) {
    const src = JSON.parse(await readFile(join(DIR, 'src', f), 'utf8'));
    for (const [key, byLang] of Object.entries(src)) {
      if (seen.has(key)) throw new Error(`Duplicate key ${key} in ${f} and ${seen.get(key)}`);
      seen.set(key, f);
      for (const c of CODES) {
        const v = byLang[c];
        if (v == null) continue;
        if (typeof v === 'object') for (const [cat, s] of Object.entries(v)) out[c][`${key}.${cat}`] = s;
        else out[c][key] = v;
      }
    }
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const all = await buildAll();
  for (const c of CODES) await writeFile(join(DIR, `${c}.json`), JSON.stringify(all[c], null, 0) + '\n');
  console.log(`i18n: ${Object.keys(all.en).length} strings x ${CODES.length} languages`);
}
