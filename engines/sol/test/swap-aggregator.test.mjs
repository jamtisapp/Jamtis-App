// The swap aggregator (server/swap/aggregator.mjs) and its HTTP routes
// (server/swap/index.mjs via server/api.mjs): ranking after every fee, limit
// filtering, the 7 s timeout, modes, fixed vs floating, fallback on a failed
// create, missing keys, status normalisation, the order store never holding
// a payout or refund address, and the same-origin + rate-limit guards.
// Simulated providers and recorded fixtures only; no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SwapAggregator, SwapStore, parseRequest, feeBreakdown, STATES } from '../server/swap/aggregator.mjs';
import { SimProvider } from '../server/swap/sim.mjs';
import { NearIntentsProvider } from '../server/swap/near-intents.mjs';
import { providersFromEnv, setSwapAggregator } from '../server/swap/index.mjs';
import { handleApi } from '../server/api.mjs';

const XMR = '44AFFq5kSiGBoZ4NMDwYtN18obc8AemS33DBLWs3H7otXft3XjrpDtQGv7SqSsaBYBb98uNbr2VBBEt7f2wfn3RVGQBEP3A';
const SOL = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const BTC = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
const PRICES = async () => ({ SOL: 89, XMR: 350, BTC: 75000, ZEC: 1200, USDC: 1 });

function setup(extra = {}) {
  const wide = new SimProvider({ id: 'wide', name: 'Wide desk', spreadBps: 300n, auto: false });
  const tight = new SimProvider({ id: 'tight', name: 'Tight desk', spreadBps: 40n, min: '0.5', auto: false });
  const chain = new SimProvider({ id: 'chain', name: 'Chain route', spreadBps: 80n, kind: 'onchain', supportsFixed: false, auto: false });
  const off = { id: 'gone', name: 'Unkeyed', kind: 'custodial', custody: true, available: false, reason: 'GONE_API_KEY is not set', supports: () => false };
  const a = new SwapAggregator({ providers: [wide, tight, chain, off], prices: PRICES, store: new SwapStore(), timeoutMs: 200, ...extra });
  return { a, wide, tight, chain };
}

test('request validation: assets, amount, mode, provider', () => {
  assert.deepEqual(parseRequest({ from: 'sol', to: 'xmr', amount: '1.5' }), { from: 'SOL', to: 'XMR', amount: '1.5', mode: 'best', provider: '', fixed: false });
  for (const bad of [{ from: 'DOGE', to: 'XMR', amount: '1' }, { from: 'SOL', to: 'SOL', amount: '1' }, { from: 'SOL', to: 'XMR', amount: '-1' }, { from: 'SOL', to: 'XMR', amount: '1e3' }, { from: 'SOL', to: 'XMR', amount: '0' }, { from: 'SOL', to: 'XMR', amount: '0.0000000001' }, { from: 'SOL', to: 'XMR', amount: '1', mode: 'yolo' }, { from: 'SOL', to: 'XMR', amount: '1', mode: 'provider' }, null, []]) {
    assert.throws(() => parseRequest(bad), (e) => e.status === 400, JSON.stringify(bad));
  }
});

test('best rate: parallel quotes ranked by amount received; limits filter; unavailable providers reported', async () => {
  const { a } = setup();
  const r = await a.quote(parseRequest({ from: 'SOL', to: 'XMR', amount: '1' }));
  assert.deepEqual(r.quotes.map((q) => q.provider), ['tight', 'chain', 'wide']);
  assert.equal(r.quotes[0].best, true);
  assert.equal(r.refreshMs, 10_000);
  assert.ok(r.skipped.some((s) => s.id === 'gone' && s.code === 'unavailable' && /GONE_API_KEY/.test(s.reason)));
  assert.deepEqual(r.providers.find((p) => p.id === 'gone'), { id: 'gone', name: 'Unkeyed', kind: 'custodial', custody: true, available: false, simulated: false, fixed: false, reason: 'GONE_API_KEY is not set' });
  // All-in fee: 40 bps spread on SimProvider prices vs the same reference -> ~40 bps.
  const fb = r.quotes[0].fees;
  assert.equal(fb.reference, true);
  assert.ok(Math.abs(fb.allInBps - 40) <= 1, `allIn ${fb.allInBps}`);
  const small = await a.quote(parseRequest({ from: 'SOL', to: 'XMR', amount: '0.2' }));
  assert.ok(!small.quotes.some((q) => q.provider === 'tight'));
  assert.deepEqual(small.skipped.find((s) => s.id === 'tight'), { id: 'tight', name: 'Tight desk', code: 'below_min', min: '0.5', reason: 'minimum 0.5 SOL' });
});

