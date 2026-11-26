# Public integration preview

The official app is https://jamtis.cash. This source snapshot contains the Jamtis
web interface, integrated Solana backend, tests, and separate native-XMR and vault
research implementations. Only the integrated Solana app is the deployed product.

## Configuration

Use Node.js 24 or newer. Install the locked dependencies with
`npm --prefix engines/sol ci`, then run `npm start` at the repository root.
Copy `engines/sol/.env.example` to `engines/sol/.env` for local configuration.
Never commit populated environment files or wallet keys.

- `SOLANA_RPC_URL`: Solana mainnet RPC; an authenticated endpoint is recommended.
- `PINATA_JWT`: server-side metadata upload credentials.
- `JUPITER_API_KEY`: authenticated routing quota. Public routing may work without
  it, but is rate-limited and is not a guaranteed production quota.
- `AGENT_READS_ENABLED=1`: optional public, read-only agent input endpoints. Helius
  DAS reads require a configured HTTPS `mainnet.helius-rpc.com` RPC endpoint.
- `PORT`: defaults to 5187 locally; use the deployment provider's assigned port.

The root Dockerfile is the integrated deployment entry point. Runtime databases,
census snapshots and secrets are not supplied by this repository. A fresh checkout
does not contain the production market index. Generate the public census using
the `indexer/` tooling rather than expecting production data to be bundled.

## Agent input endpoints

When enabled, GET `/api/agents/capabilities`, `/api/agents/context?mint=<address>`
and `/api/agents/asset?mint=<address>` expose confirmed Pump market facts and
public Helius asset identity. Query parameters and supported quote assets are
allowlisted. Names and symbols are untrusted metadata. Ownership observations
grant no permissions and can be cached for 30 seconds.

These endpoints do not invoke an AI model, mint NFTs, sign transactions or enable
confidential transfers. Their capability response states those limits explicitly.

## Verification and limits

The current backend suite passes 367 tests. Mainnet observations verified Jamtis's
wXMR Pump curve and Helius identity for both a fungible token and an existing
programmable NFT. Launch and SOL-to-quote swap checks were unsigned simulations.

Funded launch, buy, sell, wallet recovery and fee-collection acceptance remain
outstanding. Privacy Rings, AI inference and NFT minting are not enabled. Solana
trades remain public; wrapped XMR does not inherit native Monero privacy.

The native-XMR engine and undeployed vault v2 source have separate readiness
requirements. Their inclusion is not a production endorsement or deployment.
Third-party license notices are retained with their respective source files.
