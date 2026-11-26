/* Public API v1 router, mounted at /api/v1 by server/api.mjs.
 *
 * Differences from the site's private /api routes, on purpose:
 * - CORS is open (`*`). Nothing here uses cookies or ambient credentials, and
 *   API keys travel in the Authorization header, so any origin may call it.
 * - Errors are { error: { code, message } } with stable codes (errors.mjs).
 * - Every route declares a rate-limit class (limits.mjs).
 * - The server never holds user keys and never sends a transaction. Build
 *   routes (later slices) return unsigned transactions only.
 *
 * ROUTES is exported so tests can check it against docs/api/openapi.json. */
import { ApiError, toErrorResponse } from './errors.mjs';
import { createLimiter, clientIp } from './limits.mjs';
import { createReads, API_VERSION } from './reads.mjs';
import { createBuilds } from './builds.mjs';
import { createKeyStore } from './keys.mjs';
import { docs, openapi } from './docs.mjs';
import { query } from './validate.mjs';

export const PREFIX = '/api/v1';
const MAX_BODY_BYTES = 64 * 1024;

/**
 * Each route: method, path (with {name} segments), limit class, operation name.
 * The operation is looked up on the handler set built in createV1. A handler gets
 * { req, url, path, body } and returns { body, status?, cacheSeconds? };
 * cacheSeconds > 0 marks a public, cacheable read.
 */
export const ROUTES = [
  { method: 'GET', path: '/docs', kind: 'read', op: 'docs' },
  { method: 'GET', path: '/openapi.json', kind: 'read', op: 'openapi' },
  { method: 'GET', path: '/params', kind: 'read', op: 'params' },
  { method: 'GET', path: '/coins', kind: 'read', op: 'listCoins' },
  { method: 'GET', path: '/coins/{mint}', kind: 'read', op: 'getCoin' },
  { method: 'GET', path: '/coins/{mint}/pools', kind: 'read', op: 'getPools' },
  { method: 'GET', path: '/coins/{mint}/trades', kind: 'read', op: 'getTrades' },
  { method: 'GET', path: '/coins/{mint}/fees', kind: 'read', op: 'getFees' },
  { method: 'GET', path: '/coins/{mint}/quote', kind: 'quote', op: 'getQuote' },
  { method: 'GET', path: '/stats', kind: 'read', op: 'getStats' },
  { method: 'GET', path: '/leaderboards/{board}', kind: 'read', op: 'getLeaderboard' },
  { method: 'POST', path: '/launch/build', kind: 'launch', op: 'launch' },
  { method: 'POST', path: '/trade/build', kind: 'build', op: 'trade' },
  { method: 'POST', path: '/claim/build', kind: 'build', op: 'claim' },
  { method: 'POST', path: '/keys', kind: 'keys', op: 'createKey' },
  { method: 'POST', path: '/keys/list', kind: 'build', op: 'listKeys' },
  { method: 'POST', path: '/keys/revoke', kind: 'build', op: 'revokeKey' },
  { method: 'POST', path: '/fees/push/build', kind: 'build', op: 'feesPush' },
];

const compiled = ROUTES.map((r) => ({
  ...r,
  segments: r.path.split('/').filter(Boolean),
}));

/** Match a path against the table. Returns { route, path } or a 404/405 error. */
export function match(method, pathname) {
  const parts = pathname.split('/').filter(Boolean);
  const allowed = new Set();
  for (const r of compiled) {
    if (r.segments.length !== parts.length) continue;
    const vars = {};
    let ok = true;
    for (let i = 0; i < parts.length; i++) {
      const seg = r.segments[i];
      if (seg.startsWith('{')) {
        let v;
        try { v = decodeURIComponent(parts[i]); } catch { ok = false; break; }
        vars[seg.slice(1, -1)] = v;
      } else if (seg !== parts[i]) { ok = false; break; }
    }
    if (!ok) continue;
    if (r.method === method) return { route: r, path: vars };
    allowed.add(r.method);
  }
  if (allowed.size) {
    const allow = [...allowed, 'OPTIONS'].join(', ');
    throw new ApiError('method_not_allowed', `Use ${[...allowed].join(' or ')} for this route.`, { headers: { allow } });
  }
  throw new ApiError('not_found', 'No such API route. See /api/v1/params and docs/api/openapi.json.');
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-expose-headers': 'x-ratelimit-limit, x-ratelimit-remaining, x-ratelimit-reset, retry-after, x-api-version',
  'access-control-max-age': '600',
};

function send(res, status, body, headers = {}) {
  const base = {
    ...CORS,
    'x-api-version': API_VERSION,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    ...headers,
  };
  if (body === null) { res.writeHead(status, base); res.end(); return; }
  res.writeHead(status, { ...base, 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
    throw new ApiError('unsupported_media_type', 'Send the body as application/json.');
  }
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new ApiError('payload_too_large', 'Request body is too large.');
  let size = 0;
  const parts = [];
  for await (const part of req) {
    size += part.length;
    if (size > MAX_BODY_BYTES) throw new ApiError('payload_too_large', 'Request body is too large.');
    parts.push(part);
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { throw new ApiError('invalid_param', 'Body is not valid JSON.'); }
}

/**
 * Build a v1 handler. Dependencies are injectable for tests.
 * @param {object} [opts]
 * @param {object} [opts.deps]  data sources for createReads: { rpc, gecko, feeStatus, fetchJson, ... }
 * @returns {(req, res, url) => Promise<true>}
 */
export function createV1({ limiter = createLimiter(), log = (e) => console.error('[api-v1]', e), deps = {}, keyStore = createKeyStore() } = {}) {
  const ops = {
    ...createReads(deps), ...createBuilds(deps), ...keyStore.ops,
    docs: ({ url }) => { query(url.searchParams, []); return docs(); },
    openapi: ({ url }) => { query(url.searchParams, []); return openapi(); },
  };
  for (const r of ROUTES) if (typeof ops[r.op] !== 'function') throw new Error(`No handler for ${r.method} ${r.path}`);
  return async function handleV1(req, res, url) {
    let rateHeaders = {};
    try {
      if (req.method === 'OPTIONS') { send(res, 204, null); return true; }
      const sub = url.pathname.slice(PREFIX.length) || '/';
      const { route, path } = match(req.method, sub);
      // A bad or revoked key is a 401, not a silent fall back to anonymous limits.
      const keyId = keyStore.authenticate(req.headers.authorization);
      rateHeaders = limiter.check({ kind: route.kind, ip: clientIp(req), keyId });
      const body = req.method === 'POST' ? await readJson(req) : undefined;
      const out = await ops[route.op]({ req, url, path, body });
      const cache = out.cacheSeconds > 0 ? { 'cache-control': `public, max-age=${out.cacheSeconds}` } : {};
      if (out.raw !== undefined) {
        res.writeHead(out.status || 200, { ...CORS, 'x-api-version': API_VERSION, 'x-content-type-options': 'nosniff', ...rateHeaders, ...cache, ...(out.headers ?? {}), 'content-type': out.contentType });
        res.end(out.raw);
        return true;
      }
      send(res, out.status || 200, out.body, { ...rateHeaders, ...cache });
    } catch (e) {
      const r = toErrorResponse(e);
      if (r.status >= 500 && !(e instanceof ApiError)) log(e);
      send(res, r.status, r.body, { ...rateHeaders, ...r.headers });
    }
    return true;
  };
}