test('quotes are cached for 10 s, then refreshed', async () => {
  let t = 1_000_000;
  const { a, wide } = setup({ now: () => t });
  const req = parseRequest({ from: 'SOL', to: 'XMR', amount: '1' });
  await a.quote(req);
  await a.quote(req);
  assert.equal(wide.calls.filter((c) => c === 'quote').length, 1);
  t += 10_001;
  await a.quote(req);
  assert.equal(wide.calls.filter((c) => c === 'quote').length, 2);
});

test('a provider slower than the timeout is skipped, not waited for', async () => {
  const { a, tight } = setup();
  tight.delayMs = 400;
  const t0 = Date.now();
  const r = await a.quote(parseRequest({ from: 'SOL', to: 'XMR', amount: '1' }));
  assert.ok(Date.now() - t0 < 380, 'answered before the slow provider');
  assert.equal(r.skipped.find((s) => s.id === 'tight').code, 'timeout');
  assert.equal(r.quotes[0].provider, 'chain');
});

test('modes: on-chain only, a specific provider; fixed rate drops providers without one', async () => {
  const { a } = setup();
  const on = await a.quote(parseRequest({ from: 'SOL', to: 'XMR', amount: '1', mode: 'onchain' }));
  assert.deepEqual(on.quotes.map((q) => q.provider), ['chain']);
  const one = await a.quote(parseRequest({ from: 'SOL', to: 'XMR', amount: '1', mode: 'provider', provider: 'wide' }));
  assert.deepEqual(one.quotes.map((q) => q.provider), ['wide']);
  await assert.rejects(a.quote(parseRequest({ from: 'SOL', to: 'XMR', amount: '1', mode: 'provider', provider: 'nobody' })), /Unknown provider/);
  const fixed = await a.quote(parseRequest({ from: 'SOL', to: 'XMR', amount: '1', fixed: true }));
  assert.deepEqual(fixed.quotes.map((q) => q.provider), ['tight', 'wide']);
  assert.ok(fixed.quotes.every((q) => q.fixed));
  assert.equal(fixed.skipped.find((s) => s.id === 'chain').code, 'no_fixed');
});

test('create: validates both addresses, falls back to the next provider, stores no payout/refund address', async () => {
  const { a, tight } = setup();
  await assert.rejects(a.create({ from: 'SOL', to: 'XMR', amount: '1', destination: SOL, refund: SOL }), /destination address is not a valid Monero/);
  await assert.rejects(a.create({ from: 'SOL', to: 'XMR', amount: '1', destination: XMR, refund: XMR }), /refund address is not a valid Solana/);
  tight.failNext = { what: 'create', message: `desk refused payout to ${XMR}` };
  const o = await a.create({ from: 'SOL', to: 'XMR', amount: '1', destination: XMR, refund: SOL });
  assert.equal(o.provider, 'chain', 'fell back to the second-best quote');
  assert.equal(o.attempts.length, 1);
  assert.equal(o.attempts[0].provider, 'tight');
  assert.ok(!o.attempts[0].error.includes(XMR), 'the address is scrubbed from provider errors');
  assert.match(o.attempts[0].error, /\[payout address\]/);
  assert.match(o.id, /^[A-Za-z0-9_-]{16}$/);
  assert.match(o.depositAddress, /^SIM-deposit-/);
  const stored = JSON.stringify(a.store.get(o.id));
  assert.ok(!stored.includes(XMR) && !stored.includes(SOL), 'no payout or refund address is stored');
  // Every provider failing -> one clear error listing the attempts.
  const { a: b, wide, tight: t2, chain } = setup();
  for (const p of [wide, t2, chain]) p.failNext = { what: 'create' };
  await assert.rejects(b.create({ from: 'SOL', to: 'XMR', amount: '1', destination: XMR, refund: SOL }), (e) => e.code === 'create_failed' && e.attempts.length === 3);
  // Below every minimum -> 409 with the minimum.
  const { a: c, wide: w3, tight: t3, chain: c3 } = setup();
  w3.min = t3.min = c3.min = '5';
  await assert.rejects(c.create({ from: 'SOL', to: 'XMR', amount: '1', destination: XMR, refund: SOL }), (e) => e.status === 409 && e.code === 'below_min');
});

