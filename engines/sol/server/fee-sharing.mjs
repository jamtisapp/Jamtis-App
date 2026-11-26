/* Server builder for pump.fun's built-in creator fee sharing (shared/fee-sharing.js
   explains the model). Unsigned transactions only: the creator's wallet signs.

   One transaction, in this order (each step's requirement from pump-sdk 4.0.0's
   doc comments, read in node_modules/pump-sdk-v4):
     [compute budget]
     [create the current shareholders' quote ATAs, idempotent]  update_fee_shares_v2 first pays
                                                                 pending fees to them
     [sweep_creator_fee on the curve]   only when the curve bucket is nonzero (6095)
     [pump-amm sweep_creator_fee]       only on a graduated coin with a pool bucket (6081 / 6033)
     [create_fee_sharing_config]        only when no config exists yet
     update_fee_shares_v2               the split; pump locks it after this
   The builder refuses anything pump would refuse, plus a config that is already
   locked, a creator other than the signing wallet, and a split that fails
   validateFeeShares. The online version also simulates and refuses on any error. */
import { PublicKey, ComputeBudgetProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { PUMP_SDK, PUMP_PROGRAM_ID, PUMP_AMM_PROGRAM_ID, PUMP_FEE_PROGRAM_ID, feeSharingConfigPda, bondingCurvePda, canonicalPumpPoolPdaWithQuote } from 'pump-sdk-v4';
import { validateFeeShares, sharingEditable, sharesSummary, FeeShareError } from '../shared/fee-sharing.js';
import { curveFeeBuckets, poolCreatorBucket } from '../shared/curve-fees.js';
import { decodePool } from '../shared/amm-fees.js';
import { WXMR_MINT } from '../shared/chain.js';

const UNITS = 400_000, MICRO_LAMPORTS = 20_000;
export const FEE_SHARING_PROGRAMS = new Set([PUMP_PROGRAM_ID, PUMP_AMM_PROGRAM_ID, PUMP_FEE_PROGRAM_ID, ComputeBudgetProgram.programId,
  new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')].map((k) => k.toBase58()));

/** Curve fields the builder needs, from the raw account (layout in shared/curve-fees.js). */
export function readCurve(data) {
  const d = Buffer.from(data);
  if (d.length < 115) throw new FeeShareError('Not a pump bonding curve.');
  return { complete: d[48] === 1, creator: new PublicKey(d.subarray(49, 81)), quoteMint: new PublicKey(d.subarray(83, 115)), unswept: curveFeeBuckets(d).creatorFee };
}

/**
 * Offline: the instructions for a given chain state. No network.
 * @param {object} p
 * @param {string|PublicKey} p.wallet  the creator, signer and fee payer
 * @param {string|PublicKey} p.mint
 * @param {{complete:boolean,creator:PublicKey,quoteMint:PublicKey,unswept:bigint}} p.curve
 * @param {PublicKey} p.quoteTokenProgram
 * @param {object|null} p.sharingConfig  decoded pump SharingConfig, or null if none yet
 * @param {Buffer|null} [p.poolData]     canonical pool account data (graduated coins)
 * @param {Array} p.shares               creator input, see validateFeeShares
 * @param {object} [p.wallets]           pad wallets (tests)
 */
export async function feeSharingInstructions({ wallet, mint, curve, quoteTokenProgram, sharingConfig, poolData = null, shares, wallets }) {
  wallet = new PublicKey(wallet); mint = new PublicKey(mint);
  const configPda = feeSharingConfigPda(mint);
  const quoteMint = curve.quoteMint;
  if (!sharingEditable(sharingConfig)) throw new FeeShareError('This coin\'s fee split is already set and locked by pump.fun. It cannot be changed.');
  if (sharingConfig) {
    if (!sharingConfig.admin.equals(wallet)) throw new FeeShareError('Only the fee-sharing admin can set the split, and that is not this wallet.');
  } else if (!curve.creator.equals(wallet)) {
    throw new FeeShareError('Only the coin\'s creator can set up fee sharing. This coin\'s pump.fun creator is ' + curve.creator.toBase58() + '.');
  }
  const forbidden = [configPda.toBase58(), bondingCurvePda(mint).toBase58()];
  const valid = validateFeeShares(shares, { creator: wallet.toBase58(), mint: mint.toBase58(), forbidden, wallets });
  const newShareholders = valid.map((s) => ({ address: new PublicKey(s.address), shareBps: s.shareBps }));
  // A fresh config starts with the creator as its one shareholder (inferred from pump's
  // flow: create, then update once). An existing, still-editable one names its own.
  const currentShareholders = sharingConfig ? sharingConfig.shareholders.map((s) => s.address) : [wallet];
  const pool = curve.complete ? canonicalPumpPoolPdaWithQuote(mint, quoteMint) : null;

  const budget = [ComputeBudgetProgram.setComputeUnitLimit({ units: UNITS }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: MICRO_LAMPORTS })];
  // Ordered groups; buildFeeSharing packs them into as few transactions as fit.
  const groups = [{ step: 'create shareholder token accounts', ixs: currentShareholders.map((owner) => createAssociatedTokenAccountIdempotentInstruction(wallet, getAssociatedTokenAddressSync(quoteMint, owner, true, quoteTokenProgram), owner, quoteMint, quoteTokenProgram)) }];
  if (curve.unswept > 0n) groups.push({ step: 'sweep curve creator fees', ixs: [await PUMP_SDK.sweepCreatorFeeInstruction({ payer: wallet, mint, creator: curve.creator, quoteMint, quoteTokenProgram })] });
  const poolInfo = poolData ? decodePool(poolData) : null;
  if (pool && poolInfo && poolCreatorBucket(poolData) > 0n) {
    groups.push({ step: 'sweep pool creator fees', ixs: [await PUMP_SDK.sweepPoolCreatorFeeInstruction({ payer: wallet, mint, coinCreator: poolInfo.coinCreator, quoteMint, quoteTokenProgram })] });
  }
  if (!sharingConfig) groups.push({ step: 'create fee sharing config', ixs: [await PUMP_SDK.createFeeSharingConfig({ creator: wallet, mint, pool })] });
  groups.push({ step: 'set shares (locks the split)', final: true, ixs: [await PUMP_SDK.updateFeeSharesV2({ authority: wallet, mint, currentShareholders, newShareholders, quoteMint, quoteTokenProgram, bondingCurveComplete: curve.complete })] });
  const ixs = [...budget, ...groups.flatMap((g) => g.ixs)];
  for (const ix of ixs) if (!FEE_SHARING_PROGRAMS.has(ix.programId.toBase58())) throw new FeeShareError('Unexpected program in the fee-sharing transaction.');
  return { instructions: ixs, budget, groups, shares: valid, steps: groups.slice(1).map((g) => g.step), sharingConfig: configPda.toBase58(), summary: sharesSummary(valid, { creator: wallet.toBase58() }) };
}

const txSize = (payer, blockhash, instructions) => {
  try { return new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions }).compileToV0Message()).serialize().length; } catch { return Infinity; }
};

