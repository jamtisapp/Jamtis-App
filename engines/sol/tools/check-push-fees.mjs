// Dry run of the site's "Push fees to treasury" flow, in Node, against a running
// local server. Uses a watch-only wallet: it builds, checks and simulates, and
// stops before signing. Usage: node tools/check-push-fees.mjs [origin] [wallet]
import { PublicKey } from '@solana/web3.js';
const origin = process.argv[2] || 'http://127.0.0.1:5193';
const who = new PublicKey(process.argv[3] || '5eab3STwMcvdBhbCkkWu3Eshydi5F6zjG6qyDVeSSFSJ');
const realFetch = globalThis.fetch;
globalThis.fetch = (url, init) => realFetch(new URL(String(url), origin), init);
globalThis.location = { href: origin + '/coin.html' };
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
globalThis.window = { solana: { publicKey: who, connect: async () => {}, signTransaction: async () => { throw new Error('watch-only wallet'); } } };
const engine = await import('../client/transactions.js');
const plan = await engine.preparePushFees();
console.log('kind:', plan.kind, '| moves:', plan.moved, 'wXMR');
console.log(plan.summary);
try { await engine.execute(plan); } catch (e) { console.log('stopped at signing as expected:', e.message); }
