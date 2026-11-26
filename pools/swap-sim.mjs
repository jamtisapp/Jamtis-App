// node swap-sim.mjs [--rounds 2] [--size-bps 100] [--no-arb]
// 1) Round trips per pool: sell size-bps of the B reserve for TOKEN, then sell that TOKEN back. Price ends ~where
//    it started, so any growth in a*b/L^2 is fee compounding, not price movement.
// 2) Cross-pool arbitrage: a large buy of TOKEN in the wXMR pool moves its price; an arbitrageur then buys TOKEN
//    where it is cheap (ZEC, wNEAR pools) and sells it in the wXMR pool. Every leg pays the pool fee.
// Reference rates for the devnet stand-ins: 1 wXMR = 7 ZEC = 100 wNEAR.
import { SwapMode } from "@meteora-ag/cp-amm-sdk";
import { connect, loadKeypair, loadState, saveState, cpAmmFor, send, arg, flag, poolCtx, chainTime, growth, priceAinB, fromUnits, toUnits, BN, POOLS, TOKEN_PROGRAM_ID } from "./lib.mjs";

const XMR_PER = { xmr: 1, zec: 1 / 7, near: 1 / 100 }; // value of 1 unit of each quote coin in wXMR

const conn = connect();
const payer = loadKeypair();
const state = loadState();
const cp = cpAmmFor(conn);
const rounds = Number(arg("rounds", "2"));
const sizeBps = Number(arg("size-bps", "100"));

function quote(c, ps, time, inputIsB, amountIn) {
  return cp.getQuote2({
    inputTokenMint: inputIsB ? ps.tokenBMint : ps.tokenAMint, slippage: 1, currentPoint: new BN(time), poolState: ps,
    tokenADecimal: c.decA, tokenBDecimal: c.decB, hasReferral: false, swapMode: SwapMode.ExactIn, amountIn,
  });
}

/** Quote + send one ExactIn swap; book its fee split into the pool ledger. Returns output amount. */
async function swap(key, inputIsB, amountIn, label) {
  const c = await poolCtx(conn, cp, state, key);
  const { ps } = c;
  const { time } = await chainTime(conn);
  const q = quote(c, ps, time, inputIsB, amountIn);
  const tx = await cp.swap2({
    payer: payer.publicKey, pool: c.pool,
    inputTokenMint: inputIsB ? ps.tokenBMint : ps.tokenAMint, outputTokenMint: inputIsB ? ps.tokenAMint : ps.tokenBMint,
    tokenAMint: ps.tokenAMint, tokenBMint: ps.tokenBMint, tokenAVault: ps.tokenAVault, tokenBVault: ps.tokenBVault,
    tokenAProgram: TOKEN_PROGRAM_ID, tokenBProgram: TOKEN_PROGRAM_ID, referralTokenAccount: null,
    swapMode: SwapMode.ExactIn, amountIn, minimumAmountOut: q.minimumAmountOut ?? q.outputAmount.muln(99).divn(100),
  });
  const inSym = inputIsB ? c.symB : "TOKEN", outSym = inputIsB ? "TOKEN" : c.symB;
  const inDec = inputIsB ? c.decB : c.decA, outDec = inputIsB ? c.decA : c.decB;
  const sig = await send(conn, state, `${label}: ${fromUnits(amountIn, inDec)} ${inSym} -> ~${fromUnits(q.outputAmount, outDec)} ${outSym} (${POOLS[key].label})`, tx, payer);
  const L = (state.pools[key].ledger ??= { compoundingFee: "0", claimingFee: "0", protocolFee: "0", swaps: 0 });
  L.compoundingFee = new BN(L.compoundingFee).add(q.compoundingFee).toString();
  L.claimingFee = new BN(L.claimingFee).add(q.claimingFee).toString();
  L.protocolFee = new BN(L.protocolFee).add(q.protocolFee).toString();
  L.swaps += 1;
  saveState(state);
  console.log(`      fee split (token B): compounded ${fromUnits(q.compoundingFee, c.decB)} | claimable ${fromUnits(q.claimingFee, c.decB)} | protocol ${fromUnits(q.protocolFee, c.decB)}`);
  return { out: q.outputAmount, sig };
}

