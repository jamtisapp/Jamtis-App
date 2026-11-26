// node prove-locks.mjs [--pool xmr]            (run BEFORE the cliff)
// node prove-locks.mjs [--pool xmr] --after-cliff (run after the cliff: shows released liquidity is withdrawable)
//
// On-chain proofs for the vesting-locked treasury position. Failing attempts are sent with preflight
// skipped so the rejection lands on chain with a signature you can open in the explorer.
//  P1  withdrawing locked liquidity before the cliff is rejected
//  P2  adding liquidity to the locked position works (lands in the unlocked bucket, schedule untouched)
//  P3  that unlocked liquidity can be withdrawn while the locked part stays
//  P4  the schedule cannot be shortened: re-locking with an earlier cliff is rejected (inner vesting),
//      and the locked liquidity cannot be re-locked under a new, shorter external vesting account either
//  P5  (--after-cliff) liquidity released at the cliff is withdrawable
import { Keypair } from "@solana/web3.js";
import { connect, loadKeypair, loadState, saveState, cpAmmFor, send, sendExpectFail, arg, flag, poolCtx, chainTime, BN, PublicKey, TOKEN_PROGRAM_ID } from "./lib.mjs";
import { addLiquidity } from "./add-liquidity.mjs";

const conn = connect();
const payer = loadKeypair();
const state = loadState();
const cp = cpAmmFor(conn);
const key = arg("pool", "xmr");
const results = (state.pools[key].proofs ??= {});

const c = await poolCtx(conn, cp, state, key);
const position = new PublicKey(c.entry.position);
const positionNftAccount = new PublicKey(c.entry.positionNftAccount);
const posState = () => cp.fetchPositionState(position);
const fmt = (p) => `unlocked ${p.unlockedLiquidity} | vesting ${p.vestedLiquidity} | released ${p.innerVesting.totalReleasedLiquidity} | cliff ${p.innerVesting.cliffPoint}`;

async function removeTx(liquidityDelta) {
  const ps = await cp.fetchPoolState(c.pool);
  const { time } = await chainTime(conn);
  return cp.removeLiquidity({
    owner: payer.publicKey, pool: c.pool, position, positionNftAccount, liquidityDelta,
    tokenAAmountThreshold: new BN(0), tokenBAmountThreshold: new BN(0),
    tokenAMint: ps.tokenAMint, tokenBMint: ps.tokenBMint, tokenAVault: ps.tokenAVault, tokenBVault: ps.tokenBVault,
    tokenAProgram: TOKEN_PROGRAM_ID, tokenBProgram: TOKEN_PROGRAM_ID, vestings: [], currentPoint: new BN(time),
  });
}

