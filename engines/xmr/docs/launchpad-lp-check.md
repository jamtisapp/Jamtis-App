# Funded launchpad LP acceptance

`tools/launchpad-lp-check.mjs` runs the production Book and RpcWallet directly
against stagenet. It is not an HTTP/browser acceptance test, a simulated test,
or permission to use mainnet. The tool refuses any other configured network
before creating state. Both wallet networks and the book daemon are checked
before a transfer is submitted.

## Scope and budget

- A new token/XMR pool locks the default 30-bps base LP fee and the current
  dynamic parameters. Its creator publishes a key and pays the standard 1%
  creator part; an owner signature waives only the create fee.
- Seed: 0.001 sXMR. It becomes permanently locked pool depth, not a recoverable
  LP position. Separate LP deposit: 0.002 sXMR. Trading balance: 0.003 sXMR.
- Total deposits cannot exceed 0.006 sXMR. Allow another 0.0001 sXMR per
  funding transaction for the funding wallet's network cost.
- The minimum-buy override is 0.00001 sXMR, making the seed floor 0.001.
  Curve base price/slope are 1/1 atomic; the market opens directly as a pool.
  These scaled amounts are not a mainnet-size rehearsal. Fee percentages,
  volatility parameters and 10/15 confirmation depths are unchanged.
- The tool checks LP receipts, the 100/50/0% settings, share redemption into
  the LP key's balance and a token note, positions, ledger invariants and
  real-wallet liability coverage. Trading uses confirmed in-app deposits.

## Isolated wallets

Use a separate `monero-wallet-rpc` with `--stagenet --wallet-dir` and no wallet
open for the book (default loopback port 38116). Do not reuse a wallet backing
another book, even when its on-chain balance is zero. The tool creates
`lpfee-check`; it will not adopt or close a pre-opened wallet. On resumption
it verifies the wallet's primary address against its saved state.

The funding RPC defaults to loopback port 38084. Its accounts 0, 6 and 1 pay
the seed, LP deposit and trading deposit respectively. Each needs its amount
plus a 0.0001 sXMR network margin unlocked. These account numbers match the
existing test wallet, not arbitrary production wallets. No automatic faucet,
wallet sweep, mainnet transfer or withdrawal occurs.

```sh
node tools/load-guard.mjs --quiet --need 2
node tools/launchpad-lp-check.mjs run
```

Optional environment variables:

| Variable | Default |
|---|---|
| `XMRPAD_LPC_DIR` | `data/lpfee-check` |
| `XMRPAD_LPC_BOOK_RPC` | `http://127.0.0.1:38116/json_rpc` |
| `XMRPAD_LPC_FUNDER_RPC` | `http://127.0.0.1:38084/json_rpc` |
| `XMRPAD_LPC_LOG` | `docs/stagenet-run.md` |

## Resumption and evidence

The ignored state directory contains private trading seeds and the operator
key. Never upload it or commit it. Only the public `report.md` is evidence.
The runner appends its pass/fail table to the log only after all phases finish.
A partial report is not a funded acceptance pass.

An exclusive `run.lock` refuses concurrent runs. Normal errors release it.
After a machine/process crash, verify that the old process is gone before
removing that one stale lock file. Do not remove the database or payment state.

Before any transfer, an attempt is persisted. A lost response leaves it
unresolved; the runner stops rather than sending again. Reconcile the exact
destination/amount/account against the wallet's outgoing history, record the
confirmed transaction hash, then resume. Do not clear an ambiguous attempt
simply to retry it.

An interrupted trading phase similarly requires inspection of the signed
settings, `bal_buys`, `bal_sells` and `ac_events`. The tool does not replay
that phase automatically. Completed phases are skipped. Keep the starting
revision and the final tooling/receipt-fix commit with the run evidence:
the recorded starting revision alone does not describe uncommitted tooling.
