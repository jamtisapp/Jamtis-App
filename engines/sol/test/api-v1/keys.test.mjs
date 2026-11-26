import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Keypair } from '@solana/web3.js';
import { ed25519 } from '@noble/curves/ed25519';
import bs58 from 'bs58';
import { createV1, ROUTES } from '../../server/api-v1/router.mjs';
import { createLimiter, LIMITS } from '../../server/api-v1/limits.mjs';
import { createKeyStore, keyMessage } from '../../server/api-v1/keys.mjs';

let lines, clock, failWrites, store, server, base, nonceN = 0;
const makeStore = () => createKeyStore({
  now: () => clock,
  append: (l) => { if (failWrites) throw new Error('disk full'); lines.push(l); },
  readAll: () => lines.join('\n'),
});
function restart() {
  store = makeStore();
  const limiter = createLimiter({ limits: { ...LIMITS, keys: { windowSeconds: 3600, anon: 999, keyed: 999 }, build: { windowSeconds: 60, anon: 999, keyed: 999 } } });
  handler = createV1({ limiter, keyStore: store, log: () => {} });
}
let handler;
before(async () => {
  server = createServer((q, r) => handler(q, r, new URL(q.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
after(() => server.close());
beforeEach(() => { lines = []; clock = Date.parse('2026-10-10T12:00:00.000Z'); failWrites = false; restart(); });

const kp = Keypair.generate();
const other = Keypair.generate();
function signed(action, signer = kp, extra = {}, { wallet = signer.publicKey.toBase58(), timestamp = new Date(clock).toISOString(), nonce = `nonce-${String(++nonceN).padStart(12, '0')}` } = {}) {
  const msg = new TextEncoder().encode(keyMessage({ action, wallet, timestamp, nonce }));
  return { wallet, timestamp, nonce, signature: bs58.encode(ed25519.sign(msg, signer.secretKey.slice(0, 32))), ...extra };
}
const post = async (p, body, headers = {}) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, headers: r.headers, body: await r.json() };
};
const get = (p, headers = {}) => fetch(base + p, { headers });

test('create a key by wallet signature; it is shown once, stored as a hash, and raises limits', async () => {
  assert.equal(ROUTES.find((r) => r.path === '/keys').kind, 'keys');
  const r = await post('/keys', signed('create-key', kp, { label: 'my bot' }));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.match(r.body.key, /^mcp_[A-Za-z0-9_-]{43}$/);
  assert.match(r.body.id, /^[0-9a-f]{16}$/);
  assert.equal(r.body.label, 'my bot');
  assert.equal(r.body.prefix, r.body.key.slice(0, 12));
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes(r.body.key), 'the key itself is never written');
  assert.match(JSON.parse(lines[0]).hash, /^[0-9a-f]{64}$/);
  const anon = await get('/params');
  assert.equal(anon.headers.get('x-ratelimit-limit'), String(LIMITS.read.anon));
  const keyed = await get('/params', { authorization: 'Bearer ' + r.body.key });
  assert.equal(keyed.status, 200);
  assert.equal(keyed.headers.get('x-ratelimit-limit'), String(LIMITS.read.keyed));
});

test('bad, malformed and revoked keys are 401, never downgraded to anonymous', async () => {
  for (const h of ['Bearer mcp_' + 'A'.repeat(43), 'Bearer nope', 'Basic abc', 'Bearer']) {
    const r = await get('/params', { authorization: h });
    assert.equal(r.status, 401, h); assert.equal((await r.json()).error.code, 'unauthorized');
  }
  const { body: created } = await post('/keys', signed('create-key'));
  const revoked = await post('/keys/revoke', signed(`revoke-key ${created.id}`, kp, { id: created.id }));
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal((await get('/params', { authorization: 'Bearer ' + created.key })).status, 401);
});

test('signed requests: replay, stale timestamp, wrong signer, wrong action, bad fields', async () => {
  const once = signed('create-key');
  assert.equal((await post('/keys', once)).status, 201);
  assert.match((await post('/keys', once)).body.error.message, /already used/);
  const stale = signed('create-key', kp, {}, { timestamp: new Date(clock - 301_000).toISOString() });
  assert.equal((await post('/keys', stale)).status, 401);
  const future = signed('create-key', kp, {}, { timestamp: new Date(clock + 301_000).toISOString() });
  assert.equal((await post('/keys', future)).status, 401);
  const forged = signed('create-key', other, {}, { wallet: kp.publicKey.toBase58() });
  assert.match((await post('/keys', forged)).body.error.message, /does not match/);
  assert.equal((await post('/keys', signed('list-keys'))).status, 401, 'a list-keys signature cannot create a key');
  assert.equal((await post('/keys', signed('create-key', kp, { label: 'x'.repeat(41) }))).status, 400);
  assert.equal((await post('/keys', signed('create-key', kp, { scope: 'admin' }))).status, 400);
  assert.equal((await post('/keys', { ...signed('create-key'), signature: 'abc' })).status, 400);
  assert.equal((await post('/keys', { ...signed('create-key'), timestamp: '2026-10-10 12:00' })).status, 400);
  assert.equal((await post('/keys', { ...signed('create-key'), nonce: 'short' })).status, 400);
});

test('at most 5 active keys per wallet; revoking frees a slot', async () => {
  const ids = [];
  for (let i = 0; i < 5; i++) { const r = await post('/keys', signed('create-key')); assert.equal(r.status, 201); ids.push(r.body.id); }
  const sixth = await post('/keys', signed('create-key'));
  assert.equal(sixth.status, 422); assert.match(sixth.body.error.message, /5 active keys/);
  await post('/keys/revoke', signed(`revoke-key ${ids[0]}`, kp, { id: ids[0] }));
  assert.equal((await post('/keys', signed('create-key'))).status, 201);
});

test('list shows only this wallet\'s active keys and never a key or hash; revoke is owner-only', async () => {
  const { body: mine } = await post('/keys', signed('create-key', kp, { label: 'a' }));
  const { body: theirs } = await post('/keys', signed('create-key', other));
  await get('/params', { authorization: 'Bearer ' + mine.key });
  const l = await post('/keys/list', signed('list-keys'));
  assert.equal(l.status, 200);
  assert.deepEqual(l.body.data.map((k) => k.id), [mine.id]);
  assert.equal(l.body.data[0].usesSinceRestart, 1);
  assert.doesNotMatch(JSON.stringify(l.body), /mcp_[A-Za-z0-9_-]{43}|"hash"/);
  const steal = await post('/keys/revoke', signed(`revoke-key ${theirs.id}`, kp, { id: theirs.id }));
  assert.equal(steal.status, 404);
  const mismatch = await post('/keys/revoke', signed(`revoke-key ${theirs.id}`, kp, { id: mine.id }));
  assert.equal(mismatch.status, 401, 'signature must name the same id');
});

test('keys survive a restart from the ledger, revocations too, and a torn line is ignored', async () => {
  const { body: a } = await post('/keys', signed('create-key'));
  const { body: b } = await post('/keys', signed('create-key'));
  await post('/keys/revoke', signed(`revoke-key ${b.id}`, kp, { id: b.id }));
  lines.push('{"t":"create","id":"tor');
  restart();
  assert.equal((await get('/params', { authorization: 'Bearer ' + a.key })).status, 200);
  assert.equal((await get('/params', { authorization: 'Bearer ' + b.key })).status, 401);
});

test('a storage failure refuses the key instead of handing out one that will not persist', async () => {
  failWrites = true;
  const r = await post('/keys', signed('create-key'));
  assert.equal(r.status, 503);
  failWrites = false;
  const l = await post('/keys/list', signed('list-keys'));
  assert.deepEqual(l.body.data, []);
});