/**
 * Packs the ordered groups into the first transaction that fits (1232 bytes). When
 * not everything fits (sweeps plus ten recipients), it returns only the leading
 * groups and `final: false`; building again after it lands reads the new chain state
 * (config exists, buckets swept) and returns the rest. Order is never changed.
 */
export function packFirstTransaction({ payer, blockhash, budget, groups }) {
  const taken = [];
  for (const g of groups) {
    if (txSize(payer, blockhash, [...budget, ...taken.flatMap((t) => t.ixs), ...g.ixs]) > 1232) break;
    taken.push(g);
  }
  if (!taken.some((g) => g.ixs.length)) throw new FeeShareError('The fee-sharing step does not fit in one transaction. Use fewer recipients.');
  return { instructions: [...budget, ...taken.flatMap((g) => g.ixs)], steps: taken.filter((g) => g.ixs.length).map((g) => g.step), final: taken.length === groups.length };
}

/**
 * Online: read chain, build, simulate. Returns the unsigned v0 transaction (base64).
 * Refuses (FeeShareError) on anything pump or this pad would not accept.
 */
export async function buildFeeSharing(conn, input, { allowAnyQuote = false } = {}) {
  const wallet = new PublicKey(String(input?.wallet || ''));
  const mint = new PublicKey(String(input?.mint || ''));
  const [curveInfo, configInfo] = await conn.getMultipleAccountsInfo([bondingCurvePda(mint), feeSharingConfigPda(mint)]);
  if (!curveInfo || !curveInfo.owner.equals(PUMP_PROGRAM_ID)) throw new FeeShareError('No pump.fun bonding curve exists for this mint yet. Wait for the launch to confirm.');
  const curve = readCurve(curveInfo.data);
  if (curve.quoteMint.toBase58() !== WXMR_MINT && !allowAnyQuote) throw new FeeShareError('Fee sharing is offered for wXMR-quoted coins only.');
  const sharingConfig = configInfo ? PUMP_SDK.decodeSharingConfig(configInfo) : null;
  const [mintInfo, poolInfo] = await conn.getMultipleAccountsInfo([curve.quoteMint, ...(curve.complete ? [canonicalPumpPoolPdaWithQuote(mint, curve.quoteMint)] : [])]);
  const quoteTokenProgram = mintInfo?.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const built = await feeSharingInstructions({ wallet, mint, curve, quoteTokenProgram, sharingConfig, poolData: poolInfo?.owner.equals(PUMP_AMM_PROGRAM_ID) ? poolInfo.data : null, shares: input?.shares });
  const latest = await conn.getLatestBlockhash('confirmed');
  const packed = packFirstTransaction({ payer: wallet, blockhash: latest.blockhash, budget: built.budget, groups: built.groups });
  const tx = new VersionedTransaction(new TransactionMessage({ payerKey: wallet, recentBlockhash: latest.blockhash, instructions: packed.instructions }).compileToV0Message());
  const sim = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' });
  if (sim.value.err) throw new FeeShareError('pump.fun would reject this right now: ' + JSON.stringify(sim.value.err).slice(0, 120) + '. Nothing was built.');
  const bytes = tx.serialize();
  return {
    transaction: Buffer.from(bytes).toString('base64'), lastValidBlockHeight: latest.lastValidBlockHeight, size: bytes.length,
    mint: mint.toBase58(), sharingConfig: built.sharingConfig, shares: built.shares, steps: packed.steps, summary: built.summary,
    // final:false = more to do: sign this one, then build again for the rest (the split is set by the last one).
    final: packed.final, locksAfter: packed.final, unitsConsumed: sim.value.unitsConsumed ?? null, expiresAt: Date.now() + 45000,
  };
}

/** Read-only: does this coin use pump fee sharing, who gets what, and is it locked. */
export async function feeSharingStatus(conn, mintText) {
  const mint = new PublicKey(String(mintText || ''));
  const [curveInfo, configInfo] = await conn.getMultipleAccountsInfo([bondingCurvePda(mint), feeSharingConfigPda(mint)]);
  if (!curveInfo || !curveInfo.owner.equals(PUMP_PROGRAM_ID)) return { mint: mint.toBase58(), curve: false, sharing: false };
  const curve = readCurve(curveInfo.data);
  const cfg = configInfo ? PUMP_SDK.decodeSharingConfig(configInfo) : null;
  return {
    mint: mint.toBase58(), curve: true, creator: curve.creator.toBase58(), sharingConfig: feeSharingConfigPda(mint).toBase58(),
    sharing: !!cfg, locked: cfg ? !sharingEditable(cfg) : false, admin: cfg ? cfg.admin.toBase58() : null,
    shareholders: cfg ? cfg.shareholders.map((s) => ({ address: s.address.toBase58(), shareBps: Number(s.shareBps) })) : [],
    unsweptCreatorFee: String(curve.unswept),
  };
}
