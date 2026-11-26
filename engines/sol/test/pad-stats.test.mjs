import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeCurve, burnedFrom, curvePda } from '../server/pad-stats.mjs';

const MINT = '87sezD3dkRJfmVtJfFivMKTjd4afSDahTjq664Yapump';

test('curve PDA for the pad mint is the pump.fun pair DexScreener lists', () => {
  assert.equal(curvePda(MINT).toBase58(), 'Ett9KCrm3tip78NZjxRz13KeZC5V9eHT3hrh1NBJ7SoE');
});

test('curve decode: progress from real token reserves, total supply at offset 40', () => {
  const b = new Uint8Array(49);
  const put = (at, v) => { let x = BigInt(v); for (let i = 0; i < 8; i++) { b[at + i] = Number(x & 255n); x >>= 8n; } };
  put(24, 793_100_000_000_000n / 4n); // 75% sold
  put(40, 1_000_000_000_000_000n);
  const c = decodeCurve(b);
  assert.equal(c.progress, 0.75);
  assert.equal(c.complete, false);
  assert.equal(c.totalSupply, 1_000_000_000_000_000n);
  b[48] = 1;
  assert.equal(decodeCurve(b).progress, 1);
});

test('burned = starting supply minus live supply, never negative', () => {
  assert.equal(burnedFrom(1_000_000_000_000_000n, 999_999_925_269_366n, 6), 74.730634);
  assert.equal(burnedFrom(1_000n, 2_000n, 0), 0);
});
