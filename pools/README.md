# Jamtis treasury pools: Meteora DAMM v2, compounding, vesting-locked (devnet)

Tooling for ENGINEERING-SPEC §5d: protocol-owned Meteora DAMM v2 pools TOKEN/wXMR (main), TOKEN/ZEC and
TOKEN/wNEAR (side), with **collect fee mode = Compounding**, a configurable `compounding_fee_bps`, and the
treasury position **vesting-locked (cliff + periodic)** instead of permanently locked.

**Devnet only.** `lib.mjs#connect()` refuses any RPC URL that does not contain `devnet`. Nothing here has
touched mainnet. All mints are devnet stand-ins.

## Dependencies (pools/package.json only)

| Package | Why |
|---|---|
| `@meteora-ag/cp-amm-sdk` **1.5.1** | Latest published (checked `npm view`, 8 Nov 2026). Exposes `CollectFeeMode.Compounding = 2`, `poolFees.compoundingFeeBps`, `lockPosition({ innerPosition: true })` (inner vesting), `permanentLockPosition`, `getQuote2` with the compounding/claiming fee split. Every call used here was checked against `node_modules/@meteora-ag/cp-amm-sdk/dist/index.d.ts` and the bundled IDL. The prior DMNO devnet work used 1.1.7 (no compounding) in scripts and 1.5.1 in its app. |
| `@solana/web3.js` ^1.95 | Connection, transactions. Same major the SDK requires (peer). |
| `@solana/spl-token` ^0.4.8 | Creating the stand-in mints and minting balances. Same major the SDK requires. |

`bn.js` is imported but comes with the SDK (its own dependency); not added separately.

## Commands

```bash
cd pools && npm install
node setup.mjs [--fund-from <devnet-keypair.json> --fund-sol 0.35]   # keypair, SOL, 4 stand-in mints
node create-pool.mjs [--pool xmr|zec|near|all] [--compounding-bps 5000] [--fee-bps 100]
node lock.mjs [--pool all] [--percent 90] [--cliff-seconds 900] [--periods 3] [--period-seconds 300]
node lock.mjs --pool xmr --permanent [--percent 10] [--execute]     # permanent option: simulated unless --execute
node add-liquidity.mjs [--pool all] [--b-amount 1]                  # adds at pool ratio, into the unlocked bucket
node prove-locks.mjs [--pool xmr]                                   # P1-P4, run BEFORE the cliff
node prove-locks.mjs [--pool xmr] --after-cliff                     # P5
node swap-sim.mjs [--rounds 2] [--size-bps 100] [--no-arb]
node report.mjs [--pool all] [--json]
```

- The throwaway keypair is `pools/.devnet/keypair.json` (gitignored by `pools/.gitignore`).
- `devnet-state.json` holds public addresses, the tx log and proof results (no secrets). `report-latest.json` is the last `report --json`.
- The public devnet RPC faucet now answers `410 Gone` ("RPC faucet is closed"), so `setup.mjs` can move devnet
  SOL from another local devnet keypair (`--fund-from`). Run used 0.35 devnet SOL from `~/.config/solana/id.json`;
  0.06 SOL was spent in total (balance 0.35 → 0.290; pool creation ≈ 0.02 SOL each, mostly rent). Set `DEVNET_RPC` to a keyed devnet RPC to avoid 429s.

## What was built on devnet (8 Nov 2026)

Payer `4Z1jPvwub7XaXAfEXS1apdD5EneKuhmWeCqBCrm4dRF3`. Program `cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG` (DAMM v2).

