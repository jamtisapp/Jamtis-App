// node report.mjs [--pool xmr|zec|near|all] [--json]
// Reads each pool from chain: reserves, liquidity, price, fee config, fees compounded vs claimable,
// every position (liquidity buckets, vesting schedule, unclaimed fees) and who holds the position NFT.
import { PublicKey } from "@solana/web3.js";
import { getUnClaimLpFee, SwapMode, CollectFeeMode } from "@meteora-ag/cp-amm-sdk";
import {
  connect, loadState, saveState, cpAmmFor, targetPools, poolCtx, chainTime, growth, priceAinB, fromUnits, explorerAddr, flag, BN,
  derivePositionNftAccount,
} from "./lib.mjs";

const conn = connect();
const state = loadState();
const cp = cpAmmFor(conn);
const { time, slot } = await chainTime(conn);
const out = { at: new Date(time * 1000).toISOString(), pools: {} };

const iso = (t) => new Date(Number(t) * 1000).toISOString().replace(".000Z", "Z");

// The position NFT lives in a program-derived token account; its token-account owner controls the position.
async function nftHolder(nftMint) {
  const info = await conn.getParsedAccountInfo(derivePositionNftAccount(nftMint));
  const parsed = info.value?.data?.parsed?.info;
  if (!parsed || parsed.tokenAmount?.amount !== "1") return null;
  return parsed.owner;
}

