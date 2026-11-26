# mcp-vault — the Monerochanpad fee splitter

Takes the creator fee pump.fun pays on every trade of a coin launched on the pad
and splits it four ways on chain. Copies sapling.cash's split, 2.00% of trade:

| Bucket | % of trade | Paid to |
|---|---|---|
| deployer | 0.80% | the coin's recorded payee (wallet, holders, Monero fund) |
| liquidity | 0.50% | LP treasury wallet. Pairs added by hand, chosen by community vote |
| buyback | 0.50% | buyback wallet, which buys $MONEROCHAN and burns it |
| platform | 0.20% | the pad's revenue |

**$MONEROCHAN does not go through this program.** Launch it with the treasury
wallet as creator, so 100% of its own fee is revenue and none of it is burned.

## Enforced by the program, not by a key

1. Deployer share never below 0.80%. Checked on propose and again on apply.
2. Any change to the split **or a payout wallet** waits 48 hours. Anyone can apply it
   once ready. (sapling.cash applies both instantly.)
3. Fees move only with this program's PDA signature. `distribute` checks every
   destination token account against the config wallets and the coin's payee, so
   nobody can swap in their own account.
4. A coin can only be registered by the transaction that creates it (the new mint
   must sign), and only once.
5. Payee: only the current payee can redirect, and "holders" / "Monero fund" are
   permanent.

## Instructions

| Tag | Name | Caller |
|---|---|---|
| 1 | `init` (sets payout wallets) | admin, once |
| 2 | `propose` (split + wallets) | admin |
| 3 | `apply_pending` | anyone, after 48h |
| 4 | `register_coin` | launch transaction, mint signs |
| 5 | `set_payee` | current payee |
| 6 | `distribute` | anyone |
| 7 | `collect` (CPI into pump `collect_creator_fee_v2`, PDA signs) | anyone |

## Verified

- `cargo test`: **13 / 13** unit tests (split math, floors, rounding, delay, layout,
  hardcoded program IDs decode to the right addresses).
- `node tools/vault-live.mjs` against `solana-test-validator`: **18 / 18** live checks:
  PDA creation, PDA-signed split paying exactly 40/25/25/10, theft attempts refused
  (`WrongWallet`, `WrongPayee`), double register refused, unsigned register refused,
  payee permanence, floor refused even for admin, non-admin refused, 48h delay held.
- Binary: `target/deploy/mcp_vault.so`, **41,736 bytes**.

## Not verified

- **`collect` has never run.** It needs pump.fun on the cluster and a coin whose
  creator is our PDA. Test on devnet or with the first mainnet launch before
  trusting it.
- Not deployed anywhere but the local validator.
- No IDL; the website does not build these instructions yet.

## Deploy cost

≈ **0.58 SOL**: `solana program deploy` reserves 2x the binary (83,472 bytes) so it
can be upgraded later; rent = (83,472 + 173) × 6,960 lamports. A buffer account is
also funded during deploy and refunded after. Config is ~0.0027 SOL, each coin
record ~0.0014 SOL (paid by the launcher).

## Run

```bash
# WSL
cargo test --release --offline
cargo-build-sbf
bash tools/vault-validator.sh      # local validator with the program loaded
# Windows
node tools/vault-live.mjs
```