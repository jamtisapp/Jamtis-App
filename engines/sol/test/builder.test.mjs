import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PUMP_FEES, TOTAL_FEE_CAP_BPS, PROGRAM_VERSION, TAX_MODES, QUOTES, quoteAvailability, launchSplit, splitAmounts,
  tradeCost, feeCeiling, rewardsPlan, holderPayouts, validateDevBuy, devHoldingBps, creatorFeeConfigurable, quote, validateCreatorFee, taxMode,
} from '../shared/builder.js';
import { CREATOR_FEE_BPS, MAX_CREATOR_FEE_BPS } from '../shared/fees.js';

const sum = (o) => Object.values(o).reduce((a, b) => a + BigInt(b), 0n);

test('new launches obey Pump mainnet 1% cap without changing the deployed split denominator', () => {
  assert.equal(PROGRAM_VERSION, 1);
  assert.deepEqual(TAX_MODES.map((m) => m.creatorFeeBps), [100, 50]);
  assert.equal(CREATOR_FEE_BPS, 200, 'legacy deployed denominator stays 200');
  assert.equal(MAX_CREATOR_FEE_BPS, 100);
  assert.equal(PUMP_FEES.maxConfigurableCreatorFeeBps, MAX_CREATOR_FEE_BPS);
});

test('creator fees fail closed on stale drafts, malformed caps and live cap reductions', () => {
  for (const bps of [50, 100]) assert.equal(validateCreatorFee(bps, 100n), bps);
  for (const bps of [-1, 0, 100.5, 101, 200, 300, '100', NaN]) assert.throws(() => validateCreatorFee(bps));
  for (const cap of [undefined, NaN, -1, 'bad']) {
    assert.throws(() => validateCreatorFee(100, cap));
  }
  assert.throws(() => validateCreatorFee(100, 50), /at most 0.50%/);
  assert.throws(() => taxMode('tax3'), /Unknown tax mode/);
  assert.deepEqual(launchSplit(100), { deployer: 40, liquidity: 25, buyback: 25, platform: 10, referrer: 0 });
  assert.deepEqual(launchSplit(50), { deployer: 20, liquidity: 12.5, buyback: 12.5, platform: 5, referrer: 0 });
  assert.throws(() => launchSplit(100, { program: 2 }), /unavailable/);
  assert.throws(() => splitAmounts(1000n, { program: 2, feeBps: 100 }), /Unsupported/);
});

test('v1 split matches what the deployed program produced in the 2026-10-30 mainnet simulation', () => {
  // H51j…XbpeR: 0.022752762085 wXMR collected, split by the live program (SOLANA-SIDE-PLAN §7.4).
  assert.deepEqual(splitAmounts(22752762085n, { program: 1 }), { deployer: 9101104834n, liquidity: 5688190522n, buyback: 5688190521n, platform: 2275276208n, referrer: 0n });
  // Golden values captured from the deployed program's own split_amounts (monerochanpad-v2 fixture).
  assert.deepEqual(Object.values(splitAmounts(999_999n, { program: 1 })).slice(0, 4), [399_999n, 250_002n, 249_999n, 99_999n]);
  assert.deepEqual(Object.values(splitAmounts(12_345n, { program: 1 })).slice(0, 4), [4_938n, 3_087n, 3_086n, 1_234n]);
});

test('v1 splits a 3% coin 40/25/25/10 of the fee, because the record has no fee field', () => {
  // The same proportions whatever the coin's fee: this is what tax mode means on the live program.
  assert.deepEqual(splitAmounts(3_000_000n, { program: 1, feeBps: 300 }), splitAmounts(3_000_000n, { program: 1, feeBps: 200 }));
  assert.deepEqual(launchSplit(300, { program: 1 }), { deployer: 120, liquidity: 75, buyback: 75, platform: 30, referrer: 0 });
  assert.deepEqual(launchSplit(200, { program: 1 }), { deployer: 80, liquidity: 50, buyback: 50, platform: 20, referrer: 0 });
});

