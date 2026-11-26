import test from 'node:test';
import assert from 'node:assert/strict';
import { Keypair, PublicKey } from '@solana/web3.js';
import { isSolanaAddress, percentToBps, bpsToPercent, checkSplit, toFeeShares, defaultRows, MAX_RECIPIENTS } from '../shared/fee-split.js';
import { validateFeeShares } from '../shared/fee-sharing.js';

const key = () => Keypair.generate().publicKey.toBase58();
const codes = (r) => r.errors.map((e) => e.code);

test('isSolanaAddress matches PublicKey on real, short, long and non-base58 input', () => {
  for (let i = 0; i < 50; i++) assert.equal(isSolanaAddress(key()), true);
  assert.equal(isSolanaAddress('11111111111111111111111111111111'), true);
  assert.equal(isSolanaAddress(new PublicKey(new Uint8Array(32).fill(255)).toBase58()), true);
  for (const bad of ['', 'abc', '0'.repeat(44), 'O'.repeat(32), 'l'.repeat(40), '1'.repeat(33), 'z'.repeat(44), null, undefined]) assert.equal(isSolanaAddress(bad), false, String(bad));
  // 31-byte and 33-byte values in base58 are refused, as PublicKey does.
  const b58 = (bytes) => { let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b); let s = ''; while (n > 0n) { s = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'[Number(n % 58n)] + s; n /= 58n; } return s; };
  assert.equal(isSolanaAddress(b58(new Uint8Array(31).fill(200))), false);
  assert.equal(isSolanaAddress(b58(new Uint8Array(33).fill(200))), false);
});

test('percentToBps takes whole basis points from 0.01% to 100%', () => {
  assert.equal(percentToBps('100'), 10000);
  assert.equal(percentToBps('12.5'), 1250);
  assert.equal(percentToBps('0,01'), 1);
  assert.equal(percentToBps(' 33.33 '), 3333);
  for (const bad of ['0', '0.00', '100.01', '101', '1.234', '-5', 'abc', '', '1e2']) assert.equal(percentToBps(bad), null, bad);
  assert.equal(bpsToPercent(1250), '12.5');
  assert.equal(bpsToPercent(10000), '100');
});

test('checkSplit: default row is valid, totals must reach 100%', () => {
  assert.deepEqual(checkSplit(defaultRows()), { ok: true, totalBps: 10000, errors: [] });
  const a = key();
  const r = checkSplit([{ self: true, percent: '60' }, { address: a, percent: '30' }]);
  assert.equal(r.ok, false); assert.equal(r.totalBps, 9000); assert.deepEqual(codes(r), ['total']);
  assert.equal(checkSplit([{ self: true, percent: '60' }, { address: a, percent: '40' }]).ok, true);
  assert.deepEqual(codes(checkSplit([])), ['none']);
});

test('checkSplit flags bad addresses, refused programs, duplicates and too many rows', () => {
  const a = key();
  assert.deepEqual(codes(checkSplit([{ self: true, percent: '50' }, { address: 'not-an-address', percent: '50' }])), ['address']);
  assert.deepEqual(codes(checkSplit([{ self: true, percent: '50' }, { address: '11111111111111111111111111111111', percent: '50' }])), ['refused']);
  const dup = checkSplit([{ address: a, percent: '50' }, { address: a, percent: '50' }]);
  assert.deepEqual(dup.errors, [{ row: 1, field: 'address', code: 'duplicate' }]);
  const w = key();
  assert.deepEqual(codes(checkSplit([{ self: true, percent: '50' }, { address: w, percent: '50' }], { wallet: w })), ['duplicate']);
  assert.equal(checkSplit([{ self: true, percent: '50' }, { address: w, percent: '50' }]).ok, true);
  const many = Array.from({ length: MAX_RECIPIENTS + 1 }, () => ({ address: key(), percent: '1' }));
  assert.ok(codes(checkSplit(many)).includes('max'));
  assert.deepEqual(codes(checkSplit([{ self: true, percent: '0' }])), ['percent']);
});

test('toFeeShares output passes the engine validator unchanged', () => {
  const creator = key(), a = key(), b = key();
  const rows = [{ self: true, percent: '50' }, { address: a, percent: '33.33' }, { address: ' ' + b + ' ', percent: '16.67' }];
  const shares = toFeeShares(rows, { wallet: creator });
  assert.deepEqual(shares, [{ role: 'self', shareBps: 5000 }, { role: 'wallet', address: a, shareBps: 3333 }, { role: 'wallet', address: b, shareBps: 1667 }]);
  assert.deepEqual(validateFeeShares(shares, { creator, wallets: {} }).map((s) => s.address), [creator, a, b]);
  assert.throws(() => toFeeShares([{ self: true, percent: '90' }]), /not valid: total/);
});
