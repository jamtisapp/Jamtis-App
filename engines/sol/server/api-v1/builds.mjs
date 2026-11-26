/* Build endpoints: unsigned transactions only. The server never holds a user key
 * and never sends anything; the caller's wallet signs and the caller broadcasts.
 *
 * Every build answers in one shape (Sapling-style):
 *   { buildId, kind, transactions: [{ transaction, signers, lastValidBlockHeight, size }],
 *     simulation: { ok, solCostLamports, unitsConsumed }, expected, intent, expiresAt }
 * `transaction` is a base64 v0 VersionedTransaction with empty signature slots.
 * `buildId` is an HMAC over kind, intent and bytes: it lets the SDK and support
 * correlate a build, and lets a future relay check bytes were not modified. */
import { createHmac, randomBytes } from 'node:crypto';
import { PublicKey, ComputeBudgetProgram, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from '@solana/spl-token';
import { PUMP_PROGRAM_ID, PUMP_SDK, OnlinePumpSdk, GLOBAL_PDA, QUOTE_CONTROL_PDA, bondingCurvePda, creatorVaultPda, ammCreatorVaultPda } from '@pump-fun/pump-sdk';
import { SystemProgram } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { WXMR_MINT, WSOL_MINT, validateLaunch } from '../../shared/chain.js';
import { VAULT, PAIRS, LAUNCH_FEE_LAMPORTS } from '../../shared/fees.js';
import { validateCreatorFee } from '../../shared/builder.js';
import { coinAuthority, registerCoinIx, resolvePayee } from '../../shared/vault.js';
import { LAUNCH_EXTRA_CAP_LAMPORTS } from '../../third_party/sapling/costcap.js';
import { ApiError, invalid } from './errors.mjs';
import { address, object } from './validate.mjs';
import { decodeCurve, decodeCoinRecord, tokenAmount } from './sources.mjs';
import { curveSweepIfNeeded } from '../../shared/curve-fees.js';
import { vaultConfigAddress, decodeConfig, splitAmounts, collectIx, distributeIx, BUCKETS } from './vault-ix.mjs';
import { guardTransaction, simulate, checkSolCost, checkComputeBudget, TRADE_COMPUTE_CAPS } from './guard.mjs';
import { simulateSwap as defaultSimulateSwap } from '../../third_party/sapling/swapguard.js';
import { SWAP_OVERHEAD_CAP_LAMPORTS, LEG_CAP_LAMPORTS, simulationReason } from '../../third_party/sapling/costcap.js';
import { MAX_SLIPPAGE_BPS } from '../../shared/chain.js';
import { int, oneOf, baseUnits } from './validate.mjs';

export { TRADE_COMPUTE_CAPS };

const PUMP = PUMP_PROGRAM_ID.toBase58();
const TOKEN = TOKEN_PROGRAM_ID.toBase58();
const CB = ComputeBudgetProgram.programId.toBase58();
const ATA_RENT_LAMPORTS = 2_039_280n;
/** Network fee + priority with margin. Anything above this plus declared rent is refused. */
const BASE_COST_CAP_LAMPORTS = 1_000_000n;
const BUILD_TTL_MS = 60_000;
const UNITS = { claim: 400_000, launch: 400_000, microLamports: 20_000 };

function coinMint(value) {
  const mint = address(value, 'mint');
  if (mint === WXMR_MINT || mint === WSOL_MINT) throw invalid('mint must be a coin, not a quote asset.');
  return mint;
}

/** Messages from server/fees.mjs that are safe and useful to pass on. Anything else is hidden. */
const FEE_PUSH_MESSAGES = /^(No pad token is live|Fee-sharing config not found|Fee sharing no longer pays|Pump\.fun would reject|No fees are waiting|Unexpected program in the fee)/;

/**
 * @param {object} deps
 * @param {() => import('@solana/web3.js').Connection} deps.rpc
 * @param {(wallet: string) => Promise<object>} [deps.buildFeePush]  server/fees.mjs buildFeePush, bound to a connection
 * @param {string} [deps.secret]  HMAC key for buildId; random per process when unset
 */
export function createBuilds({
  rpc, buildFeePush, buildSwap, simulateSwap = defaultSimulateSwap,
  resolveQuote = (c, mint) => new OnlinePumpSdk(c).resolveQuoteMint(mint),
  decodeGlobal = (info) => PUMP_SDK.decodeGlobal(info),
  now = () => Date.now(), secret = process.env.API_BUILD_SECRET,
} = {}) {
  const key = secret && secret.length >= 32 ? secret : randomBytes(32);
  const buildId = (kind, intent, txs) => createHmac('sha256', key).update(JSON.stringify([kind, intent, txs])).digest('base64url').slice(0, 32);
  const conn = () => { if (!rpc) throw new ApiError('unavailable', 'Solana RPC is not configured.'); return rpc(); };

  async function read(keys) {
    try { return await conn().getMultipleAccountsInfo(keys.map((k) => new PublicKey(k)), 'confirmed'); } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError('upstream', 'Solana RPC did not answer.');
    }
  }
  async function blockhash() {
    try { return await conn().getLatestBlockhash('confirmed'); } catch { throw new ApiError('upstream', 'Solana RPC did not return a blockhash.'); }
  }

  function respond(kind, intent, txs, simulation, expected) {
    const transactions = txs.map(({ tx, signers, lastValidBlockHeight, size }) => ({
      transaction: Buffer.from(tx.serialize()).toString('base64'), signers, lastValidBlockHeight, size,
    }));
    return {
      body: {
        buildId: buildId(kind, intent, transactions.map((t) => t.transaction)),
        kind, transactions, simulation, expected, intent,
        expiresAt: new Date(now() + BUILD_TTL_MS).toISOString(),
      },
    };
  }

  /**
   * Claim: move a pad coin's creator fees from pump.fun's curve creator vault into
   * the coin PDA (vault `collect`), then split them four ways (vault `distribute`).
   * Anyone may send it; the money only ever goes to the payee and wallets recorded
   * on chain. The caller pays the network fee and any missing token-account rent.
   */
  async function claim({ body }) {
    const input = object(body, ['wallet', 'mint']);
    const wallet = address(input.wallet, 'wallet');
    const mint = coinMint(input.mint);
    const programId = VAULT.programId;
    const coin = coinAuthority(programId, mint).toBase58();
    const config = vaultConfigAddress(programId).toBase58();
    const [curveInfo, recordInfo, configInfo] = await read([bondingCurvePda(mint).toBase58(), coin, config]);
    const curve = decodeCurve(curveInfo, PUMP);
    if (!curve) throw new ApiError('not_found', 'No pump.fun curve exists for this mint.');
    if (curve.creator !== coin) throw new ApiError('not_found', 'This coin was not launched through the pad; the vault cannot claim its fees.');
    if ((curve.quoteMint ?? WSOL_MINT) !== WXMR_MINT) throw new ApiError('refused', 'Only wXMR-quoted coins are split by the vault today.');
    const record = decodeCoinRecord(recordInfo, programId, mint);
    if (!record) throw new ApiError('refused', 'The vault has no record for this coin.');
    const cfg = decodeConfig(configInfo, programId);
    if (!cfg) throw new ApiError('unavailable', 'The vault config could not be read.');

    const quote = new PublicKey(WXMR_MINT);
    const ata = (owner) => getAssociatedTokenAddressSync(quote, new PublicKey(owner), true, TOKEN_PROGRAM_ID).toBase58();
    const creatorVault = creatorVaultPda(new PublicKey(coin)).toBase58();
    const accounts = {
      feeAccount: ata(coin),
      creatorVault,
      creatorVaultAccount: ata(creatorVault),
      poolCreatorVaultAccount: ata(ammCreatorVaultPda(new PublicKey(coin)).toBase58()),
    };
    const owners = { deployer: record.payee, ...cfg.wallets };
    const destinations = Object.fromEntries(BUCKETS.map((b) => [b, ata(owners[b])]));

    const infos = await read([accounts.creatorVaultAccount, accounts.feeAccount, accounts.poolCreatorVaultAccount, ...BUCKETS.map((b) => destinations[b])]);
    const [vaultAmt, feeAmt, poolAmt] = infos.slice(0, 3).map((i) => tokenAmount(i, TOKEN));
    // v3 trades leave the creator fee on the curve until pump's permissionless sweep
    // moves it into the creator vault; collect cannot see it before that.
    const sweep = curveSweepIfNeeded({ curveData: curveInfo.data, payer: wallet, mint, creator: coin, quoteMint: WXMR_MINT });
    const toCollect = (vaultAmt ?? 0n) + sweep.unswept;
    const waiting = toCollect + (feeAmt ?? 0n);
    const graduated = curve.complete;
    if (waiting === 0n) {
      throw new ApiError('refused', (poolAmt ?? 0n) > 0n
        ? (graduated
          ? 'Only pool fees are waiting. A graduated coin\'s pool fees cannot be claimed through the vault yet; the splitter needs an AMM collect instruction.'
          : 'No curve fees are waiting. Fees from the graduated pool cannot be claimed through the vault yet.')
        : 'No fees are waiting for this coin yet.');
    }

    // Create only the token accounts that do not exist yet, so the caller pays no rent it does not owe.
    const missing = [];
    if (feeAmt === null) missing.push({ owner: coin, ata: accounts.feeAccount });
    BUCKETS.forEach((b, i) => { if (tokenAmount(infos[3 + i], TOKEN) === null && !missing.some((m) => m.ata === destinations[b])) missing.push({ owner: owners[b], ata: destinations[b] }); });

    const ixs = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: UNITS.claim }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: UNITS.microLamports }),
      ...missing.map((m) => createAssociatedTokenAccountIdempotentInstruction(new PublicKey(wallet), new PublicKey(m.ata), new PublicKey(m.owner), quote, TOKEN_PROGRAM_ID)),
    ];
    ixs.push(...sweep.instructions);
    if (toCollect > 0n) ixs.push(collectIx({ programId, coin, feeAccount: accounts.feeAccount, creatorVault, creatorVaultAccount: accounts.creatorVaultAccount, quoteMint: WXMR_MINT }));
    ixs.push(distributeIx({ programId, config, coin, feeAccount: accounts.feeAccount, quoteMint: WXMR_MINT, destinations }));

    const latest = await blockhash();
    const tx = new VersionedTransaction(new TransactionMessage({ payerKey: new PublicKey(wallet), recentBlockhash: latest.blockhash, instructions: ixs }).compileToV0Message());
    const { size } = guardTransaction(tx, {
      payer: wallet,
      signers: [wallet],
      programs: new Set([CB, ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(), programId, ...(sweep.instructions.length ? [PUMP] : [])]),
      writable: new Set([coin, accounts.feeAccount, creatorVault, accounts.creatorVaultAccount, ...Object.values(destinations),
        ...(sweep.instructions.length ? [bondingCurvePda(mint).toBase58(), ata(bondingCurvePda(mint).toBase58())] : [])]),
      ataCreates: missing.map((m) => ({ owner: m.owner, mint: WXMR_MINT, tokenProgram: TOKEN })),
    });

    const watch = [wallet, ...BUCKETS.map((b) => destinations[b])];
    const sim = await simulate(conn(), tx, watch);
    // pump's sweep creates the creator vault's token account itself when it is missing.
    const sweepRent = sweep.instructions.length && vaultAmt === null ? 1n : 0n;
    const cost = checkSolCost(sim.before[0], sim.after[0], BASE_COST_CAP_LAMPORTS + (BigInt(missing.length) + sweepRent) * ATA_RENT_LAMPORTS);
    // The payouts must be exactly the program's split of what moved, to the recorded owners.
    const delta = BUCKETS.map((b, i) => {
      const after = sim.after[1 + i] ? sim.after[1 + i].data.readBigUInt64LE(64) : null;
      if (after === null) throw new ApiError('refused', `Build refused by the safety check: simulation shows no ${b} token account. Nothing was returned to sign.`);
      return after - (tokenAmount(sim.before[1 + i], TOKEN) ?? 0n);
    });
    const moved = delta.reduce((a, b) => a + b, 0n);
    const want = splitAmounts(moved, cfg.split);
    if (moved <= 0n || BUCKETS.some((b, i) => delta[i] !== want[b])) {
      throw new ApiError('refused', 'Build refused by the safety check: simulated payouts do not match the on-chain split. Nothing was returned to sign.');
    }

    return respond('claim', { wallet, mint },
      [{ tx, signers: [wallet], lastValidBlockHeight: latest.lastValidBlockHeight, size }],
      { ok: true, solCostLamports: String(cost), unitsConsumed: sim.unitsConsumed },
      {
        quoteMint: WXMR_MINT,
        state: graduated ? 'graduated' : 'on_curve',
        total: String(moved),
        payouts: BUCKETS.map((b, i) => ({ bucket: b, owner: owners[b], tokenAccount: destinations[b], amount: String(delta[i]) })),
        createsTokenAccounts: missing.map((m) => m.ata),
        sweptFromCurve: String(sweep.unswept),
        poolFeesNotClaimable: String(poolAmt ?? 0n),
        note: graduated && (poolAmt ?? 0n) > 0n
          ? 'This coin has graduated. Only curve fees are claimed here; the pool fees in waiting.pool cannot be collected through the vault yet.'
          : null,
      });
  }

  /**
   * Push the pad token's own creator fees to the treasury. Wraps server/fees.mjs,
   * which checks the fee-sharing config pays 100% to the treasury and simulates the
   * treasury balance going up. The guard then pins programs, payer and signers.
   * There is no writable allowlist here: pump.fun's sweep touches its own accounts,
   * and pump.fun itself only pays the configured shareholders.
   */
  async function feesPush({ body }) {
    const input = object(body, ['wallet']);
    const wallet = address(input.wallet, 'wallet');
    if (!buildFeePush) throw new ApiError('unavailable', 'Fee push is not configured.');
    let built;
    try { built = await buildFeePush(wallet); } catch (e) {
      if (e?.status === 404) throw new ApiError('not_found', String(e.message));
      if (FEE_PUSH_MESSAGES.test(String(e?.message))) throw new ApiError('refused', String(e.message));
      throw new ApiError('upstream', 'Could not build the fee push right now.');
    }
    let tx;
    try { tx = VersionedTransaction.deserialize(Buffer.from(String(built?.transaction), 'base64')); } catch { throw new ApiError('internal', 'Fee push builder returned an invalid transaction.'); }
    const { size } = guardTransaction(tx, { payer: wallet, signers: [wallet], programs: new Set([PUMP, CB]), writable: null });
    return respond('feesPush', { wallet },
      [{ tx, signers: [wallet], lastValidBlockHeight: built.lastValidBlockHeight, size }],
      { ok: true, solCostLamports: null, unitsConsumed: null },
      { recipient: built.treasuryAta, waitingWxmr: built.waitingWxmr, sweepCount: built.sweepCount ?? null });
  }

  /**
   * Trade: one Jupiter swap per build, always through wXMR (one leg must be wXMR,
   * as the site's /api/swap/build enforces).
   *   buy  pay=WXMR     wXMR -> coin                 (1 step)
   *   buy  pay=SOL      SOL -> wXMR, then wXMR -> coin (2 steps)
   *   sell receive=WXMR coin -> wXMR                 (1 step)
   *   sell receive=SOL  coin -> wXMR, then wXMR -> SOL (2 steps)
   * Step 2 is a separate build: `next` holds its request body, with `amount` set to
   * step 1's minimum output. The caller may raise it to what step 1 actually delivered.
   *
   * Checks: quote matches the request, carries no platform fee and a minimum within
   * slippage; compute budget capped; then third_party/sapling simulateSwap resolves
   * lookup tables from chain, allows only Jupiter + wallet-owned token housekeeping,
   * and proves spend <= amount and output >= minimum on the caller's own accounts.
   */
  async function trade({ body }) {
    const input = object(body, ['wallet', 'mint', 'side', 'pay', 'receive', 'amount', 'slippageBps', 'step']);
    const wallet = address(input.wallet, 'wallet');
    const mint = coinMint(input.mint);
    const side = oneOf(input.side, 'side', ['buy', 'sell']);
    if (side === 'buy' && input.receive !== undefined) throw invalid('Use pay, not receive, for a buy.');
    if (side === 'sell' && input.pay !== undefined) throw invalid('Use receive, not pay, for a sell.');
    const asset = side === 'buy' ? oneOf(input.pay, 'pay', ['WXMR', 'SOL'], 'WXMR') : oneOf(input.receive, 'receive', ['WXMR', 'SOL'], 'WXMR');
    const amount = baseUnits(input.amount);
    const slippageBps = int(input.slippageBps, 'slippageBps', { min: 1, max: MAX_SLIPPAGE_BPS, fallback: 100 });
    const steps = asset === 'SOL' ? 2 : 1;
    const step = int(input.step, 'step', { min: 1, max: steps, fallback: 1 });
    const hops = side === 'buy'
      ? (asset === 'SOL' ? [WSOL_MINT, WXMR_MINT, mint] : [WXMR_MINT, mint])
      : (asset === 'SOL' ? [mint, WXMR_MINT, WSOL_MINT] : [mint, WXMR_MINT]);
    const inputMint = hops[step - 1], outputMint = hops[step];
    if (!buildSwap) throw new ApiError('unavailable', 'Trading is not configured.');

    let built;
    try { built = await buildSwap({ wallet, inputMint, outputMint, amount, slippageBps }); } catch (e) {
      if (e instanceof ApiError) throw e;
      const msg = String(e?.message);
      if (/^(Jupiter quote does not match|No positive minimum output|Jupiter could not build)/.test(msg)) throw new ApiError('refused', msg);
      const status = /^Upstream service refused the request \((\d{3})\)\.$/.exec(msg)?.[1];
      if (status) throw new ApiError('upstream', `The swap router refused the request (${status}). The wallet may lack funds, or no route exists.`);
      throw new ApiError('upstream', 'The swap route could not be built right now.');
    }
    const q = built?.quote ?? {};
    if (q.inputMint !== inputMint || q.outputMint !== outputMint || String(q.inAmount) !== amount || q.swapMode !== 'ExactIn' || q.slippageBps !== slippageBps) {
      throw new ApiError('refused', 'Build refused by the safety check: the route does not match the request. Nothing was returned to sign.');
    }
    if (q.platformFee && Number(q.platformFee.amount) > 0) throw new ApiError('refused', 'Build refused by the safety check: the route carries a platform fee. Nothing was returned to sign.');
    const quoted = BigInt(q.outAmount), minimum = BigInt(q.otherAmountThreshold);
    if (minimum <= 0n || minimum < (quoted * BigInt(10_000 - slippageBps)) / 10_000n) {
      throw new ApiError('refused', 'Build refused by the safety check: the minimum output is below the slippage bound. Nothing was returned to sign.');
    }
    let tx;
    try { tx = VersionedTransaction.deserialize(Buffer.from(String(built.transaction), 'base64')); } catch { throw new ApiError('upstream', 'The swap route returned an invalid transaction.'); }
    const budget = checkComputeBudget(tx, TRADE_COMPUTE_CAPS);

    const cap = inputMint === WSOL_MINT ? BigInt(amount) + SWAP_OVERHEAD_CAP_LAMPORTS
      : outputMint === WSOL_MINT ? SWAP_OVERHEAD_CAP_LAMPORTS - minimum
        : LEG_CAP_LAMPORTS;
    let sim;
    try {
      sim = await simulateSwap(conn(), tx, new PublicKey(wallet), { inputMint, outputMint, inputAmount: BigInt(amount), minOutput: minimum });
    } catch (e) {
      if (e instanceof ApiError) throw e;
      const msg = String(e?.message || '');
      if (msg.startsWith('Swap refused:')) throw new ApiError('refused', `Build refused by the safety check: ${msg.slice(13).trim()}`);
      throw new ApiError('upstream', 'Solana RPC could not simulate the swap.');
    }
    if (sim.err) throw new ApiError('refused', simulationReason(sim.err, sim.logs ?? []));
    if (typeof sim.cost !== 'bigint') throw new ApiError('refused', 'Build refused by the safety check: simulation did not return the wallet balance. Nothing was returned to sign.');
    if (sim.cost > cap) throw new ApiError('refused', `Build refused by the safety check: simulated SOL cost is above the limit for this swap. Nothing was returned to sign.`);

    const intent = { wallet, mint, side, [side === 'buy' ? 'pay' : 'receive']: asset, amount, slippageBps, step };
    const next = step < steps ? { wallet, mint, side, [side === 'buy' ? 'pay' : 'receive']: asset, amount: String(minimum), slippageBps, step: step + 1 } : null;
    const out = respond('trade', intent,
      [{ tx, signers: [wallet], lastValidBlockHeight: built.lastValidBlockHeight, size: tx.serialize().length }],
      { ok: true, solCostLamports: String(sim.cost), unitsConsumed: null, priorityLamportsMax: String(budget.priorityLamports) },
      {
        inputMint, outputMint, inAmount: amount, outAmount: String(quoted), minOut: String(minimum),
        venues: Array.isArray(q.routePlan) ? q.routePlan.map((r) => r?.swapInfo?.label).filter((l) => typeof l === 'string') : [],
        step: { n: step, of: steps },
        note: steps === 2 && step === 1 ? 'Step 1 of 2. If you stop here, the wXMR stays in your wallet.' : null,
      });
    out.body.next = next;
    return out;
  }

  /**
   * Launch: create a coin on pump.fun whose creator is the vault PDA for its mint,
   * register it with the vault (payee recorded on chain), and pay the launch fee.
   *
   * The caller generates the mint keypair and sends only its public key. The
   * transaction needs two signatures: the wallet first, then the mint key (the
   * caller must check the wallet added nothing before the mint signs; the SDK does).
   * Metadata is not uploaded here: send a metadata `uri` you host (https or ipfs).
   *
   * Checks: mint unused and a normal key, vault program deployed, pump config owned
   * by pump, wXMR admitted as quote; guard (programs CB/pump/vault/System, one exact
   * launch-fee transfer to the treasury, signers [wallet, mint], writable accounts
   * limited to the pump create accounts, the coin PDA and the treasury); then a
   * simulation that must show a Token-2022 mint, a pump curve whose creator is the
    * coin PDA, quote wXMR and the current default creator fee, and the vault record with the
   * requested payee. SOL cost capped at the launch fee + 0.03 SOL.
   */
  async function launch({ body }) {
    const input = object(body, ['wallet', 'mint', 'name', 'symbol', 'uri', 'payee', 'quote']);
    const wallet = address(input.wallet, 'wallet');
    const mint = address(input.mint, 'mint');
    if (mint === wallet) throw invalid('mint must be a new keypair, not the wallet.');
    if (!PublicKey.isOnCurve(new PublicKey(mint).toBytes())) throw invalid('mint must be the public key of a keypair you generated.');
    let fields;
    try { fields = validateLaunch({ name: input.name, symbol: input.symbol }); } catch (e) { throw invalid(String(e.message)); }
    if (String(input.symbol ?? '') !== fields.symbol) throw invalid('symbol must be 1-10 uppercase letters or digits.');
    const uri = typeof input.uri === 'string' ? input.uri : '';
    if (!/^(https:\/\/|ipfs:\/\/)[\x21-\x7e]+$/.test(uri) || new TextEncoder().encode(uri).length > 200) throw invalid('uri must be an https:// or ipfs:// metadata URI of at most 200 bytes.');
    const quoteId = oneOf(input.quote, 'quote', PAIRS.map((p) => p.id), 'wxmr');
    const pair = PAIRS.find((p) => p.id === quoteId);
    if (!pair.available || pair.mint !== WXMR_MINT) throw new ApiError('not_ready', `Launching against ${pair.label} is not live yet; the fee splitter handles wXMR only.`);
    const choice = input.payee === undefined ? { kind: 'self' } : object(input.payee, ['kind', 'address'], 'payee');
    let resolved;
    try { resolved = resolvePayee(choice, new PublicKey(wallet), VAULT.wallets); } catch (e) { throw invalid(String(e.message)); }
    const payee = resolved.payee.toBase58();
    if (!VAULT.wallets.treasury) throw new ApiError('unavailable', 'Launches are paused: the treasury wallet is not set.');

    const programId = VAULT.programId;
    const coin = coinAuthority(programId, mint).toBase58();
    const curvePda = bondingCurvePda(mint).toBase58();
    const [mintInfo, programInfo, globalInfo, quoteControlInfo] = await read([mint, programId, GLOBAL_PDA.toBase58(), QUOTE_CONTROL_PDA.toBase58()]);
    if (mintInfo) throw invalid('mint already exists on chain. Generate a new keypair.');
    if (!programInfo?.executable) throw new ApiError('unavailable', 'Launches are paused: the fee splitter program is not deployed.');
    for (const a of [globalInfo, quoteControlInfo]) if (a && a.owner.toBase58() !== PUMP) throw new ApiError('unavailable', 'Launches are paused: pump.fun configuration ownership mismatch.');
    try {
      if (!globalInfo) throw new Error('Missing Pump Global.');
      validateCreatorFee(VAULT.creatorFeeBps, decodeGlobal(globalInfo).maxConfigurableCreatorFeeBps);
    } catch { throw new ApiError('unavailable', 'Launches are paused: the current pump.fun creator fee limit could not be confirmed or is below the requested fee.'); }
    let admission;
    try { admission = await resolveQuote(conn(), new PublicKey(WXMR_MINT)); } catch { throw new ApiError('unavailable', 'Could not confirm pump.fun admits wXMR as a quote right now.'); }
    const quoteTokenProgram = admission?.quoteTokenProgram;
    if (!quoteTokenProgram || quoteTokenProgram.toBase58() !== TOKEN) throw new ApiError('unavailable', 'pump.fun reports an unexpected token program for wXMR.');

    let create;
    try {
      create = await PUMP_SDK.createV2Instruction({
        mint: new PublicKey(mint), name: fields.name, symbol: fields.symbol, uri,
        creator: new PublicKey(coin), user: new PublicKey(wallet),
        mayhemMode: false, cashback: false, holderReward: false,
        creatorFeeBps: VAULT.creatorFeeBps, quoteMint: new PublicKey(WXMR_MINT), quoteTokenProgram,
      });
    } catch { throw new ApiError('internal', 'Could not encode the pump.fun create instruction.'); }
    const treasury = VAULT.wallets.treasury;
    const ixs = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: UNITS.launch }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: UNITS.microLamports }),
      create,
      registerCoinIx({ programId, mint: new PublicKey(mint), payer: new PublicKey(wallet), payee: resolved.payee, kind: resolved.kind }),
      SystemProgram.transfer({ fromPubkey: new PublicKey(wallet), toPubkey: new PublicKey(treasury), lamports: LAUNCH_FEE_LAMPORTS }),
    ];
    const latest = await blockhash();
    const tx = new VersionedTransaction(new TransactionMessage({ payerKey: new PublicKey(wallet), recentBlockhash: latest.blockhash, instructions: ixs }).compileToV0Message());
    const createWritable = create.keys.filter((k) => k.isWritable).map((k) => k.pubkey.toBase58());
    const { size } = guardTransaction(tx, {
      payer: wallet,
      signers: [wallet, mint],
      programs: new Set([CB, PUMP, programId, SystemProgram.programId.toBase58()]),
      writable: new Set([...createWritable, coin, treasury, mint]),
      transfers: [{ to: treasury, lamports: BigInt(LAUNCH_FEE_LAMPORTS) }],
    });

    const sim = await simulate(conn(), tx, [wallet, mint, curvePda, coin]);
    const [, mintAfter, curveAfter, coinAfter] = sim.after;
    const no = (why) => new ApiError('refused', `Build refused by the safety check: ${why}. Nothing was returned to sign.`);
    if (mintAfter?.owner !== TOKEN_2022_PROGRAM_ID.toBase58()) throw no('simulation did not create a Token-2022 mint');
    if (curveAfter?.owner !== PUMP || curveAfter.data.length < 123) throw no('simulation did not create the pump.fun curve');
    if (new PublicKey(curveAfter.data.subarray(49, 81)).toBase58() !== coin) throw no('simulated curve creator is not the vault PDA');
    if (new PublicKey(curveAfter.data.subarray(83, 115)).toBase58() !== WXMR_MINT) throw no('simulated curve quote is not wXMR');
    if (curveAfter.data.readBigUInt64LE(115) !== BigInt(VAULT.creatorFeeBps)) throw no(`simulated creator fee is not ${VAULT.creatorFeeBps} bps`);
    const record = coinAfter ? decodeCoinRecord({ owner: new PublicKey(coinAfter.owner), data: coinAfter.data }, programId, mint) : null;
    if (!record || record.payee !== payee) throw no('simulation did not register the coin with the requested payee');
    const cost = checkSolCost(sim.before[0], sim.after[0], LAUNCH_EXTRA_CAP_LAMPORTS + BigInt(LAUNCH_FEE_LAMPORTS));

    return respond('launch', { wallet, mint, name: fields.name, symbol: fields.symbol, uri, quote: quoteId, payee: { kind: choice.kind, address: payee } },
      [{ tx, signers: [wallet, mint], lastValidBlockHeight: latest.lastValidBlockHeight, size }],
      { ok: true, solCostLamports: String(cost), unitsConsumed: sim.unitsConsumed },
      {
        mint, curve: curvePda, creator: coin, quoteMint: WXMR_MINT, creatorFeeBps: VAULT.creatorFeeBps,
        payee, payeeKind: record.payeeKind, launchFeeLamports: String(LAUNCH_FEE_LAMPORTS), treasury,
        signingOrder: 'Wallet signs first. Then check the wallet changed nothing but its own signature (and at most compute-budget instructions), and sign with the mint keypair.',
      });
  }

  return { claim, feesPush, trade, launch };
}
