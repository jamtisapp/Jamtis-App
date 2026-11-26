/* PumpSwap (pump-amm) creator fees for a graduated coin.

   After a coin graduates, its creator fee is charged by the PumpSwap pool, not the
   bonding curve, so the vault's `collect` (tag 7, pump `collect_creator_fee_v2`)
   no longer reaches it. Two pump-amm instructions do:

     sweep_creator_fee         Pool.creator_fees -> creator vault ATA. Permissionless.
     collect_coin_creator_fee  creator vault ATA -> the coin creator's token account.
                               Permissionless, and pump REJECTS any destination
                               not owned by the pool's coin_creator (Anchor 2015
                               ConstraintTokenOwner).

   That last property was proven by read-only simulation against the live
   $MONEROCHAN pool (tools/inspect-amm-fees.mjs, 2026-10-11): collect into the
   creator's ATA succeeds, collect into a stranger's ATA fails with 2015.

   So for a pad coin, whose pool coin_creator is the vault's coin PDA, the fees can
   only ever land in the coin PDA's own token account, which is exactly the account
   `distribute` (tag 6) splits. No new program instruction and no PDA signature is
   needed. A caller builds [create ATA (idempotent), sweep, collect, distribute].

   Hand-encoded rather than built through Anchor so a browser bundle that imports
   this does not pull in Anchor. test/amm-fees.test.mjs pins every byte against
   the official pump SDK, so a pump upgrade that changes an account shows up there. */
import { PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction,
  ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID,
} from "@solana/spl-token";

export const PUMP_AMM_PROGRAM_ID = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
export const PUMP_AMM_GLOBAL_CONFIG = PublicKey.findProgramAddressSync([Buffer.from("global_config")], PUMP_AMM_PROGRAM_ID)[0];
export const PUMP_AMM_EVENT_AUTHORITY = PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], PUMP_AMM_PROGRAM_ID)[0];

export const SWEEP_CREATOR_FEE = Buffer.from([32, 246, 191, 52, 8, 201, 73, 186]);
export const COLLECT_COIN_CREATOR_FEE = Buffer.from([160, 57, 89, 42, 181, 139, 43, 66]);

/* Pool layout (Borsh, 8-byte discriminator). Pre-upgrade pools are shorter, so
   every field past coin_creator is read only when the account is long enough. */
const POOL = { creator: 11, baseMint: 43, quoteMint: 75, lpMint: 107, poolBase: 139, poolQuote: 171, lpSupply: 203, coinCreator: 211, vqr: 245, creatorFeeBps: 261, creatorFees: 279 };

/** Decodes the fields of a pump-amm Pool this module needs. Null if too short. */
export function decodePool(data) {
  const d = Buffer.from(data);
  if (d.length < POOL.coinCreator + 32) return null;
  const key = (o) => new PublicKey(d.subarray(o, o + 32));
  return {
    creator: key(POOL.creator),
    baseMint: key(POOL.baseMint),
    quoteMint: key(POOL.quoteMint),
    poolQuoteTokenAccount: key(POOL.poolQuote),
    coinCreator: key(POOL.coinCreator),
    poolBaseTokenAccount: key(POOL.poolBase),
    // Signed i128 that pump-amm can drive negative; price only with poolSpotPrice (shared/curve-fees.js).
    virtualQuoteReserves: d.length >= POOL.vqr + 16 ? (d.readBigInt64LE(POOL.vqr + 8) << 64n) | d.readBigUInt64LE(POOL.vqr) : 0n,
    creatorFeeBps: d.length >= POOL.creatorFeeBps + 8 ? d.readBigUInt64LE(POOL.creatorFeeBps) : null,
    // Un-swept fees still inside the pool. Absent on pre-upgrade pools.
    creatorFees: d.length >= POOL.creatorFees + 8 ? d.readBigUInt64LE(POOL.creatorFees) : null,
  };
}

/** The PDA that holds a coin creator's AMM fees, and its quote ATA. */
export function creatorVault(coinCreator, quoteMint, quoteTokenProgram = TOKEN_PROGRAM_ID) {
  const authority = PublicKey.findProgramAddressSync([Buffer.from("creator_vault"), new PublicKey(coinCreator).toBuffer()], PUMP_AMM_PROGRAM_ID)[0];
  return { authority, ata: getAssociatedTokenAddressSync(new PublicKey(quoteMint), authority, true, quoteTokenProgram) };
}

