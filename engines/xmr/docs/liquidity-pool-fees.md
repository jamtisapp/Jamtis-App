# Liquidity pool fees

Team decision, 18 Oct 2026. Code: `server/lpfee.js` (the maths),
`server/pairs.js` (`dynamicPairHop`, terms version 3), `server/config.js`
(`PAIR_LP_FEE`), `server/rules.js` (`pairs.lpFee`). Tests:
`test/pairs-dynamic-fee.test.mjs`, `test/attack/pair-dynamic-fee.test.mjs`.

## Two pool systems

| | Launchpad pool | Liquidity pool |
|---|---|---|
| What | one project coin against XMR, after the coin graduates | two coins against each other (a coin-coin pair, `XMRPAD_PAIR_POOLS`), and any general pool added later |
| Fee on a trade | 1% platform + the coin's creator part (0-5%), + **an LP fee that stays in the pool** on markets created since 20 Oct | 1% platform + the sold coin's creator part + **an LP fee that stays in the pool** |
| LP fee | markets created since the owner decision of 20 Oct: base tier + variable part, locked per market at creation (section "Launchpad pools" below). Markets created before: none (16 Oct), or the legacy 0.25% | base tier + variable part, locked per pool when it is created |
| Ceiling | 5%, locked per market (6% for markets created before 2026-10-29) | 5%, locked per pair (`terms.capBps`; 6% for pairs opened before 2026-10-29) |

The 16 Oct removal of the LP cut was meant for launchpad pools. It also set
new pairs to "no LP fee" (terms version 1). That part is reversed: a pair
opened under rules that carry `pairs.lpFee` locks **terms version 3** with a
dynamic LP fee. Every pair already open keeps the terms it locked, for ever:
version 1 (no LP fee) or version 2 (a fixed 0.25%, stagenet pairs from the
15 Oct build). On 20 Oct the owner reversed the 16 Oct decision for new
launchpad markets too (section "Launchpad pools").

## What a liquidity pool trade pays

A swap that sells coin A into an A-B pair pays, in A's units:

