/* Public read endpoints.
 *
 * /params is the machine-readable contract a client (or the SDK's verify step)
 * pins against: every program and account a build may touch, the fee schedule,
 * caps and limits. It is built from the same shared/ constants the site and the
 * on-chain program use, so it cannot drift from them.
 *
 * Market reads come from the same sources the site uses, and each response says
 * which: DexScreener (pairs quoted in wXMR, prices in USD), Solana RPC (curve,
 * vault and token accounts), GeckoTerminal (trades, through the site's shared
 * queue) and Jupiter (quotes). Nothing is indexed or stored here. */
import { PublicKey, SystemProgram, ComputeBudgetProgram } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from '@solana/spl-token';
import { PUMP_PROGRAM_ID, PUMP_AMM_PROGRAM_ID, PUMP_FEE_PROGRAM_ID, bondingCurvePda, creatorVaultPda, ammCreatorVaultPda } from '@pump-fun/pump-sdk';
import { WXMR_MINT, WSOL_MINT, MAINNET_GENESIS, MAX_SLIPPAGE_BPS } from '../../shared/chain.js';
import {
  CREATOR_FEE_BPS, MAX_CREATOR_FEE_BPS, SPLIT, SPLIT_RULES, LAUNCH_FEE_LAMPORTS,
  PAD_TOKEN, PAIRS, PAYEE_KINDS, VAULT,
} from '../../shared/fees.js';
import { coinAuthority } from '../../shared/vault.js';
import { canonicalPool, poolCreatorBucket } from '../../shared/curve-fees.js';
import { HIDDEN_MINTS } from '../../js/data.js';
import { SWAP_OVERHEAD_CAP_LAMPORTS, LEG_CAP_LAMPORTS, LAUNCH_EXTRA_CAP_LAMPORTS } from '../../third_party/sapling/costcap.js';
import { JUPITER_PROGRAM_ID } from '../../third_party/sapling/swapguard.js';
import { LIMITS } from './limits.mjs';
import { splitAmounts, BUCKETS, vaultConfigAddress } from './vault-ix.mjs';
import { COMPUTE_CAPS, TRADE_COMPUTE_CAPS } from './guard.mjs';
import { keyMessage, MAX_KEYS_PER_WALLET, TIMESTAMP_WINDOW_SECONDS } from './keys.mjs';
import { apiV1Status } from './enable.mjs';
import { ApiError, invalid } from './errors.mjs';
import { address, baseUnits, int, oneOf, cursor, query } from './validate.mjs';
import {
  DEX_LIST_URL, DEX_TOKEN_URL, JUPITER_QUOTE_URL, fetchJson as defaultFetchJson, createCache,
  marketOf, bestPairs, decodeCurve, curveProgress, decodeCoinRecord, tokenAmount, uiToBase,
} from './sources.mjs';

export const API_VERSION = '1';
const PUMP = PUMP_PROGRAM_ID.toBase58();
const TOKEN = TOKEN_PROGRAM_ID.toBase58();
const COIN_DECIMALS = 6;
const WXMR_DECIMALS = 12;
export const LEADERBOARDS = ['launchers', 'traders', 'holders'];

/** Payee kinds that need a pad wallet are offered only once that wallet exists. */
function payeeAvailable(id) {
  if (id === 'holders') return !!VAULT.wallets.holderRewards;
  if (id === 'monero-fund') return !!VAULT.wallets.donation;
  return true;
}

/** Frozen: the static contract. `/params` merges the current switch state into
 *  the copy it returns, so a change to API_V1_ENABLED is never masked by the cache. */
