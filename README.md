# Jamtis

[Official app](https://jamtis.cash) · [Documentation](https://jamtis.cash/jamtis/docs.html) · [X](https://x.com/JamtisApp) · [Repository](https://github.com/jamtisapp/Jamtis-App)

Monero-first markets. Pump.fun launches.

Jamtis launches tokens through pump.fun on Solana, with three quote markets: **wXMR (default), ZEC and wNEAR**. Monero is the primary asset and brand focus. These are three asset markets on Solana, not native launches on three different blockchains. Not affiliated with the Monero Project.

The initial release lists pump.fun-origin tokens, including graduated pools. Markets, Terminal, chart routes and watchlists use that scope. There is no multi-launchpad selector. Raydium LaunchLab and Meteora DBC launches are outside this release; existing indexing and swap-routing infrastructure remains available for later expansion. A secondary pool on another DEX does not change a token's pump.fun origin.

Wallet connections, charts, trade reviews, swaps, holder-reward choices and optional creator-fee sharing remain part of the product. Native Monero wallet/swap work remains separate from pump.fun issuance. Solana transactions are public; the Jamtis name and privacy controls do not make them private.

Status: **integration preview**. The embedded Monerochan-derived Solana backend serves the Jamtis app and its transaction APIs. Mainnet reads, metadata upload and unsigned launch/swap simulations are verified. Funded launch, buy, sell, recovery and fee-collection acceptance remain outstanding. Native-XMR production readiness is separate. Public source availability does not mean audited or production-ready financial software.

| Path | What | Source |
|---|---|---|
| `engines/xmr` | Native-XMR engine (custodial ledger, curve, AMM, receipts, swaps) | `xmrpad` @ `1154be8` + working tree, 7 Nov 2026 |
| `engines/sol` | Solana pad server, client, Pump/Jupiter builders | `monerochan-launchpad` (parent repo @ `a7afc73` + working tree) |
| `program` | Fee splitter vault v2 (Pinocchio), not deployed | `monerochanpad-v2/programs/mcp-vault` |
| `docs` | Public integration and release documentation | |

This repository starts with a current-source snapshot. Internal operational documents, publishing automation and historical project commits are not part of the public release. The original projects remain separate.

Excluded from the copy on purpose: wallets, keys, `.env`, runtime data, game art, node_modules, build output.

## Run the integrated app

Requires Node.js 24 or newer:

```sh
npm --prefix engines/sol ci
npm start
```

This builds the wallet transaction bundle and serves Jamtis at `http://localhost:5187/app`; `/` redirects there. Set `PORT` to choose another port. The app uses the embedded backend on the same origin, not the prototype preview servers. See [release configuration](docs/PUBLIC-RELEASE.md) for environment variables and current boundaries.

New Solana launches offer 0.5% or 1% creator fees. The ceiling is rechecked against Pump before launch. Existing higher-fee coins keep their historical accounting. Creator fees are not total trading costs.

## Run tests
```
cd engines/xmr && npm test
cd engines/sol && npm ci && npm test
cd program && cargo test --locked
```

Third-party: `engines/sol/third_party/sapling` is MIT (`@saplingcash/sdk@0.1.0`), licence kept.
