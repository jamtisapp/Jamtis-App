# Fees

Owner decisions 2026-10-14 and 2026-10-16 (the 0.25% LP cut of 2026-10-15 was
removed), and 2026-10-20 (NEW launchpad markets lock a dynamic LP fee on their
pool trades, section "LP fee on launchpad pools" below), and 2026-10-29 (the
ceiling on any trade cut from 6% to 5%, so the creator part is at most 4%;
section "The 5% ceiling" below). This is what the book
charges, and what it charged before, so nobody has to reconstruct it from
commits.

## What every trade pays

```
  platform fee     1%       every trade of every token: curve buy, curve sell,
                            pool buy, pool sell, sealed clearing, and the swap
                            inside an LP zap in or zap out
  creator part     0% - 4%  chosen by the creator at launch, charged on every
                            trade on top of the platform fee, curve and pool
                            alike (0% - 5% for markets launched before
                            2026-10-29, which keep it)
  total            1% - 5%  never above 5% on any trade of a market launched
                            now (MAX_TOTAL_BUY_BPS); 6% on a market launched
                            under the old ceiling (LOCKED_MAX_TOTAL_BPS)
  LP fee           pool     markets created once the signed rules carry
                   trades   poolLpFee (owner decision 2026-10-20): a base the
                   only     creator picks (0.05 / 0.30 / 1.00%, default 0.30%)
                            plus a variable part (rises with recent price
                            moves, decays over blocks, at most 2%), kept in the
                            pool for its liquidity providers; inside the 5%.
                            Curve trades never pay it. Markets created before
                            keep what they locked: none (2026-10-16), or the
                            legacy 0.25% of a few stagenet markets
  terminal fee     1%       ONLY on trades placed through the terminal, on top
                            of all of the above and outside the 5% ceiling
                            (owner decision 2026-10-19, below)
```

| fee | amount | who gets it | notes |
|---|---|---|---|
| pad platform fee | 1% of every trade | platform | locked per market at creation |
| creator fee | 0-4%, default 1% (0-5% before 2026-10-29) | creator and/or holder rewards | locked at creation |
| market ceiling | platform + creator (+ LP) <= 5% (6% before 2026-10-29) | | MAX_TOTAL_BUY_BPS, unchanged by the terminal fee; each market keeps the ceiling it launched under |
| **terminal fee** | **1% of each trade placed through the terminal** | platform (referral share as for the platform fee) | signed `fees.terminalBps`; not a market term; outside the ceiling |
| create fee | 0.01 XMR once | platform | waived for owner keys |
| exit / network fee | Monero network cost of a payout | network | |
| withdrawal fee (V2, default off) | max(floor(1% of gross withdrawal), quoted network fee), plus the separate network charge | platform, with three-tier referrals from its fee | active signed `referralsV2.withdrawal*` terms after notice; intentional on-chain payouts only; see [referrals-v2.md](referrals-v2.md) |
| deposit fee | 0 | nobody | deposits and returned excess are not withdrawal revenue |

| venue | total |
|---|---|
| curve buy, curve sell, sealed curve clearing | 1% + creator part (0-4%; 0-5% on a market launched before 2026-10-29) |
| pool buy, pool sell, sealed pool clearing, zap swap, a route's XMR hop, balance instant trades (launchpad pools, market created with the LP fee) | 1% + creator part (clamped once at creation to fit) + LP fee kept in the pool (base 5/30/100 bps + variable up to 2%), never above the ceiling the market locked (`capBps`: 5%, or 6% before 2026-10-29) |
| the same (launchpad pools, market created before the LP fee) | 1% + creator part (0-5%, locked under the 6% ceiling) |
| pair swap, every pair hop of a route (liquidity pools, terms v3) | 1% + creator part (clamped to fit) + LP fee kept in the pair (base 5/30/100 bps + variable up to 2%), never above the ceiling the pair locked (`terms.capBps`: 5%, or 6% before 2026-10-29) ([liquidity-pool-fees.md](liquidity-pool-fees.md)) |

## The 5% ceiling (owner decision 2026-10-29)

The most any trade of a market launched from 2026-10-29 can cost is **5%**:
the 1% platform fee plus a creator part of at most **4%** (it was 6% and 5%
from 2026-10-14). The creator may put the whole 4% into their own share, or
split it with holder rewards; the server checks only that the parts add up to
the declared creator part and that the total fits the ceiling.

