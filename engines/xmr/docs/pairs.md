# Coin-coin pools ("tribes")

Owner decision 2026-10-15. Any two **graduated** coins can be paired in a pool
that trades one coin directly for the other. Off by default; a proof of
concept, kept off on mainnet.

## In one paragraph

A pair is a constant-product pool that holds **units of two coins and no
XMR**. The book stays the only ledger: putting units into a pair spends your
notes, taking them out gives you new notes. Every piconero is still held
where it was before pairs existed, in each coin's own XMR pool and reserve.
You can swap a note of one coin for another coin, buy a coin with XMR
through up to three swaps in one order (XMR -> A -> B -> C), and provide
liquidity to a pair from notes of both coins.

## Switching it on

| setting | meaning |
|---|---|
| `XMRPAD_PAIR_POOLS=on` | turns pairs on. Default `off`: no pair table is created, every pair route answers 404, the signed rules are byte-for-byte what they were. |
| `XMRPAD_PAIR_POOLS_MAINNET=i-understand` | required as well on mainnet, or the process refuses to start. Keep pairs off on mainnet in the proof of concept. |
| `XMRPAD_TEST_PAIR_FEE_ATOMIC` | lowers the pair fee on stagenet/testnet/regtest. Refused on mainnet like every `XMRPAD_TEST_*` override. |

With the flag on, the signed rules gain a `pairs` section:

```
pairs.mode            on
pairs.createFeeAtomic 50000000000     (0.05 XMR)
pairs.maxRouteSwaps   3
pairs.feeRule         sold-coin
pairs.lpFee.*         the dynamic LP fee new pairs lock (liquidity-pool-fees.md)
```

Pairs work only once the **active** rules carry `pairs.mode = on`. On a
fresh book that is immediate (the first rules version). On a book that is
already running, adding the section is a change like any other risky change:
it is published as pending and takes effect after the notice period (72 hours
by default; never shorter than the notice the active rules promised). Until
then every pair route says when they take effect. The section is never part
of the rules of a book with the flag off.

Switching the flag **off** on a book that has pairs: nothing new can trade
(swaps, routes, deposits, pair creation are refused, and a route order whose
XMR arrives is refunded), but **withdrawals keep working**, so no units are
ever trapped in a pair.

## Fees

A swap of coin A for coin B (A is the coin you **sell**) pays:

| part | rate | in what |
|---|---|---|
| platform | A's own locked platform fee (normally 1%) | A's units |
| creator | A's own locked creator fee (0-4%; 0-5% for a coin launched before 2026-10-29), split by A's locked split, clamped at pair creation to fit | A's units |
| LP fee | the pair's own: base tier + a variable part that rises with recent price moves | A's units, **kept in the pair** |
| total | never above the pair's locked ceiling, `terms.capBps` (5%; 6% for pairs opened before 2026-10-29) | |

**A pair is a liquidity pool** (team decision 18 Oct,
[liquidity-pool-fees.md](liquidity-pool-fees.md)): a pair opened under rules
carrying `pairs.lpFee` locks version 3 terms with a dynamic LP fee that
stays in the pair, so every share redeems for more. Launchpad pools (a coin
against XMR) keep no LP fee (owner decision 2026-10-16). Pairs opened before
keep what they locked: version 1 (no LP fee, the 2026-10-16 build) or
version 2 (`lpBps` 25, stagenet pairs from the 2026-10-15 build, creator
clamped so platform + LP + creator fit 6%). `/api/pair` shows the fee now
and the most it can be (`fees`), per direction.

