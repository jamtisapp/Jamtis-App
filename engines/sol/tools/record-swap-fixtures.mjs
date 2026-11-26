// Records the NEAR Intents 1Click fixtures used by test/swap-*.test.mjs.
// Dry quotes only (dry: true opens no deposit address); keyless; run by hand:
//   node tools/record-swap-fixtures.mjs
// Tests never touch the network; they replay what this wrote.
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { NearIntentsProvider } from '../server/swap/near-intents.mjs';
import { requestJson } from '../server/swap/util.mjs';

const dir = resolve(import.meta.dirname, '..', 'test', 'fixtures', 'swap');
mkdirSync(dir, { recursive: true });
const NOW = Date.parse('2026-11-08T21:40:00Z');
const tape = [];
const request = async (opts) => {
  const r = await requestJson({ ...opts, url: opts.url });
  tape.push({ request: { method: opts.method, path: new URL(opts.url).pathname, body: opts.body }, response: { status: r.status, json: r.json } });
  return r;
};
const run = async (name, cfg, fn) => {
  tape.length = 0;
  const p = new NearIntentsProvider({ ...cfg, request, now: () => NOW });
  try { await fn(p); } catch (e) { console.log(name, 'threw', e.message); }
  writeFileSync(resolve(dir, `${name}.json`), JSON.stringify({ recordedAt: new Date().toISOString(), note: 'Recorded live from 1click.chaindefuser.com with dry: true (no deposit address opened). Keyless.', now: NOW, tape }, null, 1));
  console.log(name, tape.map((t) => t.response.status));
};
await run('near-quote-keyless', {}, (p) => p.quote({ from: 'SOL', to: 'BTC', amount: '1' }));
await run('near-quote-appfee', { appFeeBps: 50, feeRecipient: 'jamtis.near' }, (p) => p.quote({ from: 'SOL', to: 'ZEC', amount: '2.5' }));
await run('near-quote-error', {}, (p) => p.quote({ from: 'SOL', to: 'BTC', amount: '0.000001' }));
await run('near-quote-too-low', {}, (p) => p.quote({ from: 'SOL', to: 'BTC', amount: '0.01' }));