| part | rate | where it goes |
|---|---|---|
| platform | A's locked platform fee, normally 1% | sold into A's XMR pool by the book, the XMR to the platform (less a referrer's share) |
| creator | A's locked creator part, clamped when the pair is created (below) | sold into A's XMR pool, the XMR to A's creator and holder rewards |
| LP fee | base + variable | **kept in the pair's A reserve**; every share of the pair redeems for more |

The platform and creator parts are rounded up to whole units; the LP fee is
rounded down. A route pays each hop's own terms: an XMR buy hop is a
launchpad pool buy (no LP fee), each pair hop its own pair's dynamic fee,
priced from that pair's own state, which that hop alone moves.

## The dynamic LP fee

```
lpFee          = baseFeeBps + variableFeeBps
variableFeeBps = min(variableCapBps, A * mean(v^2) / 1e8)
v              = vRef + |ln(P / Pref)|        in bps, capped at maxVolatilityBps
```

`P` is the pair price (reserve B / reserve A). It is the variable fee of
Meteora's DLMM (Trader Joe Liquidity Book), moved from price bins to a
constant-product curve and from seconds to blocks.

**References.** Each pair keeps a reference price `Pref`, a volatility
reference `vRef`, an accumulator `vAcc` (the `v` the last swap left) and the
height of its last swap. Before a swap at height `h`:

- first swap ever: `Pref` = the price as it stands, `vRef` = 0;
- if at least `filterBlocks` (1) have passed since the last swap: `Pref` =
  the price as it stands, `vRef` = `vAcc` decayed over the gap:
  `vAcc * 2^(-blocks / halfLifeBlocks)`;
- otherwise (same block): unchanged.

The last-swap height moves on every swap. So every swap in one block shares
one reference, a quiet pair forgets a move with a half-life of 30 blocks
(about an hour of Monero blocks), and a pair moving block after block keeps
its volatility up, because each new block starts from the decayed `vAcc`.

**Distance, not distance travelled.** `v` measures how far the price stands
from the block's reference, not the sum of the moves that got it there. A
there-and-back inside one block ends where it started and leaves `v` where
it was (test V-LPF1).

**Charged over the swap's own path.** A swap moves the price from `P0` to
`P1`. Along that path `v` is linear in log-price, so its mean square over a
stretch from `v = u` to `v = w` is `(u^2 + u w + w^2) / 3`; a path that
crosses `Pref` is two stretches, weighted by their lengths. The variable fee
is `A` times that mean square. This is DLMM's bin-by-bin fee in the limit of
tiny bins: every step of the swap pays the volatility where that step is. So
a big swap pays more than a small one (its later steps are further from the
reference), and splitting it into many small swaps in the same block pays
the same, to rounding (test: split vs one swap). `P1` is found by pricing
the swap at the base fee first; the fill then runs at base + variable.

**Why quadratic.** With `A` = 10000 the variable part is `(move in %)^2`
bps: a 1% move adds 1 bp, 3% adds 9, 5% adds 25, 10% adds 100, capped at
200. Ordinary noise costs almost nothing, a crash or pump costs the trader
who causes it and the ones trading into it while it is fresh, and the fee
falls by a quarter with every half-life (`v` halves, `v^2` quarters). A
linear form would either charge noticeably for noise or too little for a
crash. DLMM uses the same square, for the same reason.

**Integers only.** Every value is a BigInt; `ln` is computed by halving to
`[1, 2)` and the `atanh` series in 18-decimal fixed point (within 1e-12 of
the float log in tests); the half-life decay is whole halvings by shift plus
`exp` of the remainder, the same fixed point. Any gap is safe: 64 halvings
or more is zero. The only clock is the book's chain height, so a quote, a
settlement and a replay of the same history give the same fee to the unit.

### Parameters

Locked per pair at creation in `terms.lpFee` (terms version 3), from the
active signed rules (`pairs.lpFee`):

| term | default | bounds (rules) | meaning |
|---|---|---|---|
| `baseFeeBps` | 30 | one of 5, 30, 100 | the pair creator's tier (`baseFeeBps` on `POST /api/pair/create`) |
| `variableControl` (A) | 10000 | 0 - 40000 | variable bps = A * mean(v^2) / 1e8 |
| `variableCapBps` | 200 | 0 - 300 | most the variable part can be |
| `halfLifeBlocks` | 30 | 5 - 720 | volatility half-life |
| `filterBlocks` | 1 | 1 - 10 | blocks whose swaps share one reference |
| `maxVolatilityBps` | 5000 | <= 5000 | `v` cap (a 50% log move) |

Only the base tier is chosen by the pair creator; the other terms are the
rules' defaults at creation. The bounds are signed so a later change of the
defaults can be checked against them.

### The ceiling, and the order parts give way

Platform + creator + base + variable never exceeds the ceiling the terms
locked, `capBps`: 500 bps for terms locked from 2026-10-29 (owner decision),
600 before. The figures below are for 500. The parts are
paid in this order and the ceiling takes from the last first:

1. platform: never reduced;
2. base LP fee: never reduced (platform + base is at most 200 bps);
3. creator part: clamped **once, when the pair is created**, to
   `500 - platform - base` (the terms record `creatorDeclaredBps` when it
   was clamped), so a coin with a 4% creator part pays 3.70% creator in a
   pair at the 30 bps tier, and 3% at the 100 bps tier (a coin launched at
   5% before 2026-10-29 pays 3.70% / 3% in a pair opened now too);
4. variable LP fee: only what is left, `min(cap, A * mean(v^2) / 1e8,
   500 - platform - base - creator)`. A coin whose creator part already
   fills the ceiling pays no variable part when it is sold.

The launchpad pool of the same coin is separate: it charges its own locked
pool terms (section "Launchpad pools" below).

## Launchpad pools (owner decision, 20 Oct 2026)

Owner: "Auto compound should matter for token paired with Monero." This
**reverses the 16 Oct no-LP-cut decision for NEW launchpad markets only**.
Code: `server/curve.js` (`poolBuyFor`, `poolSellFor`, `poolLpFeeNow`),
`server/poollp.js` (terms, state, fee growth, position marks),
`server/book.js` (every settlement path), `server/rules.js` (`poolLpFee`).
Tests: `test/lp-fee-launchpad.test.js`, `test/attack/launchpad-lp-fee.test.mjs`,
`test/autocompound-launchpad.test.mjs` (V-LPT1..V-LPT19).

**Same model, one pool.** A launchpad pool is the XMR pool of one coin. Its
price is `P = reserveAtomic / poolUnits` (XMR per unit) and the maths is
exactly the pair's: references per block, `v = vRef + |ln(P / Pref)|`,
`variable = min(cap, A mean(v^2) / 1e8)` over the trade's own path, base +
variable charged as the LP rate. The LP fee is XMR in both directions: a buy
pays it on its pad spend, a sell on its gross, and it stays in the reserve.

**Terms, locked at creation** (`markets.lp_fee_json`, version 1):

| term | default | chosen by |
|---|---|---|
| `baseFeeBps` | 30 | the creator, `fees.lpBaseFeeBps` on the create request: 5, 30 or 100 |
| `variableControl`, `variableCapBps`, `halfLifeBlocks`, `filterBlocks`, `maxVolatilityBps` | 10000, 200, 30, 1, 5000 | the rules' `poolLpFee` defaults at creation, checked against its bounds |
| `poolCreatorBps` | the creator part, clamped | `feeRoom` at creation: `min(creator, capBps - platform - base)`, `capBps` 500 (600 on terms locked before 2026-10-29) |
| `creatorDeclaredBps` | present only when the clamp cut | |

**The create request stays backward compatible.** There is no binary create
op: a launch is the JSON request plus two signed artefacts, and neither
changes for a launch that names no tier. `fees.lpBaseFeeBps` is optional and
read only when present. The owner-terms signature (`rules.js
ownerTermsMessage`) appends one length-prefixed `lpBaseFeeBps=<n>` field
only when the launch names a tier; without one the message is byte-identical
to before (test V-LPT2 rebuilds the old bytes by hand). The metadata hash
every receipt signs (`identityHash`) commits the locked `lpFee` terms beside
the fee schedule only on a market that locks them; every other market hashes
exactly the bytes it always did (the fixed vectors of `test/links.test.js`
hold).

**Ceiling order** (unchanged): platform first, base second, the creator part
third (clamped once, at creation), the variable part last, taking only what
is left of the locked ceiling (5%; 6% on markets created before 2026-10-29,
which keep it). The terminal fee is outside the ceiling, on top, as before.

**Every pool path** charges it, priced at the height the trade settles at:
pool buys and sells (`settleOne`, `#submitExitLocked`), a sealed pool window
(ONE rate from the window's total path, the same for every bid:
`clearBatch.poolLp`), zap in (each bisection candidate prices its own path:
`addZap({ swapFill })`), zap out (the sell after the withdrawal), a route's
XMR hop (`pairs.js simulate`), balance instant buys and sells. The curve
never pays it. A fee-free sale of pair fee units into the coin's pool (the
book converting its own fee) pays none and moves no fee state; the next
trade sees the price where that left it.

