/* Creator fees that sit on a pump.fun bonding curve or PumpSwap pool until "swept".

   Since pump's v3 trades (buy_v3 / sell_v3) and pump-amm's v2 pool trades, the
   creator fee is not paid into the creator vault during the trade. It stays in a
   bucket on the curve (BondingCurve.creator_fee) or the pool (Pool.creator_fees)
   until someone calls the permissionless `sweep_creator_fee`. Collects and
   creator-vault balances do not see that bucket, and distribute / fee-sharing
   setup fail while it is nonzero (pump 6095, pump-amm 6081, pump-fees 6033).
   Any terminal can send v3 trades, so every fee read and collect here adds the
   bucket and puts the sweep first.

   Layouts from the IDL in pump-sdk 4.0.0 (node_modules/pump-sdk-v4):
     BondingCurve (8-byte discriminator): ... quote_mint 83..115, creator_fee_bps u64 @115,
       can_edit_creator_fee bool @123, is_holder_reward bool @124, creator_fee u64 @125,
       protocol_fees u64 @133 (141 bytes; 166 with depth / post-complete fields).
       Shorter (older) curves have no bucket: read as 0.
     Pool: ... lp_supply u64 @203, coin_creator @211, is_mayhem @243, is_cashback @244,
       virtual_quote_reserves i128 @245 (signed: CAN BE NEGATIVE since 2026-09-30),
       creator_fee_bps u64 @261, ..., protocol_fees u64 @271, creator_fees u64 @279.

   Hand-encoded so the browser bundle and the keeper need no Anchor. test/curve-fees.test.mjs
   pins the sweep bytes against the SDK's own builder. */
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";

export const PUMP_PROGRAM_ID = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
export const PUMP_AMM_PROGRAM_ID = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
const PUMP_GLOBAL = PublicKey.findProgramAddressSync([Buffer.from("global")], PUMP_PROGRAM_ID)[0];
const PUMP_EVENT_AUTHORITY = PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], PUMP_PROGRAM_ID)[0];
/** pump `sweep_creator_fee` (same 8 bytes as pump-amm's instruction of the same name). */
export const SWEEP_CURVE_CREATOR_FEE = Buffer.from([32, 246, 191, 52, 8, 201, 73, 186]);

const CURVE_CREATOR_FEE = 125, CURVE_PROTOCOL_FEES = 133;
const POOL_VQR = 245, POOL_CREATOR_FEES = 279;

export const bondingCurveAddress = (mint) => PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), new PublicKey(mint).toBuffer()], PUMP_PROGRAM_ID)[0];
export const pumpCreatorVault = (creator) => PublicKey.findProgramAddressSync([Buffer.from("creator-vault"), new PublicKey(creator).toBuffer()], PUMP_PROGRAM_ID)[0];

/** Canonical PumpSwap pool: index 0 under pump's pool-authority PDA for the mint. */
export function canonicalPool(mint, quoteMint) {
  const authority = PublicKey.findProgramAddressSync([Buffer.from("pool-authority"), new PublicKey(mint).toBuffer()], PUMP_PROGRAM_ID)[0];
  return PublicKey.findProgramAddressSync([Buffer.from("pool"), Buffer.alloc(2), authority.toBuffer(), new PublicKey(mint).toBuffer(), new PublicKey(quoteMint).toBuffer()], PUMP_AMM_PROGRAM_ID)[0];
}

/** Un-swept buckets on a bonding curve. 0n on curves written before the fields existed. */
export function curveFeeBuckets(data) {
  const d = data ? Buffer.from(data) : Buffer.alloc(0);
  return {
    creatorFee: d.length >= CURVE_CREATOR_FEE + 8 ? d.readBigUInt64LE(CURVE_CREATOR_FEE) : 0n,
    protocolFees: d.length >= CURVE_PROTOCOL_FEES + 8 ? d.readBigUInt64LE(CURVE_PROTOCOL_FEES) : 0n,
  };
}

