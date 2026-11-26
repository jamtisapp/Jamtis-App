// Hand-written types for @monerochanpad/sdk. Amounts are base-unit integers as strings.

export declare const API_PREFIX: '/api/v1';
export declare const ROUTES: ReadonlyArray<readonly ['GET' | 'POST', string]>;

export type ErrorCode =
  | 'invalid_param' | 'unauthorized' | 'forbidden' | 'not_found' | 'method_not_allowed' | 'payload_too_large'
  | 'unsupported_media_type' | 'refused' | 'rate_limited' | 'internal' | 'not_ready' | 'upstream' | 'unavailable'
  | 'network' | 'timeout' | 'http_error' | 'bad_response';

export declare class ApiError extends Error {
  status: number;
  code: ErrorCode;
  retryAfter: number | null;
}

export declare function keyMessage(m: { action: string; wallet: string; timestamp: string; nonce: string }): string;
export declare function base58(bytes: ArrayLike<number>): string;

export type Address = string;
export type BaseUnits = string;

export interface Market {
  pair: Address; venue: string; quoteMint: Address | null; quoteSymbol: string | null;
  priceUsd: number | null; marketCapUsd: number | null; liquidityUsd: number | null; volume24hUsd: number | null;
  priceChange24hPct: number | null; txns24h: number | null; createdAt: string | null; url: string | null;
}
export interface CoinSummary {
  mint: Address; name: string | null; symbol: string | null; image: string | null;
  stage: 'curve' | 'graduated'; curveProgress: number | null; padRegistered: boolean | null; market: Market;
}
export interface CoinList { data: CoinSummary[]; next: string | null; total: number; fetchedAt: string; stale: boolean; partial: boolean; sources: string[] }
export interface CoinDetail {
  mint: Address; name: string | null; symbol: string | null; image: string | null; stage: 'curve' | 'graduated';
  quoteMint: Address | null; padRegistered: boolean | null;
  curve: null | { address: Address; progress: number; complete: boolean; creator: Address; virtualTokenReserves: BaseUnits; virtualQuoteReserves: BaseUnits; realTokenReserves: BaseUnits; realQuoteReserves: BaseUnits; tokenTotalSupply: BaseUnits };
  vault: null | { coin: Address; payee: Address | null; payeeKind: 'wallet' | 'holders' | 'moneroFund' | 'unknown' | null };
  market: Market | null; links: Record<string, string | null>; partial: boolean; fetchedAt: string; sources: string[];
}
export interface Trade { signature: string; time: string | null; side: 'buy' | 'sell'; wallet: Address | null; tokens: BaseUnits | null; wxmr: BaseUnits | null; volumeUsd: number | null }
export interface Fees {
  mint: Address; quoteMint: Address; decimals: number;
  /** on_curve: claimable now. graduated: pool fees are visible but not claimable through the vault yet. */
  state: 'on_curve' | 'graduated';
  /** Curve vault + collected. */
  claimable: BaseUnits;
  waiting: { curve: BaseUnits; pool: BaseUnits; collected: BaseUnits; total: BaseUnits };
  splitEstimate: { bucket: string; bps: number; amount: BaseUnits }[]; accounts: Record<string, Address>; note: string; fetchedAt: string; sources: string[];
}
export interface QuoteLeg { inputMint: Address; outputMint: Address; inAmount: BaseUnits; outAmount: BaseUnits; minOut: BaseUnits; priceImpactPct: number | null; venues: string[] }
export interface Quote {
  mint: Address; side: 'buy' | 'sell'; pay?: 'WXMR' | 'SOL'; receive?: 'WXMR' | 'SOL';
  amountIn: BaseUnits; amountOut: BaseUnits; minOutEstimate: BaseUnits; slippageBps: number; transactions: 1 | 2; legs: QuoteLeg[]; quotedAt: string; sources: string[];
}
export interface Params {
  apiVersion: '1'; network: 'mainnet-beta'; genesisHash: string;
  programs: Record<'pump' | 'pumpAmm' | 'pumpFees' | 'vault' | 'jupiter' | 'system' | 'computeBudget' | 'token' | 'token2022' | 'associatedToken', Address>;
  mints: { wxmr: { mint: Address; decimals: number }; wsol: { mint: Address; decimals: number }; padToken: { mint: Address; symbol: string; decimals: number } };
  accounts: { treasury: Address; vaultConfig: Address };
  fees: { creatorFeeBps: number; maxCreatorFeeBps: number; split: { bucket: string; bps: number }[]; rules: Record<string, unknown>; launchFeeLamports: BaseUnits };
  computeCaps: { maxUnitLimit: number; maxMicroLamportsPerUnit: number };
  tradeComputeCaps: { maxUnitLimit: number; maxMicroLamportsPerUnit: number; maxPriorityLamports: number };
  [k: string]: unknown;
}