test('v2 keeps the pad at 120 bps and gives the creator the rest', () => {
  assert.deepEqual(launchSplit(300, { program: 2 }), { deployer: 180, liquidity: 50, buyback: 50, platform: 20, referrer: 0 });
  assert.deepEqual(launchSplit(300, { program: 2, referrer: true }), { deployer: 180, liquidity: 50, buyback: 50, platform: 14, referrer: 6 });
  assert.deepEqual(splitAmounts(1_000_000n, { program: 2, feeBps: 300 }), { deployer: 600000n, liquidity: 166668n, buyback: 166666n, platform: 66666n, referrer: 0n });
  assert.deepEqual(splitAmounts(1_000_000n, { program: 2, feeBps: 300, referrer: true }), { deployer: 600000n, liquidity: 166668n, buyback: 166666n, platform: 46666n, referrer: 20000n });
});

test('every split sums to the amount and only liquidity is rounded up', () => {
  for (const program of [1, 2]) for (const feeBps of [200, 250, 300]) for (const referrer of program === 2 ? [false, true] : [false]) {
    const s = launchSplit(feeBps, { program, referrer });
    assert.equal(s.deployer + s.liquidity + s.buyback + s.platform + s.referrer, feeBps);
    for (let t = 0n; t < 2_000n; t += 7n) {
      const a = splitAmounts(t, { program, feeBps, referrer });
      assert.equal(sum(a), t);
      const den = program === 1 ? 200n : BigInt(feeBps);
      const bps = program === 1 ? { deployer: 80n, buyback: 50n, platform: 20n } : { deployer: BigInt(feeBps - 120), buyback: 50n, platform: BigInt(s.platform) };
      for (const k of ['deployer', 'buyback', 'platform']) assert.ok(a[k] * den <= t * bps[k], `${k} rounded up at ${t}`);
    }
  }
  assert.throws(() => launchSplit(301), /Invalid recorded/);
  assert.throws(() => launchSplit(0), /Invalid recorded/);
  assert.throws(() => launchSplit(300, { program: 1, referrer: true }), /no referrer/);
});

test('quote gating: only quotes whose fees provably reach the split are launchable', () => {
  // Deployed program: wXMR only, in both modes.
  for (const mode of ['off', 'fee50']) {
    assert.deepEqual(quoteAvailability('wxmr', { mode }), { ok: true, reason: null });
    assert.equal(quoteAvailability('moonero', { mode }).reason, 'needsUpgrade');
    assert.equal(quoteAvailability('usdc', { mode }).reason, 'scheduleFee');
    assert.equal(quoteAvailability('sol', { mode }).reason, 'scheduleFee');
  }
  // After the v2 upgrade: $MOONERO opens (Token-2022 without a transfer fee); SOL/USDC still cannot carry the pad fee.
  assert.equal(quoteAvailability('moonero', { mode: 'off', program: 2 }).reason, 'payoutBlocked');
  assert.equal(quoteAvailability('usdc', { mode: 'off', program: 2 }).reason, 'scheduleFee');
  // wXMR through the splitter, plus ZEC and wNEAR on fee route C (creator wallet direct; see test/quotes.test.mjs).
  assert.deepEqual(QUOTES.filter((q) => quoteAvailability(q.id).ok).map((q) => q.id), ['wxmr', 'zec', 'wnear']);
  assert.throws(() => quoteAvailability('doge'), /Unknown quote/);
  assert.throws(() => quoteAvailability('wxmr', { mode: 'tax5' }), /Unknown tax mode/);
});

test('pump stores the coin\'s own fee only for quote-control and pump-coin quotes (measured)', () => {
  assert.equal(creatorFeeConfigurable(quote('wxmr')), true);
  assert.equal(creatorFeeConfigurable(quote('moonero')), true);
  assert.equal(creatorFeeConfigurable(quote('usdc')), false);
  assert.equal(creatorFeeConfigurable(quote('sol')), false);
  assert.equal(tradeCost('usdc', 300, 'curve').creatorBps, 30);
});

test('new launch ceiling and historical market ceiling remain separate', () => {
  const w = feeCeiling('wxmr', 'off');
  assert.equal(w.curve.totalBps, 195);
  assert.equal(w.amm.totalBps, 125);
  assert.equal(tradeCost('wxmr', PUMP_FEES.legacyCreatorFeeCeilingBps).totalBps, 395);
  assert.equal(w.withinCap, true);
  assert.equal(w.unmeasuredHops, true);
  const m = feeCeiling('moonero', 'off');
  assert.equal(m.withinCap, true);
  assert.equal(m.withHopsFloorBps, 195 + 225);
  assert.equal(m.withinCapWithHops, true);
  assert.equal(feeCeiling('wxmr', 'fee50').curve.totalBps, 145);
  assert.equal(TOTAL_FEE_CAP_BPS, 500);
});