**State per market** (`market_lp_fee_state`): the volatility references
(`ref_a` units, `ref_b` XMR), the accumulator, the last trade's height, the
fee growth per LP share (XMR, 1e18) and every LP fee kept. Written in the
same transaction as the reserve it belongs to, so a restart or a restore
from the database prices the next trade identically (test V-LPT11), and a
replay of the same trades at the same heights gives the same fees to the
unit. Each trade also writes a row to `pool_lp_fees` (the audit trail of
invariant I20).

**Quote == settlement.** A quote prices at the newest height the book has
seen (`lpFeeNow.atHeight`) and states the most the fee can be
(`maxFeeBps`). A fill at the same height pays exactly the quote; a block
passing can lower it (decay) and a trade landing first can push it up, never
above `maxFeeBps`; the signed price limit (`maxPricePerUnit`, `minProceeds`)
refuses or refunds rather than fill worse (V-LPT14).

**Fees earned per position** (`lp_position_marks`): shares x growth since
the position was made, plus what was attributed to shares it gave up
(withdrawals, auto-compound, transfers). A past XMR amount, never a rate.
Positions on markets without the fee show none.

**Recovery** (rule 2): the fee is inside the reserve, so a provider's slice
of the pool XMR already includes it, and the residual is divided pro-rata by
units as before; no fee level can make a manifest pay more than the reserve
(V-LPT12).

**Pump the fee, then provide** (V-LPT15): the same bound as a pair. Every
pump leg pays the platform fee, the creator part and the LP fee on its whole
input; in the test, six alternating 0.5 XMR legs against a 2 XMR seed cost
the attacker more than the whole LP fee of the 0.5 XMR outside trade that
followed, so the attack lost money. It is a bound, not a proof: with outside
volume many times the pool's depth inside about two half-lives, a provider
who pumped could recover the cost.

**Disclosure.** The rules page labels every `poolLpFee` field; the market's
`fees.lpNote` and the pool tab say the team's seed liquidity earns the same
LP fee as anyone.

## Quote and settlement

A quote (`GET /api/pair/quote`) prices every hop at the newest chain height
the book has seen (`atHeight`) and states, per pair hop (`fees`):

