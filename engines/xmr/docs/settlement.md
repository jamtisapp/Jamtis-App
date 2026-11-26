# Two ways to pay, and why both should exist

Status: **specification.** Per-order is built and proven. Credit is not built.

## The choice

Every trade needs funding. There are exactly two places the money can come from,
and they trade privacy against speed in opposite directions.

```
  PER-ORDER  (chain native, built today)      CREDIT  (ledger balance)
  ────────────────────────────────────       ──────────────────────────
  a fresh subaddress for every order          one account, many trades
  money arrives, fills, and is done           money sits with us between trades
  your buys are UNLINKED to each other        every trade links to one identity
  ~6 minutes per action                       instant after the first deposit
  price known only at confirmation            price known before you commit
  cannot cancel once sent                     cancellable until it executes
  custody = only what backs positions         custody = positions + idle balances
```

Neither is strictly better. **Per-order is more private; credit is faster.** On a
Monero product that is the whole argument, not a footnote, so the user chooses
per trade rather than the operator choosing once for everyone.

## Per-order, as built

1. Buyer signs an order; the book issues a dedicated subaddress
2. Buyer pays it from any wallet, or via a swap that delivers XMR to it
3. The watcher sees N confirmations and fills at the curve or pool price
4. Exits pay out on chain to an address the holder nominates

The privacy property is real and worth naming: **two orders from the same buyer
share nothing on chain.** Different subaddresses, no payment IDs, no memos, and
the only link is an ed25519 key the buyer generated in their own browser.

The costs are equally real, and all three come from the same root — settlement
takes time:

- **You cannot know your price.** The curve moves between sending and confirming.
  The UI says "a quote, not a promise" because that is the truth.
- **Ordering is by confirmation, not intent.** Two buyers who paid in the same
  second fill in whatever order Monero confirms them. Effectively random.
- **You cannot cancel.** Once sent, you are committed for six minutes at an
  unknown price.

Sealed-bid windows exist partly to paper over the second of those: clearing a
whole window at one price makes confirmation order stop mattering.

## Credit, as specified

1. Deposit XMR once, into the guardian multisig vault
2. Credited 1:1 as pXMR, minus a conversion fee
3. Trade instantly: submit and execute are the same moment
4. Withdraw: burn pXMR, real XMR leaves the vault, conversion fee again

Fees move from the trade to the door:

```
  platform fee on trades    0        we take nothing when you trade
  LP fee on pool trades     0.25%    goes entirely to LPs, never to us
  conversion in / out       0.5%     how the platform actually earns
```

A trader who round-trips ten times pays once. That is a better deal and better
revenue quality, because it is charged on committed flow rather than on the
activity we want to encourage.

### The invariant that must never bend

**pXMR issued must always be less than or equal to XMR held in the vault. 1:1.
No float, no lending, no "just this once."**

This is how exchanges fail. Nobody sets out to run a fractional reserve; they
cover a small gap with a small over-issuance and the gap never closes. So it has
to be structural, not promised:

- total pXMR issued is a leaf in the published liability root
- `/api/solvency` shows issued against vault balance and fails loudly if issued
  is larger
- minting without a confirmed on-chain deposit must be impossible in the code
- the recovery manifest must include pXMR holders, or guardians would pay out
  token positions and ignore everyone holding credit

Get that wrong and the receipts, the root and the guardians are decoration.

### It is a bridge, and it should be called one

```
  XMR on chain  <--- deposit ---  pXMR in ledger
                ---- withdraw -->
```

Same trust model as any wrapped asset: your claim is worth exactly the reserve
behind it and your ability to check that reserve. Every bridge that collapsed did
so because the reserve stopped matching the claims while nobody could check.
Continuous, public, verifiable proof of backing is the entire defence.

## What credit changes about liquidity pools

Removing friction removes the tax on arbitrage. On chain, gas and latency mean
picking off a stale pool price costs real money. Instant and free trading means
it costs nothing, so an LP funds every arbitrage trade against themselves for no
income.

```
  instant + free = maximum toxic flow
```

Three defences, and all three are needed before third-party LPs are invited in:

1. **"Free" means no PLATFORM fee, never no LP fee.** The 0.25% a trader pays
   into the pool is the price of using someone else's liquidity, not our revenue.
   (As built today there is no LP fee at all: since 2026-10-14 every trade pays
   the platform 1% plus the creator part, which goes only to the creator and
   holder rewards; the `pool` split was removed. See [fees.md](fees.md). This
   proposal would need its own LP fee.)
2. **Batch, do not stream.** Clearing a window at one price destroys latency
   arbitrage: there is no "first" to be. Sealed windows were built to stop
   snipers at launch and turn out to be the strongest known LP protection.
3. **Dynamic fees on volatility.** A `beforeFill` hook that raises the pool fee
   when price is moving, so arbitrage costs most exactly when it pays most.

Until those exist, pools should be **protocol-owned**: the reserve is the
liquidity and the protocol wears the impermanent loss. Inviting outside LPs into
frictionless arbitrage is inviting them to be farmed.

The curve has none of this problem. There are no LPs to pick off, the reserve is
the liquidity, and impermanent loss is not a concept.

## Ordering

Credit is strictly more dangerous than what exists today, and each step makes the
next one safe:

```
  1  tiered confirmations       hours    6 min -> 2 min, no new custody
  2  withdrawal cooldowns       hours    a reorged deposit cannot be withdrawn
  3  reorg detection            hours    currently we treat N confirmations
                                         as final and would never notice
  4  multisig vault             days     credit backed by a wallet one person
                                         controls is worse than no credit
  5  recovery drill             days     prove guardians can actually pay out
  6  credit (pXMR)              days     instant trading
  7  batching + LP fees         days     before any third-party LP exists
```

Steps 2 and 3 are prerequisites, not follow-ups. Without them, low confirmations
plus instant withdrawal is a deposit-reversal attack with the money already gone.

## What to simulate before committing

Both models should be run through the agent simulation, driving the real engine,
so the comparison is measured rather than argued:

- LP profit and loss over many simulated days, batched versus streaming
- the float requirement: peak unlocked XMR needed to service exits under the
  10-block lock
- revenue: 1% per trade versus 0.5% per conversion, at realistic volumes
- what a bank run looks like when everyone exits at once
- whether per-order buyers are systematically worse off than credit buyers due
  to price movement during confirmation

That last question decides whether offering both is genuinely a choice or a trap.
If per-order buyers reliably get worse prices, then "more private" costs money,
and users deserve to be told the size of that cost rather than left to discover it.
