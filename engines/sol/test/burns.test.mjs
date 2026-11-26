import test from 'node:test';
import assert from 'node:assert/strict';
import { burnsFromTx, categorise, pricePool, summarise, pickCandle, BUYBACK_WALLET, PRICE_POOLS } from '../server/burns.mjs';

test('pickCandle takes the 15-minute window containing the burn, else the nearest within an hour', () => {
  const rows = [[1800, 1, 1, 1, 0.3, 9], [900, 1, 1, 1, 0.2, 9], [0, 1, 1, 1, 0.1, 9]];
  assert.equal(pickCandle(rows, 1000)[4], 0.2);
  assert.equal(pickCandle(rows, 1799)[4], 0.2);
  assert.equal(pickCandle([[0, 1, 1, 1, 0.1, 9]], 3000)[4], 0.1);
  assert.equal(pickCandle([[0, 1, 1, 1, 0.1, 9]], 9000), null);
  assert.equal(pickCandle([[900, 1, 1, 1, 0, 9]], 1000), null, 'a zero close is not a price');
  assert.equal(pickCandle([], 1), null);
});

const MINT = '87sezD3dkRJfmVtJfFivMKTjd4afSDahTjq664Yapump';
const T22 = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const PUMPSWAP = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const MEMO = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';
const burnIx = (type, info) => ({ programId: T22, parsed: { type, info } });
const tx = ({ outer = [], inner = [], err = null } = {}) => ({ slot: 100, blockTime: 1_791_000_000, meta: { err, innerInstructions: inner.length ? [{ index: 0, instructions: inner }] : [] }, transaction: { message: { instructions: outer } } });

test('burnsFromTx finds burnChecked and burn on this mint, outer and inner', () => {
  const t = tx({
    outer: [burnIx('burnChecked', { mint: MINT, authority: 'A', account: 'X', tokenAmount: { amount: '5000000', decimals: 6 } })],
    inner: [burnIx('burn', { mint: MINT, authority: 'B', account: 'Y', amount: '7' })],
  });
  const b = burnsFromTx(t, 'sig');
  assert.equal(b.length, 2);
  assert.deepEqual(b.map((x) => x.amountRaw), ['5000000', '7']);
  assert.equal(b[0].time, new Date(1_791_000_000_000).toISOString());
  assert.equal(b[0].category, 'holder');
});

test('burnsFromTx ignores other mints, transfers, and failed transactions', () => {
  const other = burnIx('burn', { mint: 'So11111111111111111111111111111111111111112', authority: 'A', amount: '1' });
  const transfer = { programId: T22, parsed: { type: 'transferChecked', info: { mint: MINT, tokenAmount: { amount: '9' } } } };
  assert.equal(burnsFromTx(tx({ outer: [other, transfer] }), 's').length, 0);
  assert.equal(burnsFromTx(tx({ outer: [burnIx('burn', { mint: MINT, authority: 'A', amount: '1' })], err: { InstructionError: [0, 'x'] } }), 's').length, 0);
  assert.equal(burnsFromTx(null, 's').length, 0);
});

test('categorise: buyback wallet first, then graduation, then pulls, else holder', () => {
  const p = (...ids) => new Set(ids);
  assert.equal(categorise({ authority: BUYBACK_WALLET, programs: p(PUMP, PUMPSWAP), memo: true }), 'buyback');
  assert.equal(categorise({ authority: 'x', programs: p(PUMP, PUMPSWAP), memo: false }), 'graduation');
  assert.equal(categorise({ authority: 'x', programs: p(T22, MEMO), memo: true }), 'pull');
  assert.equal(categorise({ authority: 'x', programs: p(T22), memo: false }), 'holder');
  // pump.fun's post-graduation BoostBuyAndBurn: signed by the PumpSwap pool, no pump program in the tx.
  assert.equal(categorise({ authority: 'CbwvedazheCNb1foNak2HA1vW1wPDqFUFQurgHvV7Tgp', programs: p(PUMPSWAP, T22) }), 'graduation');
  assert.equal(categorise({ authority: 'x', programs: p(PUMPSWAP, T22), boost: true }), 'graduation');
});

test('a BoostBuyAndBurn log marks the burn as graduation end to end', () => {
  const t = tx({ outer: [{ programId: PUMPSWAP }, burnIx('burn', { mint: MINT, authority: 'Pool', amount: '1' })] });
  t.meta.logMessages = ['Program log: Instruction: BoostBuyAndBurn', 'Program log: Instruction: Burn'];
  assert.equal(burnsFromTx(t, 's')[0].category, 'graduation');
});

test('a memo burn is labelled as a pull end to end', () => {
  const t = tx({ outer: [burnIx('burnChecked', { mint: MINT, authority: 'H', tokenAmount: { amount: '1' } }), { programId: MEMO, parsed: 'monerochan-pull:...' }] });
  assert.equal(burnsFromTx(t, 's')[0].category, 'pull');
});

test('pricePool uses the curve before the SOL pool existed, the SOL pool after', () => {
  assert.equal(pricePool('2026-10-09T16:00:00Z')[0], PRICE_POOLS.at(-1)[0]);
  assert.equal(pricePool('2026-10-12T00:00:00Z')[0], PRICE_POOLS[0][0]);
});

test('summarise totals per category without float drift on raw amounts', () => {
  const s = summarise([
    { category: 'graduation', amountRaw: '46873222392343', usd: 2000 },
    { category: 'holder', amountRaw: '1000000', usd: 0.05 },
    { category: 'holder', amountRaw: '2500000', usd: null },
  ]);
  assert.equal(s.graduation.amount, 46873222.392343);
  assert.equal(s.holder.count, 2);
  assert.equal(s.holder.amount, 3.5);
  assert.equal(s.holder.usd, 0.05);
  assert.equal(s.buyback.count, 0);
});
