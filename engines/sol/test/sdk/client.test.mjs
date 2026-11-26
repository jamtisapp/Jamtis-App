import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import bs58 from 'bs58';
import { ed25519 } from '@noble/curves/ed25519';
import { MonerochanPad, ApiError, ROUTES as SDK_ROUTES, keyMessage as sdkKeyMessage, base58 } from '../../sdk/index.js';
import { ROUTES as SERVER_ROUTES } from '../../server/api-v1/router.mjs';
import { keyMessage as serverKeyMessage } from '../../server/api-v1/keys.mjs';
import { startServer, WALLET, WALLET_KP, COIN } from './fixtures.mjs';

let srv;
before(async () => { srv = await startServer(); });
after(() => srv.close());

test('SDK routes equal the server route table', () => {
  assert.deepEqual(SDK_ROUTES.map(([m, p]) => `${m} ${p}`).sort(), SERVER_ROUTES.map((r) => `${r.method} ${r.path}`).sort());
});

test('SDK keyMessage is byte-identical to the server, base58 matches bs58', () => {
  const m = { action: 'revoke-key 0123456789abcdef', wallet: WALLET, timestamp: '2026-10-10T12:00:00Z', nonce: 'n'.repeat(20) };
  assert.equal(sdkKeyMessage(m), serverKeyMessage(m));
  for (const bytes of [new Uint8Array(64).fill(7), Uint8Array.from([0, 0, 1, 2, 255]), new Uint8Array(0), WALLET_KP.publicKey.toBytes()]) {
    assert.equal(base58(bytes), bs58.encode(bytes));
  }
});

test('reads and builds go through /api/v1; errors become ApiError with the API code', async () => {
  const pad = new MonerochanPad({ baseUrl: srv.base + '/' });
  const p = await pad.params();
  assert.equal(p.apiVersion, '1');
  const claim = await pad.build.claim({ wallet: WALLET, mint: COIN });
  assert.equal(claim.kind, 'claim');
  await assert.rejects(pad.leaderboard('launchers'), (e) => e instanceof ApiError && e.status === 501 && e.code === 'not_ready');
  await assert.rejects(pad.coins.get('nope'), (e) => e.code === 'invalid_param' && e.status === 400);
  await assert.rejects(pad.build.claim({ wallet: WALLET, mint: COIN, x: 1 }), (e) => e.code === 'invalid_param');
});

test('API keys end to end: create with a signature, then requests carry the key', async () => {
  const signMessage = async (bytes) => ed25519.sign(bytes, WALLET_KP.secretKey.slice(0, 32));
  const pad = new MonerochanPad({ baseUrl: srv.base });
  const created = await pad.keys.create({ wallet: WALLET, signMessage, label: 'sdk test' });
  assert.match(created.key, /^mcp_/);
  const keyed = new MonerochanPad({ baseUrl: srv.base, apiKey: created.key });
  assert.equal((await keyed.params()).apiVersion, '1');
  const listed = await pad.keys.list({ wallet: WALLET, signMessage });
  assert.ok(listed.data.some((k) => k.id === created.id && k.usesSinceRestart >= 1));
  await pad.keys.revoke({ wallet: WALLET, signMessage, id: created.id });
  await assert.rejects(keyed.params(), (e) => e.status === 401 && e.code === 'unauthorized');
  assert.throws(() => new MonerochanPad({ apiKey: 'sk_live_123' }), /mcp_/);
});

test('network failure, timeout, retry-after and pagination', async () => {
  const down = new MonerochanPad({ fetch: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(down.params(), (e) => e.code === 'network' && e.status === 0);
  const slow = new MonerochanPad({ timeoutMs: 20, fetch: (u, o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(o.signal.reason))) });
  await assert.rejects(slow.params(), (e) => e.code === 'timeout');
  const limited = new MonerochanPad({ fetch: async () => new Response(JSON.stringify({ error: { code: 'rate_limited', message: 'slow down' } }), { status: 429, headers: { 'retry-after': '7' } }) });
  await assert.rejects(limited.params(), (e) => e.code === 'rate_limited' && e.retryAfter === 7);
  const pages = { '': { data: [1, 2], next: 'b' }, b: { data: [3], next: null } };
  const seen = [];
  const paged = new MonerochanPad({ baseUrl: 'https://pad.example', fetch: async (u) => { seen.push(u); const c = new URL(u).searchParams.get('cursor') ?? ''; return new Response(JSON.stringify(pages[c])); } });
  const all = []; for await (const c of paged.coins.all({ sort: 'mcap' })) all.push(c);
  assert.deepEqual(all, [1, 2, 3]);
  assert.equal(seen[0], 'https://pad.example/api/v1/coins?sort=mcap');
});
