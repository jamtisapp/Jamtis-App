import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createV1, ROUTES } from '../../server/api-v1/router.mjs';
import { createKeyStore } from '../../server/api-v1/keys.mjs';

const specText = readFileSync(new URL('../../docs/api/openapi.json', import.meta.url), 'utf8');
let server, base;
before(async () => {
  const handler = createV1({ keyStore: createKeyStore({ readAll: () => '', append: () => {} }), log: () => {} });
  server = createServer((q, r) => handler(q, r, new URL(q.url, 'http://x')));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});
after(() => server.close());

test('GET /openapi.json serves the spec file byte for byte', async () => {
  const r = await fetch(base + '/openapi.json');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /^application\/json/);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  assert.equal(await r.text(), specText);
});

test('GET /docs is a script-free page covering every route, with a strict CSP', async () => {
  const r = await fetch(base + '/docs');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /^text\/html/);
  const csp = r.headers.get('content-security-policy');
  assert.match(csp, /default-src 'none'/); assert.doesNotMatch(csp, /script-src/);
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.match(r.headers.get('x-ratelimit-limit'), /^\d+$/);
  const html = await r.text();
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /\son[a-z]+=/i, 'no inline event handlers');
  for (const route of ROUTES) assert.ok(html.includes(`<code class="path">/api/v1${route.path.replace(/&/g, '&amp;')}</code>`), `docs missing ${route.method} ${route.path}`);
  const spec = JSON.parse(specText);
  for (const [, ops] of Object.entries(spec.paths)) for (const op of Object.values(ops)) assert.ok(html.includes(`id="${op.operationId.toLowerCase()}"`), op.operationId);
  assert.match(html, /<html lang="en">/);
  assert.match(html, /name="viewport"/);
});

test('docs and spec refuse query parameters like every other route', async () => {
  assert.equal((await fetch(base + '/docs?x=<script>')).status, 400);
  assert.equal((await fetch(base + '/openapi.json?v=2')).status, 400);
});