/** Pool.creator_fees, the pool's un-swept creator bucket. 0n when absent (pre-upgrade pool). */
export function poolCreatorBucket(data) {
  const d = data ? Buffer.from(data) : Buffer.alloc(0);
  return d.length >= POOL_CREATOR_FEES + 8 ? d.readBigUInt64LE(POOL_CREATOR_FEES) : 0n;
}

/** Pool.virtual_quote_reserves as a signed i128. 0n on legacy pools. May be negative. */
export function poolVirtualQuoteReserves(data) {
  const d = data ? Buffer.from(data) : Buffer.alloc(0);
  if (d.length < POOL_VQR + 16) return 0n;
  return (d.readBigInt64LE(POOL_VQR + 8) << 64n) | d.readBigUInt64LE(POOL_VQR);
}

/**
 * PumpSwap spot price in quote base units per base base unit, or null when it
 * cannot be priced honestly. Pump prices against pool_quote + virtual_quote_reserves,
 * and VQR can be negative: an effective quote reserve <= 0 (or an empty base side,
 * or non-integer input) gives null, never a zero, negative or infinite price.
 * Returns { effectiveQuote, price } with price as a JS number for display only.
 */
export function poolSpotPrice({ baseReserves, quoteReserves, virtualQuoteReserves = 0n }) {
  let base, quote, vqr;
  try { base = BigInt(baseReserves); quote = BigInt(quoteReserves); vqr = BigInt(virtualQuoteReserves); } catch { return null; }
  if (base <= 0n || quote < 0n) return null;
  const effectiveQuote = quote + vqr;
  if (effectiveQuote <= 0n) return null;
  const price = Number(effectiveQuote) / Number(base);
  return Number.isFinite(price) && price > 0 ? { effectiveQuote, price } : null;
}

/**
 * pump `sweep_creator_fee`: curve bucket -> creatorVault(creator) quote ATA (created
 * idempotently by pump). Permissionless; `payer` signs and pays. `creator` must be the
 * curve's current creator. Account order and flags match pump-sdk 4.0.0.
 */
export function curveSweepCreatorFeeIx({ payer, mint, creator, quoteMint, quoteTokenProgram = TOKEN_PROGRAM_ID }) {
  mint = new PublicKey(mint); quoteMint = new PublicKey(quoteMint); quoteTokenProgram = new PublicKey(quoteTokenProgram);
  const curve = bondingCurveAddress(mint);
  const recipient = pumpCreatorVault(creator);
  const k = (pubkey, isWritable, isSigner = false) => ({ pubkey: new PublicKey(pubkey), isSigner, isWritable });
  return new TransactionInstruction({
    programId: PUMP_PROGRAM_ID,
    data: Buffer.from(SWEEP_CURVE_CREATOR_FEE),
    keys: [
      k(payer, true, true), k(PUMP_GLOBAL, false), k(mint, false), k(quoteMint, false), k(quoteTokenProgram, false),
      k(ASSOCIATED_TOKEN_PROGRAM_ID, false), k(SystemProgram.programId, false),
      k(curve, true), k(getAssociatedTokenAddressSync(quoteMint, curve, true, quoteTokenProgram), true),
      k(recipient, true), k(getAssociatedTokenAddressSync(quoteMint, recipient, true, quoteTokenProgram), true),
      k(PUMP_EVENT_AUTHORITY, false), k(PUMP_PROGRAM_ID, false),
    ],
  });
}

/** The sweep, only when the curve bucket is nonzero (pump's own SDK does the same). */
export function curveSweepIfNeeded({ curveData, payer, mint, creator, quoteMint, quoteTokenProgram = TOKEN_PROGRAM_ID }) {
  const { creatorFee } = curveFeeBuckets(curveData);
  return { unswept: creatorFee, instructions: creatorFee > 0n ? [curveSweepCreatorFeeIx({ payer, mint, creator, quoteMint, quoteTokenProgram })] : [] };
}
