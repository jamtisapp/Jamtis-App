import { test } from 'node:test';
import assert from 'node:assert/strict';
import { address, baseUnits, int, oneOf, cursor, object, query } from '../../server/api-v1/validate.mjs';
import { createLimiter, clientIp } from '../../server/api-v1/limits.mjs';

const WXMR = 'WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp';
const bad = (fn) => assert.throws(fn, (e) => e.code === 'invalid_param');

test('address accepts canonical base58 keys only', () => {
  assert.equal(address(WXMR), WXMR);
  bad(() => address(WXMR + 'x'));
  bad(() => address('0OIl' + WXMR.slice(4)));
  bad(() => address(123));
  bad(() => address(''));
  bad(() => address('1111111111111111111111111111111111111111111')); // decodes to more than 32 bytes
});

test('baseUnits accepts positive u64 decimal strings only', () => {
  assert.equal(baseUnits('1'), '1');
  assert.equal(baseUnits('18446744073709551615'), '18446744073709551615');
  assert.equal(baseUnits(5), '5');
  bad(() => baseUnits('18446744073709551616'));
  bad(() => baseUnits('0'));
  bad(() => baseUnits('01'));
  bad(() => baseUnits('1.5'));
  bad(() => baseUnits('-1'));
  bad(() => baseUnits(1e21));
  bad(() => baseUnits(null));
});

test('int enforces range and integer form', () => {
  assert.equal(int('50', 'slippageBps', { min: 1, max: 300 }), 50);
  assert.equal(int(undefined, 'limit', { min: 1, max: 100, fallback: 20 }), 20);
  bad(() => int('301', 'slippageBps', { min: 1, max: 300 }));
  bad(() => int('1.5', 'x', { min: 0, max: 9 }));
  bad(() => int('1e3', 'x', { min: 0, max: 9999 }));
  bad(() => int(undefined, 'x', { min: 0, max: 9 }));
});

test('oneOf, cursor, object, query', () => {
  assert.equal(oneOf('buy', 'side', ['buy', 'sell']), 'buy');
  assert.equal(oneOf(undefined, 'sort', ['new', 'mcap'], 'new'), 'new');
  bad(() => oneOf('BUY', 'side', ['buy', 'sell']));
  assert.equal(cursor(undefined), null);
  assert.equal(cursor('abc_-9'), 'abc_-9');
  bad(() => cursor('a/b'));
  assert.deepEqual(object({ a: 1 }, ['a', 'b']), { a: 1 });
  bad(() => object({ c: 1 }, ['a']));
  bad(() => object([], ['a']));
  bad(() => object(null, ['a']));
  assert.deepEqual(query(new URLSearchParams('limit=5'), ['limit']), { limit: '5' });
  bad(() => query(new URLSearchParams('limit=5&limit=6'), ['limit']));
  bad(() => query(new URLSearchParams('x=1'), ['limit']));
  bad(() => query(new URLSearchParams('limit=' + 'a'.repeat(300)), ['limit']));
});

test('limiter: separate buckets per class and subject, keyed limits, window reset', () => {
  let t = 0;
  const l = createLimiter({ now: () => t, limits: { read: { windowSeconds: 60, anon: 1, keyed: 3 }, build: { windowSeconds: 60, anon: 1, keyed: 1 } } });
  l.check({ kind: 'read', ip: 'a' });
  assert.throws(() => l.check({ kind: 'read', ip: 'a' }), (e) => e.code === 'rate_limited' && e.retryAfter === 60);
  l.check({ kind: 'read', ip: 'b' });
  l.check({ kind: 'build', ip: 'a' });
  for (let i = 0; i < 3; i++) l.check({ kind: 'read', ip: 'a', keyId: 'k1' });
  assert.throws(() => l.check({ kind: 'read', ip: 'a', keyId: 'k1' }), (e) => e.code === 'rate_limited');
  t = 60_000;
  assert.equal(l.check({ kind: 'read', ip: 'a' })['x-ratelimit-remaining'], '0');
  assert.throws(() => l.check({ kind: 'nope', ip: 'a' }), /Unknown limit class/);
});

test('clientIp trusts X-Forwarded-For only when told to, and only its last hop', () => {
  const req = { headers: { 'x-forwarded-for': '6.6.6.6, 1.2.3.4' }, socket: { remoteAddress: '10.0.0.1' } };
  assert.equal(clientIp(req, false), '10.0.0.1');
  assert.equal(clientIp(req, true), '1.2.3.4');
  assert.equal(clientIp({ headers: {}, socket: { remoteAddress: '10.0.0.1' } }, true), '10.0.0.1');
});
