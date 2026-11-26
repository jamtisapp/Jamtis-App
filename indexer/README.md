# indexer: quote-mint coin census

Lists every Solana coin paired with one of our three quote mints:

| quote | mint | decimals |
|---|---|---|
| wxmr | `WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp` | 12 |
| zec | `A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS` | 8 |
| wnear | `3ZLekZYq2qkZiSpnSvabjit34tUkjSwD1JFuW9as9wBG` | 9 |

It only reads. It makes JSON-RPC reads and public HTTP API calls, and it never signs or sends a transaction.

```
node indexer/census.mjs                       # full run (incremental, upserts)
node indexer/census.mjs --resolve-budget-s 600   # cap the curve→mint step to 10 min
node indexer/census.mjs --resolve-limit 500   # or cap it by count
node indexer/census.mjs --skip-chain | --skip-apis
SOLANA_RPC_URL=https://mainnet.helius-rpc.com/?api-key=... RPC_RPS=20 node indexer/census.mjs
```

The run writes `indexer/data/census.sqlite` and `indexer/data/census.json`. `data/` is gitignored. Needs Node 22 or later (`node:sqlite`). The only dependency is `@solana/web3.js`, loaded from `engines/sol/node_modules` and used for PDA derivation and base58.

## Sources, in order of authority

1. **pump.fun bonding curves** (`6EF8…F6P`). `getProgramAccounts` filtered by the BondingCurve discriminator and `memcmp(83, quoteMint)`. Layout from `@pump-fun/pump-sdk/src/idl/pump.json`: complete @48, creator 49..81, quote_mint 83..115, creator_fee_bps u64 @115. Account sizes vary (124–166 bytes, realloc'd), so there is no `dataSize` filter.
   - **curve → mint.** The curve does not store its mint, and the PDA `["bonding-curve", mint]` only works in one direction. Mints are resolved in three ways, cheapest first:
     1. the PumpSwap pool `base_mint`, for graduated coins;
     2. mints the APIs already know, matched by PDA;
     3. the curve's own token accounts. A curve owns its quote ATA and its coin ATA, and the coin is the account whose `bondingCurvePda(mint) == curve`.
   - Step 3 costs one RPC call per curve, so two workers run on two methods (`getTokenAccountsByOwner`, plus `getProgramAccounts` with an owner memcmp) to double the public per-method limit. Results are cached in the `curves` table, so re-runs only resolve new curves. The most valuable curves go first (real quote reserves × USD).
2. **PumpSwap pools** (`pAMM…EA`). Pool discriminator plus `memcmp(75, quoteMint)`. Layout: base_mint 43..75, quote_mint 75..107, vaults @139/@171, coin_creator 211..243, creator_fee_bps @261. Liquidity is 2 × the quote vault in USD. Price is quote/base, and mcap is price × mint supply.
3. **GeckoTerminal** `tokens/{mint}/pools` (≤10 pages × 20, paced at about 23/min) and **DexScreener** `token-pairs/v1` (≤30 pairs) for Raydium, Meteora, Orca and the rest. These also provide `created_at` and 24h volume, which the chain cannot. Quote USD prices come from GeckoTerminal `simple/token_price`.

Merge rule: chain fields win, and the APIs fill the gaps. Rows are deduped on `(mint, pool)`. `sources` is the union across all runs. `first_seen` is never overwritten.

## Schema: `coins`

`mint, pool, quote, venue (pump-curve|pumpswap|raydium|meteora|orca|other), symbol, name, dex_id, complete, creator, creator_fee_bps, liquidity_usd, mcap_usd, volume_24h_usd, price_usd, counter_is_major, created_at, first_seen, last_checked, sources`

- `pool` is the curve address when venue is pump-curve.
- `counter_is_major=1` marks pairs such as wXMR/USDC, where the "coin" is SOL, USDC, USDT or another of our quote mints. `query.mjs` hides these by default.
- For curves, `liquidity_usd` is the real quote reserves; it is 0 once the curve is complete.

Other tables: `curves` holds every matching curve, with `mint` NULL until it is resolved, and `runs` holds one JSON report per run.

## Read API (`query.mjs`)

```js
import { listCoins, getCoin, summary } from '../indexer/query.mjs';
listCoins({ quote: 'wxmr', venue: 'pumpswap', sort: 'mcap' | 'liquidity' | 'volume' | 'newest' | 'oldest', page: 1, pageSize: 50, search: 'pepe' });
getCoin(mint);   // all pools/curves for a mint
summary();       // counts + last run report
```

## Launchpads (`pads.mjs`, `pad-rules.mjs`)

```
node indexer/pads.mjs     # ~8 min on public RPC + Jupiter lite-api; re-run after census.mjs
```

Writes `data/pads.sqlite` (a separate file, so it never locks `census.sqlite` while `census.mjs` runs). Tables: `pads` (per mint: Jupiter launchpad, partnerConfig, icon, holders, mcap, 5m/1h/24h change, 24h volume, dev), `launchlab_pools`, `platforms` (LaunchLab PlatformConfig names), `curve_state` (pump curve progress for New/Graduating).

Attribution, first match wins (`padOf` in `pad-rules.mjs`, applied at read time so rule changes need no re-run):

1. `chain:pump-curve`: the coin has a pump.fun curve on our quote → `pump`.
2. `chain:launchlab-platform`: a Raydium LaunchLab PoolState exists at PDA `["pool", mint, quote]` under `LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj`; its `platformId` (offset 173) points at a PlatformConfig whose `name` (offset 112, 64 bytes) is used as the pad name. Layout and seeds from raydium-sdk-V2 `src/raydium/launchpad/layout.ts` and `pda.ts`.
3. `jupiter`: Jupiter Tokens API v2 `launchpad` (`pump.fun`, `stonkfun`, `met-dbc`, `letsbonk.fun`, `jup-studio`, …) and `partnerConfig`.
4. `dex_id`: GeckoTerminal/DexScreener dex ids (`pump-fun`, `raydium-launchlab`, `meteora-dbc`, `stonkfun`).
5. `suffix`: vanity mint suffix `…pump` / `…bonk` (low confidence). Anything else is `other` ("Other DEX").

`query.mjs` `loadIndex(quote)` merges all of it into one row per coin (the `/api/trenches` shape plus `launchpad`), and `pageIndex` filters by pad and list and pages it; the server route is `GET /api/census` (`engines/sol/server/census.mjs`).

Meteora DBC configs are not named yet (no verified config → partner list), so DBC coins show as "Meteora DBC (other)" unless Jupiter names the launchpad.

## Known gaps

- **Curve creation time** is not on chain. `created_at` is filled only for coins the APIs list; every other row has `first_seen` only.
- **The APIs are capped.** GeckoTerminal returns at most 200 pools per quote mint, sorted by liquidity, and DexScreener returns at most 30. So long-tail non-pump pools on Raydium, Meteora and Orca can be missed. A full non-pump census needs per-program `getProgramAccounts` scans on those AMMs (with a paid RPC).
- **The first run is slow on public RPC.** Resolving about 16k curves at about 7 req/s takes about 40 min. Use `SOLANA_RPC_URL` with a higher `RPC_RPS` to speed it up.