The coin you buy charges nothing on that hop. Each hop of a route pays the
coin it sells, so a route is never cheaper than its hops: XMR -> A pays A's
pool terms (an ordinary pool buy: 1% + A's creator part), A -> B pays A's
terms (you are selling A), B -> C pays B's terms. Every hop on its own is
within its pair's ceiling (5%; 6% on pairs opened before 2026-10-29).

The platform + creator fee is **rounded up to whole units**, but never above
the ceiling (5% on a pair opened now) of the swap rounded down. A unit is coarse (about 0.0001 XMR at graduation
with the 10 XMR defaults), so rounding down would let many tiny swaps trade
fee-free; rounding up stops that. A swap too small to pay one unit within the
ceiling (fewer than 20 units at 5%; 17 on a pair locked at 6%) is refused.

### How a fee in units becomes money

The fee units are **sold into that coin's own XMR pool by the book**, at the
pool price, with no fee on that sale (a fee on a fee would charge you twice).
The XMR the sale returns is routed exactly like an XMR fee on that coin:

- the platform part, less a referrer's share if your key has one (25% of the
  platform part, as everywhere), to the platform;
- the creator part to the creator's balance and holder rewards, by the coin's
  locked split. Holder rewards go to the holders as they stood before your
  swap, so you earn nothing from your own fee.

Why this and not unit balances for the platform and creator: every fee
balance, claim, liability, reserve proof and recovery row in the book is XMR.
Fee balances in units would need their own claims, liabilities and recovery
rows, three times over. Selling the fee units is an ordinary trade of units
that already exist, so conservation stays exact: the units move from your
note into the coin's XMR pool, and the XMR moves from the coin's reserve to
fee balances. It is also what the creator would get by selling the units
later, without having to. The sale moves the coin's price a little, like any
sell, and appears on its chart as a pool sell.

### Fee terms are locked

A pair stores both coins' fee terms when it is created (`terms_json`, hashed
into `terms_hash`, shown on `/api/pair`). They are the coins' own locked
terms, which never change, so neither do the pair's.

## Routes (XMR in)

One signed order (`ROUTE_ORDER`, opcode 13) names up to three coins and one
price limit: the fewest units of the **last** coin you will accept. You pay
its subaddress like any order. When the XMR confirms, every hop runs at once,
in one step, against the pools as they then stand:

- if the last coin comes out at or above your limit, you get one note of it;
  any XMR the first hop did not need comes back as change, like a buy;
- if it would come out below your limit, or any hop cannot run, the XMR comes
  back to your refund address, less only the network fee, as every refund
  does. A refund address is mandatory on a route order.

If a coin on the route is frozen when the XMR arrives, the order waits,
unfilled, exactly like a buy on a frozen market, and runs when it thaws.

Quote first: `GET /api/pair/quote?assets=A,B,C&atomic=<xmr in>` returns every
hop, its fee in units and in XMR, and the units out.

## Swaps (units in)

`PAIR_SWAP` (opcode 14) spends one whole note of the first coin and swaps it
along up to three pairs (A -> B, or A -> B -> C), with one limit on the final
units and a mandatory expiry. The result is a new note named by you. Quote:
`GET /api/pair/quote?assets=A,B&units=<n>`.

## Providing liquidity

`PAIR_LP_ADD` (opcode 15) puts one whole note of each coin into the pair at
its ratio. Whatever the ratio did not need comes back as change notes with
derived identifiers. A floor on shares (`minShares`) and an expiry are part
of the op. The first deposit into a pair sets its price and locks 1000 shares
to nobody, so the pair can never be emptied to a share price that cheats the
next provider.

`PAIR_LP_REMOVE` (opcode 16) gives back your share of both coins as two new
notes, with a floor for each side and an expiry. Both new note identifiers
can be used once, so a replayed withdrawal does nothing.

**Impermanent loss, in plain words.** A pair of two coins holds two prices
that both move against XMR and against each other. When one rises relative
to the other, the pool sells the riser and buys the faller, so you get back
more of the coin that fell and less of the one that rose. With two volatile
coins that loss is larger and more likely than in a pool against XMR: if one
coin halves or doubles against the other, you can end up worth noticeably
less than if you had just held both. On a version 3 pair every swap leaves
an LP fee in the pool, which depends on how much is swapped there and can
be far smaller than that loss; on a version 1 pair no fee stays in the pool
at all. The deposit quote and the deposit response carry this warning.
`/api/pair/positions` shows the LP fee units each position has been
attributed so far, in units of each coin.

