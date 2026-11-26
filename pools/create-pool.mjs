// node create-pool.mjs [--pool xmr|zec|near|all] [--compounding-bps 5000] [--fee-bps 100]
// Creates a customizable DAMM v2 pool TOKEN/<quote> with collectFeeMode = Compounding (2).
// compounding-bps: share of the LP trading fee (0-10000) reinvested into reserves; the rest is claimable in token B.
// Fee mode and compounding share are fixed at creation (only Meteora's operator can update compounding_fee_bps).
import { Keypair, PublicKey } from "@solana/web3.js";
import { CollectFeeMode, ActivationType, BaseFeeMode, getBaseFeeParams, MIN_SQRT_PRICE, MAX_SQRT_PRICE, derivePositionNftAccount } from "@meteora-ag/cp-amm-sdk";
import { connect, loadKeypair, loadState, saveState, cpAmmFor, send, arg, targetPools, POOLS, toUnits, explorerAddr, TOKEN_PROGRAM_ID } from "./lib.mjs";

// Initial devnet depth. Ratios are stand-ins: 1 wXMR = 7 ZEC = 100 wNEAR.
const SEED = {
  xmr: { a: "1000000", b: "10" },
  zec: { a: "1000000", b: "70" },
  near: { a: "1000000", b: "1000" },
};

const compoundingBps = Number(arg("compounding-bps", "5000"));
const feeBps = Number(arg("fee-bps", "100"));
if (!(compoundingBps >= 0 && compoundingBps <= 10000)) throw new Error("--compounding-bps must be 0..10000");

const conn = connect();
const payer = loadKeypair();
const state = loadState();
const cp = cpAmmFor(conn);

for (const key of targetPools()) {
  if (state.pools[key]?.pool) { console.log(`[skip] ${key} pool exists ${state.pools[key].pool}`); continue; }
  const A = state.mints.TOKEN, B = state.mints[POOLS[key].quote];
  const tokenAMint = new PublicKey(A.mint);
  const tokenBMint = new PublicKey(B.mint);
  const tokenAAmount = toUnits(SEED[key].a, A.decimals);
  const tokenBAmount = toUnits(SEED[key].b, B.decimals);

  const prep = cp.preparePoolCreationParams({
    tokenAAmount, tokenBAmount, minSqrtPrice: MIN_SQRT_PRICE, maxSqrtPrice: MAX_SQRT_PRICE, collectFeeMode: CollectFeeMode.Compounding,
  });
  const baseFee = getBaseFeeParams({
    baseFeeMode: BaseFeeMode.FeeTimeSchedulerLinear,
    feeTimeSchedulerParam: { startingFeeBps: feeBps, endingFeeBps: feeBps, numberOfPeriod: 0, totalDuration: 0 },
  });
  const nft = Keypair.generate();
  const { tx, pool, position } = await cp.createCustomPool({
    payer: payer.publicKey, creator: payer.publicKey, positionNft: nft.publicKey,
    tokenAMint, tokenBMint, tokenAAmount, tokenBAmount,
    sqrtMinPrice: MIN_SQRT_PRICE, sqrtMaxPrice: MAX_SQRT_PRICE,
    liquidityDelta: prep.liquidityDelta, initSqrtPrice: prep.initSqrtPrice,
    poolFees: { baseFee, compoundingFeeBps: compoundingBps, padding: 0, dynamicFee: null },
    hasAlphaVault: false, activationType: ActivationType.Timestamp, collectFeeMode: CollectFeeMode.Compounding, activationPoint: null,
    tokenAProgram: TOKEN_PROGRAM_ID, tokenBProgram: TOKEN_PROGRAM_ID,
    isLockLiquidity: false, // vesting lock is applied separately by lock.mjs
  });
  console.log(`${POOLS[key].label}: base fee ${feeBps} bps, compounding ${compoundingBps} bps`);
  const sig = await send(conn, state, `create DAMM v2 compounding pool ${POOLS[key].label}`, tx, payer, [nft]);
  state.pools[key] = {
    label: POOLS[key].label, pool: pool.toBase58(), tokenA: A.mint, tokenB: B.mint,
    collectFeeMode: "Compounding (2)", compoundingFeeBps: compoundingBps, baseFeeBps: feeBps, activationType: "Timestamp",
    position: position.toBase58(), positionNft: nft.publicKey.toBase58(),
    positionNftAccount: derivePositionNftAccount(nft.publicKey).toBase58(),
    seed: SEED[key], createSig: sig,
  };
  saveState(state);
  console.log(`  pool ${explorerAddr(pool.toBase58())}`);
}