export interface BuildTransaction { transaction: string; signers: Address[]; lastValidBlockHeight: number; size: number }
export interface Build<K extends string = string, E = Record<string, unknown>> {
  buildId: string; kind: K; transactions: BuildTransaction[];
  simulation: { ok: true; solCostLamports: BaseUnits | null; unitsConsumed: number | null };
  expected: E; intent: Record<string, unknown>; expiresAt: string;
}
export interface LaunchRequest { wallet: Address; mint: Address; name: string; symbol: string; uri: string; quote?: 'wxmr'; payee?: { kind: 'self' } | { kind: 'wallet'; address: Address } | { kind: 'holders' } | { kind: 'monero-fund' } }
export interface TradeRequest { wallet: Address; mint: Address; side: 'buy' | 'sell'; pay?: 'WXMR' | 'SOL'; receive?: 'WXMR' | 'SOL'; amount: BaseUnits; slippageBps?: number; step?: 1 | 2 }
export interface ClaimRequest { wallet: Address; mint: Address }
export interface FeesPushRequest { wallet: Address }
export type TradeBuild = Build<'trade', { inputMint: Address; outputMint: Address; inAmount: BaseUnits; outAmount: BaseUnits; minOut: BaseUnits; venues: string[]; step: { n: number; of: number }; note: string | null }> & { next: TradeRequest | null };

export type SignMessage = (message: Uint8Array) => Promise<Uint8Array | { signature: Uint8Array }>;
export interface ApiKeyInfo { id: string; prefix: string; label: string | null; createdAt: string; usesSinceRestart: number; lastUsedAt: string | null }

export declare class MonerochanPad {
  constructor(opts?: { baseUrl?: string; apiKey?: string; fetch?: typeof fetch; timeoutMs?: number });
  params(): Promise<Params>;
  openapi(): Promise<Record<string, unknown>>;
  stats(): Promise<Record<string, unknown>>;
  leaderboard(board: 'launchers' | 'traders' | 'holders'): Promise<never>;
  coins: {
    list(q?: { sort?: 'new' | 'mcap' | 'volume' | 'change'; stage?: 'curve' | 'graduated'; registered?: 'true' | 'false'; limit?: number; cursor?: string }): Promise<CoinList>;
    all(q?: { sort?: 'new' | 'mcap' | 'volume' | 'change'; stage?: 'curve' | 'graduated'; registered?: 'true' | 'false'; limit?: number }): AsyncGenerator<CoinSummary>;
    get(mint: Address): Promise<CoinDetail>;
    pools(mint: Address): Promise<{ data: Market[]; fetchedAt: string; stale: boolean; sources: string[] }>;
    trades(mint: Address, q?: { limit?: number }): Promise<{ data: Trade[]; next: null; pool: Address; sources: string[] }>;
    fees(mint: Address): Promise<Fees>;
    quote(mint: Address, q: { side: 'buy' | 'sell'; pay?: 'WXMR' | 'SOL'; receive?: 'WXMR' | 'SOL'; amount: BaseUnits; slippageBps?: number }): Promise<Quote>;
  };
  build: {
    launch(body: LaunchRequest): Promise<Build<'launch'>>;
    trade(body: TradeRequest): Promise<TradeBuild>;
    claim(body: ClaimRequest): Promise<Build<'claim'>>;
    feesPush(body: FeesPushRequest): Promise<Build<'feesPush'>>;
  };
  keys: {
    create(o: { wallet: Address; signMessage: SignMessage; label?: string }): Promise<ApiKeyInfo & { key: string; wallet: Address; note: string }>;
    list(o: { wallet: Address; signMessage: SignMessage }): Promise<{ wallet: Address; data: ApiKeyInfo[]; maxPerWallet: number }>;
    revoke(o: { wallet: Address; signMessage: SignMessage; id: string }): Promise<{ id: string; revokedAt: string }>;
  };
}
