# Monerochanpad

A wXMR-first Solana launchpad built on Pump, with SOL-funded trading and selected MIT-licensed Sapling SDK safety modules adapted locally.

## Run

Requires Node.js 24 or later.

```sh
npm ci
npm start
```

`npm start` builds the lazy wallet client and starts the HTTP/API server. For a persistent tunneled preview:

```sh
npx tuistory launch "kimaki tunnel -- node tools/serve.mjs" -s monerochan-transactions --env PORT=5193 --background
```

Copy `.env.example` to `.env` and set `PINATA_JWT` to enable public image and metadata uploads to IPFS. Keep secrets server-side. `SOLANA_RPC_URL` defaults to the public Solana mainnet endpoint; a dedicated provider is recommended for production traffic. `JUPITER_API_KEY` supplies authenticated Jupiter quota when needed.

## Implemented

- Browser-local mint keys and Pump `create_v2`, with the exact wXMR mint pinned.
- Chain configuration checks, transaction simulation and SOL cost limits before signing.
- Wallet-first signing, mint co-signing, broadcast and polling confirmation.
- Two-step buys: SOL → wXMR → coin. Sells reverse that route.
- Pending-signature recording and intermediate-wXMR recovery.
- Draft saving, external market discovery, 2D/3D charts and Monerica-derived resources.

## Boundaries

Metadata uploads need the operator's Pinata credential. No private key belongs in this server configuration. No funded end-to-end launch has been performed by the development session. The mainnet checks were unsigned simulations and did not create a token or move funds.

The Sapling SDK archive contains an MIT license and source maps, but not its vault's Rust source. This build does not deploy Sapling's vault or claim its buyback/reward split. Pump's standard creator-fee schedule applies, paid to the creator. Native XMR redemption is separate from these Solana transactions.

## Verification

```sh
npm test
npm run verify:wxmr
node tools/simulate-launch.mjs
node tools/simulate-funding.mjs
```

The simulation scripts never sign or broadcast. See `docs/implementation-evidence.md` for recorded slots, results and source links. The fork's source provenance and license are in `third_party/sapling`.
