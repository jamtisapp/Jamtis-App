// Swap provider adapters (server/swap/*): address checks per chain, NEAR Intents
// replayed from recorded live dry quotes, ChangeNOW / Trocador against
// docs-shaped fixtures. No network: every request goes to a stub that refuses
// anything not on the tape.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isValidAddress, isMainnetXmrAddress, keccak256, PLACEHOLDER, assertAddress, bech32Decode } from '../server/swap/assets.mjs';
import { NearIntentsProvider, normalizeNearStatus } from '../server/swap/near-intents.mjs';
import { ChangeNowProvider, normalizeChangeNowStatus } from '../server/swap/changenow.mjs';
import { TrocadorProvider, normalizeTrocadorStatus } from '../server/swap/trocador.mjs';

const fx = (n) => JSON.parse(readFileSync(new URL(`./fixtures/swap/${n}.json`, import.meta.url), 'utf8'));
export const XMR = '44AFFq5kSiGBoZ4NMDwYtN18obc8AemS33DBLWs3H7otXft3XjrpDtQGv7SqSsaBYBb98uNbr2VBBEt7f2wfn3RVGQBEP3A';
export const SOL = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const ZEC = 't1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs';
const sub = (v, map) => JSON.parse(JSON.stringify(v).replace(/\$DEST|\$REFUND/g, (m) => map[m]));

/** Replays a recorded tape: each request must match the recording exactly. */
function tapeRequest(tape) {
  let i = 0;
  return async ({ method, url, body, headers }) => {
    const step = tape[i++];
    assert.ok(step, `unexpected request ${method} ${url}`);
    assert.equal(method, step.request.method);
    assert.equal(new URL(url).pathname, step.request.path);
    assert.deepEqual(body, step.request.body, 'request body matches the recording');
    for (const h of Object.keys(headers ?? {})) assert.ok(!/forwarded|client-ip|real-ip|cookie|user-agent/i.test(h), `no user data header ${h}`);
    return step.response;
  };
}

