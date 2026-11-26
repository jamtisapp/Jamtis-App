# Slippage: every trade carries a price limit

Status: in force on every network and every market mode (curve, graduated
pool, sealed windows, escrow). MUST-FIX before mainnet, from
tasks/slippage-required.md (18 Oct 2026).

## The rule

A buy names the most it will pay, a sell the least it will take. A value of 0
in those fields used to mean "no limit": a pay-per-order buyer whose deposit
confirmed twenty minutes later filled at whatever the price had become, and a
seller could get far less than the page showed. The book now refuses any trade
op whose limit is 0, with a 400 and before it does anything else (no order
row, no subaddress, no note touched).

| Op | Field(s) that must be > 0 | Entry |
|---|---|---|
| ORDER (1) | `maxPricePerUnit` | POST /api/order |
| EXIT (2) | `minProceeds` | POST /api/exit |
| LP_ADD (5) | `minShares` (zap and two-sided) | POST /api/lp/add |
| LP_REMOVE (6) | `minAtomic`, and `minUnits` unless `zapOut` | POST /api/lp/remove |
| ROUTE_ORDER (13) | `minUnitsOut` | POST /api/pair/route |
| PAIR_SWAP (14) | `minUnitsOut` | POST /api/pair/swap |
| PAIR_LP_ADD (15) | `minShares` | POST /api/pair/lp/add |
| PAIR_LP_REMOVE (16) | `minUnitsA` and `minUnitsB` | POST /api/pair/lp/remove |
| CHAR_MINT (18), CHAR_BUY (21) | `maxPrice` (the codec refuses 0 too) | POST /api/character/mint, /buy |
| BALANCE_BUY (26) | `maxPricePerUnit` (the codec refuses 0 too) | in-app balances (docs/balances.md) |
| BALANCE_SELL (27) | `minProceeds` | in-app balances |

Not trades, so no limit: claims (CLAIM, CREATOR_CLAIM, REFERRAL_CLAIM,
CHAR_REWARD_CLAIM, CHAR_CREATOR_CLAIM: their `minProceeds` is a dust floor
under the exit fee, unchanged), creator transfers, referral binds, character
collections, listings (the seller signs a fixed price; the buyer's CHAR_BUY
carries the limit), delists, link updates, balance deposits and withdrawals
(face value), and TRANSFER.

When a limit is present and the price moved past it:

- pay-per-order buy (ORDER, ROUTE_ORDER, LP_ADD, character orders): the whole
  payment is refunded (less at most the network fee), nothing fills;
- sell, swap, withdrawal: refused with a 409, the note or position untouched.

The book checks only that a limit EXISTS, not how tight it is: a limit that
can never bind (e.g. 2^62 atomic per unit) is accepted (vector V-SLIP10). The
web app and the tools derive the limit from a fresh quote plus slippage.

## Where it is enforced

`server/slippage.js` holds the inventory: `TRADE_LIMITS` (opcode -> fields and
the refusal text) and `NOT_TRADES` (opcode -> why no limit). `assertPriceLimit`
runs inside `server/book.js` `verifyOpOr400`, the single verification every
submit path uses: the book's own (`submitOrder`, `submitExit`, `submitLpAdd`,
`submitLpRemove`), `server/pairs.js` (route, swap, pair LP add/remove) and
`server/characters.js` (mint, buy) through `this.h.verifyOp`. A new submit
path must verify through `verifyOpOr400` (or call `assertPriceLimit` itself).

**Every new trading op must require a limit.** `test/slippage-inventory.test.js`
fails when an opcode in `shared/ops-codec.js` is in neither list, when a
not-trade is named like a trade (ORDER, EXIT, SWAP, BUY, SELL, MINT, TRADE,
LP_ADD, LP_REMOVE), or when a trade's check passes with its limit at 0.
In-app balance buys and sells are listed, and server/balances.js (being
built) verifies through `verifyOpOr400` (`this.h.verifyOp`), so the check
applies to them (V-SLIP11).