let paramsCache = null;
export function params() {
  if (!paramsCache) paramsCache = Object.freeze({
    apiVersion: API_VERSION,
    network: 'mainnet-beta',
    genesisHash: MAINNET_GENESIS,
    programs: {
      pump: PUMP,
      pumpAmm: PUMP_AMM_PROGRAM_ID.toBase58(),
      pumpFees: PUMP_FEE_PROGRAM_ID.toBase58(),
      vault: VAULT.programId,
      jupiter: JUPITER_PROGRAM_ID.toBase58(),
      system: SystemProgram.programId.toBase58(),
      computeBudget: ComputeBudgetProgram.programId.toBase58(),
      token: TOKEN,
      token2022: TOKEN_2022_PROGRAM_ID.toBase58(),
      associatedToken: ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(),
    },
    mints: {
      wxmr: { mint: WXMR_MINT, decimals: WXMR_DECIMALS },
      wsol: { mint: WSOL_MINT, decimals: 9 },
      padToken: { mint: PAD_TOKEN.mint, symbol: PAD_TOKEN.symbol, decimals: COIN_DECIMALS },
    },
    accounts: { treasury: VAULT.wallets.treasury, vaultConfig: vaultConfigAddress(VAULT.programId).toBase58() },
    fees: {
      creatorFeeBps: VAULT.creatorFeeBps,
      maxCreatorFeeBps: MAX_CREATOR_FEE_BPS,
      split: SPLIT.map((s) => ({ bucket: s.k, bps: s.bps * VAULT.creatorFeeBps / CREATOR_FEE_BPS })),
      // The deployed v1 program still divides collected fees by 80/50/50/20 of 200.
      vaultSplitWeights: SPLIT.map((s) => ({ bucket: s.k, weight: s.bps })),
      rules: { ...SPLIT_RULES },
      launchFeeLamports: String(LAUNCH_FEE_LAMPORTS),
    },
    quoteAssets: PAIRS.map((p) => ({ id: p.id, symbol: p.label, mint: p.mint, decimals: p.decimals, available: p.available })),
    payeeKinds: PAYEE_KINDS.map((k) => ({ id: k.id, permanent: k.permanent, needsAddress: !!k.needsAddress, available: payeeAvailable(k.id) })),
    launchRules: { nameMaxBytes: 32, symbolPattern: '^[A-Z0-9]{1,10}$', descriptionMaxChars: 280 },
    trading: { maxSlippageBps: MAX_SLIPPAGE_BPS },
    computeCaps: { ...COMPUTE_CAPS },
    tradeComputeCaps: { ...TRADE_COMPUTE_CAPS },
    costCaps: {
      swapOverheadLamports: String(SWAP_OVERHEAD_CAP_LAMPORTS),
      legLamports: String(LEG_CAP_LAMPORTS),
      launchExtraLamports: String(LAUNCH_EXTRA_CAP_LAMPORTS),
    },
    rateLimits: LIMITS,
    apiKeys: {
      maxPerWallet: MAX_KEYS_PER_WALLET,
      timestampWindowSeconds: TIMESTAMP_WINDOW_SECONDS,
      header: 'Authorization: Bearer mcp_…',
      actions: ['create-key', 'list-keys', 'revoke-key <id>'],
      message: keyMessage({ action: '<action>', wallet: '<wallet>', timestamp: '<ISO 8601 UTC>', nonce: '<16-64 chars>' }),
    },
    features: {
      reads: 'live',
      builds: 'partial',
      leaderboards: 'not_ready',
      anyQuoteAssetLaunch: 'not_ready',
      graduatedPoolFeeClaim: 'not_ready',
      relay: 'none',
      apiKeys: 'live',
    },
  });
  return Object.freeze({ ...paramsCache, features: { ...paramsCache.features, apiEnabled: apiV1Status().enabled } });
}

/** A coin mint: a valid address that is not one of the quote assets. */
function coinMint(value) {
  const mint = address(value, 'mint');
  if (mint === WXMR_MINT || mint === WSOL_MINT) throw invalid('mint must be a coin, not a quote asset.');
  return mint;
}

const encodeCursor = (offset) => Buffer.from(`o${offset}`).toString('base64url');
function decodeCursor(c) {
  if (!c) return 0;
  const m = /^o(\d{1,6})$/.exec(Buffer.from(c, 'base64url').toString('utf8'));
  if (!m) throw invalid('cursor is not valid.');
  return Number(m[1]);
}

const SORTS = {
  new: (a, b) => (Date.parse(b.market.createdAt ?? 0) || 0) - (Date.parse(a.market.createdAt ?? 0) || 0),
  mcap: (a, b) => (b.market.marketCapUsd ?? -1) - (a.market.marketCapUsd ?? -1),
  volume: (a, b) => (b.market.volume24hUsd ?? -1) - (a.market.volume24hUsd ?? -1),
  change: (a, b) => (b.market.priceChange24hPct ?? -Infinity) - (a.market.priceChange24hPct ?? -Infinity),
};