for (const key of targetPools()) {
  if (!state.pools[key]?.pool) { console.log(`${key}: not created`); continue; }
  const c = await poolCtx(conn, cp, state, key);
  const { ps, decA, decB, symA, symB } = c;
  const bps = ps.poolFees.compoundingFeeBps;

  // Effective fee measured from a live 0.01% quote (not the config we asked for).
  const probe = ps.tokenBAmount.divn(10000);
  const q = cp.getQuote2({
    inputTokenMint: ps.tokenBMint, slippage: 1, currentPoint: new BN(time), poolState: ps,
    tokenADecimal: decA, tokenBDecimal: decB, hasReferral: false, swapMode: SwapMode.ExactIn, amountIn: probe,
  });
  const totalFee = q.claimingFee.add(q.compoundingFee).add(q.protocolFee).add(q.referralFee);
  const effFeeBps = (Number(totalFee.toString()) / Number(probe.toString())) * 10000;

  const ledger = state.pools[key].ledger ?? { compoundingFee: "0", claimingFee: "0", protocolFee: "0", swaps: 0 };
  // metrics.totalLpBFee = cumulative LP fee in token B = compounded + claimable (verified against the swap ledger).
  const lpTotalB = ps.metrics.totalLpBFee;
  const compoundedB = lpTotalB.muln(bps).divn(10000);
  const claimableB = lpTotalB.sub(compoundedB);

  const g = growth(ps);
  const pool = {
    label: state.pools[key].label, address: c.pool.toBase58(),
    collectFeeMode: ps.collectFeeMode === CollectFeeMode.Compounding ? "Compounding" : String(ps.collectFeeMode),
    compoundingFeeBps: bps, protocolFeePercent: ps.poolFees.protocolFeePercent,
    effectiveFeeBps: Number(effFeeBps.toFixed(2)),
    reserves: { [symA]: fromUnits(ps.tokenAAmount, decA), [symB]: fromUnits(ps.tokenBAmount, decB) },
    liquidity: ps.liquidity.toString(), permanentLockLiquidity: ps.permanentLockLiquidity.toString(),
    price: `${priceAinB(ps, decA, decB).toPrecision(8)} ${symB} per ${symA}`,
    growthFactor_abOverL2: g.toFixed(9),
    fees: {
      lpFeeTotal_B: fromUnits(lpTotalB, decB),
      compoundedIntoReserves_B: fromUnits(compoundedB, decB),
      claimable_B: fromUnits(claimableB, decB),
      ledger_compounded_B: fromUnits(new BN(ledger.compoundingFee), decB),
      ledger_claimable_B: fromUnits(new BN(ledger.claimingFee), decB),
      protocolTotal_B: fromUnits(ps.metrics.totalProtocolBFee, decB),
      swapsInLedger: ledger.swaps,
    },
    positions: [],
  };

  // Positions tracked in devnet-state.json (getPositionsByUser is a program-account scan the public devnet RPC rate-limits).
  const tracked = [state.pools[key].position, ...(state.pools[key].extraPositions ?? []).map((x) => x.position)];
  const mine = [];
  for (const addr of tracked) {
    const position = new PublicKey(addr);
    const positionState = await cp.fetchPositionState(position).catch(() => null);
    if (positionState) mine.push({ position, positionState });
  }
  for (const p of mine) {
    const s = p.positionState;
    const v = s.innerVesting;
    const fee = getUnClaimLpFee(ps, s, time);
    const total = s.unlockedLiquidity.add(s.vestedLiquidity).add(s.permanentLockedLiquidity);
    const share = Number(total.muln(1_000_000).div(ps.liquidity).toString()) / 1e6;
    pool.positions.push({
      position: p.position.toBase58(), nftMint: s.nftMint.toBase58(), nftHolder: await nftHolder(s.nftMint),
      liquidity: { unlocked: s.unlockedLiquidity.toString(), vesting: s.vestedLiquidity.toString(), permanent: s.permanentLockedLiquidity.toString() },
      shareOfPool: `${(share * 100).toFixed(4)}%`,
      redeemableNow: {
        [symA]: fromUnits(ps.tokenAAmount.mul(total).div(ps.liquidity), decA),
        [symB]: fromUnits(ps.tokenBAmount.mul(total).div(ps.liquidity), decB),
      },
      innerVesting: v.cliffPoint.isZero() && v.numberOfPeriod === 0 && v.cliffUnlockLiquidity.isZero() ? null : {
        cliff: iso(v.cliffPoint), cliffUnlockLiquidity: v.cliffUnlockLiquidity.toString(),
        periodSeconds: v.periodFrequency.toString(), liquidityPerPeriod: v.liquidityPerPeriod.toString(),
        numberOfPeriod: v.numberOfPeriod, fullyUnlocked: iso(v.cliffPoint.add(v.periodFrequency.muln(v.numberOfPeriod))),
        released: v.totalReleasedLiquidity.toString(),
        secondsToCliff: Math.max(0, Number(v.cliffPoint.toString()) - time),
      },
      unclaimedFees: { [symA]: fromUnits(fee.feeTokenA, decA), [symB]: fromUnits(fee.feeTokenB, decB) },
    });
  }
  out.pools[key] = pool;
  state.pools[key].lastReport = { at: out.at, growthFactor: pool.growthFactor_abOverL2, reserves: pool.reserves };

  if (!flag("json")) {
    console.log(`\n== ${pool.label}  ${explorerAddr(pool.address)}`);
    console.log(`   mode ${pool.collectFeeMode} | compounding ${bps} bps | protocol ${pool.protocolFeePercent}% of fee | effective fee ${pool.effectiveFeeBps} bps`);
    console.log(`   reserves ${pool.reserves[symA]} ${symA} / ${pool.reserves[symB]} ${symB} | price ${pool.price}`);
    console.log(`   liquidity ${pool.liquidity} | growth a*b/L^2 = ${pool.growthFactor_abOverL2}`);
    const f = pool.fees;
    console.log(`   LP fees ${f.lpFeeTotal_B} ${symB}: compounded into reserves ${f.compoundedIntoReserves_B} (swap ledger ${f.ledger_compounded_B}) | claimable ${f.claimable_B} (ledger ${f.ledger_claimable_B}) | protocol ${f.protocolTotal_B}`);
    for (const p of pool.positions) {
      console.log(`   position ${p.position}  NFT ${p.nftMint} held by ${p.nftHolder}`);
      console.log(`     liquidity unlocked ${p.liquidity.unlocked} | vesting ${p.liquidity.vesting} | permanent ${p.liquidity.permanent} | share ${p.shareOfPool}`);
      console.log(`     redeemable value ${p.redeemableNow[symA]} ${symA} + ${p.redeemableNow[symB]} ${symB} | unclaimed ${p.unclaimedFees[symB]} ${symB}`);
      if (p.innerVesting) {
        const v = p.innerVesting;
        console.log(`     vesting: cliff ${v.cliff} (in ${v.secondsToCliff}s) unlocks ${v.cliffUnlockLiquidity}, then ${v.numberOfPeriod} x ${v.liquidityPerPeriod} every ${v.periodSeconds}s, fully unlocked ${v.fullyUnlocked}, released ${v.released}`);
      }
    }
  }
}
saveState(state);
if (flag("json")) console.log(JSON.stringify(out, null, 2));
