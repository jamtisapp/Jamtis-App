// Read-only: scan every $MONEROCHAN burn into .data/burns.json (same code as /api/burns).
// With --seed, also copy the result to data/burns-seed.json, the committed checkpoint
// that lets a fresh deploy skip rescanning from launch. Sends no transactions.
// Usage: node tools/scan-burns.mjs [--seed]
import { copyFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { refresh, burnHistory } from '../server/burns.mjs';

try { process.loadEnvFile(); } catch {}
const rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
let last = 0;
// GeckoTerminal allows 30 requests a minute: one every 2.1 s.
const gt = async (path) => {
  const wait = 2100 - (Date.now() - last); if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  last = Date.now();
  const r = await fetch('https://api.geckoterminal.com/api/v2/networks/solana/' + path, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('GeckoTerminal ' + r.status);
  return r.json();
};
await refresh({ rpcUrl, gt, log: console.log });
const h = await burnHistory({ rpcUrl: null, gt: null });
console.log(JSON.stringify({ complete: h.complete, scanned: h.transactionsScanned, error: h.error, totals: h.totals, burns: h.burns.length }, null, 1));
if (process.argv.includes('--seed')) {
  const root = resolve(import.meta.dirname, '..');
  await copyFile(resolve(root, process.env.BURNS_DB || '.data/burns.json'), resolve(root, 'data/burns-seed.json'));
  console.log('seed written: data/burns-seed.json');
}
process.exit(0);
