/* Rewards keeper: collect -> split -> (optional) holder payouts and buyback-and-burn.
 *
 * Holds NO keys and sends NOTHING. Two modes:
 *   dry-run   read chain state, build every transaction, simulateTransaction it
 *             (sigVerify:false), report the exact split it would produce.
 *   prepare   the same, plus the unsigned transactions (base64) for an operator to
 *             review and sign in their own wallet or Squads. collect (tag 7) and
 *             distribute (tag 6) are permissionless, so any fee payer can sign them;
 *             the money only ever moves coin PDA -> the program's recorded buckets.
 * Holder payouts are prepared for the CREATOR to sign (the money is theirs).
 * Buyback-and-burn is prepared for the BUYBACK WALLET holder to sign (owner custody).
 *
 * Account lists match what was simulated on mainnet on 2026-10-30
 * (SOLANA-SIDE-PLAN.md §7.4, §8): collect = pump collect_creator_fee_v2 accounts with
 * the coin PDA as creator; distribute = the 9-account v1 shape.
 */
import { PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction, ComputeBudgetProgram, SystemProgram } from '@solana/web3.js';
import {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction,
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import { coinAuthority } from '../shared/vault.js';
import { splitAmounts, holderPayouts, PROGRAM_VERSION } from '../shared/builder.js';
import { decodePool, ammCollectToVault, creatorVault as ammCreatorVault } from '../shared/amm-fees.js';
import { curveSweepIfNeeded } from '../shared/curve-fees.js';

export const PUMP_PROGRAM_ID = new PublicKey('6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P');
export const PUMP_EVENT_AUTHORITY = PublicKey.findProgramAddressSync([Buffer.from('__event_authority')], PUMP_PROGRAM_ID)[0];
const PUMP_AMM_PROGRAM_ID = new PublicKey('pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA');
const TAG_DISTRIBUTE = 6, TAG_COLLECT = 7;

export const pumpCreatorVault = (creator) => PublicKey.findProgramAddressSync([Buffer.from('creator-vault'), new PublicKey(creator).toBuffer()], PUMP_PROGRAM_ID)[0];
export const bondingCurve = (mint) => PublicKey.findProgramAddressSync([Buffer.from('bonding-curve'), new PublicKey(mint).toBuffer()], PUMP_PROGRAM_ID)[0];
export const configAddress = (programId) => PublicKey.findProgramAddressSync([Buffer.from('config')], new PublicKey(programId))[0];

/** Canonical PumpSwap pool: index 0 under pump's pool-authority PDA for the mint. */
export function canonicalPool(mint, quoteMint) {
  const authority = PublicKey.findProgramAddressSync([Buffer.from('pool-authority'), new PublicKey(mint).toBuffer()], PUMP_PROGRAM_ID)[0];
  const index = Buffer.alloc(2);
  return PublicKey.findProgramAddressSync([Buffer.from('pool'), index, authority.toBuffer(), new PublicKey(mint).toBuffer(), new PublicKey(quoteMint).toBuffer()], PUMP_AMM_PROGRAM_ID)[0];
}

/* ---------------------------------------------------------------- decoding */

export function decodeConfig(data) {
  const d = Buffer.from(data);
  if (d.length < 264) throw new Error('Not a vault config account.');
  const key = (o) => new PublicKey(d.subarray(o, o + 32));
  return {
    admin: key(0),
    split: { deployer: d.readUInt16LE(32), liquidity: d.readUInt16LE(34), buyback: d.readUInt16LE(36), platform: d.readUInt16LE(38) },
    wallets: { liquidity: key(40), buyback: key(72), platform: key(104) },
  };
}

export function decodeCoinRecord(data) {
  const d = Buffer.from(data);
  if (d.length < 72) throw new Error('Not a vault coin record.');
  return {
    mint: new PublicKey(d.subarray(0, 32)), payee: new PublicKey(d.subarray(32, 64)), payeeKind: d[64],
    version: d.length >= 112 ? 2 : 1, creatorFeeBps: d.length >= 74 ? d.readUInt16LE(72) : 200,
  };
}

/** pump BondingCurve: complete @48, creator 49..81, quote mint 83..115, creator_fee_bps u64 @115. */
export function decodeCurve(data) {
  const d = Buffer.from(data);
  if (d.length < 123) throw new Error('Not a pump bonding curve.');
  return { complete: d[48] === 1, creator: new PublicKey(d.subarray(49, 81)), quoteMint: new PublicKey(d.subarray(83, 115)), creatorFeeBps: d.readBigUInt64LE(115) };
}

/** SPL / Token-2022 account amount (same offset in both). Missing account = 0. */
const tokenAmount = (info) => (info && info.data.length >= 72 ? Buffer.from(info.data).readBigUInt64LE(64) : 0n);

/* ------------------------------------------------------------ instructions */

export function collectIx({ programId, coin, quoteMint, quoteTokenProgram = TOKEN_PROGRAM_ID }) {
  const vault = pumpCreatorVault(coin);
  const k = (pubkey, isWritable) => ({ pubkey: new PublicKey(pubkey), isSigner: false, isWritable });
  return new TransactionInstruction({
    programId: new PublicKey(programId),
    keys: [
      k(coin, true), k(getAssociatedTokenAddressSync(quoteMint, coin, true, quoteTokenProgram), true),
      k(vault, true), k(getAssociatedTokenAddressSync(quoteMint, vault, true, quoteTokenProgram), true),
      k(quoteMint, false), k(quoteTokenProgram, false), k(ASSOCIATED_TOKEN_PROGRAM_ID, false),
      k(SystemProgram.programId, false), k(PUMP_EVENT_AUTHORITY, false), k(PUMP_PROGRAM_ID, false),
    ],
    data: Buffer.from([TAG_COLLECT]),
  });
}

/** v1 distribute: config, coin, fee account, quote mint, payee/liquidity/buyback/platform ATAs, token program. */
export function distributeIxV1({ programId, coin, quoteMint, destinations }) {
  const k = (pubkey, isWritable) => ({ pubkey: new PublicKey(pubkey), isSigner: false, isWritable });
  return new TransactionInstruction({
    programId: new PublicKey(programId),
    keys: [
      k(configAddress(programId), false), k(coin, false),
      k(getAssociatedTokenAddressSync(quoteMint, coin, true, TOKEN_PROGRAM_ID), true), k(quoteMint, false),
      ...destinations.map((d) => k(d, true)), k(TOKEN_PROGRAM_ID, false),
    ],
    data: Buffer.from([TAG_DISTRIBUTE]),
  });
}

/* ------------------------------------------------------------------ planning */

/**
 * Plan one coin's fee run. Reads only. Returns the instructions and the exact split
 * the deployed program would produce for the fees visible right now.
 */
export async function planCoin({ conn, programId, mint, feePayer, program = PROGRAM_VERSION, minTotal = 1n }) {
  programId = new PublicKey(programId); mint = new PublicKey(mint); feePayer = new PublicKey(feePayer);
  const coin = coinAuthority(programId, mint);
  const [cfgInfo, coinInfo, curveInfo] = await conn.getMultipleAccountsInfo([configAddress(programId), coin, bondingCurve(mint)]);
  if (!cfgInfo || !cfgInfo.owner.equals(programId)) throw new Error('Vault config not found.');
  if (!coinInfo || !coinInfo.owner.equals(programId)) return { mint: mint.toBase58(), skip: 'not registered with the vault' };
  if (!curveInfo || !curveInfo.owner.equals(PUMP_PROGRAM_ID)) return { mint: mint.toBase58(), skip: 'no pump bonding curve' };
  const config = decodeConfig(cfgInfo.data), record = decodeCoinRecord(coinInfo.data), curve = decodeCurve(curveInfo.data);
  if (!curve.creator.equals(coin)) return { mint: mint.toBase58(), skip: 'pump creator is not the vault coin PDA (fee sharing or CTO): the vault cannot collect' };
  const quoteMint = curve.quoteMint;
  const mintInfo = (await conn.getMultipleAccountsInfo([quoteMint]))[0];
  const quoteTokenProgram = mintInfo?.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  if (program === 1 && !quoteTokenProgram.equals(TOKEN_PROGRAM_ID)) return { mint: mint.toBase58(), skip: 'Token-2022 quote: the deployed vault cannot split it (needs the v2 upgrade)' };

  const ata = (owner) => getAssociatedTokenAddressSync(quoteMint, owner, true, quoteTokenProgram);
  const owners = [record.payee, config.wallets.liquidity, config.wallets.buyback, config.wallets.platform];
  const vault = pumpCreatorVault(coin);
  const pool = curve.complete ? canonicalPool(mint, quoteMint) : null;
  const reads = [ata(coin), ata(vault), ...owners.map(ata), ...(pool ? [pool, ammCreatorVault(coin, quoteMint, quoteTokenProgram).ata] : [])];
  const infos = await conn.getMultipleAccountsInfo(reads);
  const [coinAtaInfo, vaultAtaInfo, ...rest] = infos;
  const destInfos = rest.slice(0, 4);
  const poolInfo = pool ? rest[4] : null, ammVaultInfo = pool ? rest[5] : null;

  const ixs = [], steps = [];
  const need = (owner, info, label) => { if (!info) { ixs.push(createAssociatedTokenAccountIdempotentInstruction(feePayer, ata(owner), owner, quoteMint, quoteTokenProgram)); steps.push('create ' + label + ' token account'); } };
  need(coin, coinAtaInfo, 'coin PDA');
  owners.forEach((o, i) => need(o, destInfos[i], ['payee', 'liquidity', 'buyback', 'platform'][i]));

  // v3 trades leave the creator fee on the curve until swept; collect cannot see it.
  const sweep = curveSweepIfNeeded({ curveData: curveInfo.data, payer: feePayer, mint, creator: coin, quoteMint, quoteTokenProgram });
  if (sweep.instructions.length) { ixs.push(...sweep.instructions); steps.push('sweep curve creator fees'); }
  const onCurve = tokenAmount(vaultAtaInfo) + sweep.unswept;
  if (onCurve > 0n) { ixs.push(collectIx({ programId, coin, quoteMint, quoteTokenProgram })); steps.push('collect curve fees'); }
  let inPool = 0n;
  if (poolInfo) {
    const p = decodePool(poolInfo.data);
    if (p && p.coinCreator.equals(coin)) {
      inPool = (p.creatorFees || 0n) + tokenAmount(ammVaultInfo);
      if (inPool > 0n) {
        const amm = ammCollectToVault({ payer: feePayer, poolAddress: pool, poolData: poolInfo.data, coinAuthority: coin, quoteTokenProgram });
        ixs.push(...amm.instructions.slice(1)); steps.push('sweep + collect PumpSwap fees');
      }
    } else if (p) steps.push('PumpSwap pool creator is not the coin PDA: AMM fees not reachable');
  }
  const total = tokenAmount(coinAtaInfo) + onCurve + inPool;
  const expected = splitAmounts(total, { program, feeBps: record.creatorFeeBps, split: config.split });
  if (total >= BigInt(minTotal)) { ixs.push(distributeIxV1({ programId, coin, quoteMint, destinations: owners.map(ata) })); steps.push('distribute'); }
  return {
    mint: mint.toBase58(), coin: coin.toBase58(), quoteMint: quoteMint.toBase58(), graduated: curve.complete,
    pending: { curve: onCurve, unsweptCurve: sweep.unswept, pool: inPool, inPda: tokenAmount(coinAtaInfo), total },
    expected, payee: record.payee.toBase58(), steps, instructions: total >= BigInt(minTotal) ? ixs : [],
    skip: total >= BigInt(minTotal) ? null : 'nothing to collect',
  };
}

async function buildTx(conn, feePayer, ixs, units = 400_000) {
  const { blockhash } = await conn.getLatestBlockhash();
  return new VersionedTransaction(new TransactionMessage({ payerKey: new PublicKey(feePayer), recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units }), ...ixs] }).compileToV0Message());
}