- **New markets, pairs and collections.** `MAX_TOTAL_BUY_BPS` = 500 is what
  `Book.createMarket` validates a schedule against (through the active signed
  rules, `fees.maxTotalBps` 500, `fees.creatorMaxBps` 400,
  `fees.poolCreatorMaxBps` 400), what new dynamic LP terms and new pair terms
  lock as `capBps`, and the Liquid NFT resale ceiling (`characters.maxTotalBps`
  500) a new collection locks.
- **Existing markets keep what they locked.** A market launched under the 6%
  ceiling with a creator part up to 5% keeps charging it on every venue. The
  trade-time clamps read `LOCKED_MAX_TOTAL_BPS` (600, a record of the old
  ceiling, never a knob) and each market's own locked `capBps`, never today's
  constant (`curve.js creatorBpsFor`, `poolCreatorBpsFor`, `lockedCapBps`).
  Existing pairs swap against their locked `terms.capBps`, and existing
  collections resell against their locked `terms.capBps`. The fee panel and
  `fees.maxTotalBps` on such a market show its own 6% ceiling.
- **A new pair of an old coin.** A pair opened now locks 5%, so a coin that
  launched at 5% creator is clamped in that pair (disclosed by
  `creatorDeclaredBps`); its own XMR pool still charges its full 5%.
- **Rules.** On a running book the cut is a lower cost: `fees.maxTotalBps`
  600 -> 500, `fees.creatorMaxBps` 500 -> 400 and `fees.poolCreatorMaxBps`
  500 -> 400 are all `protect` and apply at the restart, with no notice
  (`test/rules.test.js` "the 2026-10-29 cut"). Going back to 6% would be a
  raise and wait out the notice.

Separate, unchanged:

- **Create fee**: 0.01 XMR (lowered from 0.05 on 2026-10-29), once, never backs the token. Waived for creator keys on the owner allowlist (`XMRPAD_OWNER_KEYS`) and the signed waiver list, with a signature proving the launcher holds the key.
- **Exit fee**: the Monero network cost of sending a payout (sells, claims,
  refunds), priced from what payouts actually cost (`exitFeeQuote`).

A rewards-tier discount still lowers the platform part of a curve buy only, as
a percent of that market's own platform fee. `/api/rewards?owner=…&asset=…`
computes the tier's fee figures on that market's locked fee (`feeBasis:
"market"`); without `asset` they are on the fee new markets are created with
(`feeBasis: "new-markets"`), and the terminal labels them so.

## Terminal fee