test('status: normalised states through to finished; unknown ids 404; provider polled at most every 10 s', async () => {
  let t = 5_000_000;
  const { a, tight } = setup({ now: () => t });
  const o = await a.create({ from: 'SOL', to: 'XMR', amount: '1', destination: XMR, refund: SOL });
  assert.equal(o.provider, 'tight');
  tight.auto = true;
  const seen = [];
  for (let i = 0; i < 5; i++) {
    t += 10_001;
    seen.push((await a.status(o.id)).status);
  }
  assert.deepEqual(seen, ['confirming', 'exchanging', 'sending', 'finished', 'finished']);
  assert.ok(seen.every((s) => STATES.includes(s)));
  const polls = tight.calls.filter((c) => c === 'status').length;
  await a.status(o.id);
  assert.equal(tight.calls.filter((c) => c === 'status').length, polls, 'finished swaps are not polled again');
  await assert.rejects(a.status('AAAAAAAAAAAAAAAA'), (e) => e.status === 404);
  await assert.rejects(a.status('../etc'), (e) => e.status === 404);
});

test('fee breakdown: our fee, network fee and the provider remainder add up to the all-in cost', () => {
  const fb = feeBreakdown({ amountTo: '0.2475', fees: { ourBps: 25, providerFeeBps: 25, networkTo: '0.0005' } }, { from: 'SOL', to: 'XMR', amount: '1' }, { SOL: 89, XMR: 350 });
  assert.equal(fb.allInBps, Math.round((1 - (0.2475 * 350) / 89) * 10000));
  assert.equal(fb.ourBps + fb.networkBps + fb.providerBps, fb.allInBps);
  const none = feeBreakdown({ amountTo: '1', fees: { ourBps: 100 } }, { from: 'SOL', to: 'XMR', amount: '1' }, null);
  assert.deepEqual([none.allInBps, none.ourBps, none.reference], [null, 100, false]);
  const stale = feeBreakdown({ amountTo: '0.5', fees: { ourBps: 0, providerFeeBps: 20 } }, { from: 'SOL', to: 'XMR', amount: '1' }, { SOL: 89, XMR: 350 });
  assert.deepEqual([stale.allInBps, stale.providerBps, stale.reference], [null, 20, false], 'a reference that says the swap pays above market is not shown');
});

test('env: missing keys -> listed unavailable; NEAR Intents runs keyless; bad settings refused', () => {
  const ps = providersFromEnv({});
  assert.deepEqual(ps.map((p) => [p.id, p.available]), [['changenow', false], ['trocador', false], ['near', true]]);
  assert.match(ps[0].reason, /CHANGENOW_API_KEY/);
  assert.ok(ps[2] instanceof NearIntentsProvider);
  assert.equal(ps[2].apiKey, '');
  const keyed = providersFromEnv({ CHANGENOW_API_KEY: 'a', TROCADOR_API_KEY: 'b', TROCADOR_MARKUP: '1.65', NEAR_INTENTS_APP_FEE_BPS: '30', NEAR_INTENTS_FEE_RECIPIENT: 'jamtis.near', SWAP_SIM: '1' });
  assert.deepEqual(keyed.map((p) => p.id), ['changenow', 'trocador', 'near', 'sim']);
  assert.equal(keyed[1].markup, '1.65');
  assert.equal(keyed[2].appFeeBps, 30);
  for (const bad of [{ TROCADOR_MARKUP: '5' }, { TROCADOR_API_KEY: 'k', TROCADOR_MIN_KYC: 'D' }, { NEAR_INTENTS_APP_FEE_BPS: '30' }, { NEAR_INTENTS_APP_FEE_BPS: '900', NEAR_INTENTS_FEE_RECIPIENT: 'x.near' }, { SWAP_SOCKS: 'nope' }, { CHANGENOW_LINK_ID: 'a b' }, { TROCADOR_URL: 'http://abc.onion/' }]) {
    assert.throws(() => providersFromEnv(bad), Error, JSON.stringify(bad));
  }
  assert.equal(providersFromEnv({ NEAR_INTENTS_DISABLED: '1' })[2].available, false);
});

let ipN = 0;
async function call(method, path, { headers = {}, body = null, ip } = {}) {
  const chunks = body === null ? [] : [Buffer.from(JSON.stringify(body))];
  const out = { status: 0, json: null };
  const req = { method, headers: { host: '127.0.0.1:5199', ...(body !== null ? { 'content-type': 'application/json' } : {}), ...headers }, socket: { remoteAddress: ip ?? `10.77.0.${ipN++ % 250}` }, on() {}, [Symbol.asyncIterator]: async function* () { for (const c of chunks) yield c; } };
  await handleApi(req, { writeHead(s) { out.status = s; }, end(t) { out.json = t ? JSON.parse(t) : null; }, write() {} }, new URL(path, 'http://127.0.0.1:5199'));
  return out;
}
const SAME = { 'sec-fetch-site': 'same-origin' };