/** Run the keeper over coins. Never signs, never sends. */
export async function runKeeper({ conn, programId, coins, feePayer, mode = 'dry-run', program = PROGRAM_VERSION, minTotal = 1n }) {
  if (!['dry-run', 'prepare'].includes(mode)) throw new Error('mode must be dry-run or prepare. This keeper never sends.');
  const out = [];
  for (const mint of coins) {
    let plan;
    try { plan = await planCoin({ conn, programId, mint, feePayer, program, minTotal }); } catch (e) { out.push({ mint: String(mint), error: e.message }); continue; }
    if (plan.skip) { out.push(plan); continue; }
    const tx = await buildTx(conn, feePayer, plan.instructions);
    const bytes = tx.serialize().length;
    if (bytes > 1232) { out.push({ ...plan, error: 'transaction too large (' + bytes + ' B); split the ATA creations into a separate transaction' }); continue; }
    const sim = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' });
    const row = { ...plan, bytes, simulation: { err: sim.value.err, units: sim.value.unitsConsumed ?? null } };
    if (mode === 'prepare' && !sim.value.err) row.unsignedTransaction = Buffer.from(tx.serialize()).toString('base64');
    delete row.instructions;
    out.push(row);
  }
  return out;
}

/* ------------------------------------------------------- holder payouts */