- `nowBps`: platform + creator + base + variable, now;
- `maxBps`: the most that hop can charge under its locked terms (platform +
  creator + base + the variable cap, within the pair's locked ceiling).

The swap settles at the height it settles at: the fee is computed from the
pair's state at that moment, deterministically, and can differ from the
quote (a block passing decays it; a swap landing first moves it). The
trader's protection is the limit already signed in the op, the fewest units
out (`minUnitsOut` on `PAIR_SWAP` and on `ROUTE_ORDER`): a fill that would
deliver less is refused (a swap) or refunded less only the network fee (a
route order). No hop can ever charge above its `maxBps`.

**No `maxFeeBps` field on the ops.** Both ops are decoded with an exact
length check (`shared/ops-codec.js`: `bodyLen !== 153 + 32 * n` for a swap,
the refund-length check for a route), so a new optional trailing field
would need a new codec branch in a file under active edit by another
change, and it would protect nothing `minUnitsOut` does not: the fee only
ever reduces the units out, so a floor on units out bounds the fee and the
price together. Old ops are byte-identical because nothing about them
changed.

## Receipts

A pair swap and a route order now get a signed receipt
(`receipts.js signPairReceipt`, domain `XPAD-PAIR-RECEIPT-V1`), returned with
the swap and at `GET /api/pair/receipt?ref=<swapId or route orderId>`. For
every pair hop it signs `platformBps`, `creatorBps`, `baseFeeBps`,
`variableFeeBps` (actually charged), `maxFeeBps`, the platform and creator
units and XMR, and `lpFeeUnits`: the LP fee kept in the pool, in the sold
coin's indivisible units (the unit-denominated counterpart of a token
receipt's `lpFeeAtomic`; an XMR buy hop signs `lpFeeAtomic`, always 0). The
format is flat, sorted and length-prefixed under its own domain, so it can
never verify as a token or character receipt. Token receipts (versions 1-5)
are unchanged and keep verifying.

## API

| route | what |
|---|---|
| `GET /api/pair`, `/api/pairs` | `fees.sellA` / `fees.sellB`: platform, creator, base, variable and total bps now, and the most each can be; the volatility state; `lpFeeUnitsKept` per coin |
| `GET /api/pair/quote` | `atHeight`, and per hop `nowBps`, `baseFeeBps`, `variableFeeBps`, `maxBps` |
| `GET /api/pair/positions?owner=` | `lpFeesEarnedA`, `lpFeesEarnedB`: LP fee units this position has been attributed so far, in units of each coin |
| `POST /api/pair/create` | optional `baseFeeBps` (a tier from the rules); the response says what LP fee the pair will lock |
| `GET /api/pair/receipt?ref=` | the signed receipt of a swap or route |

Fees earned are counted with a fee-growth-per-share figure (`pair_fee_state`
and `pair_position_marks`): shares times the growth since the position was
made, plus what was attributed to shares already withdrawn. Those units are
already inside the pool and inside what a withdrawal gives back; the figure
says how much of that came from LP fees. It is a past amount in coin units,
never a rate. Positions from before this build show 0.

## Rules and notice

`pairs.lpFee` is a section of the signed rules on a book with pairs on.
A book that already signed a `pairs` section without it gets the new fields
as a pending change: they increase what a pair trade can cost, so they wait out
the notice (72 h by default). Until they are in force, a new pair locks
version 1 (no LP fee) and a request naming a tier is refused. Every pair
keeps the terms it locked (test: rules with notice).

## Attacks and bounds

**Wash trading in one block** (V-LPF1). `v` is distance from the block's
reference, so back-and-forth leaves it no higher than one leg, and every
leg pays the platform fee in full.

**Pump the fee, then provide liquidity** (V-LPF2). An attacker can push `v` up
across blocks: each new block starts from the decayed accumulator, so legs
in successive blocks ratchet it up. What that buys is a share `s` of the
variable fee OTHER traders pay while `v` is high. What it costs:

- every leg pays the platform fee (1%) and the creator part on its whole
  input, and the LP fee too unless the attacker is already a provider;
- on a constant-product pool a move of `d` bps of log-price needs an input
  of about `X * d / 20000` (X the reserve sold into), so building `v` costs
  at least `0.01 * X * v / 20000` in platform fees alone.

Gain is at most `s * variableFee * V_o`, with `V_o` the outside volume while
`v` stays high (it halves every 30 blocks) and the variable fee at most
2%. The pump only pays when `V_o > cost / (s * variableFee)`. In the test,
six alternating legs pushed `v` to the 5000 cap at a cost of 0.0557 XMR;
a 0.5 XMR outside trade then paid 230 bps of LP fee (200 variable), of which
the attacker's half share was 0.0032 XMR (0.0028 of it variable). Breaking
even would take roughly 10 XMR of outside volume against a 2 XMR-per-side
pair inside about two half-lives, while the quote shows every trader the
higher fee and they can wait. This is a bound, not a proof of
unprofitability: on a pair with outside volume many times its depth
in the hour after a pump, the attacker can recover the pump cost. The
attacker also holds the pumped price as inventory risk, and arbitrage that
brings the price back pays the fee to every provider, not only the attacker.

**Sole provider, no outside volume** (V-LPF3). LP fees only move units
between the attacker's notes and the attacker's position; the platform and
creator units leave. Measured: each coin's total falls by at least the units
that left.

**Front-running a quote** (V-LPF4). A swing landed first can increase the
victim's fee, never above the quote's `maxBps`; the victim's own
`minUnitsOut` refuses the fill rather than fill it lower.

**Recovery** (V-LPF5). LP fee units stay inside pair reserves, which are
book units of each coin; a recovery pays every unit of a coin pro-rata from
that coin's own XMR reserve (docs/pairs.md), so no fee level can make a
manifest pay more than a reserve.

**Invariants.** `audit/invariants.mjs` I14 e): every hop within the locked
ceiling; on version 3 the base equal to the locked tier and the variable
part within the locked cap; LP fee units per hop exactly
`floor(unitsIn * (base + variable) / 10000)`; the units the pair counts as
kept equal to the sum of its hops; the volatility state within its cap.