test('routes: same-origin only, validated, rate limited; quote -> create -> status end to end on the simulated desk', async () => {
  const { a } = setup();
  setSwapAggregator(a);
  try {
    for (const [m, p] of [['GET', '/api/swap/providers'], ['POST', '/api/swap/quote'], ['POST', '/api/swap/create'], ['GET', '/api/swap/status/AAAAAAAAAAAAAAAA']]) {
      assert.equal((await call(m, p, { body: m === 'POST' ? {} : null })).status, 403, `${m} ${p} refuses a cross-site call`);
    }
    assert.equal((await call('POST', '/api/swap/quote', { headers: { origin: 'https://evil.example' }, body: {} })).status, 403);
    const prov = await call('GET', '/api/swap/providers', { headers: SAME });
    assert.equal(prov.status, 200);
    assert.ok(prov.json.providers.some((p) => p.id === 'gone' && !p.available));
    const bad = await call('POST', '/api/swap/quote', { headers: SAME, body: { from: 'SOL', to: 'DOGE', amount: '1' } });
    assert.equal(bad.status, 400);
    const q = await call('POST', '/api/swap/quote', { headers: SAME, body: { from: 'SOL', to: 'XMR', amount: '1' } });
    assert.equal(q.status, 200);
    assert.equal(q.json.quotes[0].provider, 'tight');
    const badAddr = await call('POST', '/api/swap/create', { headers: SAME, body: { from: 'SOL', to: 'XMR', amount: '1', destination: 'nope', refund: SOL } });
    assert.equal(badAddr.status, 400);
    assert.equal(badAddr.json.code, 'bad_destination');
    const c = await call('POST', '/api/swap/create', { headers: SAME, body: { from: 'SOL', to: 'XMR', amount: '1', destination: XMR, refund: SOL } });
    assert.equal(c.status, 200);
    const s = await call('GET', `/api/swap/status/${c.json.id}`, { headers: SAME });
    assert.equal(s.status, 200);
    assert.equal(s.json.id, c.json.id);
    assert.ok(STATES.includes(s.json.status));
    assert.equal((await call('GET', '/api/swap/status/AAAAAAAAAAAAAAAA', { headers: SAME })).status, 404);
    assert.equal((await call('PUT', '/api/swap/quote', { headers: SAME, body: {} })).status, 405);
    // /api/swap/build (the Jupiter builder) is not swallowed by the swap routes.
    assert.equal((await call('POST', '/api/swap/build', { body: {} })).status, 403);
    // Six creates a minute per IP, then 429.
    const codes = [];
    for (let i = 0; i < 7; i++) codes.push((await call('POST', '/api/swap/create', { ip: '10.88.0.1', headers: SAME, body: { from: 'SOL', to: 'XMR', amount: '1', destination: 'x', refund: SOL } })).status);
    assert.deepEqual(codes, [400, 400, 400, 400, 400, 400, 429]);
  } finally {
    setSwapAggregator(null);
  }
});

test('NEAR Intents through the aggregator, replaying the recorded keyless quote: on-chain mode quotes SOL -> BTC', async () => {
  const f = JSON.parse(readFileSync(new URL('./fixtures/swap/near-quote-keyless.json', import.meta.url), 'utf8'));
  const near = new NearIntentsProvider({ request: async () => f.tape[0].response, now: () => f.now });
  const a = new SwapAggregator({ providers: [near], prices: async () => ({ SOL: 89.02, BTC: 75644 }), store: new SwapStore() });
  const r = await a.quote(parseRequest({ from: 'SOL', to: 'BTC', amount: '1', mode: 'onchain' }));
  assert.equal(r.quotes.length, 1);
  const q = r.quotes[0];
  assert.equal(q.kind, 'onchain');
  assert.equal(q.custody, false);
  assert.equal(q.fees.providerBps >= 20, true, 'provider share includes the 20 bps 1Click fee');
  assert.equal(q.fees.ourBps, 0);
  const xmr = await a.quote(parseRequest({ from: 'SOL', to: 'XMR', amount: '1', mode: 'onchain' }));
  assert.equal(xmr.quotes.length, 0);
  assert.equal(xmr.skipped[0].code, 'unsupported', 'NEAR Intents has no XMR');
});