test('address checks: per chain format + checksum; mainnet Monero only', () => {
  assert.equal(keccak256('').toString('hex'), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  const ok = [
    ['XMR', XMR],
    ['BTC', 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'],
    ['BTC', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'],
    ['BTC', 'bc1p5d7rjq7g6rdk2yhzks9smlaqtedr4dekq08ge8ztwac72sfr9rusxg3297'],
    ['LTC', 'ltc1qg42tkwuuxefutzxezdkdel39gfstuap288mfea'],
    ['ETH', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'],
    ['ETH', '0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed'],
    ['SOL', SOL], ['USDC', SOL], ['ZEC', ZEC],
    ['NEAR', 'jamtis.near'], ['NEAR', 'a'.repeat(64)],
  ];
  for (const [a, s] of ok) assert.equal(isValidAddress(a, s), true, `${a} ${s}`);
  const bad = [
    ['XMR', XMR.slice(0, -1) + 'B'], // checksum
    ['XMR', '5' + XMR.slice(1)], // stagenet-style prefix
    ['XMR', XMR + 'x'],
    ['BTC', 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdx'],
    ['BTC', 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'],
    ['ETH', '0x5aaEb6053F3E94C9b9A09f33669435E7Ef1BeAed'], // EIP-55
    ['SOL', SOL.slice(0, -2)], ['SOL', XMR],
    ['ZEC', 't1Rv4exT7bqhZqi2j7xz8bUHDMxwosrjADU'],
    ['NEAR', 'Bad..Name'], ['NEAR', ' jamtis.near'],
    ['LTC', '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa'],
  ];
  for (const [a, s] of bad) assert.equal(isValidAddress(a, s), false, `${a} ${s}`);
  assert.equal(isMainnetXmrAddress(XMR), true);
  assert.throws(() => assertAddress('XMR', 'x', 'destination'), /destination address is not a valid Monero address.*integrated/);
  for (const k of ['BTC', 'LTC', 'ZEC', 'SOL', 'USDC', 'ETH', 'NEAR']) assert.equal(isValidAddress(k, PLACEHOLDER[k]), true, `placeholder ${k}`);
  assert.equal(PLACEHOLDER.XMR, null, 'no XMR placeholder: NEAR Intents never quotes XMR');
  assert.equal(bech32Decode('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq').variant, 'bech32');
});

test('NEAR Intents keyless: replays the recorded dry quote; placeholders, not user addresses; 1Click fee read from the echo', async () => {
  const f = fx('near-quote-keyless');
  const p = new NearIntentsProvider({ request: tapeRequest(f.tape), now: () => f.now });
  const q = await p.quote({ from: 'SOL', to: 'BTC', amount: '1' });
  const body = f.tape[0].request.body;
  assert.equal(body.dry, true);
  assert.equal(body.recipient, PLACEHOLDER.BTC);
  assert.equal(body.refundTo, PLACEHOLDER.SOL);
  assert.equal('confidentiality' in body, false, 'keyless quotes are public');
  assert.equal('appFees' in body, false);
  assert.equal(q.provider, 'near');
  assert.equal(q.fixed, false);
  assert.match(q.amountTo, /^0\.00\d+$/);
  assert.equal(q.fees.ourBps, 0);
  assert.equal(q.fees.providerFeeBps, 20, '1Click adds 20 bps when there is no key (measured)');
  assert.ok(q.minAmountTo && Number(q.minAmountTo) < Number(q.amountTo));
  assert.equal(normalizeNearStatus('KNOWN_DEPOSIT_TX'), 'confirming');
  assert.equal(normalizeNearStatus('INCOMPLETE_DEPOSIT'), 'held');
  assert.equal(normalizeNearStatus('nope'), null);
});

test('NEAR Intents appFees: our fee is split 50/50 with 1Click and both halves are reported', async () => {
  const f = fx('near-quote-appfee');
  const p = new NearIntentsProvider({ appFeeBps: 50, feeRecipient: 'jamtis.near', request: tapeRequest(f.tape), now: () => f.now });
  const q = await p.quote({ from: 'SOL', to: 'ZEC', amount: '2.5' });
  assert.deepEqual(f.tape[0].request.body.appFees, [{ recipient: 'jamtis.near', fee: 50 }]);
  assert.equal(q.fees.ourBps, 25);
  assert.equal(q.fees.providerFeeBps, 25);
  assert.equal(q.amountTo, '0.18122784');
  assert.equal(q.fees.networkTo, '0.00032');
  assert.equal(q.etaMinutes, 3);
});

test('NEAR Intents errors: a minimum is parsed for the card; other errors pass through', async () => {
  const low = fx('near-quote-too-low');
  await assert.rejects(new NearIntentsProvider({ request: tapeRequest(low.tape), now: () => low.now }).quote({ from: 'SOL', to: 'BTC', amount: '0.01' }), (e) => e.code === 'below_min' && /^0\.0\d+$/.test(e.min));
  const er = fx('near-quote-error');
  await assert.rejects(new NearIntentsProvider({ request: tapeRequest(er.tape), now: () => er.now }).quote({ from: 'SOL', to: 'BTC', amount: '0.000001' }), /No liquidity/);
});

test('NEAR Intents create + status: non-dry body carries the user addresses; echo is checked; SUCCESS -> finished', async () => {
  const f = fx('near-create-docs');
  const DEST = ZEC, REFUND = SOL;
  const calls = [];
  const request = async ({ method, url, body }) => {
    calls.push({ method, url, body });
    return method === 'POST' ? { status: 201, json: sub(f.quote, { $DEST: DEST, $REFUND: REFUND }) } : { status: 200, json: f.status };
  };
  const p = new NearIntentsProvider({ request, now: () => Date.parse('2026-11-08T21:46:00Z') });
  const c = await p.create({ from: 'SOL', to: 'ZEC', amount: '2.5', destination: DEST, refund: REFUND });
  assert.equal(calls[0].body.dry, false);
  assert.equal(calls[0].body.recipient, DEST);
  assert.equal(calls[0].body.refundTo, REFUND);
  assert.equal(c.depositAddress, f.quote.quote.depositAddress);
  assert.equal(c.ref, c.depositAddress);
  assert.equal(c.expiresAt, Date.parse('2026-11-08T23:40:00.000Z'));
  assert.match(c.statusUrl, /^https:\/\/explorer\.near-intents\.org\//);
  assert.equal(c.proof.signature, 'ed25519:fixture');
  const s = await p.status(c.ref, { to: 'ZEC' });
  assert.match(calls[1].url, /v0\/status\?depositAddress=/);
  assert.deepEqual(s, { status: 'finished', raw: 'SUCCESS', amountTo: '0.181', payoutTxid: 'zecpayout' });
  // A quote echoing someone else's payout address is refused.
  const evil = async () => ({ status: 201, json: sub(f.quote, { $DEST: 't1Attacker', $REFUND: REFUND }) });
  await assert.rejects(new NearIntentsProvider({ request: evil }).create({ from: 'SOL', to: 'ZEC', amount: '2.5', destination: DEST, refund: REFUND }), /different recipient/);
});

test('ChangeNOW v2: key in a header, range + estimate + create + by-id; verifying is a hold; echo checked', async () => {
  const f = fx('changenow-docs');
  const DEST = XMR, REFUND = SOL;
  const calls = [];
  const request = async ({ method, url, headers, body }) => {
    const u = new URL(url);
    calls.push({ method, path: u.pathname, params: Object.fromEntries(u.searchParams), headers, body });
    const key = { '/v2/exchange/range': 'range', '/v2/exchange/estimated-amount': u.searchParams.get('flow') === 'fixed-rate' ? 'estimatedFixed' : 'estimated', '/v2/exchange': 'create', '/v2/exchange/by-id': 'byId' }[u.pathname];
    return { status: 200, json: sub(f[key], { $DEST: DEST, $REFUND: REFUND }) };
  };
  assert.throws(() => new ChangeNowProvider({}), /CHANGENOW_API_KEY/);
  const p = new ChangeNowProvider({ apiKey: 'cn-secret', feeBps: 40, request });
  assert.deepEqual(await p.limits({ from: 'SOL', to: 'XMR' }), { min: '0.12', max: null });
  await p.limits({ from: 'SOL', to: 'XMR' });
  assert.equal(calls.length, 1, 'range is cached');
  const q = await p.quote({ from: 'SOL', to: 'XMR', amount: '1' });
  assert.equal(calls[1].headers['x-changenow-api-key'], 'cn-secret');
  assert.ok(!Object.values(calls[1].params).includes('cn-secret'), 'the key never rides in the URL');
  assert.deepEqual([calls[1].params.fromCurrency, calls[1].params.fromNetwork, calls[1].params.toCurrency, calls[1].params.flow], ['sol', 'sol', 'xmr', 'standard']);
  assert.equal(q.amountTo, '0.2531');
  assert.equal(q.etaMinutes, 60);
  assert.deepEqual(q.fees, { ourBps: 40, providerFeeBps: null, networkTo: '0.0001' });
  const fq = await p.quote({ from: 'SOL', to: 'XMR', amount: '1', fixed: true });
  assert.equal(fq.fixed, true);
  assert.equal(fq.rateId, 'RtFX9');
  const c = await p.create({ from: 'SOL', to: 'XMR', amount: '1', destination: DEST, refund: REFUND });
  assert.equal(calls.at(-1).method, 'POST');
  assert.equal(calls.at(-1).body.address, DEST);
  assert.equal(calls.at(-1).body.refundAddress, REFUND);
  assert.equal(c.statusUrl, 'https://changenow.io/exchange/txs/f1e2d3c4b5a697');
  const s = await p.status(c.ref);
  assert.equal(s.status, 'held');
  for (const [raw, want] of [['new', 'waiting'], ['waiting', 'waiting'], ['confirming', 'confirming'], ['exchanging', 'exchanging'], ['sending', 'sending'], ['finished', 'finished'], ['failed', 'failed'], ['refunded', 'refunded'], ['verifying', 'held'], ['expired', 'expired'], ['?', null]]) assert.equal(normalizeChangeNowStatus(raw), want);
  const evil = new ChangeNowProvider({ apiKey: 'k', request: async () => ({ status: 200, json: sub(f.create, { $DEST: XMR.slice(0, -1) + 'X', $REFUND: REFUND }) }) });
  await assert.rejects(evil.create({ from: 'SOL', to: 'XMR', amount: '1', destination: DEST, refund: REFUND }), /different payout/);
});

test('Trocador: only A-C exchanges may win (D hidden even if Trocador returns it); markup and KYC floor sent', async () => {
  const f = fx('trocador-docs');
  const DEST = XMR, REFUND = SOL;
  const calls = [];
  const request = async ({ url, headers }) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, params: Object.fromEntries(u.searchParams), headers });
    return { status: 200, json: sub(f[u.pathname.slice(1)], { $DEST: DEST, $REFUND: REFUND }) };
  };
  assert.throws(() => new TrocadorProvider({}), /TROCADOR_API_KEY/);
  assert.throws(() => new TrocadorProvider({ apiKey: 'k', minKyc: 'D' }), /D is never offered/);
  const p = new TrocadorProvider({ apiKey: 'T-secret', markup: '1', request });
  const q = await p.quote({ from: 'SOL', to: 'XMR', amount: '1' });
  assert.equal(q.desk, 'DeskB', 'the D-rated desk with the higher rate is skipped');
  assert.equal(q.kyc, 'B');
  assert.equal(q.amountTo, '0.2555');
  assert.equal(q.fees.ourBps, 100);
  assert.equal(calls[0].headers['API-Key'], 'T-secret');
  assert.equal(calls[0].params.min_kycrating, 'C');
  assert.equal(calls[0].params.markup, '1');
  const strict = new TrocadorProvider({ apiKey: 'k', minKyc: 'A', request });
  assert.equal((await strict.quote({ from: 'SOL', to: 'XMR', amount: '1' })).desk, 'DeskA');
  const c = await p.create({ from: 'SOL', to: 'XMR', amount: '1', rateId: q.rateId, desk: q.desk, fixed: false, destination: DEST, refund: REFUND });
  assert.equal(calls.at(-1).params.provider, 'DeskB');
  assert.equal(c.depositMemo, '');
  assert.equal(c.statusUrl, 'https://trocador.app/en/checkout/T77');
  assert.equal((await p.status('T77')).status, 'held', 'paid partially is a hold');
  assert.equal(normalizeTrocadorStatus('halted'), 'held');
  const onlyD = new TrocadorProvider({ apiKey: 'k', request: async () => ({ status: 200, json: { trade_id: 'R', quotes: { quotes: [{ provider: 'X', kycrating: 'D', amount_to: 9 }] } } }) });
  await assert.rejects(onlyD.quote({ from: 'SOL', to: 'XMR', amount: '1' }), /rated A-C/);
});