Units in a pair earn no holder rewards, like units in a coin's XMR pool.

## Creating a pair

`POST /api/pair/create` with `{ assetA, assetB, refundTo }`. Anyone can, for
the pair fee (0.05 XMR) paid to the subaddress it returns, like a market's
create fee. Both coins must be graduated, active and not frozen, and neither
may clear its trades in sealed windows (a sealed coin cannot trade
continuously). One pair per unordered pair of coins: several requests may
wait, the **first paid** opens the pair and every later paid request is
refunded to its refund address, less the network fee. Unpaid requests expire
after the create-fee time limit. No referral share is paid from a pair fee.

## Freezes

A pair is frozen whenever **either** coin is frozen. While frozen: no swaps,
no routes through it, no deposits.

Withdrawals: **allowed** while the freeze is an operator freeze; **refused**
while either coin is frozen by a chain-reorganisation incident, because the
units in the pool may rest on deposits the chain no longer has. The reorg
check counts pair activity (`pair_events`) as touching both coins, and a note
bought with a voided route deposit can be neither sold nor swapped.

## Solvency and recovery

Pairs hold book units and never XMR, so the wallet must hold exactly what it
held before. Per coin, the books always balance exactly:

```
unspent notes + units in the coin's XMR pool + units in every pair = supply
```

The attack-suite invariant `I14` checks that after every operation, plus
that each pair's reserves equal the sum of everything recorded into and out
of it.

**Liability root and recovery.** A pair position is owed its units of each
coin: it appears as two leaves, one per coin, with rho `pair:<lpRho>` and the
units its shares redeem for. In a recovery those units are paid **pro-rata
from that coin's own reserve, exactly like a note of that coin**. A pair
position is never valued at a pair price. That is deliberate: a pair price
is set by whoever trades the pair, and the owner of a thin pair could move it
at will just before a manifest is built. With unit valuation, moving the
price only moves units between the mover's own notes and the mover's own
position, minus fees (test `V-PAIR8`). The public manifest hashes these rows'
addresses like every other row.

`/api/solvency?asset=` counts units in pairs as outstanding claims on the
coin's reserve (`pairPoolUnits`).

## API

| route | what |
|---|---|
| `GET /api/pairs` | every pair, and whether pairs are in force |
| `GET /api/pair?pair=<id>` or `?a=&b=` | one pair: reserves, terms, frozen state |
| `POST /api/pair/create` | request a pair (JSON) |
| `GET /api/pair/request/<id>` | status of a request (no addresses) |
| `GET /api/pair/quote?assets=..&atomic=` or `&units=` | price a route |
| `POST /api/pair/route` | route order op (hex), returns a subaddress |
| `POST /api/pair/swap` | unit-in swap op (hex) |
| `GET /api/pair/lp/quote?pair=&a=&b=` / `&side=remove&shares=` | price a deposit or withdrawal |
| `POST /api/pair/lp/add`, `/api/pair/lp/remove` | liquidity ops (hex) |
| `GET /api/pair/positions?owner=` | a key's positions |
| `GET /api/pair/proof?owner=&lp=` | the two liability leaves of a position |
| `GET /api/pair/receipt?ref=` | the signed receipt of a swap (swap id) or route (order id), every hop's fee in parts |

The id of a pair is `sha256("XPAD-PAIR-V1" || lower asset id || higher asset id)`;
"A" is always the lower asset id.

## Stagenet run

`tools/pair-run.mjs` runs all of this on a live stagenet book with real
sXMR and appends txids and figures to `docs/stagenet-run.md`. It is resumable.
See its header for the environment it needs.
