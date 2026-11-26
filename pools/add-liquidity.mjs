// node add-liquidity.mjs [--pool xmr|zec|near|all] [--b-amount 1]
// Adds liquidity to the treasury position at the current pool ratio, sized by the token-B (privacy-coin) amount.
// New liquidity lands in the position's UNLOCKED bucket; an existing vesting schedule is untouched.
// Pools stay open: anyone may also open their own position (createPositionAndAddLiquidity).
import { fileURLToPath } from "node:url";
import { CollectFeeMode } from "@meteora-ag/cp-amm-sdk";
import { connect, loadKeypair, loadState, cpAmmFor, send, arg, targetPools, poolCtx, toUnits, fromUnits, PublicKey, TOKEN_PROGRAM_ID } from "./lib.mjs";

export async function addLiquidity({ conn, cp, state, payer, key, bAmountHuman, label }) {
  const c = await poolCtx(conn, cp, state, key);
  const { ps } = c;
  const inAmount = toUnits(bAmountHuman, c.decB);
  const q = cp.getDepositQuote({
    inAmount, isTokenA: false, minSqrtPrice: ps.sqrtMinPrice, maxSqrtPrice: ps.sqrtMaxPrice, sqrtPrice: ps.sqrtPrice,
    collectFeeMode: CollectFeeMode.Compounding, tokenAAmount: ps.tokenAAmount, tokenBAmount: ps.tokenBAmount, liquidity: ps.liquidity,
  });
  const maxA = q.outputAmount.muln(101).divn(100).addn(1);
  const maxB = inAmount.muln(101).divn(100).addn(1);
  const tx = await cp.addLiquidity({
    owner: payer.publicKey, pool: c.pool, position: new PublicKey(c.entry.position), positionNftAccount: new PublicKey(c.entry.positionNftAccount),
    liquidityDelta: q.liquidityDelta, maxAmountTokenA: maxA, maxAmountTokenB: maxB, tokenAAmountThreshold: maxA, tokenBAmountThreshold: maxB,
    tokenAMint: ps.tokenAMint, tokenBMint: ps.tokenBMint, tokenAVault: ps.tokenAVault, tokenBVault: ps.tokenBVault,
    tokenAProgram: TOKEN_PROGRAM_ID, tokenBProgram: TOKEN_PROGRAM_ID,
  });
  const sig = await send(conn, state, label ?? `add liquidity ${bAmountHuman} ${c.symB} + ~${fromUnits(q.outputAmount, c.decA)} TOKEN to ${c.entry.label}`, tx, payer);
  return { sig, liquidityDelta: q.liquidityDelta, tokenA: q.outputAmount, tokenB: inAmount };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const conn = connect();
  const payer = loadKeypair();
  const state = loadState();
  const cp = cpAmmFor(conn);
  const b = arg("b-amount", "1");
  for (const key of targetPools()) {
    const r = await addLiquidity({ conn, cp, state, payer, key, bAmountHuman: b });
    console.log(`  liquidityDelta ${r.liquidityDelta.toString()}`);
  }
}