## Signed rules

The rules document carries `trading.priceLimitRequired = 'on'` (server/rules.js,
class `on-protects`). It is a constant (`PRICE_LIMIT_REQUIRED` in
server/slippage.js), not configuration: it cannot be turned off on mainnet or
anywhere. Turning it off would be a code change that the rules diff classifies
as risky, so it would wait out the notice period. A book that signed rules
before this field publishes it on its next boot as a pending version (a new
field counts as a change), while the check itself is enforced from the moment
the code runs, since refusing an unprotected trade only protects users.

## Backward compatibility

Op bytes are unchanged: every field above always existed. A client that still
signs 0 gets a 400 that names the field to set, for example:

> a buy must carry a price limit: set maxPricePerUnit, the most you will pay
> per unit (your quote plus your slippage). An order without one (0) is
> refused, ...

Orders already in the book with 0 (placed before this change) still settle as
before (`order.maxPrice > 0n` guards the fill check).

## The web app

`shared/slippage.js` is the arithmetic, loaded by the browser, the tools and the
tests:

- `maxPriceFromQuote({ spentAtomic, unitsOut }, bps)`: the quote's average
  price raised by `bps`, rounded up, never 0;
- `minOutFromQuote(amount, bps)`: lowered by `bps`, rounded down, never 0.

Defaults: **5% for pay-per-order buys** (they wait ~20 minutes for the
deposit), **1% for in-app balance and instant trades** (sells use this: they
settle when sent), **1% for liquidity**. Editable per wallet from 0.5% to 20%;
a warning shows above 10%. There is no "fill at any price" option any more.

Per wallet: stored in localStorage under `xmrpad.slippage.v1.<walletId>`.
`walletId()` in web/js/core.js is FNV-1a of the recovery seed (8 hex, never
the seed itself), plus `.<id>` of the active wallet of `web/js/wallets.js`
(multi-wallet, being built; read from its `xmrpad.wallets.v1` key) when that is
not the main wallet `w0`, so the main wallet keeps the setting it had before.

`web/js/core.js` `buildOrder` / `buildExit` / `buildLpAdd` / `buildLpRemove`
no longer default a limit to 0: they take an explicit limit or a quote
(`quote`, `quotedPayoutAtomic`, `quotedShares`) and apply the wallet's setting,
and throw when they have neither. Next to the buttons, in plain words:

- buy: "If the price moves more than 5% before your order fills, you get a full
  refund."
- sell: "You get at least 0.0123 XMR or the sale does not happen."

Token page (`web/js/trade.js`, the `#limit` select), terminal
(`web/js/terminal.js`, `#buyslip`), pool tab (`web/js/pool.js`, `#lpslip`, now
starting at the wallet's LP setting). Liquid NFT mints and buys
(`web/js/nft-lib.js`, `collection.js`) sign the listed price as `maxPrice`
already: a fixed-price purchase, kept as it was.

## Tools and tests

`tools/slippage-limits.mjs` derives limits for the rehearsal and load tools
from the live book's quotes (`/api/quote`, `/api/lp/quote`), including batch
forms for orders and exits that settle together (the price of the LAST slice
of the batch). Drill orders that must be refused for another reason (allowlist,
caps, halt, a closed market) sign `NO_PRICE_CAP`, so that reason is what the
drill checks. `test/limits.mjs` does the same for tests; the shared harnesses
(`test/attack/helpers.mjs`, `pair-helpers.mjs`, `test/mainnet-poc-fixture.mjs`)
sign quote-derived limits by default. The economic simulation (`sim/`) states
the widest limits openly: its agents accept any price.

Stagenet check: not yet run. The next rehearsal (tools/poc-rehearsal.mjs) signs
these limits; a drill step that posts a 0-limit order and expects the 400 is
still to be added there.