async function snapshot(tag) {
  const snap = {};
  for (const key of Object.keys(POOLS)) {
    const c = await poolCtx(conn, cp, state, key);
    snap[key] = {
      a: c.ps.tokenAAmount.toString(), b: c.ps.tokenBAmount.toString(), L: c.ps.liquidity.toString(),
      growth: growth(c.ps), priceB: priceAinB(c.ps, c.decA, c.decB), lpClaimB: c.ps.metrics.totalLpBFee.toString(),
      priceXmr: priceAinB(c.ps, c.decA, c.decB) * XMR_PER[key],
    };
    console.log(`  [${tag}] ${POOLS[key].label}: TOKEN = ${snap[key].priceXmr.toExponential(6)} wXMR-equiv | growth ${snap[key].growth.toFixed(9)} | L ${snap[key].L}`);
  }
  return snap;
}

const before = await snapshot("start");

// 1) round trips
for (const key of Object.keys(POOLS)) {
  for (let r = 1; r <= rounds; r++) {
    const c = await poolCtx(conn, cp, state, key);
    const amtB = c.ps.tokenBAmount.muln(sizeBps).divn(10000);
    const { out: gotA } = await swap(key, true, amtB, `round ${r} buy`);
    await swap(key, false, gotA, `round ${r} sell`);
  }
}

// 2) cross-pool arbitrage
if (!flag("no-arb")) {
  const cx = await poolCtx(conn, cp, state, "xmr");
  await swap("xmr", true, cx.ps.tokenBAmount.muln(5).divn(100), "shock: large TOKEN buy in wXMR pool");
  await snapshot("after shock");
  for (const side of ["zec", "near"]) {
    // Search the input size that maximises arb profit (measured in wXMR at the reference rate).
    const cs = await poolCtx(conn, cp, state, side);
    const cxx = await poolCtx(conn, cp, state, "xmr");
    const { time } = await chainTime(conn);
    let best = null;
    for (let pct = 0.05; pct <= 3.0; pct += 0.05) {
      const inB = cs.ps.tokenBAmount.muln(Math.round(pct * 100)).divn(10000);
      if (inB.isZero()) continue;
      const tok = quote(cs, cs.ps, time, true, inB).outputAmount;
      const xmrOut = quote(cxx, cxx.ps, time, false, tok).outputAmount;
      const profit = Number(xmrOut.toString()) / 10 ** cxx.decB - (Number(inB.toString()) / 10 ** cs.decB) * XMR_PER[side];
      if (!best || profit > best.profit) best = { inB, profit, pct };
    }
    if (!best || best.profit <= 0) { console.log(`  no profitable arb ${side} -> xmr`); continue; }
    console.log(`  arb ${side} -> xmr: spend ${fromUnits(best.inB, cs.decB)} ${cs.symB} (${best.pct.toFixed(2)}% of reserve), expected profit ${best.profit.toFixed(8)} wXMR`);
    const { out: tok } = await swap(side, true, best.inB, `arb leg 1 buy TOKEN cheap`);
    await swap("xmr", false, tok, `arb leg 2 sell TOKEN dear`);
  }
}

const after = await snapshot("end");
state.swapSim = { at: new Date().toISOString(), rounds, sizeBps, before, after };
saveState(state);
console.log("\nCompounding check (liquidity L only changes on add/remove, never on swaps):");
for (const key of Object.keys(POOLS)) {
  const b = before[key], a = after[key];
  const L = state.pools[key].ledger;
  console.log(`  ${POOLS[key].label}: L unchanged ${a.L === b.L} | growth ${b.growth.toFixed(9)} -> ${a.growth.toFixed(9)} | ledger compounded ${fromUnits(new BN(L.compoundingFee), state.mints[POOLS[key].quote].decimals)} ${POOLS[key].quote}`);
}