/**
 * @param {object} deps
 * @param {() => import('@solana/web3.js').Connection} deps.rpc  only getMultipleAccountsInfo is used
 * @param {(pool: string) => Promise<{data: any[]}>} deps.gecko  GeckoTerminal pools/<pool>/trades JSON
 * @param {() => Promise<object>} deps.feeStatus  pad-token fee status (server/fees.mjs)
 * @param {typeof defaultFetchJson} [deps.fetchJson]
 * @param {() => Record<string,string>} [deps.jupiterHeaders]
 */
export function createReads({
  rpc, gecko, feeStatus,
  fetchJson = defaultFetchJson,
  jupiterHeaders = () => (process.env.JUPITER_API_KEY ? { 'x-api-key': process.env.JUPITER_API_KEY } : {}),
  now = () => Date.now(),
} = {}) {
  const cached = createCache({ now });
  const iso = (t) => new Date(t).toISOString();

  async function accounts(keys) {
    if (!rpc) throw new ApiError('unavailable', 'Solana RPC is not configured.');
    const out = [];
    try {
      for (let i = 0; i < keys.length; i += 100) {
        out.push(...(await rpc().getMultipleAccountsInfo(keys.slice(i, i + 100).map((k) => new PublicKey(k)), 'confirmed')));
      }
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError('upstream', 'Solana RPC did not answer.');
    }
    return out;
  }

  /** All wXMR-quoted coins with chain facts attached. Cached 30 s. */
  function coinUniverse() {
    return cached('coins', 30_000, async () => {
      const json = await fetchJson(DEX_LIST_URL(WXMR_MINT));
      const pairs = (Array.isArray(json?.pairs) ? json.pairs : []).filter(
        (p) => p.quoteToken?.address === WXMR_MINT && p.baseToken?.address && p.baseToken.address !== WXMR_MINT && !HIDDEN_MINTS.has(p.baseToken.address),
      );
      const best = [...bestPairs(pairs).values()];
      let infos = null;
      try { infos = await accounts(best.map((p) => bondingCurvePda(p.baseToken.address).toBase58())); } catch { infos = null; }
      const coins = best.map((p, i) => {
        const mint = p.baseToken.address;
        const curve = infos ? decodeCurve(infos[i], PUMP) : null;
        return {
          mint,
          name: p.baseToken.name ?? null,
          symbol: p.baseToken.symbol ?? null,
          image: p.info?.imageUrl ?? null,
          stage: curve ? (curve.complete ? 'graduated' : 'curve') : p.dexId === 'pumpfun' ? 'curve' : 'graduated',
          curveProgress: curve ? curveProgress(curve) : null,
          // No pump.fun curve at all (e.g. launched elsewhere) means it cannot be a pad coin.
          // null only when the chain could not be read.
          padRegistered: infos ? !!curve && curve.creator === coinAuthority(VAULT.programId, mint).toBase58() : null,
          market: marketOf(p),
        };
      });
      return { coins, chainRead: !!infos };
    });
  }

  /** All DexScreener pairs for one mint. Cached 30 s. */
  function tokenPairs(mint) {
    return cached(`pairs:${mint}`, 30_000, async () => {
      const json = await fetchJson(DEX_TOKEN_URL(mint));
      return (Array.isArray(json) ? json : []).filter((p) => p.baseToken?.address === mint);
    });
  }

  async function listCoins({ url }) {
    const q = query(url.searchParams, ['sort', 'stage', 'registered', 'limit', 'cursor']);
    const sort = oneOf(q.sort, 'sort', Object.keys(SORTS), 'new');
    const stage = oneOf(q.stage, 'stage', ['curve', 'graduated'], null);
    const registered = oneOf(q.registered, 'registered', ['true', 'false'], null);
    const limit = int(q.limit, 'limit', { min: 1, max: 100, fallback: 50 });
    const offset = decodeCursor(cursor(q.cursor));
    const { value, at, stale } = await coinUniverse();
    let list = value.coins;
    if (stage) list = list.filter((c) => c.stage === stage);
    if (registered) list = list.filter((c) => c.padRegistered === (registered === 'true'));
    list = [...list].sort(SORTS[sort]);
    const page = list.slice(offset, offset + limit);
    return {
      body: {
        data: page,
        next: offset + limit < list.length ? encodeCursor(offset + limit) : null,
        total: list.length,
        fetchedAt: iso(at),
        stale,
        partial: !value.chainRead,
        sources: ['dexscreener', 'solana-rpc'],
      },
      cacheSeconds: 10,
    };
  }

  async function getCoin({ path }) {
    const mint = coinMint(path.mint);
    const curvePda = bondingCurvePda(mint).toBase58();
    const coinPda = coinAuthority(VAULT.programId, mint).toBase58();
    const [pairsR, infosR] = await Promise.allSettled([tokenPairs(mint), accounts([curvePda, coinPda])]);
    if (pairsR.status === 'rejected' && infosR.status === 'rejected') throw infosR.reason;
    const pairs = pairsR.status === 'fulfilled' ? pairsR.value.value : null;
    const curve = infosR.status === 'fulfilled' ? decodeCurve(infosR.value[0], PUMP) : null;
    const record = infosR.status === 'fulfilled' ? decodeCoinRecord(infosR.value[1], VAULT.programId, mint) : null;
    const wxmrPairs = (pairs ?? []).filter((p) => p.quoteToken?.address === WXMR_MINT);
    const main = bestPairs(wxmrPairs).get(mint) ?? bestPairs(pairs ?? []).get(mint) ?? null;
    if (!curve && !main) {
      if (infosR.status === 'rejected' || pairsR.status === 'rejected') throw new ApiError('upstream', 'Could not read this coin right now.');
      throw new ApiError('not_found', 'No pump.fun curve or market pair exists for this mint.');
    }
    const padRegistered = infosR.status === 'fulfilled' ? !!curve && curve.creator === coinPda : null;
    return {
      body: {
        mint,
        name: main?.baseToken?.name ?? null,
        symbol: main?.baseToken?.symbol ?? null,
        image: main?.info?.imageUrl ?? null,
        stage: curve ? (curve.complete ? 'graduated' : 'curve') : main.dexId === 'pumpfun' ? 'curve' : 'graduated',
        quoteMint: curve ? (curve.quoteMint ?? WSOL_MINT) : main?.quoteToken?.address ?? null,
        padRegistered,
        curve: curve && {
          address: curvePda,
          progress: curveProgress(curve),
          complete: curve.complete,
          creator: curve.creator,
          virtualTokenReserves: String(curve.virtualTokenReserves),
          virtualQuoteReserves: String(curve.virtualQuoteReserves),
          realTokenReserves: String(curve.realTokenReserves),
          realQuoteReserves: String(curve.realQuoteReserves),
          tokenTotalSupply: String(curve.tokenTotalSupply),
        },
        vault: padRegistered ? { coin: coinPda, payee: record?.payee ?? null, payeeKind: record?.payeeKind ?? null } : null,
        market: main ? marketOf(main) : null,
        links: { pump: `https://pump.fun/coin/${mint}`, dexscreener: main ? marketOf(main).url : null },
        partial: pairsR.status === 'rejected' || infosR.status === 'rejected',
        fetchedAt: iso(now()),
        sources: ['solana-rpc', 'dexscreener'],
      },
      cacheSeconds: 5,
    };
  }

  async function getPools({ path, url }) {
    query(url.searchParams, []);
    const mint = coinMint(path.mint);
    const { value, at, stale } = await tokenPairs(mint);
    const data = value.map(marketOf).sort((a, b) => (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1));
    return { body: { data, fetchedAt: iso(at), stale, sources: ['dexscreener'] }, cacheSeconds: 15 };
  }

  async function getTrades({ path, url }) {
    const q = query(url.searchParams, ['limit']);
    const mint = coinMint(path.mint);
    const limit = int(q.limit, 'limit', { min: 1, max: 100, fallback: 50 });
    if (!gecko) throw new ApiError('unavailable', 'Trade data is not configured.');
    let pool = null;
    try { pool = bestPairs((await tokenPairs(mint)).value.filter((p) => p.quoteToken?.address === WXMR_MINT)).get(mint)?.pairAddress ?? null; } catch { pool = null; }
    // A pump.fun curve's market address is the curve account itself.
    pool ??= bondingCurvePda(mint).toBase58();
    let json;
    try { json = await gecko(pool); } catch (e) {
      if (e?.status === 429) throw new ApiError('unavailable', 'Trade source is rate limited. Retry shortly.', { retryAfter: 30 });
      throw new ApiError('upstream', 'Trade source did not answer.');
    }
    const data = [];
    for (const row of Array.isArray(json?.data) ? json.data : []) {
      const a = row?.attributes ?? {};
      const from = a.from_token_address, to = a.to_token_address;
      const buy = from === WXMR_MINT && to === mint, sell = from === mint && to === WXMR_MINT;
      if (!buy && !sell || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(String(a.tx_hash))) continue;
      const tokenUi = buy ? a.to_token_amount : a.from_token_amount;
      const quoteUi = buy ? a.from_token_amount : a.to_token_amount;
      data.push({
        signature: a.tx_hash,
        time: a.block_timestamp ?? null,
        side: buy ? 'buy' : 'sell',
        wallet: typeof a.tx_from_address === 'string' ? a.tx_from_address : null,
        tokens: uiToBase(tokenUi, COIN_DECIMALS),
        wxmr: uiToBase(quoteUi, WXMR_DECIMALS),
        volumeUsd: Number.isFinite(Number(a.volume_in_usd)) ? Number(a.volume_in_usd) : null,
      });
      if (data.length >= limit) break;
    }
    return { body: { data, next: null, pool, sources: ['geckoterminal'], note: 'Most recent trades only. Amounts are base units converted from the source\'s display decimals.' }, cacheSeconds: 15 };
  }

  /**
   * Where a coin's creator fees sit, and whether they can be claimed through the
   * vault today. One state machine, used by GET /coins/{mint}/fees, by
   * POST /claim/build and by the SDK, so the three can never disagree.
   *
   *   no_curve      the mint is not a pump.fun coin at all
   *   foreign_coin  a pump.fun coin launched somewhere else (its creator is not the vault PDA)
   *   other_quote   a pad coin whose quote asset is not wXMR (not split yet)
   *   on_curve      still on the curve: curve vault + collected can be claimed
   *   graduated     curve complete: pool vault cannot be claimed by mcp-vault yet
   *
   * A graduated curve keeps collecting into the curve vault (creator), and the
   * AMM pool fees land in ammCreatorVault(coin PDA), which mcp-vault has no
   * instruction to collect from (only the curve's collect_creator_fee_v2).
   */
  async function feeState(mint) {
    const coinPdaKey = coinAuthority(VAULT.programId, mint);
    const coinPda = coinPdaKey.toBase58();
    const wxmr = new PublicKey(WXMR_MINT);
    const where = {
      curveCreatorVault: getAssociatedTokenAddressSync(wxmr, creatorVaultPda(coinPdaKey), true, TOKEN_PROGRAM_ID).toBase58(),
      poolCreatorVault: getAssociatedTokenAddressSync(wxmr, ammCreatorVaultPda(coinPdaKey), true, TOKEN_PROGRAM_ID).toBase58(),
      collected: getAssociatedTokenAddressSync(wxmr, coinPdaKey, true, TOKEN_PROGRAM_ID).toBase58(),
    };
    const pool = canonicalPool(mint, wxmr).toBase58();
    const [curveInfo, ...rest] = await accounts([bondingCurvePda(mint).toBase58(), ...Object.values(where), pool]);
    const curve = decodeCurve(curveInfo, PUMP);
    const [vaultAmt, poolVaultAmt, collectedAmt] = rest.slice(0, 3).map((i) => tokenAmount(i, TOKEN) ?? 0n);
    // Un-swept buckets (v3 curve trades, v2 pool trades): claim/build sweeps the curve one first.
    const unsweptCurve = curve ? curve.unsweptCreatorFee : 0n;
    const poolInfo = rest[3];
    const unsweptPool = poolInfo && poolInfo.owner?.toBase58() === PUMP_AMM_PROGRAM_ID.toBase58() ? poolCreatorBucket(poolInfo.data) : 0n;
    const curveAmt = vaultAmt + unsweptCurve, poolAmt = poolVaultAmt + unsweptPool;
    const claimable = curveAmt + collectedAmt;
    const base = {
      mint, accounts: { coin: coinPda, ...where, pool }, quoteMint: WXMR_MINT, decimals: WXMR_DECIMALS,
      waiting: { curve: String(curveAmt), pool: String(poolAmt), collected: String(collectedAmt), total: String(claimable + poolAmt), unsweptCurve: String(unsweptCurve), unsweptPool: String(unsweptPool) },
    };
    if (!curve) return { ...base, state: 'no_curve', claimable: '0', complete: null };
    if (curve.creator !== coinPda) return { ...base, state: 'foreign_coin', claimable: '0', complete: curve.complete };
    if ((curve.quoteMint ?? WSOL_MINT) !== WXMR_MINT) return { ...base, state: 'other_quote', claimable: '0', complete: curve.complete };
    const state = curve.complete ? 'graduated' : 'on_curve';
    return { ...base, state, claimable: String(claimable), complete: curve.complete, _big: { curveAmt, poolAmt, collectedAmt, claimable } };
  }

  async function getFees({ path, url }) {
    query(url.searchParams, []);
    const mint = coinMint(path.mint);
    const s = await feeState(mint);
    if (s.state === 'no_curve') throw new ApiError('not_found', 'No pump.fun curve exists for this mint.');
    if (s.state === 'foreign_coin') throw new ApiError('not_found', 'This coin was not launched through the pad, so its creator fee is not split by the vault.');
    if (s.state === 'other_quote') throw new ApiError('refused', 'Only wXMR-quoted coins are split by the vault today.');
    return {
      body: {
        mint: s.mint,
        quoteMint: s.quoteMint,
        decimals: s.decimals,
        state: s.state,
        claimable: s.claimable,
        waiting: s.waiting,
        splitEstimate: (() => {
          // Same rounding as the program: liquidity (index 1) takes the remainder.
          // Only the claimable part is split; pool fees are not claimable yet.
          const parts = splitAmounts(BigInt(s.claimable), { deployer: SPLIT[0].bps, liquidity: SPLIT[1].bps, buyback: SPLIT[2].bps, platform: SPLIT[3].bps });
          return SPLIT.map((x, i) => ({ bucket: x.k, bps: x.bps, amount: String(parts[BUCKETS[i]]) }));
        })(),
        accounts: s.accounts,
        note: s.state === 'graduated'
          ? 'Graduated: fees in the curve vault and the coin PDA can be claimed; fees in the pool vault (waiting.pool) cannot be collected through the vault yet, so they are excluded from claimable and the split.'
          : 'Fees waiting in pump.fun creator vaults and in the coin PDA. Paid-out history is not indexed yet. The split estimate rounds down; the program decides the exact amounts.',
        fetchedAt: iso(now()),
        sources: ['solana-rpc'],
      },
      cacheSeconds: 10,
    };
  }

  async function jupiterLeg(inputMint, outputMint, amount, slippageBps) {
    const q = new URLSearchParams({ inputMint, outputMint, amount, slippageBps: String(slippageBps), swapMode: 'ExactIn', restrictIntermediateTokens: 'true' });
    const r = await fetchJson(`${JUPITER_QUOTE_URL}?${q}`, { headers: jupiterHeaders() });
    if (r?.inputMint !== inputMint || r?.outputMint !== outputMint || String(r?.inAmount) !== amount || !Array.isArray(r?.routePlan) || !r.routePlan.length
      || !/^[1-9]\d{0,19}$/.test(String(r?.outAmount)) || !/^[1-9]\d{0,19}$/.test(String(r?.otherAmountThreshold))) {
      throw new ApiError('upstream', 'Quote source returned a quote that does not match the request.');
    }
    return {
      inputMint, outputMint, inAmount: amount, outAmount: String(r.outAmount), minOut: String(r.otherAmountThreshold),
      priceImpactPct: Number.isFinite(Number(r.priceImpactPct)) ? Number(r.priceImpactPct) : null,
      venues: r.routePlan.map((s) => s?.swapInfo?.label).filter((l) => typeof l === 'string'),
    };
  }

  async function getQuote({ path, url }) {
    const q = query(url.searchParams, ['side', 'pay', 'receive', 'amount', 'slippageBps']);
    const mint = coinMint(path.mint);
    const side = oneOf(q.side, 'side', ['buy', 'sell']);
    if (side === 'buy' && q.receive !== undefined) throw invalid('Use pay, not receive, for a buy.');
    if (side === 'sell' && q.pay !== undefined) throw invalid('Use receive, not pay, for a sell.');
    const asset = side === 'buy' ? oneOf(q.pay, 'pay', ['WXMR', 'SOL'], 'WXMR') : oneOf(q.receive, 'receive', ['WXMR', 'SOL'], 'WXMR');
    const amount = baseUnits(q.amount);
    const slippageBps = int(q.slippageBps, 'slippageBps', { min: 1, max: MAX_SLIPPAGE_BPS, fallback: 100 });
    const hops = side === 'buy'
      ? (asset === 'SOL' ? [WSOL_MINT, WXMR_MINT, mint] : [WXMR_MINT, mint])
      : (asset === 'SOL' ? [mint, WXMR_MINT, WSOL_MINT] : [mint, WXMR_MINT]);
    const legs = [];
    let inAmount = amount;
    for (let i = 0; i + 1 < hops.length; i++) {
      const leg = await jupiterLeg(hops[i], hops[i + 1], inAmount, slippageBps);
      legs.push(leg);
      inAmount = leg.outAmount;
    }
    const last = legs.at(-1);
    // Two legs are two transactions. The second leg's real input is whatever the
    // first one delivers, so its minimum is scaled by the first leg's worst case.
    const minOutEstimate = legs.length === 1 ? last.minOut : String((BigInt(last.minOut) * BigInt(legs[0].minOut)) / BigInt(legs[0].outAmount));
    return {
      body: {
        mint, side, [side === 'buy' ? 'pay' : 'receive']: asset,
        amountIn: amount, amountOut: last.outAmount, minOutEstimate, slippageBps,
        transactions: legs.length, legs,
        quotedAt: iso(now()), sources: ['jupiter'],
      },
    };
  }

  async function getStats({ url }) {
    query(url.searchParams, []);
    const [coinsR, padR, feesR] = await Promise.allSettled([
      coinUniverse(),
      tokenPairs(PAD_TOKEN.mint),
      feeStatus ? feeStatus() : Promise.reject(new Error('not configured')),
    ]);
    const errors = {};
    let pad = null, padToken = null, padFees = null;
    if (coinsR.status === 'fulfilled') {
      const coins = coinsR.value.value.coins.filter((c) => c.mint !== PAD_TOKEN.mint);
      pad = {
        coins: coins.length,
        onCurve: coins.filter((c) => c.stage === 'curve').length,
        graduated: coins.filter((c) => c.stage === 'graduated').length,
        padRegistered: coinsR.value.value.chainRead ? coins.filter((c) => c.padRegistered).length : null,
        volume24hUsd: coins.reduce((n, c) => n + (c.market.volume24hUsd ?? 0), 0),
        fetchedAt: iso(coinsR.value.at),
        scope: 'Pairs quoted in wXMR, as listed by DexScreener. The pad token is excluded.',
      };
    } else errors.pad = 'Market list unavailable.';
    if (padR.status === 'fulfilled') {
      const main = bestPairs(padR.value.value.filter((p) => p.quoteToken?.address === WXMR_MINT)).get(PAD_TOKEN.mint);
      padToken = { mint: PAD_TOKEN.mint, symbol: PAD_TOKEN.symbol, market: main ? marketOf(main) : null };
    } else errors.padToken = 'Pad token market unavailable.';
    if (feesR.status === 'fulfilled') {
      const f = feesR.value;
      padFees = { treasury: f.treasury ?? null, sharing: !!f.sharing, waitingWxmr: f.waitingWxmr ?? null, treasuryWxmr: f.treasuryWxmr ?? null, canPush: !!f.canPush, reason: f.reason ?? null, checkedAt: f.checkedAt ?? null };
    } else errors.padFees = 'Pad token fee status unavailable.';
    if (!pad && !padToken && !padFees) throw new ApiError('upstream', 'No stats source answered.');
    return { body: { pad, padToken, padFees, errors, sources: ['dexscreener', 'solana-rpc'] }, cacheSeconds: 15 };
  }

  function getLeaderboard({ path }) {
    const board = oneOf(path.board, 'board', LEADERBOARDS);
    throw new ApiError('not_ready', `The ${board} leaderboard is not live yet.`);
  }

  return {
    params: ({ url }) => { query(url.searchParams, []); return { body: params(), cacheSeconds: 60 }; },
    listCoins, getCoin, getPools, getTrades, getFees, getQuote, getStats, getLeaderboard,
  };
}
