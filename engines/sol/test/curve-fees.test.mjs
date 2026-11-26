import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Keypair, PublicKey } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { PUMP_SDK, canonicalPumpPoolPdaWithQuote, creatorVaultPda, bondingCurvePda } from 'pump-sdk-v4';
import {
  curveSweepCreatorFeeIx, curveSweepIfNeeded, curveFeeBuckets, poolCreatorBucket, poolVirtualQuoteReserves,
  poolSpotPrice, canonicalPool, bondingCurveAddress, pumpCreatorVault,
} from '../shared/curve-fees.js';
import { decodePool } from '../shared/amm-fees.js';
import { candleClose } from '../server/burns.mjs';

const WXMR = new PublicKey('WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp');
const key = () => Keypair.generate().publicKey;
const same = (a, b) => {
  assert.ok(a.programId.equals(b.programId), 'program');
  assert.deepEqual(Buffer.from(a.data), Buffer.from(b.data), 'data');
  assert.deepEqual(a.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]), b.keys.map((k) => [k.pubkey.toBase58(), k.isSigner, k.isWritable]));
};

test('the hand-encoded curve sweep is byte-identical to pump-sdk 4.0.0 sweepCreatorFeeInstruction (SPL and Token-2022)', async () => {
  for (const quoteTokenProgram of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const payer = key(), mint = key(), creator = key();
    same(curveSweepCreatorFeeIx({ payer, mint, creator, quoteMint: WXMR, quoteTokenProgram }),
      await PUMP_SDK.sweepCreatorFeeInstruction({ payer, mint, creator, quoteMint: WXMR, quoteTokenProgram }));
  }
});

test('PDAs match the SDK', () => {
  const mint = key(), c = key();
  assert.ok(bondingCurveAddress(mint).equals(bondingCurvePda(mint)));
  assert.ok(pumpCreatorVault(c).equals(creatorVaultPda(c)));
  assert.ok(canonicalPool(mint, WXMR).equals(canonicalPumpPoolPdaWithQuote(mint, WXMR)));
});

test('curve buckets: read at 125 / 133, zero on short legacy curves and missing data', () => {
  const d = Buffer.alloc(166); d.writeBigUInt64LE(123n, 125); d.writeBigUInt64LE(7n, 133);
  createHash('sha256').update('account:BondingCurve').digest().copy(d, 0, 0, 8);
  assert.deepEqual(curveFeeBuckets(d), { creatorFee: 123n, protocolFees: 7n });
  // The SDK's own decoder agrees on the field.
  assert.equal(PUMP_SDK.decodeBondingCurve({ data: d }).creatorFee.toString(), '123');
  assert.deepEqual(curveFeeBuckets(Buffer.alloc(123)), { creatorFee: 0n, protocolFees: 0n });
  assert.deepEqual(curveFeeBuckets(null), { creatorFee: 0n, protocolFees: 0n });
});

test('sweep only when the bucket is nonzero', () => {
  const args = { payer: key(), mint: key(), creator: key(), quoteMint: WXMR };
  assert.deepEqual(curveSweepIfNeeded({ ...args, curveData: Buffer.alloc(166) }), { unswept: 0n, instructions: [] });
  const d = Buffer.alloc(166); d.writeBigUInt64LE(5n, 125);
  const r = curveSweepIfNeeded({ ...args, curveData: d });
  assert.equal(r.unswept, 5n); assert.equal(r.instructions.length, 1);
});

function poolBytes({ vqr = 0n, creatorFees = 0n, len = 300 } = {}) {
  const d = Buffer.alloc(len);
  if (len >= 261) { d.writeBigUInt64LE(BigInt.asUintN(64, vqr), 245); d.writeBigInt64LE(BigInt.asIntN(64, vqr >> 64n), 253); }
  if (len >= 287) d.writeBigUInt64LE(creatorFees, 279);
  return d;
}

test('pool virtual quote reserves decode as signed i128, including negative values', () => {
  for (const v of [0n, 5n, -1n, -123_456_789n, -(2n ** 70n), 2n ** 100n]) {
    assert.equal(poolVirtualQuoteReserves(poolBytes({ vqr: v })), v, String(v));
    assert.equal(decodePool(poolBytes({ vqr: v })).virtualQuoteReserves, v, 'decodePool ' + v);
  }
  assert.equal(poolVirtualQuoteReserves(Buffer.alloc(250)), 0n, 'legacy pool');
  assert.equal(poolCreatorBucket(poolBytes({ creatorFees: 42n })), 42n);
  assert.equal(poolCreatorBucket(Buffer.alloc(260)), 0n);
});

test('pool price: negative or zero effective reserves give null, never a bogus price', () => {
  assert.equal(poolSpotPrice({ baseReserves: 1000n, quoteReserves: 100n, virtualQuoteReserves: -100n }), null);
  assert.equal(poolSpotPrice({ baseReserves: 1000n, quoteReserves: 100n, virtualQuoteReserves: -500n }), null);
  assert.equal(poolSpotPrice({ baseReserves: 0n, quoteReserves: 100n }), null);
  assert.equal(poolSpotPrice({ baseReserves: 10n, quoteReserves: -1n }), null);
  assert.equal(poolSpotPrice({ baseReserves: 'x', quoteReserves: 1n }), null);
  const ok = poolSpotPrice({ baseReserves: 1000n, quoteReserves: 300n, virtualQuoteReserves: -100n });
  assert.equal(ok.effectiveQuote, 200n); assert.equal(ok.price, 0.2);
  assert.equal(poolSpotPrice({ baseReserves: 1000n, quoteReserves: 100n, virtualQuoteReserves: 100n }).price, 0.2);
});

test('burn pricing refuses zero, negative and non-finite candle closes', () => {
  assert.equal(candleClose([0, 1, 1, 1, '0.0012', 5]), 0.0012);
  for (const c of [[0, 1, 1, 1, '-0.1', 5], [0, 1, 1, 1, 0, 5], [0, 1, 1, 1, 'NaN', 5], [0, 1, 1, 1, Infinity, 5], [0, 1], null]) assert.equal(candleClose(c), null, JSON.stringify(c));
});