test('rewards plan: one ceiling, holders share is creator-signed and not enforced on chain', () => {
  const p = rewardsPlan({ mode: 'off', target: 'holders-signed', holdersPct: 50 });
  assert.equal(p.feeBps, 100);
  assert.equal(p.enforcedOnChain, false);
  assert.equal(p.creatorBps + p.holdersBps, p.split.deployer);
  assert.equal(p.holdersBps, 20);
  assert.equal(rewardsPlan({ target: 'self' }).enforcedOnChain, true);
  assert.throws(() => rewardsPlan({ target: 'holders-signed', holdersPct: 33 }), /how much/);
  assert.throws(() => rewardsPlan({ target: 'pad-wallet' }), /share goes/);
});

test('holder payouts are pro-rata, never overpay, skip excluded owners and report the cut', () => {
  const holders = [{ owner: 'A', amount: 600n }, { owner: 'B', amount: 300n }, { owner: 'C', amount: 100n }, { owner: 'POOL', amount: 9_000n }, { owner: 'A', amount: 0n }];
  const r = holderPayouts({ holders, pool: 1_001n, exclude: ['POOL'] });
  assert.deepEqual(r.payouts.map((p) => [p.owner, p.amount]), [['A', 600n], ['B', 300n], ['C', 100n]]);
  assert.equal(r.paid + r.dust, 1_001n);
  assert.equal(r.dust, 1n);
  const capped = holderPayouts({ holders, pool: 1_000n, exclude: ['POOL'], maxRecipients: 2 });
  assert.equal(capped.cut, 1);
  assert.ok(capped.paid <= 1_000n);
  assert.equal(holderPayouts({ holders: [], pool: 5n }).dust, 5n);
  assert.equal(holderPayouts({ holders, pool: 1_000n, exclude: ['POOL'], minHolding: 200n }).payouts.length, 2);
  // Same owner in two token accounts is merged, not paid twice.
  assert.equal(holderPayouts({ holders: [{ owner: 'X', amount: 1n }, { owner: 'X', amount: 1n }, { owner: 'Y', amount: 2n }], pool: 4n }).payouts.find((p) => p.owner === 'X').amount, 2n);
});

test('launch terms are validated on both sides and say the holder share is not enforced', async () => {
  const { launchTerms, parseLaunchTerms } = await import('../shared/builder.js');
  const terms = launchTerms({ mode: 'fee50', pledge: 50, devBuy: 500_000_000_000n, quote: quote('wxmr') });
  assert.deepEqual(terms, { v: 1, tax: 'fee50', holdersPct: 50, holdersEnforcedOnChain: false, devBuy: '500000000000', quote: 'wxmr' });
  assert.deepEqual(parseLaunchTerms(JSON.parse(JSON.stringify(terms))), terms);
  assert.throws(() => parseLaunchTerms({ ...terms, tax: 'tax9' }), /tax mode/);
  assert.throws(() => parseLaunchTerms({ ...terms, holdersPct: 33 }), /holders/);
  assert.throws(() => parseLaunchTerms({ ...terms, devBuy: '-1' }), /Invalid/);
  assert.throws(() => parseLaunchTerms({ ...terms, quote: 'doge' }), /Unknown quote/);
  assert.throws(() => parseLaunchTerms(null), /Invalid/);
});

test('dev buy amounts parse exactly and holdings are shown in bps of supply', () => {
  assert.equal(validateDevBuy('', 12), 0n);
  assert.equal(validateDevBuy('0.5', 12), 500_000_000_000n);
  assert.equal(validateDevBuy('2', 6), 2_000_000n);
  assert.throws(() => validateDevBuy('-1', 6), /dev buy/);
  assert.throws(() => validateDevBuy('0.0000001', 6), /decimals/);
  assert.equal(devHoldingBps(50_000_000n * 10n ** 6n, 1_000_000_000n * 10n ** 6n), 500);
  assert.equal(devHoldingBps(1n, 0n), 0);
});