if (!flag("after-cliff")) {
  let p = await posState();
  const { time } = await chainTime(conn);
  const secsToCliff = Number(p.innerVesting.cliffPoint.toString()) - time;
  if (p.vestedLiquidity.isZero() || secsToCliff <= 30) throw new Error(`Need a vesting position before its cliff (secsToCliff=${secsToCliff}). Run lock.mjs first.`);
  console.log(`before: ${fmt(p)}  (cliff in ${secsToCliff}s)`);
  let p3 = p;
  if (!flag("p4-only")) {
  // P1: withdraw all unlocked + half of the locked liquidity
  const tooMuch = p.unlockedLiquidity.add(p.vestedLiquidity.divn(2));
  const r1 = await sendExpectFail(conn, state, `P1 withdraw locked liquidity before cliff (${key})`, await removeTx(tooMuch), payer);
  results.P1_withdrawLockedBeforeCliff = { rejected: true, sig: r1.sig, error: r1.errLine };
  p = await posState();
  console.log(`after P1: ${fmt(p)}`);

  // P2: add liquidity to the locked position
  const before = p;
  const add = await addLiquidity({ conn, cp, state, payer, key, bAmountHuman: "0.5", label: `P2 add 0.5 ${c.symB} liquidity to vesting-locked position (${key})` });
  p = await posState();
  const unlockedGrew = p.unlockedLiquidity.sub(before.unlockedLiquidity);
  console.log(`after P2: ${fmt(p)}  (unlocked +${unlockedGrew}, vesting unchanged: ${p.vestedLiquidity.eq(before.vestedLiquidity)})`);
  results.P2_addToLockedPosition = { ok: true, sig: add.sig, unlockedDelta: unlockedGrew.toString(), vestingUnchanged: p.vestedLiquidity.eq(before.vestedLiquidity) };

  // P3: withdraw the newly added (unlocked) liquidity; locked part stays
  const sig3 = await send(conn, state, `P3 withdraw unlocked liquidity while vesting stays locked (${key})`, await removeTx(add.liquidityDelta), payer);
  p3 = await posState();
  console.log(`after P3: ${fmt(p3)}`);
  results.P3_withdrawUnlocked = { ok: true, sig: sig3, withdrawn: add.liquidityDelta.toString(), vestingUnchanged: p3.vestedLiquidity.eq(before.vestedLiquidity) };
  saveState(state);
  }

  // P4a: re-lock inner vesting with a cliff 10s from now (shorter than the existing schedule)
  const now = (await chainTime(conn)).time;
  const relock = await cp.lockPosition({
    owner: payer.publicKey, payer: payer.publicKey, position, positionNftAccount, pool: c.pool,
    cliffPoint: new BN(now + 10), periodFrequency: new BN(1), cliffUnlockLiquidity: p3.vestedLiquidity, liquidityPerPeriod: new BN(0), numberOfPeriod: 0,
    innerPosition: true,
  });
  const r4a = await sendExpectFail(conn, state, `P4a shorten schedule: re-lock inner vesting with cliff +10s (${key})`, relock, payer);

  // P4b: move the locked liquidity under a new external vesting account with a shorter schedule
  const vesting = Keypair.generate();
  const relock2 = await cp.lockPosition({
    owner: payer.publicKey, payer: payer.publicKey, position, positionNftAccount, pool: c.pool, vestingAccount: vesting.publicKey,
    cliffPoint: new BN(now + 10), periodFrequency: new BN(1), cliffUnlockLiquidity: p3.vestedLiquidity, liquidityPerPeriod: new BN(0), numberOfPeriod: 0,
  });
  const r4b = await sendExpectFail(conn, state, `P4b shorten schedule: re-lock the locked liquidity under a new vesting account, cliff +10s (${key})`, relock2, payer, [vesting]);
  const p4 = await posState();
  const unchanged = p4.innerVesting.cliffPoint.eq(p3.innerVesting.cliffPoint) && p4.vestedLiquidity.eq(p3.vestedLiquidity);
  console.log(`after P4: ${fmt(p4)}  (schedule unchanged: ${unchanged})`);
  results.P4_cannotShorten = { innerRelock: { rejected: true, sig: r4a.sig, error: r4a.errLine }, externalRelock: { rejected: true, sig: r4b.sig, error: r4b.errLine }, scheduleUnchanged: unchanged };
  saveState(state);
} else {
  // P5: after the cliff, the program releases vested liquidity on remove; withdraw what the cliff released.
  const p = await posState();
  const { time } = await chainTime(conn);
  const v = p.innerVesting;
  if (time < Number(v.cliffPoint.toString())) throw new Error(`Cliff not reached yet (${Number(v.cliffPoint.toString()) - time}s left)`);
  const elapsedPeriods = Math.min(v.numberOfPeriod, Math.floor((time - Number(v.cliffPoint.toString())) / Number(v.periodFrequency.toString())));
  const releasable = v.cliffUnlockLiquidity.add(v.liquidityPerPeriod.muln(elapsedPeriods)).sub(v.totalReleasedLiquidity);
  console.log(`before P5: ${fmt(p)}  releasable now ${releasable} (cliff + ${elapsedPeriods} periods)`);
  const amount = p.unlockedLiquidity.add(releasable);
  const sig = await send(conn, state, `P5 after cliff: withdraw cliff-released liquidity (${key})`, await removeTx(releasable), payer);
  const p5 = await posState();
  console.log(`after P5: ${fmt(p5)}`);
  results.P5_withdrawAfterCliff = { ok: true, sig, withdrawn: releasable.toString(), elapsedPeriods, unlockedBefore: p.unlockedLiquidity.toString(), maxAttempted: amount.toString() };
  saveState(state);
}
