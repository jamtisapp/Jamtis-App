# xmrpad

Bonding-curve token markets paid for in Monero. Public market, unnameable buyers.

**v0. Stagenet only. Not audited. Do not point this at mainnet.**

## What this actually is

Monero has no virtual machine, no smart contracts and no token standard, and it never
will. So the tokens here **do not exist on the Monero blockchain**. Monero moves the
money; this server keeps the ledger.

That makes the operator custodial. The design does not pretend otherwise. What it does
instead is make the custody claim checkable:

- the reserve backing every market is published
- what the book owes is published, split into what the reserve backs and what it does not
- every spent note publishes its spend marker, so the double-spend set is public
- no money is ever silently absorbed: change too small to return on chain is recorded as
  a debt, not booked as revenue

The design is a deliberate adaptation of [shld.fun](https://shld.fun)'s Zcash model to
Monero. Monero is a better fit for it: subaddresses are exactly the per-order primitive
that model needs, they are free and unlimited, and Monero has no transparent-address mode
for a buyer to deanonymise themselves with by accident.

```
 Buyer                         Book                        Monero
   |                            |                             |
   |  1. sign ORDER (ed25519)   |                             |
   |  --------------------->    |                             |
   |                            | 2. create_address           |
   |                            | ------------------------->  |
   |  <---- subaddress -------- |                             |
   |                                                          |
   |  3. pay it. no memo, no payment ID. the address IS the order.
   |  ------------------------------------------------------> |
   |                            |                             |
   |                            | 4. watcher sees N confirmations,
   |                            |    fills at the curve price, mints a note
   |                            |                             |
   |  5. sign EXIT, revealing the note's derived spend marker  |
   |  --------------------->    | 6. retire note, transfer -> |
```

## Run it

Needs Node 22.5 or later (for `node:sqlite` and native Ed25519). **Zero npm dependencies.**

```sh
npm test          # 40 tests: curve math, op signing, end-to-end money flows
npm start         # simulated wallet, nothing real moves
```

Then open http://127.0.0.1:5190.

With the simulated wallet the UI grows a "simulate the payment" button so the whole
create → buy → sell loop can be exercised without a Monero node. Every page says
`SIMULATED WALLET` in that mode.

### Against a real stagenet wallet

```sh
# fetch the CLI outside this repo. It is a ~90 MB artifact, not a project file,
# and the script refuses to install it unless its SHA256 matches the hash the
# Monero project publishes.
powershell -File tools/get-monero.ps1

# serve a stagenet wallet over RPC, pointed at a public stagenet node so nothing
# has to sync a chain locally
monero-wallet-rpc --stagenet --daemon-address node.monerodevs.org:38089 --trusted-daemon ^
  --wallet-dir wallet --rpc-bind-port 38083 --disable-rpc-login

# create the wallet through its own RPC and print the address to fund
node tools/stagenet-setup.mjs

# point the book at it
set XMRPAD_WALLET=rpc
set XMRPAD_NETWORK=stagenet
npm start
```

Working public stagenet nodes at the time of writing: `node.monerodevs.org:38089` and
`xmr-lux.boldsuck.org:38081`. `stagenet.community.rino.io:38081` did not resolve.

Stagenet XMR is free from a faucet, for example https://community.rino.io/faucet/stagenet/.
Faucets are captcha-gated, so funding is a manual step in a browser.

#### If Windows blocks monero-wallet-rpc

Smart App Control blocks the Monero binaries on some Windows installs with
"Malicious binary reputation". That is a reputation heuristic, not evidence of
tampering — the download is hash-verified against the project's published list. **Do not
disable Smart App Control to work around it.** Run the wallet in WSL instead and let
Windows reach it over loopback:

```sh
# inside WSL
~/monero-cli/monero-wallet-rpc --stagenet --daemon-address node.monerodevs.org:38089 \
  --trusted-daemon --wallet-dir ~/xmrpad-wallet \
  --rpc-bind-ip 0.0.0.0 --rpc-bind-port 38083 --confirm-external-bind --disable-rpc-login
```

WSL2 forwards listening ports, so `http://127.0.0.1:38083/json_rpc` works from Windows
unchanged. Bind to `0.0.0.0` only because WSL requires it for that forwarding; the port is
not exposed beyond the host.

## Don't cook the machine

This project can leave a lot running: a regtest daemon, several wallet RPCs, one
or more books, and a browser per screenshot run. Over one long session that stack
grew until the machine had **1.0 GB free of 13.8 GB** and both servers were killed
by memory pressure, silently. Memory is the binding constraint, not CPU: a busy CPU
is slow, exhausted memory is dead processes.

Two commands prevent that:

```sh
npm run guard        # can this machine take another heavy job?
npm run stack        # what of ours is running right now
npm run stack:stop   # stop all of it
```

`guard` samples CPU, checks free memory, counts our own long-lived processes, and
notices an antivirus scan competing for the disk. It exits **0 for go, 1 for wait,
2 for stop**, so it can gate a script:

```sh
node tools/load-guard.mjs --quiet --need 2 && node tools/regtest-e2e.mjs
```

House rule: **run `guard` before starting anything heavy, and `stack:stop` when you
walk away.** The regtest chain is disposable — rebuilding it takes about twenty
seconds — so there is never a reason to leave it running overnight.

## Configuration

Everything is an environment variable, and every economic constant lives in
`server/config.js`.

| variable | default | meaning |
|---|---|---|
| `XMRPAD_NETWORK` | `stagenet` | also written into every signed op, so ops cannot be replayed across networks |
| `XMRPAD_WALLET` | `sim` | `sim` or `rpc` |
| `XMRPAD_WALLET_RPC_URL` | `http://127.0.0.1:38083/json_rpc` | monero-wallet-rpc endpoint |
| `XMRPAD_CONFIRMATIONS` | `3` | confirmations before a deposit can fill |
| `XMRPAD_ORDER_TTL_BLOCKS` | `120` | how long an order's address stays fillable |
| `PORT` | `5190` | |
| `XMRPAD_DB` | `data/xmrpad.db` | |
| `XMRPAD_ONRAMP` | `sim` | `sim` or `off`. See the on-ramp below |
| `XMRPAD_ONRAMP_TTL_BLOCKS` | `720` | extra blocks an order is held open while a swap runs |

## The on-ramp: arriving without Monero

Monero is delisted from Coinbase, from Binance's main markets, from Kraken in the US and
from most other places where a newcomer already has an account. So the honest default
assumption is that the person we want is holding BTC, ETH or a stablecoin and has no
idea how to get XMR. Every step between them and a position is a step most of them do
not take. That funnel problem is larger than anything else in this product.

The buy flow already had the primitive that solves it. An order owns a fresh Monero
subaddress, and that subaddress **is** the order: whatever confirms on it fills the order,
and nothing else identifies it. A swap desk will pay out to any address you give it. So we
give it the order's subaddress.

```
 buyer's BTC ---> swap desk ---> XMR ---> order subaddress ---> curve fill ---> note
                  ^^^^^^^^^
                  never us, never our custody
```

Nothing about the order changes. The buyer signs the same `ORDER` op with the same note
identifier, and the book settles the payment with the same watcher it uses for a wallet
payment. `server/onramp.js` only records which third party was asked to pay that address
and how that is going.

**What that costs, said on screen and not only here:**

- The buyer's other coin goes to a provider we do not control. If it steals the money,
  this book never sees it and cannot make anyone whole. The risk is moved, not removed.
- The provider learns a link: funding address paid an xmrpad order address. Monero hides
  what happens after, but the swap itself is a visible edge. A buyer who cares should swap
  into their own wallet and pay us from there, and the UI says exactly that.
- Nothing binds the price. Swap rates float and the leg takes time, so the XMR that lands
  fills at the curve price at that moment. The estimate is labelled an estimate.
- We take **no cut** of the swap. The ordinary buy fee applies to the fill and nothing else
  is added.

Two failure modes get explicit handling rather than a disclaimer:

- **A swap too small to fill.** A payment under the minimum buy cannot fill, and an
  on-ramped buyer usually has no Monero address to be refunded to, so it would land as a
  recorded debt. The minimum for each asset is therefore derived by inverting the quote —
  minimum buy plus a 25% margin for the float — and anything smaller is refused before the
  buyer sends anything.
- **A swap slower than the order.** A Bitcoin leg can outlive the default 120-block order
  TTL, and an expired order stops being watched while its subaddress keeps receiving. So
  attaching a swap extends the order's expiry, every poll that shows life re-arms it, and
  `settleOrders` separately reopens an expired order whose swap delivered anyway. Late
  money buys a position; it is never kept.

### Adding a real provider

`XMRPAD_ONRAMP=sim` runs a deterministic in-process desk with fixed fake rates, so the
whole journey works with no API key and no network, and the tests assert on arithmetic
rather than on a market. Every page carries the simulated label.

A real driver (Trocador, exch, Majestic Bank) implements five methods and a disclosure and
drops in unchanged — `assets`, `quote`, `create`, `status`, plus `id`, `name`, `simulated`,
`kyc`, `custody`. The contract is written out above `SimSwapProvider` in `server/onramp.js`.
Only the simulated provider needs the credit hook in `#deliver`; a real one's payment
arrives on chain and the ordinary watcher sees it.

## How the market works

**Phase 1, the curve.** Price rises linearly with units sold:
`price(i) = basePrice + slope * i`. Buying `n` units when `sold` are gone costs
`n*basePrice + slope*(n*sold + n(n-1)/2)`. All BigInt, no floats anywhere near money.

**Phase 2, the pool.** At `graduateAt` units the curve closes, and the accumulated reserve
plus the held-back supply become a constant-product pool.

Defaults: 250,000 units total, graduating at 200,000, first unit 0.000001 XMR, last unit
on the curve 0.0001 XMR, about 10.1 XMR in the reserve at graduation, 50,000 units held
back for the pool.

`validateCurve` rejects parameters where a unit would end up costing more than the minimum
buy, because that is a market whose last buyers cannot buy a whole unit.

Fees (locked per market at creation, see [docs/fees.md](docs/fees.md)):

| | curve buy / sell | pool buy / sell (XMR pools, coin-coin pairs, routes, sealed, zaps) |
|---|---|---|
| platform | 1% | 1% |
| creator part (split at launch between the creator and holder rewards) | 0-4% (1% by default) | 0-4%, the same figure |
| LP cut | none | none: liquidity providers earn no fee share; pools are seeded by the team |
| total | 1-5% (2% by default) | 1-5% (2% by default) |

Plus 0.01 XMR to create (a charge, never backing; waived for the owner allowlist) and the
Monero network cost of an exit. No trade of a coin launched from 29 October 2026 pays more
than 5% (owner decision 2026-10-29; it was 6%, with up to 5% creator). Coins launched before
keep the fees they locked at launch, so one of those can still charge up to 6%.

## The op format

Both the server and the browser load `shared/ops-codec.js`, so the wire format cannot
drift between them.

```
header  "XPAD" (4) | version (1) | network (1) | opcode (1)
body    opcode specific
sig     ed25519 (64) over sha256("XPAD-SIG-V1" || header || body)
```

`ORDER` names the market, the buyer's public key, a fresh note identifier, an optional
price limit and a refund address. `EXIT` names the note and reveals its **spend marker**,
which is derived — `sha256("XPAD-SPEND-V1" || rho || ownerPk)` — and recomputed by the
server, so a seller cannot dodge the double-spend set by inventing one.

Ed25519 is Node's own implementation on the server and WebCrypto in the browser. No
hand-rolled cryptography anywhere.

## Known limits of v0

These are gaps, not oversights. None of them are hidden in the UI.

- **Custodial.** One operator wallet holds every reserve. Published solvency makes the
  claim checkable; it does not make it trustless.
- **Off-chain ledger.** If this server disappears, positions are unreadable. There is no
  chain to reconstruct them from.
- **The recovery key is the only key.** It lives in browser local storage. Clear the
  browser without a written copy and the position is gone permanently.
- **Whole-note exits only.** Each buy mints its own note and a sell sells one whole note.
  Partial exits need a change-note scheme, which v0 does not have.
- **No QR codes yet.** Payment addresses are shown as text with a copy button and a
  `monero:` link. Phone wallets would be much easier to use with a QR; it is not built.
- **The on-ramp moves a trust, it does not remove one.** A buyer paying with another coin
  hands that coin to a swap desk, not to us. If the desk steals it, this book never sees
  the money and cannot return it. The shipped provider is simulated; a real one is a real
  counterparty, and picking it is an operator decision with consequences for users.
- **Not audited, and no rate limiting or abuse controls.**

### A private chain, so no faucet is ever needed

Public testnet and stagenet faucets are volunteer-run and usually empty, which makes
them a terrible dependency for a test you need to repeat. `monerod --regtest` gives a
private chain where blocks are generated on demand, so the coins are mined in seconds
and the whole proof is reproducible from scratch.

```sh
# a private chain, plus the book's wallet and a separate buyer's wallet
monerod --regtest --offline --fixed-difficulty 1 --data-dir ~/xmr-regtest \
  --p2p-bind-port 18180 --rpc-bind-port 18181 --non-interactive

monero-wallet-rpc --daemon-address 127.0.0.1:18181 --trusted-daemon \
  --wallet-dir ~/xmrpad-wallet-regtest --rpc-bind-port 38085 --disable-rpc-login

node tools/regtest-setup.mjs 140     # creates a wallet and mines it ~2,800 spendable XMR

set XMRPAD_NETWORK=regtest
set XMRPAD_WALLET=rpc
set XMRPAD_WALLET_RPC_URL=http://127.0.0.1:38085/json_rpc
npm start

node tools/regtest-e2e.mjs           # the full proof, end to end
```

Regtest formats addresses exactly like mainnet, which is why it gets its own network
byte (4). Without one, a regtest-signed order would also be a valid mainnet order.

## Verification status

Stated precisely, because "it works" is not a claim worth making loosely.

**Verified against a real stagenet wallet** (monero-wallet-rpc v0.18.5.1, synced to
stagenet height 2,217,162, daemon `node.monerodevs.org:38089`):

| call | result |
|---|---|
| `get_height` + `get_address` + `get_balance` | reads real height and balance |
| `create_address` | returns a real stagenet subaddress, one per order, and the address validator accepts it as a subaddress |
| `get_transfers` (in / pending / pool) | accepted and parsed; returned zero rows on an unfunded wallet |
| `transfer` | reached the wallet's balance check and failed with `not enough money (-17)`, which is the correct response for an empty wallet |

**Verified in a real browser** (Chromium, mobile and desktop viewports): the whole
create → pay fee → quote → buy → fill → sell loop, including WebCrypto Ed25519 signing,
with no console errors.

**Verified in a real browser at a 420 px viewport** (Chromium, simulated wallet): the
on-ramp journey end to end — choose "another coin", quote 0.01 BTC, sign the order, get a
deposit address, watch both legs of the ladder, and finish holding 152,530,000 tokens
bought with 5.9698 XMR the buyer never held. No console errors.

**Verified by the test suite** (163 tests, simulated wallet): curve and pool maths,
signature forgery, cross-network replay, stolen notes, forged spend markers,
double-spends, inflated note values, expired exits, refund paths, graduation, solvency,
and that no buy/sell sequence extracts more than it put in. 21 of those cover the
on-ramp: that a swap is pointed only at the order that asked for it, that we take no cut,
that an undersized swap is refused before anything is sent, that a failed swap mints
nothing, and that XMR arriving after the order expired is still filled rather than kept.

**Verified with real Monero transactions** on a private regtest chain, with the book's
wallet and the buyer's wallet kept separate (`node tools/regtest-e2e.mjs`):

| step | evidence |
|---|---|
| create fee | real transfer `3aa374f9…`, market went active only after it confirmed |
| buy | real 5 XMR transfer `b49fad7a…` to the order's subaddress; watcher filled 138,043 units for 4.999966721 XMR after 4 confirmations |
| sell | real payout `50399dca…` of 4.853836622 XMR to an address **the book does not control** |
| audit against the chain | the sink's on-chain balance matched the book's claim **to the piconero** |
| round trip | cost 0.146130099 XMR, exactly the fees — a buy-then-sell never profits |
| solvency | shortfall 0 before and after |
| replay | re-submitting the same exit was rejected: "that note is already spent" |

**Still not verified:** anything at mainnet scale — concurrency under load, reorg
handling, rate limiting, and abuse. Regtest proves correctness, not robustness.

## Legal

Operating this takes money from the public in exchange for off-chain claims. In most
jurisdictions that is a securities offering, a money transmission business, or both,
regardless of which chain settles it. Accepting Monero adds AML exposure on top. Get
jurisdiction-specific legal advice before any mainnet deployment that touches real funds.

## Layout

```
shared/ops-codec.js   byte layout, loaded by server and browser alike
server/config.js      every economic constant
server/curve.js       curve and pool maths, pure functions
server/ops.js         ed25519 verification, derived spend markers
server/db.js          SQLite schema; money stored as text, never as a float
server/wallet.js      monero-wallet-rpc and simulated backends
server/onramp.js      swap providers, so a buyer can arrive holding anything
server/book.js        the engine
server/index.js       HTTP
web/                  board, create, trade and wallet pages
web/js/onramp.js      the payment-method chooser and the swap ladder
test/                 curve, ops, end-to-end flows, modes, rewards, receipts, on-ramp (21)
```