/**
 * Creator-signed holder payouts. `holders` is a snapshot [{owner, amount}] of the
 * coin; `pool` is how much quote token the creator chose to pay out. Returns batches
 * of unsigned-instruction sets, each small enough for one transaction, with the
 * creator as authority and fee payer. Nothing is signed here.
 */
export function prepareHolderPayouts({ creator, quoteMint, quoteDecimals, quoteTokenProgram = TOKEN_PROGRAM_ID, holders, pool, exclude = [], minHolding = 1n, maxRecipients = 200, perTx = 6 }) {
  creator = new PublicKey(creator); quoteMint = new PublicKey(quoteMint);
  const result = holderPayouts({ holders, pool, exclude: [...exclude, creator.toBase58()], minHolding, maxRecipients });
  const source = getAssociatedTokenAddressSync(quoteMint, creator, true, quoteTokenProgram);
  const batches = [];
  for (let i = 0; i < result.payouts.length; i += perTx) {
    const ixs = [];
    for (const p of result.payouts.slice(i, i + perTx)) {
      const owner = new PublicKey(p.owner), dest = getAssociatedTokenAddressSync(quoteMint, owner, true, quoteTokenProgram);
      ixs.push(createAssociatedTokenAccountIdempotentInstruction(creator, dest, owner, quoteMint, quoteTokenProgram));
      ixs.push(createTransferCheckedInstruction(source, quoteMint, dest, creator, p.amount, quoteDecimals, [], quoteTokenProgram));
    }
    batches.push({ recipients: result.payouts.slice(i, i + perTx).map((p) => ({ owner: p.owner, amount: p.amount })), instructions: ixs });
  }
  return { ...result, batches, signer: creator.toBase58() };
}

