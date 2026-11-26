# @monerochanpad/sdk

Client for the Monerochanpad public API (`/api/v1`). Zero runtime dependencies.
Not published to npm (`"private": true`); use it from this repo for now.

- **Reads**: coins, coin detail, pools, trades, fees, quotes, stats.
- **Builds**: unsigned transactions for launch, trade, claim and the pad-token fee push.
  The server never holds keys and never sends anything.
- **verify()**: checks every build locally before your wallet signs.
- **API keys**: optional, self-serve by wallet signature, and they only raise rate limits.

## Read

```js
import { MonerochanPad } from '@monerochanpad/sdk';

const pad = new MonerochanPad({ baseUrl: 'https://<pad host>' });
const { data, next } = await pad.coins.list({ sort: 'mcap', limit: 20 });
for await (const coin of pad.coins.all({ registered: 'true' })) console.log(coin.symbol);
const quote = await pad.coins.quote(mint, { side: 'buy', pay: 'SOL', amount: '10000000' });
const fees = await pad.coins.fees(mint);
// fees.state is 'on_curve' (claimable now) or 'graduated' (pool fees are visible in
// waiting.pool but not claimable through the vault yet). fees.claimable is what
// POST /claim/build can move.
```

The API is served at `/api/v1` only when the deployment sets `API_V1_ENABLED=1`
(`docs/api/GO-LIVE.md`). While it is off, every call answers 404 with
`error.code = "not_found"`, and `GET /params` reports `features.apiEnabled = false`.

Amounts are base-unit integers as strings (lamports, wXMR has 12 decimals, coins have 6).
Errors throw `ApiError` with `status`, a stable `code` and `retryAfter`.

## Build, verify, sign, send

```js
import * as web3 from '@solana/web3.js';
import { verify, signBuild, sendAndConfirm } from '@monerochanpad/sdk/verify';

const params = await pad.params();            // pin this: compare with your last copy
const request = { wallet, mint, side: 'sell', amount: '1000000', slippageBps: 100 };
const build = await pad.build.trade(request);

const checked = await verify(build, { kind: 'trade', request, params, web3, connection });
if (!checked.ok) throw new Error(checked.problems.join('; '));

const [signed] = await signBuild(checked, walletAdapter);   // or a Keypair
const sig = await sendAndConfirm(connection, signed, build.transactions[0].lastValidBlockHeight);
if (build.next) { /* step 2 of a SOL trade: pad.build.trade(build.next) */ }
```

`verify()` never throws. It returns `{ ok, problems, transactions }`. It checks:

- Your request matches the build's intent, field by field.
- Each transaction is unsigned and v0, and the fee payer is your wallet.
- The signers are exactly your wallet (plus your mint keypair for a launch).
- Only the programs listed for that build kind in `/params` appear.
- The compute budget is under the published caps.
- Launch: exactly one launch-fee transfer to the treasury, and no other SOL transfer.
- Launch: `register_coin` names your mint, the vault PDA and the payee you asked for.
- Claim: `distribute` pays exactly the token accounts of the listed payout owners.
- Trade: the Jupiter instruction's own input amount and slippage match your request.
  The on-chain minimum must not be below the build's minimum.
- Trade: only token housekeeping on your own wSOL account is allowed.

With a `connection`, `verify()` does more:

- It resolves lookup tables from chain, never from the API.
- Claim: it reads the vault config and coin record and confirms the payout owners.
- It simulates the transaction:
  - launch: the curve creator must be the vault PDA, the quote wXMR and the fee 2.00%
  - claim: each payout must equal what the build lists
  - trade: you spend at most your amount and receive at least the minimum

`signBuild()` refuses unless `verify()` passed on exactly these bytes. It also refuses if
your wallet changed the message while signing. This is stricter than Sapling, which lets
wallets add compute-budget instructions. A wallet that injects priority-fee instructions
will be refused.

For a launch, generate the mint keypair yourself and send only its public key. Call
`signBuild(checked, wallet, [mintKeypair])`: the wallet signs first, then the mint key.

The API does not upload metadata. Host the metadata JSON yourself and pass its `uri`.

## API keys

```js
const signMessage = (bytes) => wallet.signMessage(bytes);   // wallet-adapter
const { key, id } = await pad.keys.create({ wallet: address, signMessage, label: 'my bot' });
const keyed = new MonerochanPad({ baseUrl, apiKey: key });   // shown once; store it
await pad.keys.list({ wallet: address, signMessage });
await pad.keys.revoke({ wallet: address, signMessage, id });
```

A key cannot move funds. The signed message says so, and only the key's hash is stored
on the server. A bad or revoked key gets a 401; it is never treated as anonymous.

## Limits of verify()

- Price quality on trades comes from the router (Jupiter). `verify()` bounds what you
  spend and the slippage, but cannot tell you whether the route itself is a good price.
- Fee push builds are pump.fun instructions that the SDK does not decode. They are pinned
  to the pump.fun and compute-budget programs and your fee payer. pump.fun itself only
  pays the configured shareholders.
- Without a `connection`, claim payout owners are checked only for consistency within
  the build. Pass a connection to check them against the chain.