Owner decision 2026-10-19 (`tasks/fees-final-mvp.md` section 3). The pad fee
and the terminal fee are different things. Buying and selling on the project
page (pay-per-order or the in-app balance) pays the pad fee only. The terminal
(`terminal.html`) is an opt-in pro tool; every trade placed through it pays an
extra **1%**, in XMR, as platform revenue. Anyone can avoid it by trading on
the project page, and the terminal says so next to its fee line ("pad fee X% +
terminal fee 1%. Trade on the project page to pay the pad fee only.").

- **Signed by the user, enforced by the book.** ORDER, EXIT, BALANCE_BUY and
  BALANCE_SELL carry an optional venue: no byte = pad (every op signed before
  this, byte-identical), one trailing byte `0x01` inside the signed body =
  terminal. The book charges the fee only when the signature covers that
  byte, so it can neither be added to a pad trade nor stripped from a
  terminal one (`shared/ops-codec.js VENUE`). Other ops carry no venue.
- **Buys: on the pad spend.** The pad trade gets the budget
  `floor(paid x 10000 / (10000 + 100))`; the terminal fee is
  `floor(padSpend x 100 / 10000)` on top; `spentAtomic` = pad spend + terminal
  fee <= paid; the rest is change. Example, 1 XMR: the pad trade may spend at
  most 0.990099009900 XMR (its 1% platform + creator part inside, as always),
  the terminal fee is 1% of what it actually spent (about 0.0099 XMR).
- **Sells: on the gross.** `terminalFee = floor(gross x 100 / 10000)`, like the
  platform and creator parts; payout = gross - platform - creator - terminal
  - exit fee. Example: 1 XMR gross on a 2% market, network fee 0.0005: 0.01
  platform, 0.01 creator, 0.01 terminal, payout 0.9695 XMR (0.9795 on the pad).
- **Slippage includes it.** A buy's `maxPricePerUnit` is compared with
  (pad spend + terminal fee) / units; a sell's `minProceeds` with the payout
  net of the terminal fee. `/api/quote?...&venue=terminal` returns exactly
  what settles (`terminalBps`, `terminalFeeAtomic`, `padSpentAtomic`, and
  `spentAtomic` / `payoutAtomic` with it included); without `venue` it is the
  pad quote as before.
- **Outside the 5% ceiling.** It is not a market term: never locked per
  market, never counted against `MAX_TOTAL_BUY_BPS`, which still bounds
  platform + creator (+ LP) exactly as before. Hard bound 5%
  (`TERMINAL_FEE_MAX_BPS`).
- **Not in the market's price.** The reserve moves exactly as for a pad trade;
  the tape, candles and the receipt's `pricePerUnitAtomic` use the pad price.
- **Revenue.** Kept in `markets.fees_atomic` like the platform part, with the
  market's referral share (today 25%) credited to the trader's referrer.
  Every platform fee is also recorded by source in `platform_revenue`
  (`server/revenue.js`: pad, terminal, create, withdrawal), read with
  `book.platformRevenue()`: the hook for multi-tier referrals and the Gold /
  Jackpot budget (the Jackpot takes 10% of terminal fees only). A failed
  escrow voids its trade rows with the rest of its fees. Invariant I19.
- **Rules.** `fees.terminalBps` (100) in the signed rules, class
  higher-costs: adding or raising it waits out the notice (72 h; 0 is charged
  meanwhile), lowering it applies at once.
- **Not taken:** sealed-bid markets (a terminal order is refused before money
  moves), LP add/remove and zaps, routes and pair swaps, launches.

### Stagenet check

On a stagenet book with this build, from one wallet: buy 0.5 XMR of one coin
on the project page (`token.html`) and 0.5 XMR of the same coin from the
terminal, back to back, then fetch both receipts (`/api/receipt?owner=&rho=`)
and run `node tools/verify-receipt.mjs` on each. Expect: both version 6 and
VALID; the pad one `orderVenue` pad, `terminalFeeAtomic` 0; the terminal one
`orderVenue` terminal, `terminalBps` 100, `terminalFeeAtomic` = 1% of its pad
spend (`paidAtomic` - change - terminal fee); the same `platformBps` and
`creatorBps` on both; the terminal buy got slightly fewer units; and
`markets.fees_atomic` rose by platform + terminal fee on the second buy only.
Then sell each note from where it was bought and compare the payouts the same
way (the terminal sell pays 1% of its gross less).

## Every market's fees are locked when it is created

Owner decision 2026-10-14. A market stores its full fee terms when it is
created: the platform fee (`markets.platform_bps`), the creator part and the
creator's split (`fee_schedule_json`, also hashed into `metadataHash`). They
can **never** change for that market, not even by the operator:

- Every price and every settlement for a market reads that market's stored
  platform fee (`curve.js platformBpsFor`), on every venue: curve buy and
  sell, pool buy and sell, sealed clearing, LP zap in and zap out. Nothing
  that prices an existing market reads the global `FEES.buyBps`.
- A change to the platform fee in the signed rules (still announced with
  notice when it is a raise, see [rules.md](rules.md)) sets the fee that
  markets created **after it takes effect** are created with. Existing
  markets keep theirs.
- No code path writes a market's fee columns after creation. A test scans
  `server/` for any `UPDATE markets SET` touching them outside creation and
  the one-time migration below, and another runs a rules change and checks
  an existing market's quotes do not move (`test/fee-lock-graduation.test.js`).
- Receipts sign the per-trade `platformBps`, `creatorBps`, splits and amounts
  from the quote, which is computed from the market's stored terms.
- The token page shows the locked terms and says they can never change.

**Migration.** A market created before `platform_bps` existed has it blank. On
the first boot of a book with this change, each such market gets the platform
fee in force at that moment (the active signed rules' value, which is what it
was being charged), written once. Only blank rows are touched, so a later
rules change and restart never rewrites it. Quotes do not move at migration.

**Owner launches.** Creator keys listed in `XMRPAD_OWNER_KEYS` (comma
separated 64-hex ed25519 public keys) may create a market with their own
platform fee, from 0 up to the public fee, never above, by sending
`fees.platformBps` and `ownerTermsSig`: a signature by the creator key over
`rules.js ownerTermsMessage` (network, symbol, name, platform, total, every
split). A copied public key, or a signature over other terms or another
market, is refused; a market on the list without a valid signature is refused
rather than charged differently. The terms are then locked like any other
market's. The list is read from the environment and is not part of the signed
rules document.

## Before and after

| trade | before 2026-10-14 | 2026-10-14 | 2026-10-15 build (stagenet only, removed) | since 2026-10-16 (new markets) |
|---|---|---|---|---|
| curve buy | 1% platform + creator part (on the cost) | unchanged | unchanged | unchanged |
| curve sell | **0%** platform, **0%** creator: only the exit fee | 1% platform + creator part, each floored on the gross proceeds, plus the exit fee | unchanged | unchanged |
| pool buy | 0.30% platform + 0.25% liquidity (stayed in the pool) + creator part | 1% platform + creator part | 1% platform + 0.25% LP cut (stayed in the pool) + creator part (at most 4.75%) | **1% platform + creator part (at most 5%)** |
| pool sell | 0.30% platform + 0.25% liquidity (taken off the units sold) + creator part | 1% platform + creator part (on the gross), plus the exit fee | 1% platform + 0.25% LP cut + creator part (at most 4.75%), each floored on the gross, plus the exit fee | **1% platform + creator part (at most 5%)**, each floored on the gross, plus the exit fee |
| most a trade could cost | 6% on the curve, 5.55% in the pool | 6% everywhere | 6% everywhere | 6% everywhere (5% for markets launched from 2026-10-29, creator part at most 4%) |

The 0.30% pool platform cut (`FEES.poolPlatformBps`) and the old global
`FEES.poolLiquidityBps` are gone. The LP cut came back on 2026-10-15 as a
per-market term and was removed again on 2026-10-16 (below). There is no
`pool` split of the creator part. Liquidity is added by users after
graduation, through LP add and withdraw; the team seeds pool liquidity from
the treasury the same way.

## LP fee on launchpad pools (owner decision 2026-10-20)

**This reverses the 16 Oct "no LP cut" decision for NEW launchpad markets
only.** A market created once the active signed rules carry `poolLpFee`
locks, in `markets.lp_fee_json`, the same dynamic LP fee coin-coin pairs use
(terms v3, [liquidity-pool-fees.md](liquidity-pool-fees.md) "Launchpad
pools"):

- the creator picks the base tier at launch (`fees.lpBaseFeeBps` on the
  create request: 5, 30 or 100 bps; default 30). The variable part's terms
  (A 10000, cap 200 bps, half-life 30 blocks, filter 1 block, volatility cap
  5000 bps) are the rules' defaults at creation;
- ceiling order: platform 1% first, then the base, then the creator part
  (clamped ONCE at creation so the three fit the 5% ceiling the terms lock as
  `capBps`; `creatorDeclaredBps` records what was declared when the clamp cut
  it), and the variable part gets only what is left of it. A standard launch
  on a pool trade: 1% + 1% creator + 0.30% base (+ variable). A 4% creator
  part pays 3.70% in the pool at the 0.30% tier, 3% at the 1% tier; the curve
  still charges the full 4%. Markets created before 2026-10-29 locked
  `capBps` 600 and keep the 6% figures (a 5% creator part, 4.70% / 4%);
- every pool path pays it: pool buys and sells, sealed pool clearings (one
  LP rate for the whole window), zap in and zap out, a route's XMR hop,
  balance instant buys and sells. The terminal fee stays on top, outside the
  ceiling. Curve trades never pay it;
- it stays in the pool's XMR reserve, so every LP share (the team's seed
  liquidity and the locked opening depth included) redeems for more. A
  position's auto-compound slider ([auto-compound.md](auto-compound.md))
  decides whether its share stays there (default 100%) or is taken out;
- signed rules `poolLpFee` (config `XMRPAD_POOL_LP_FEE`, on by default). On a
  running book the section arrives as a pending, risky change and waits out
  the notice (72 h); until then new markets lock no LP fee. Raising any part
  later is risky too. Markets already created keep the terms they locked, for
  ever: no LP fee, or the legacy 0.25%.

Receipts: a pool buy of such a market is receipt **version 7**, which also
signs `baseFeeBps` and `variableFeeBps` (`lpBps` = base + variable and
`lpFeeAtomic` were already signed since v5). Every other receipt stays v6;
v1-v6 keep verifying.

## No LP cut on pool trades (markets created before 2026-10-20)

> Narrowed by the owner decision of 20 Oct: markets created once the rules
> carry `poolLpFee` lock the dynamic LP fee above. This section stays true
> for every market created before.
>
> Narrowed by the team decision of 18 Oct: this section is about LAUNCHPAD
> pools (a coin against XMR). Coin-coin pairs are liquidity pools and new
> ones lock a dynamic LP fee kept in the pair; see
> [liquidity-pool-fees.md](liquidity-pool-fees.md). Pairs opened before keep
> the version 1 or 2 terms they locked.

Owner decision 2026-10-16 (`tasks/owner-decisions-2026-10-16.md`): the 0.25%
LP cut of 2026-10-15 is removed. A pool trade (XMR pool buy and sell, sealed
pool clearing, the swap inside an LP zap in or out, a coin-coin pair swap, and
every hop of a route) pays 1% platform + the creator part, nothing else.
**Liquidity providers earn no fee share; pools are seeded by the team.** The
impermanent-loss warnings on the pool tab and the pairs page stay: providing
liquidity can return less than was put in, and no fee makes up for it.

- **No knob.** `POOL_LP_BPS = 0` in `server/config.js` is a constant, not a
  configuration or environment value. The book locks it into every new market
  (`markets.lp_bps` '0') and every new pair (version 1 terms, no `lpBps`)
  whatever an older rules version says. The rules document signs it as
  `fees.poolLpBps` '0' beside `fees.poolCreatorMaxBps` '400' (5% - 1% - 0;
  '500' under the 6% ceiling until 2026-10-29).
- **Quote is settlement.** Pool buy: the reserve grows by exactly spend -
  platform - creator (`poolBuyFill`). Pool sell: the reserve falls by exactly
  the gross (`poolSellFill`). Quotes and settlement call the same function.
- **Receipts.** Version 5 still signs `lpBps` and `lpFeeAtomic`, both '0' on
  every market created now (and on every curve trade), so a receipt can never
  be stripped back to an older version and a legacy market's cut stays
  provable. Older versions keep verifying.

### What is kept, and why

Fees lock at creation and never move. Stagenet books created a few markets
and pairs on the 2026-10-15 build with a locked 25 bps LP cut; they keep
paying exactly those terms for ever. So these stay, used only by them:

- the `markets.lp_bps` column and the general fee path that reads it
  (`curve.js lpBpsFor`, `poolTermsFor`; `amm.js addZap`; `pairs.js
  pairFeeParts`, `pairSwapFill`); for those markets the cut is floored on
  the spend (or gross) and stays in the reserve, as it did;
- pair terms version 2 (`terms.lpBps`), read by `pairLpBps`;
- the pool creator clamp (`curve.js poolCreatorBpsFor`): on a market with a
  locked 25 bps cut a creator part above 4.75% is still charged 4.75% in the
  pool so the trade stays within the 6% it was created under, disclosed by
  `fees.pool.creatorClampedFromBps` and the fee sentence. On every market with
  no LP cut it is the creator's own figure: up to 4% for a market created now,
  up to 5% for one created under the 6% ceiling;
- invariant I15 (platform + LP never above 6%, the most any market locked).

Mainnet has no markets yet, so on mainnet all of this is always 0. Ripping the
path out would have broken those stagenet markets' locked terms; keeping it
costs nothing because the constant is 0.

**Rules on a book that signed 25 / 475.** On its next boot the book publishes
`fees.poolLpBps` 0 at once (a lower cost is protective) and queues
`fees.poolCreatorMaxBps` 500 behind the notice (a higher figure is classed as
a higher cost). New markets lock LP 0 from that boot on; during the notice the
signed document still says 475 for the pool creator maximum while a new 5%
market pays 5% in the pool (still 6% in total, the same as before). Since
the 2026-10-29 cut the target is 400, below 475, so that boot applies it at
once as well. A book
that never signed the LP fields (before 2026-10-15) adds both, with the 10 XMR
graduation, behind the notice as before. A fresh book (mainnet) signs 0 / 500
from its first version (0 / 400 since 2026-10-29).

## The standard launch: 2%

A market that publishes a creator key (`identity.creator.pubkey`) and declares
no fee schedule gets 1% platform + 1% creator, 100% to the creator's balance.
A market with no creator key gets the platform's 1% only: a creator part with
nobody able to claim it would sit in the book for ever, so an explicit creator
part without a key is refused at creation. The create page defaults to 2% and
lets the creator choose a creator share from 0% to 4% (the whole creator
room; it was capped at 1% before 2026-10-29) plus optional holder rewards
from 0% to 1%, the two together at most 4%. The holder-rewards cap is the
create page's own; the server checks only the total.

## Where the creator part goes

Chosen at launch as splits in basis points of the creator part, summing to
exactly 10000:

| split | goes to |
|---|---|
| `creator` | the creator's balance, claimed with a signed CREATOR_CLAIM op (`/api/creator/claim`) |
| `rewards` | holder rewards, pro-rata to units held, claimed with a signed CLAIM op |

Those are the only two (owner decision 2026-10-14). Every other name is refused
at creation with an error naming the two, including:

- **`pool`**: a share of the creator part parked in the reserve for liquidity
  providers. Removed: it made the pool open above the last curve price.
  Nothing of the creator part is ever kept in the reserve, and no fee at all
  stays in the pool of a market created now (no LP cut, above).
- **`buyback`**: the book buying units out of the pool and burning them, which
  changes supply, the pool's units, every LP share and the recovery manifest in
  one move. Not built.

**The split is fixed at launch.** There is no change path. It is hashed into the
market's `metadataHash`, which every receipt carries, so a later change would no
longer match receipts already issued. The token page and the fee sentence say
so.

Each trade's creator part is split on its atomic amount: every split is floored
on its own share, and the rounding remainder goes to the first declared of
`creator`, `rewards` (`curve.js splitCreatorFee`). The quote and the
settlement call the same function, so what a buyer is quoted is what is routed.

**A market stored with another split name.** None of our stagenet books has
one, but a database could hold a market created when `pool` (or an older name
such as `dev`) was accepted. Its terms are locked at creation, so the stored
schedule, its `metadataHash` and the receipts already issued are never
rewritten; the split names stay exactly as stored. Only the routing changes:
any share under a name this book no longer pays goes to the creator's balance
from now on (`splitCreatorFee`), the fee sentence and the token page describe
it as the creator's, and nothing is parked in the reserve. Pinned in
`test/fee-lock-graduation.test.js`.

The pool never opens above the last curve price: `deriveCurve` refuses a
supply that would, and the seamless supply (`smoothSupplyFor`) rounds the
held-back units up.

## Holder rewards from your own trade

Holder rewards from a trade go to the holders **as they stood before that
trade**. A buyer's new units are counted after its fee is distributed, so a
buyer never receives a share of the rewards its own buy paid (stagenet run 3
found a later buyer receiving 0.000140363 of the 0.000283017 its buy paid). On
a sell the seller's units leave first, so a seller earns nothing from its own
sell either. Rewards arriving while nobody holds are parked and distributed with
the next trade.

## Receipts

Every buy receipt is now version 3 and signs, alongside the original fields:
`platformBps`, `creatorBps`, `splits`, and the atomic amounts this trade
actually paid: `platformFeeAtomic`, `creatorFeeAtomic`, `creatorShareAtomic`,
`holderRewardsAtomic`. Changing or stripping any of them breaks the signature.
Version 2 receipts (issued while the `pool` split existed) also sign
`poolShareAtomic` and still verify over their own fields; a version 2 receipt
cannot be relabelled version 3. Receipts from before fees were signed carry no
`receiptVersion` and still verify over their original fields.
`tools/verify-receipt.mjs` checks all three. The liability root commits to notes,
not fees, and is unaffected.

Receipts now also sign `rulesVersion`: the version of the published rules
(`/rules.json`) the trade executed under. Receipts without it still verify.

Since referral payouts (2026-10-15) every new buy receipt is version 4:
version 3 plus `referralBps` (the market's locked referral share),
`referrerPk` (`''` when the buyer's key is not bound to a referrer) and
`referrerAtomic` (that referrer's share of `platformFeeAtomic`). The platform
kept `platformFeeAtomic - referrerAtomic`. Version 3 and older receipts still
verify; `tools/verify-receipt.mjs` checks version 4 too.

Since 2026-10-15 every new buy receipt is **version 5**: version 4 plus
`lpBps` (the market's locked LP cut) and `lpFeeAtomic` (what this trade left
in the pool). Both are 0 on every market created now (the cut was removed
2026-10-16) and on every curve buy; only a legacy stagenet market with a
locked 25 bps signs a nonzero figure, and there a pool buy's `creatorBps` is
the clamped pool figure the trade paid. Version 4
and older still verify over their own fields and cannot be relabelled as
version 5 or stripped of the new fields; `tools/verify-receipt.mjs` and
`web/verify.mjs` check version 5.

Since 2026-10-19 every new buy receipt is **version 6**: version 5 plus
`orderVenue` ('pad' or 'terminal', from the venue the buyer signed),
`terminalBps`, `terminalFeeAtomic` (the terminal fee this trade paid on top,
'0' on a pad trade) and `terminalReferrerAtomic` (the referrer's share of it).
A terminal receipt relabelled as pad, zeroed, or stripped back to version 5
no longer verifies; version 5 and older still do. A terminal balance sell's
balance receipt signs `orderVenue`, `terminalBps` and `terminalFeeAtomic` too.

## Referral payouts

Owner decision 2026-10-15. A key that was **referred** pays its referrer, in
XMR, out of the platform's own cut:

- **25% of the platform fee on every trade it signs**: curve and pool buys and
  sells, sealed clearings, the swap inside an LP zap and a zap-out. At today's
  1% platform fee that is 0.25% of referred volume. The share is of the fee
  actually charged on that trade (after any rewards-tier discount, and 0 on an
  owner launch whose platform fee is 0%). Floored per trade; the rounding dust
  stays with the platform, so platform kept + referrer = platform fee, exactly.
  The same share of the **terminal fee** of a terminal trade (since
  2026-10-19), credited as its own inflow with no volume of its own.
- **20% of the create fee it actually paid** when it launches a market. The
  create fee is `FEES.createAtomic`, 0.01 XMR (a stagenet override is
  possible), so a referred launch pays its referrer 0.1 XMR, out of the
  platform's cut. A waived launch pays no create fee and earns its referrer nothing; an
  overpayment of the create fee is not a fee and is never shared.

**The trader pays exactly the same with or without a referrer.** Only who
keeps the platform part changes. Lifetime, single tier: a referrer earns from
the keys it referred, never from keys those keys referred.

**Binding.** A trade belongs to the key that signed it: an order's `buyerPk`,
an exit's or LP withdrawal's `ownerPk`, an LP deposit's `ownerPk`, a launch's
`identity.creator.pubkey`. A key names its referrer with a `REFERRAL_BIND` op
(opcode 11: referredPk, referrerPk, nonce, notAfterHeight) **signed by that
key itself**, so nobody can bind someone else's key. It is accepted once,
only **before the key's first use** (any order, even unpaid, note, exit,
liquidity position or launch), never to itself, and never changed: the
bindings table is append-only and refuses UPDATE and DELETE. A binding covers
one key. A wallet that uses a fresh key per order must bind each key; the web
wallet does this automatically while a referral code (`?ref=CODE`, or entered
on the wallet page) is set, signing each bind with the new key before its
first order. Codes come from `/api/referral/code?code=`.

**Locked per market.** Both shares are signed rules fields
(`fees.referralPlatformShareBps`, `fees.referralCreateShareBps`), and each
market stores the shares in force when it was created, beside its platform
fee. A rules change reaches only markets created after it takes effect. Any
change to either share (up or down) is announced and waits out the notice
period: raising a referrer's share costs traders nothing, but it changes who
is paid what. A book upgraded with live markets locks those markets at the
shares its active rules carry at upgrade, which is 0 until the new fields
take effect.

**Money.** A share is owed from the moment it is credited: counted in the
book's liabilities, per-market solvency (`referralOwedAtomic`), the reserve
proof's liability figure, and the signed recovery manifest (one `referrers`
row per referrer). A referrer claims everything claimable across every market
with a signed `REFERRAL_CLAIM` (opcode 12: ownerPk, nonce, minProceeds,
notAfterHeight, payoutTo) at `POST /api/referral/claim`, paid through the
outbox like a creator claim. Single-use nonce, mandatory short expiry, the
live exit fee as the floor, money from deposits not yet final held back, an
undecided escrow's trade shares held until it succeeds and voided if it fails
(its buyers get the fee back). `GET /api/referral/dashboard?referrer=<pk>`
shows a referrer's code, referred keys, referred volume, earned, claimed and
claimable; the wallet page shows the same.

**Rewards points.** The points referral (10% of a referred buyer's points,
minted) stays as it was, but now reads the same signed bindings. The old
unsigned `POST /api/rewards/referral` is retired (410): it let anyone bind
anyone's key (self-audit V-REF1).

## Changing a fee

Every fee here is part of the signed rules document. Raising one (or the
ceiling, the standard creator fee, the create fee, or any exit fee tier) is
announced and waits out a notice period, 72 hours by default, before the book
charges it; lowering one applies at once. See [rules.md](rules.md). The
platform fee, the ceiling, the creator maximum and the standard creator fee
apply to markets created after the change takes effect; an existing market's
trading fees never change (above). The create fee and exit fee are not
per-market terms and apply to everyone from the change.

## Graduation at 10 XMR

Owner decision 2026-10-15 (it was 20 XMR from 2026-10-14): every market
graduates from its curve into a pool when its **curve reserve** reaches
`GRADUATION_RESERVE_ATOMIC` = 10 XMR, whatever its supply or curve shape. One
constant for all new markets.

- `graduateAt` is derived at creation (`curve.js graduationPointFor`): the
  first whole unit `g` with `curveReserveAt(g) >= 10 XMR`, so
  `reserve(g - 1) < 10 XMR <= reserve(g)` and the reserve at graduation is
  10 XMR plus less than one unit's price. A creator cannot choose it: a
  `graduateAt` that differs from the derived one is refused (an equal one is
  accepted for old clients).
- The reserve counted is what the curve owes. No fee is kept in a curve's
  reserve (nor in a pool's, on any market created now), so fees cannot hasten
  or delay graduation.
- `supply` defaults to the seamless supply for that point; a creator supply
  is refused if it cannot hold units back for the pool, if the pool would
  open above the last curve price, or if anything `validateCurve` refuses
  applies (top price above the minimum buy, a graduation jump over 5%).
- **The default curve is re-tuned for 10 XMR**: `basePrice` 500,250 and
  `slope` 495 (the 20 XMR defaults 1,000,500 / 990 halved: same shape, same
  unit counts, half the price). It graduates at exactly unit 200,000 with
  10.0000005 XMR; the seamless supply is still 300,503 (100,503 held back for
  the pool); the first unit costs 0.00000050025 XMR and the last curve unit
  0.000099499755 XMR. A pool launch with the default supply still opens with
  300,503 units.
- The buy that crosses the threshold fills up to the graduation unit and the
  rest is returned as change, as before.
- It is a signed rules field, `graduation.reserveAtomic`, classified `any`:
  on a live book adding or changing it waits out the notice period like any
  rule change, and until then new markets are created at the value the book
  used before (`LEGACY_GRADUATION_RESERVE_ATOMIC`: 20 XMR, or the stagenet
  override). A fresh book's first rules version carries it from the start.
- `XMRPAD_TEST_GRADUATION_RESERVE_ATOMIC` lowers it on stagenet/testnet/regtest
  and is refused on mainnet, like the other `XMRPAD_TEST_*` overrides; a
  test book's `graduationReserveAtomic` option is refused on mainnet too.
- Markets already in a database keep the `graduate_at` they were stored with:
  a market created under 20 XMR still graduates at 20 XMR.

## Coin-coin pools

Behind `XMRPAD_PAIR_POOLS` (off by default). A swap between two coins pays
the coin it **sells**: that coin's own locked platform fee plus its creator
fee, taken in its units, rounded up to whole units. The book sells those
units into the coin's own XMR pool and routes the XMR like any fee on that
coin (referral share from the platform part as everywhere). A pair is a
liquidity pool: one opened under rules carrying `pairs.lpFee` (version 3
terms) also charges an LP fee, base tier + a variable part that rises with
recent price moves and decays over blocks, kept in the pair's reserve of the
sold coin; platform + creator + LP never exceeds the pair's locked ceiling
(5%; 6% for pairs opened before 2026-10-29), the variable part
giving way first ([liquidity-pool-fees.md](liquidity-pool-fees.md)). Pairs
opened before keep their version 1 (no LP fee) or version 2 (fixed 25 bps)
terms. A route pays every hop its own
terms: an XMR buy hop the first coin's pool terms, each pair hop that pair's.
Pair creation costs 0.05 XMR, once. Details in [pairs.md](pairs.md).

## Words

User-facing text says **holder rewards**, never "dividends". The internal module
(`server/dividends.js`) and the original routes (`/api/dividends`,
`/api/dividends/position`, `/api/dividends/claim`) keep their names and keep
working; `/api/rewards/holder-summary`, `/api/rewards/holder-position` and
`/api/rewards/holder-claim` are aliases.
