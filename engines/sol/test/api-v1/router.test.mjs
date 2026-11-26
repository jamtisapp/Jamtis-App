import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createV1, ROUTES, PREFIX } from '../../server/api-v1/router.mjs';
import { createLimiter, LIMITS } from '../../server/api-v1/limits.mjs';
import { ApiError, toErrorResponse, CODES } from '../../server/api-v1/errors.mjs';
import { handleApi } from '../../server/api.mjs';

const spec = JSON.parse(readFileSync(new URL('../../docs/api/openapi.json', import.meta.url), 'utf8'));
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function serve(handler) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (!(await handler(req, res, url))) { res.writeHead(404); res.end(); }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}
const base = (server) => `http://127.0.0.1:${server.address().port}`;

let v1, tight, site;
before(async () => {
  v1 = await serve(createV1({ log: () => {} }));
  tight = await serve(createV1({ limiter: createLimiter({ limits: { ...LIMITS, read: { windowSeconds: 60, anon: 2, keyed: 20 } } }), log: () => {} }));
  site = await serve(handleApi);
});
after(() => { v1.close(); tight.close(); site.close(); });

test('GET /params returns the pinned contract with CORS, version and rate headers', async () => {
  const r = await fetch(base(v1) + PREFIX + '/params');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.equal(r.headers.get('x-api-version'), '1');
  assert.equal(r.headers.get('x-ratelimit-limit'), String(LIMITS.read.anon));
  assert.equal(r.headers.get('x-ratelimit-remaining'), String(LIMITS.read.anon - 1));
  assert.match(r.headers.get('cache-control'), /^public, max-age=\d+$/);
  const p = await r.json();

  for (const k of spec.components.schemas.Params.required) assert.ok(k in p, `missing ${k}`);
  for (const k of spec.components.schemas.Params.properties.programs.required) assert.match(p.programs[k], BASE58, k);
  for (const m of Object.values(p.mints)) assert.match(m.mint, BASE58);
  assert.match(p.accounts.treasury, BASE58);
  assert.equal(p.programs.pump, '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
  assert.equal(p.programs.vault, '3zRgReVhKv6VwUjZi45ubHQ68YtnUREWpohvKDumNWR4');
  assert.equal(p.fees.split.reduce((n, s) => n + s.bps, 0), p.fees.creatorFeeBps);
  assert.equal(typeof p.fees.launchFeeLamports, 'string');
  for (const v of Object.values(p.costCaps)) assert.match(v, /^\d+$/);
  // Only wXMR may be launched until the splitter handles other quote assets.
  assert.deepEqual(p.quoteAssets.filter((q) => q.available).map((q) => q.id), ['wxmr']);
  assert.equal(p.features.relay, 'none');
});

test('unknown query parameters are refused, not ignored', async () => {
  const r = await fetch(base(v1) + PREFIX + '/params?foo=1');
  assert.equal(r.status, 400);
  assert.deepEqual(await r.json(), { error: { code: 'invalid_param', message: 'Unknown query parameter: foo.' } });
});

test('unknown route is 404 not_found with the error envelope and CORS', async () => {
  const r = await fetch(base(v1) + PREFIX + '/nope');
  assert.equal(r.status, 404);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.equal((await r.json()).error.code, 'not_found');
});

test('wrong method is 405 with an Allow header', async () => {
  const r = await fetch(base(v1) + PREFIX + '/params', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 405);
  assert.equal(r.headers.get('allow'), 'GET, OPTIONS');
  assert.equal((await r.json()).error.code, 'method_not_allowed');
});

test('OPTIONS preflight answers 204 with CORS headers', async () => {
  const r = await fetch(base(v1) + PREFIX + '/params', { method: 'OPTIONS' });
  assert.equal(r.status, 204);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.match(r.headers.get('access-control-allow-headers'), /authorization/);
});

test('rate limit: over the limit is 429 rate_limited with Retry-After', async () => {
  const url = base(tight) + PREFIX + '/params';
  assert.equal((await fetch(url)).status, 200);
  assert.equal((await fetch(url)).status, 200);
  const r = await fetch(url);
  assert.equal(r.status, 429);
  assert.equal(r.headers.get('x-ratelimit-remaining'), '0');
  assert.ok(Number(r.headers.get('retry-after')) >= 1);
  assert.equal((await r.json()).error.code, 'rate_limited');
});

test('server/api.mjs delegates /api/v1 before its same-origin check, and only when API_V1_ENABLED=1', async () => {
  process.env.API_V1_ENABLED = '1';
  const r = await fetch(base(site) + '/api/v1/params', { headers: { origin: 'https://some-bot.example' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.equal((await r.json()).features.apiEnabled, true);
  // The private API keeps refusing foreign origins.
  const priv = await fetch(base(site) + '/api/fees/status', { headers: { origin: 'https://some-bot.example' } });
  assert.equal(priv.status, 403);
  delete process.env.API_V1_ENABLED;
  const off = await fetch(base(site) + '/api/v1/params');
  assert.equal(off.status, 404);
  assert.match((await off.json()).error.message, /API_V1_ENABLED/);
  // /params reports the switch itself when v1 is on.
  process.env.API_V1_ENABLED = '1';
  const again = createServer(async (q, res) => handleApi(q, res, new URL(q.url, 'http://x')));
  await new Promise((r) => again.listen(0, '127.0.0.1', r));
  const p = await (await fetch(`http://127.0.0.1:${again.address().port}/api/v1/params`)).json();
  assert.equal(p.features.apiEnabled, true);
  again.close();
  delete process.env.API_V1_ENABLED;
});

test('internal errors never leak their message', () => {
  const r = toErrorResponse(new Error('connect ECONNREFUSED https://secret-rpc.example/?api-key=abc'));
  assert.equal(r.status, 500);
  assert.deepEqual(r.body, { error: { code: 'internal', message: 'Internal error. Try again later.' } });
  assert.throws(() => new ApiError('made_up', 'x'), /Unknown API error code/);
});

test('every router route is in openapi.json, and every spec path is routed', () => {
  const routed = new Set(ROUTES.map((r) => `${r.method} ${r.path}`));
  const documented = new Set();
  for (const [path, ops] of Object.entries(spec.paths)) {
    for (const m of Object.keys(ops)) documented.add(`${m.toUpperCase()} ${path}`);
  }
  assert.deepEqual([...routed].sort(), [...documented].sort());
  for (const r of ROUTES) assert.ok(r.kind in LIMITS, `${r.path} has unknown limit class ${r.kind}`);
});

test('spec error codes match the server error codes', () => {
  assert.deepEqual(spec.components.schemas.Error.properties.error.properties.code.enum.sort(), Object.keys(CODES).sort());
});