export function sweepCreatorFeeIx({ payer, pool, quoteMint, poolQuoteTokenAccount, coinCreator, quoteTokenProgram = TOKEN_PROGRAM_ID }) {
  const vault = creatorVault(coinCreator, quoteMint, quoteTokenProgram);
  return new TransactionInstruction({
    programId: PUMP_AMM_PROGRAM_ID,
    data: SWEEP_CREATOR_FEE,
    keys: [
      { pubkey: new PublicKey(payer), isSigner: true, isWritable: true },
      { pubkey: PUMP_AMM_GLOBAL_CONFIG, isSigner: false, isWritable: false },
      { pubkey: new PublicKey(pool), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(quoteMint), isSigner: false, isWritable: false },
      { pubkey: quoteTokenProgram, isSigner: false, isWritable: false },
      { pubkey: new PublicKey(poolQuoteTokenAccount), isSigner: false, isWritable: true },
      { pubkey: vault.authority, isSigner: false, isWritable: false },
      { pubkey: vault.ata, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: ASSOCIATED_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: PUMP_AMM_EVENT_AUTHORITY, isSigner: false, isWritable: false },
      { pubkey: PUMP_AMM_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
  });
}

export function collectCoinCreatorFeeIx({ coinCreator, quoteMint, destination, quoteTokenProgram = TOKEN_PROGRAM_ID }) {
  const vault = creatorVault(coinCreator, quoteMint, quoteTokenProgram);
  return new TransactionInstruction({
    programId: PUMP_AMM_PROGRAM_ID,
    data: COLLECT_COIN_CREATOR_FEE,
    keys: [
      { pubkey: new PublicKey(quoteMint), isSigner: false, isWritable: false },
      { pubkey: quoteTokenProgram, isSigner: false, isWritable: false },
      { pubkey: new PublicKey(coinCreator), isSigner: false, isWritable: false },
      { pubkey: vault.authority, isSigner: false, isWritable: false },
      { pubkey: vault.ata, isSigner: false, isWritable: true },
      { pubkey: new PublicKey(destination), isSigner: false, isWritable: true },
      { pubkey: PUMP_AMM_EVENT_AUTHORITY, isSigner: false, isWritable: false },
      { pubkey: PUMP_AMM_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
  });
}

/**
 * Everything needed to move a graduated pad coin's AMM creator fees into the
 * vault's coin PDA, ready for `distribute`.
 *
 * Refuses unless the pool's coin_creator IS the expected coin PDA. Pump would
 * reject a wrong destination anyway, but a refusal here gives a readable reason
 * instead of a failed transaction, and it stops the site from offering a "claim"
 * for a coin whose fees do not belong to the splitter.
 */
export function ammCollectToVault({ payer, poolAddress, poolData, coinAuthority, quoteTokenProgram = TOKEN_PROGRAM_ID }) {
  const pool = decodePool(poolData);
  if (!pool) throw new Error("Not a PumpSwap pool, or the account is too short to read.");
  if (!pool.coinCreator.equals(new PublicKey(coinAuthority))) {
    throw new Error(`This pool's creator fees belong to ${pool.coinCreator.toBase58()}, not the splitter.`);
  }
  const destination = getAssociatedTokenAddressSync(pool.quoteMint, pool.coinCreator, true, quoteTokenProgram);
  return {
    pool,
    destination,
    instructions: [
      createAssociatedTokenAccountIdempotentInstruction(new PublicKey(payer), destination, pool.coinCreator, pool.quoteMint, quoteTokenProgram, ASSOCIATED_TOKEN_PROGRAM_ID),
      sweepCreatorFeeIx({ payer, pool: poolAddress, quoteMint: pool.quoteMint, poolQuoteTokenAccount: pool.poolQuoteTokenAccount, coinCreator: pool.coinCreator, quoteTokenProgram }),
      collectCoinCreatorFeeIx({ coinCreator: pool.coinCreator, quoteMint: pool.quoteMint, destination, quoteTokenProgram }),
    ],
  };
}