/** Owners that must never receive holder rewards: the curve, its token account, the pool and its vaults. */
export function systemHolders({ mint, quoteMint, tokenProgram = TOKEN_2022_PROGRAM_ID, poolData = null, poolAddress = null }) {
  const curve = bondingCurve(mint);
  const list = [curve.toBase58(), getAssociatedTokenAddressSync(new PublicKey(mint), curve, true, tokenProgram).toBase58()];
  if (poolAddress) list.push(new PublicKey(poolAddress).toBase58());
  if (poolData) { const p = decodePool(poolData); if (p) list.push(p.coinCreator.toBase58()); }
  list.push('1nc1nerator11111111111111111111111111111111');
  if (quoteMint) list.push(new PublicKey(quoteMint).toBase58());
  return list;
}

/* ------------------------------------------------------- buyback and burn */

/**
 * Plan only. The buyback wallet's quote balance is swapped to $MOONERO (Jupiter or the
 * PumpSwap wXMR pool) and the received amount is burned with Token-2022 burnChecked.
 * Both steps must be signed by the buyback wallet, which the OWNER holds; the keeper
 * reports the plan and a quote, it never trades.
 */
export async function planBuyback({ conn, buybackWallet, quoteMint, burnMint, minIn = 1n, quoteFn = null }) {
  const owner = new PublicKey(buybackWallet), q = new PublicKey(quoteMint);
  const src = getAssociatedTokenAddressSync(q, owner, true, TOKEN_PROGRAM_ID);
  const [info] = await conn.getMultipleAccountsInfo([src]);
  const balance = tokenAmount(info);
  if (balance < BigInt(minIn)) return { balance, action: 'none', reason: info ? 'below minimum' : 'buyback wallet has no token account for the quote' };
  const quoteOut = quoteFn ? await quoteFn({ inputMint: q.toBase58(), outputMint: new PublicKey(burnMint).toBase58(), amount: balance }) : null;
  return {
    balance, action: 'swap-and-burn', signer: owner.toBase58(),
    steps: ['swap ' + balance + ' base units of ' + q.toBase58() + ' to ' + new PublicKey(burnMint).toBase58(), 'burnChecked the received amount (Token-2022)', 'publish both signatures in /api/burns'],
    expectedOut: quoteOut,
  };
}