| Stand-in mint | Address | Decimals |
|---|---|---|
| TOKEN | [`B2ZLx9Hr…cPZXF`](https://explorer.solana.com/address/B2ZLx9Hr5we14XTvd9FW1yUvwFbcgKTWLvDXdA6cPZXF?cluster=devnet) | 6 |
| wXMR-dev | [`4EkdSZ98…LeEzA1`](https://explorer.solana.com/address/4EkdSZ9873n9QhjMcBfcqAFSje8wGbryAVM8orLeEzA1?cluster=devnet) | 8 |
| ZEC-dev | [`DHy4repJ…C7GsQ`](https://explorer.solana.com/address/DHy4repJpbsD1nrGTGP2khXjmRpBGhRVXdjiAnbC7GsQ?cluster=devnet) | 8 |
| wNEAR-dev | [`9QDFYtLD…LCmE`](https://explorer.solana.com/address/9QDFYtLDBfTcJ5LEntio4dmqzyMKEX1dPWRpRiAGLCmE?cluster=devnet) | 8 |

| Pool (A = TOKEN, B = quote) | Pool address | Create tx | Inner-vesting lock tx |
|---|---|---|---|
| TOKEN/wXMR (main), seed 1,000,000 : 10 | [CeAaYiHg…7h66](https://explorer.solana.com/address/CeAaYiHgQgjseG4GEQufEmycnBABoAHmuDrzP45H7h66?cluster=devnet) | [37P5LRyN…](https://explorer.solana.com/tx/37P5LRyNsxh2EttkjxB4Y8fenKDF1sfYj1CfPeqaxWUuwyhxy91eWzbLkB38wLr5teD2mzJ4HsV9LnZPjkj88bSB?cluster=devnet) | [2sxXP9u1…](https://explorer.solana.com/tx/2sxXP9u1HWvhMwYWs7JLM4exgtVu2fCUWDrvHrDJPKdsUvSYYv77eLfXDSDkes7q3Bsm2YP6QuQzn1Pea3NSb3pQ?cluster=devnet) |
| TOKEN/ZEC (side), seed 1,000,000 : 70 | [8wPcDoqM…kZLr](https://explorer.solana.com/address/8wPcDoqMtJksNoiN2TrjovSKbgRFhoADQwVMizqRkZLr?cluster=devnet) | [63ctBUVC…](https://explorer.solana.com/tx/63ctBUVCtMHgKCmVsTzteNTcxGwqP7CWusAbQawgo1YYrP2KKTRuCAEb9oqFLYSVjN4PaQsbidcaCmJj9SYbGgBm?cluster=devnet) | [4T6GPRrE…](https://explorer.solana.com/tx/4T6GPRrECSrguFZdxG96H612tjSbCoNSsN4i4EaVGLj77MfJLc8XLJA5pLycVBpumRjBx2M9p33KuNEGkkGQRoWs?cluster=devnet) |
| TOKEN/wNEAR (side), seed 1,000,000 : 1,000 | [CAiM6GuX…Gczg](https://explorer.solana.com/address/CAiM6GuXuzwovXysT5V7oA1itzb9cqZninwXjv5GNczg?cluster=devnet) | [2KBFSnH9…](https://explorer.solana.com/tx/2KBFSnH9h47WhZ66hvBTchYS16jo8dx1jCWsvNaQKqwxLPLSWPFqtpHLvSnpTAJ2imcazCLymJSeTchVwBQhJRW8?cluster=devnet) | [4bCrzbxS…](https://explorer.solana.com/tx/4bCrzbxSpBk2xHXznJkmNWqdM9DVtKXsNjuwMXcMhG9dMsxy5fDyFBre6uLZYLRqxMUhqS54GrwQRiUZDdJt5Sce?cluster=devnet) |

All three: customizable pool, `collectFeeMode = Compounding`, `compounding_fee_bps = 5000`, base fee 100 bps
(flat fee-time-scheduler), activation by timestamp. Read back from chain by `report.mjs`: mode Compounding,
compounding 5000 bps, **protocol share 20% of the fee** (set by Meteora for customizable pools), measured
effective fee 100.0 bps from a live quote.

Lock (all three, demo timings): 90% of the position's liquidity under inner vesting, cliff +15 min releasing 25%
of the locked amount, then 3 × 25% every 5 min. The remaining 10% stays unlocked. The permanent-lock option was
**simulated only** (`sim ok`), so the demo liquidity stays retrievable.

## Proofs (TOKEN/wXMR pool)

Rejected attempts were sent with preflight skipped so the failure is on chain with a signature.

| # | Claim | Result | Tx |
|---|---|---|---|
| P1 | Locked liquidity cannot be withdrawn before the cliff | Withdraw of all unlocked + half the vesting liquidity **rejected**: `InsufficientLiquidity (6023)` at `ix_remove_liquidity.rs:123`. Position unchanged. | [4ndMp4UD…](https://explorer.solana.com/tx/4ndMp4UD8MRBG9jvzJvnvCk6Tj8ZNznDPqjqeCzkMM9sGo4dwtxAmAMguqHzkgprZYFm9Z8P6xeePQ38hTouTLyX?cluster=devnet) |
| P2 | Liquidity can be added to the locked position anytime | Added 0.5 wXMR-dev + matching TOKEN. Unlocked +29,166,863,236,298,755,443,088,822,826; vesting liquidity unchanged. | [63NgWPq7…](https://explorer.solana.com/tx/63NgWPq79eG2PvbY4ew7dCDEwqMVcfa4qibTkjWVVD3qT5mRQqcSQK15WHKWJvVtPxeu9he5T6p2WKK3Pgy5GM4z?cluster=devnet) |
| P3 | The unlocked part stays withdrawable while the rest is locked | Withdrew exactly the P2 liquidity; vesting unchanged. | [2gVhap5j…](https://explorer.solana.com/tx/2gVhap5jwvJMi3NaqYccdk3QmJMSj5HQq6mm7yUt3is4oyJQUUFBQqVKXUoEnE5uGvXjZfWWmjB67EDC6tXcKE6C?cluster=devnet) |
| P4a | Schedule cannot be shortened (inner vesting) | Re-lock with cliff +10 s **rejected**: `InvalidVestingAccount (6024)` at `ix_lock_inner_position.rs:48` (a position holds one inner schedule). | [5N1vacQ9…](https://explorer.solana.com/tx/5N1vacQ9stif4iZbGHmBWSsCcytVjKmJt4fhi7dxoBfXqvNWY7VoqH5uUfR9MtJUxNws5PhmVupaHUXz5fTpbXkS?cluster=devnet) |
| P4b | …nor by moving locked liquidity under a new, shorter vesting account | **Rejected**: `InsufficientLiquidity (6023)` at `state/position.rs:165` (locks draw only from unlocked liquidity). Cliff and vesting liquidity unchanged afterwards. | [4EvjHba4…](https://explorer.solana.com/tx/4EvjHba44JwYMBSAm9vb5rqGxsNMuiebNJwLXTDkFjecthg49VsG5d2x4VEpVonyjdcijBELB7hVtu2ewypNPZsJ?cluster=devnet) |
| P5 | After the cliff, the released liquidity is retrievable | Withdrew exactly the cliff release (131,250,884,148,292,657,835,434,791,358); `total_released_liquidity` updated, vesting fell by the same amount. | [4yH2Kc3d…](https://explorer.solana.com/tx/4yH2Kc3dTp4byHkyQnnyUAenRjMZm5YdRaddVfUd5gysWwtnWXkMUBHtWosjy3roQqHPzmEG4gWUcquBB4p9vCVx?cluster=devnet) |

There is no instruction to edit or shorten an existing schedule (checked against the SDK IDL: only
`lock_position`, `lock_inner_position`, `permanent_lock_position`, `refresh_vesting`). Tooling-wise the
schedule can only be made longer by locking more unlocked liquidity under a later schedule.

### Fees compound into reserves

`swap-sim.mjs`: 2 round trips per pool at 1% of the B reserve, a 5% "shock" buy in the wXMR pool, then two
arbitrage trades (buy TOKEN in the ZEC / wNEAR pool, sell in the wXMR pool), sized by a quote search at the
reference rates 1 wXMR = 7 ZEC = 100 wNEAR. 17 swaps (wXMR 7, ZEC 5, wNEAR 5), all signatures in `devnet-state.json`. Example txs: round trip
[2xeQCKGq…](https://explorer.solana.com/tx/2xeQCKGqV5HGCji7NSG8dQ3McwezBJCZG7cPkFGQoTMxpH74g6PGwXurahgVR7s8MjJyUsx5rxTjV2w1Y6ayXag4?cluster=devnet),
shock [ZrZ837ar…](https://explorer.solana.com/tx/ZrZ837arF3r4yP5CJwgDjBZDyGHWiVRuswkH4ZQ5VQEDWJpvgsWcb9261SGa4Fvn9mCtWi1NXuiZvwnVYUCypds?cluster=devnet),
arb ZEC→wXMR [aN7q1CxB…](https://explorer.solana.com/tx/aN7q1CxBLXWNjj7mCRSnZqmwoReuaguzbDyG1E6jqJXY9rYh6PxD4CX7HamXLuXswXhrAtV3bhNVYxFHkqgR9cJ?cluster=devnet) +
[2MVAqAcF…](https://explorer.solana.com/tx/2MVAqAcFRVEWrGQYyhT6j5G8B19hq47PuqymdqHN3qE21ABst6hUdBNRfjw6k4D9gvNu4xCMSiX99hxtXsq3SipM?cluster=devnet),
arb wNEAR→wXMR [2XUs7yXq…](https://explorer.solana.com/tx/2XUs7yXqnvQw2DJWcAEVZbnxE3Q5p14Vdp1VNhbrSfM1iEFcjF6Uqjak7aRKfCpF1XqGxgm5Ge1TPwcMzgUkt9AS?cluster=devnet) +
[4hq7MTcK…](https://explorer.solana.com/tx/4hq7MTcKkTqjpvFrfwGpUfEELa8xLkbkUY8pRdY7RMnZSDm3hhg9Dvwxa8KqjsnaswTmdpghUAuojc7SSp2jrpKu?cluster=devnet).

Measured (chain reads, `report.mjs`):

| Pool | Liquidity L across swaps | a·b·2¹²⁸ / L² (1.0 at creation) | LP fee total (B) | Compounded into reserves | Claimable | Protocol |
|---|---|---|---|---|---|---|
| TOKEN/wXMR | unchanged | 1.000000001 → **1.000466930** | 0.00960393 wXMR | 0.00480196 | 0.00480197 | 0.00240095 |
| TOKEN/ZEC | unchanged | 1.000000000 → **1.000234960** | 0.03321109 ZEC | 0.01660554 | 0.01660555 | 0.00830275 |
| TOKEN/wNEAR | unchanged | 1.000000000 → **1.000196077** | 0.39443097 wNEAR | 0.19721548 | 0.19721549 | 0.09860772 |

How to read it: in a compounding pool reserves satisfy a·b = L²/2¹²⁸ at creation and swaps never change L, so
the only thing that can raise a·b/L² is fee token B added straight to reserves. The chain's `metrics.total_lp_b_fee`
split 50/50 by `compounding_fee_bps` matches the per-swap ledger summed from `getQuote2` to within 1 base unit
(e.g. wXMR 0.00480196 vs 0.00480196). The claimable half sits as unclaimed position fees (wXMR position: 0.00480196).
After P5 withdrew 25% of the locked liquidity, the growth factor stayed at 1.000466930: a withdrawal takes its
pro-rata share of reserves, compounded fees included.

The arbitrage legs pulled the three TOKEN prices back together (in wXMR terms: 1.1018e-5 / 1.0002e-5 / 1.0002e-5
after the shock, 1.0394e-5 / 1.0392e-5 / 1.0191e-5 after the arbs) and every leg paid the 1% fee into the pools.

## What changes for mainnet

1. **Real mints.** TOKEN = the Jamtis token; B side = the real wXMR, ZEC (`A7bdi…vQXaS` in the spec) and wNEAR
   (`3ZLek…9wBG`) mints. The spec abbreviates the addresses; take full mints from the token registry and check
   each mint's program (SPL vs Token-2022) and extensions before creating pools (pass `tokenBInfo` to
   `preparePoolCreationParams` / quotes if Token-2022 with transfer fees). Keep TOKEN as **token A** so fees
   collect in the privacy coin (B).
2. **Ownership via Squads.** The position NFT must end up in the treasury Squads vault with a non-zero timelock.
   Either create the pool with `creator`/NFT owner = vault through a Squads proposal, or create from a hot key and
   transfer the position NFT (Token-2022, amount 1, account = `derivePositionNftAccount(nft)`) to the vault in the
   same session, then do the vesting `lock` as a vault transaction. `add-liquidity`, `lock`, fee claims and
   withdrawals then all need vault signatures. `report.mjs` prints the NFT holder so this can be checked.
3. **Lock timings and amounts.** Demo used cliff 15 min + 3 × 5 min. Mainnet: cliff and periods in months (owner
   decision), `--percent` of liquidity locked, and seed amounts from the vault v2 liquidity bucket at real prices.
   Seed ratios must match the market price at creation or arbitrage takes the difference.
4. **compounding_fee_bps / base fee.** Fixed at creation (only Meteora's operator can update it). 5000 and 100 bps
   were demo choices. Customizable pools also pay a 20% protocol share of the fee (measured above).
5. **Front-running the pool address.** Customizable pools derive one address per mint pair
   (`deriveCustomizablePoolAddress(tokenA, tokenB)`), so if someone creates TOKEN/wXMR first with other settings,
   that address is taken. Create the three pools in the same launch window, or use a config-based pool.
6. **RPC.** Use a keyed RPC; the public endpoints rate-limit (`429`) and devnet's faucet is closed.
7. **Permanent lock** stays off by default (spec §5d). `lock.mjs --permanent --execute` is irreversible.
