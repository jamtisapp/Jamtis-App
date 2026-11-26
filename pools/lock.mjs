// node lock.mjs [--pool xmr|zec|near|all] [--percent 90] [--cliff-seconds 900] [--periods 3] [--period-seconds 300]
// node lock.mjs --pool xmr --permanent [--percent 10] [--execute]
//
// Default: INNER VESTING lock on the treasury position (lock_inner_position; no extra vesting account).
//   cliff: at now+cliff-seconds, 1/(periods+1) of the locked liquidity unlocks; then the rest unlocks in `periods`
//   equal steps every period-seconds. Locked liquidity keeps earning fees; unlocked liquidity can be withdrawn.
// --permanent: permanent_lock_position (irreversible). Simulated only unless --execute is passed,
//   so the demo pools stay retrievable. Spec 5d says vesting, not permanent.
import { connect, loadKeypair, loadState, saveState, cpAmmFor, send, simulate, arg, flag, targetPools, poolCtx, chainTime, BN, PublicKey } from "./lib.mjs";

const conn = connect();
const payer = loadKeypair();
const state = loadState();
const cp = cpAmmFor(conn);

const percent = Number(arg("percent", flag("permanent") ? "10" : "90"));
const cliffSeconds = Number(arg("cliff-seconds", "900"));
const periods = Number(arg("periods", "3"));
const periodSeconds = Number(arg("period-seconds", "300"));

for (const key of targetPools()) {
  const c = await poolCtx(conn, cp, state, key);
  const position = new PublicKey(c.entry.position);
  const positionNftAccount = new PublicKey(c.entry.positionNftAccount);
  const pos = await cp.fetchPositionState(position);
  const lockAmount = pos.unlockedLiquidity.muln(percent).divn(100);
  if (lockAmount.isZero()) { console.log(`${key}: nothing unlocked to lock`); continue; }

  if (flag("permanent")) {
    const tx = await cp.permanentLockPosition({ owner: payer.publicKey, position, positionNftAccount, pool: c.pool, unlockedLiquidity: lockAmount });
    if (flag("execute")) {
      await send(conn, state, `PERMANENT lock ${percent}% of ${c.entry.label} position`, tx, payer);
    } else {
      const sim = await simulate(conn, `permanent_lock_position ${percent}% of ${c.entry.label} position (simulated, not sent)`, tx, payer);
      (state.simulations ??= []).push({ label: `permanent lock ${percent}% ${key}`, ok: !sim.err, unitsConsumed: sim.unitsConsumed, at: new Date().toISOString() });
      saveState(state);
    }
    continue;
  }

  if (!pos.innerVesting.cliffPoint.isZero()) { console.log(`[skip] ${key}: position already has an inner vesting schedule`); continue; }
  const { time } = await chainTime(conn);
  const liquidityPerPeriod = lockAmount.divn(periods + 1);
  const cliffUnlockLiquidity = lockAmount.sub(liquidityPerPeriod.muln(periods));
  const cliffPoint = new BN(time + cliffSeconds);
  const tx = await cp.lockPosition({
    owner: payer.publicKey, payer: payer.publicKey, position, positionNftAccount, pool: c.pool,
    cliffPoint, periodFrequency: new BN(periodSeconds), cliffUnlockLiquidity, liquidityPerPeriod, numberOfPeriod: periods,
    innerPosition: true,
  });
  await send(conn, state, `inner-vesting lock ${percent}% of ${c.entry.label} position (cliff +${cliffSeconds}s, ${periods}x${periodSeconds}s)`, tx, payer);
  state.pools[key].lock = {
    kind: "inner vesting", percent, lockedLiquidity: lockAmount.toString(),
    cliff: new Date((time + cliffSeconds) * 1000).toISOString(), cliffPoint: cliffPoint.toString(),
    cliffUnlockLiquidity: cliffUnlockLiquidity.toString(), liquidityPerPeriod: liquidityPerPeriod.toString(),
    periods, periodSeconds, fullyUnlocked: new Date((time + cliffSeconds + periods * periodSeconds) * 1000).toISOString(),
  };
  saveState(state);
}