## Does Monero have priority fees, slippage or MEV? How does a trade execute at high volume?

Plain words, from the code.

**Trades do not happen on the Monero chain.** A buy, sell, swap or route is
settled in the book's own ledger against the pool or curve maths. Only two
things touch the chain: your deposit (XMR you send to a subaddress) and the
book's payouts to you. There is no transaction to outbid, no public mempool
of trades for anyone to read, and Monero hides amounts and addresses, so the
"priority fee" and "MEV" of a public chain have nothing to grip here.

**Deposits.** You choose your own wallet's fee priority when you send. A
higher priority only makes your deposit likely to be mined sooner. A buy
counts only when its deposit has 10 confirmations (`DEPOSIT_CONFIRMATIONS`,
`book.js #settleOne`), and a note can be sold or swapped only after 15
(`EXIT_FINALITY_CONFIRMATIONS`). Nothing seen in the mempool is ever
credited. On each tick the book fills every order whose deposit has reached
10 confirmations, one after another (`settleOrders` reads the open orders
with no explicit ordering, which SQLite gives back in table order, i.e. the
order the orders were placed); between ticks, what decides who goes first
is which deposit reached 10 confirmations first.

**Payouts.** The book sends every payout, refund and exit itself at a fixed
wallet priority (`wallet.js transfer`: `priority: 1`, the lowest tier;
`daemon.js` records that real payouts cost the daemon's tier-0 estimate). You
cannot change it. The network fee is charged to you as the exit fee, priced
from the daemon's live estimate with a margin (`exitFee` in the rules).

**Slippage.** Your limit is part of what you sign, and in the current
working tree every trade op must carry one: a limit of 0 is refused before
anything happens (`server/slippage.js`, `PRICE_LIMIT_REQUIRED`, wired into
`book.js verifyOp`; that change is landing in parallel with this one):

- a buy carries `maxPricePerUnit`; if the price per unit at fill time is
  above it, the XMR is refunded less only the network fee
  (`book.js`: "price moved to ... above the ... limit");
- a sell carries `minProceeds`; below it the sell is refused;
- a pair swap and a route carry `minUnitsOut`; below it the swap is refused
  and a route's XMR is refunded;
- liquidity deposits and withdrawals carry floors on shares and units;
- every op has an expiry height.

**High volume.** Each trade is priced against the pool as the trades before
it left it, so in a busy block later fills get a moved price, and your limit
is what protects you. Coins created in sealed-bid mode have no ordering at
all: every confirmed bid in a window (at least 5 blocks) clears at one
price when the window closes, a bid must carry a price limit, and arriving
first is worth nothing (`settleWindows`, `clearBatch`). Sealed coins cannot
be in coin-coin pairs, because a pair trades continuously.

**What you control:** your wallet's fee priority on the deposit (how soon it
confirms), your price limit (`maxPricePerUnit`, `minProceeds`,
`minUnitsOut`), the expiry, and, on a liquidity pool, whether to trade now
or wait for a high LP fee to decay (the pair page and quote show the fee
now and its maximum). What you do not control: the payout priority and the
order in which confirmed deposits are filled.

## Open questions

- Should a pair creator choose more than the base tier (control, cap,
  half-life within the bounds)? Built: base tier only.
- Should the LP fee move to launchpad pools if the owner wants LP incentives
  there later? Decided 20 Oct: yes, for new markets (section "Launchpad
  pools").
- A launchpad creator picks only the base tier, like a pair creator.
- `maxFeeBps` on the swap and route ops: possible later as a new op version;
  `minUnitsOut` covers it today.
