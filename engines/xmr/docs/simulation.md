# What the simulation measured

Status: **first pass.** The harness is built and every experiment runs. The
numbers below are from one sweep and should be re-run before anything is changed
on the strength of them.

The simulation drives the real engine — real `Book`, real `curve.js`, real
`rewards.js`, real `receipts.js`, real signed ops, real `SimWallet` — so every
monetary figure here came out of the product rather than out of a model of it.
How to run it, and where the engine ends and the assumptions begin, is in
[`sim/README.md`](../sim/README.md).

Unless stated otherwise: 100 agents, 6 simulated days, 2 seeds per arm, default
curve, `XMRPAD_ONRAMP=off`.

## 1. The tier discount is displayed but never charged

**Severity: honesty bug. Found by the simulation, not by a test.**

Four discount schedules — none, shipped, generous, and a deliberately absurd
"every tier pays no fee at all" — produced **byte-identical operator revenue,
volume and fill counts**:

```
  schedule   operator XMR      buy volume XMR    fills   traders "discounted"
  none       1.967691917635    195.456907        2021    0.0%
  shipped    1.967691917635    195.456907        2021    88.0%
  generous   1.967691917635    195.456907        2021    88.0%
  free       1.967691917635    195.456907        2021    88.0%
```

The cause is in the code, not the simulation. `rewards.buyFeeBpsFor(ownerPk)`
exists, is unit-tested, and is called from nowhere in `book.js`. The fill path
prices every buy through `quoteBuy` → `buyFee`, which reads the flat
`FEES.buyBps`. Meanwhile `web/js/trade.js` and `web/js/terminal.js` both render
"Your buy fee" and "Fee discount" from the rewards profile.

So the pad shows a buyer a discount it does not give them. Under the shipped
schedule that is 88% of active traders being shown a rate they are not charged.

Two honest fixes, and they are genuinely different products:

1. **Charge it.** Price the fill with `rewards.buyFeeBpsFor(order.buyerPk)`
   instead of the flat rate. The discount then has to appear in the receipt and
   in `feesAtomic`, and the quote a buyer saw before paying has to use the same
   rate, or the UI is wrong in the other direction.
2. **Stop showing it.** Remove the discount from the profile and the two UI
   surfaces, and keep tiers cosmetic.

Doing neither is the only unacceptable option.

## 2. The buy fee governs a minority of a launch's trading life

`FEES.buyBps` applies on the curve. Once a market graduates, the operator's cut
is `FEES.poolPlatformBps` (0.30%) and the buy fee is irrelevant. Measured share
of buy volume that happened while the buy fee applied at all:

```
  traded on curve, by fee level:  14.7%  18.8%  17.2%  15.9%  15.3%  15.2%  15.3%
```

About **one sixth**. The constant that has absorbed the argument — 3% versus 1%
— is a rate on the opening phase. The one nobody has argued about, 0.30% on the
pool, governs the other five sixths.

## 3. Revenue is close to linear in the buy fee, because the fee is a small part of a buyer's cost

| fee | revenue XMR (lo–hi) | round-trip cost bps | cost added vs 0% | walked away |
|---|---|---|---|---|
| 0% | 1.6219 (1.5608–1.6829) | 199 | 0 | 8.4% |
| 0.5% | 1.7448 (1.7247–1.7649) | 203 | 4 | 9.5% |
| **1% (shipped)** | **1.8992 (1.8901–1.9083)** | **208** | **10** | **8.3%** |
| 2% | 2.1220 (2.1218–2.1221) | 232 | 33 | 8.8% |
| 3% | 2.4420 (2.4048–2.4792) | 252 | 54 | 9.0% |
| 5% | 2.9627 (2.9227–3.0027) | 278 | 79 | 12.3% |

A round trip costs a buyer about **200 bps** before the platform fee is
considered at all — curve slippage plus the flat exit fee. Moving the fee from
0% to 5% adds only 79 bps to that, so a buyer deciding on cost alone barely
reacts and revenue keeps climbing.

**This is not an argument for 5%.** The simulation has no second venue to walk
to and no agent with an opinion about being overcharged, so it can price
cost-driven elasticity and nothing else. What it does establish is that the 1%
versus 3% argument was never about buyer cost: the difference is 20 bps of a
200 bps round trip. It is about what a headline rate says, which is a question
this measurement cannot answer and should stop being asked to.

## 4. The flat exit fee is regressive, measurably

| exit fee | median share of proceeds | worst share | operator XMR | owed off book XMR |
|---|---|---|---|---|
| 0 | 0.00% | 0.00% | 1.233 | 0 |
| 0.0001 | 0.15% | 2.66% | 1.413 | 0.051 |
| **0.0005 (shipped)** | **0.78%** | **14.06%** | **1.899** | **0.216** |
| 0.002 | 2.07% | 39.09% | 3.380 | 0.158 |
| 0.01 | 5.58% | 29.61% | 6.243 | 0.047 |

At the shipped rate the median exit pays 0.78% of its proceeds and the worst
pays **14.06%** — eighteen times more, for the same service. The same constant
decides which refunds are "too small to send on chain" and become recorded debts
instead: 0.216 XMR of off-book obligations per launch at 0.0005, against zero at
no fee.

The fee is also the thing that strands the smallest holders in a panic. See §7.

## 5. Graduation is smooth in expectation, several percent either way in practice

```
  supply   held back   predicted   measured, one unit   measured, fill average
  250000      50000        102%    refused at creation
  280000      80000      26.25%    refused at creation
  295000      95000       6.31%    refused at creation
  301000     101000          0%    -5.69% to 5.59%      0.03% to 1.61%
  310000     110000      -8.18%    refused at creation
```

Two findings, one reassuring and one not.

`validateCurve` refuses every supply except the derived one, quoting the exact
jump and the supply that would fix it. That guard works and it is strict.

But the guard bounds the **prediction**, and the prediction is a statement about
one unit at a time. A real market crosses the seam with whatever buy happens to
arrive, and that buy sweeps the last of the curve and opens the pool in a single
fill. Across three seeds the marginal price either side of graduation moved
between **-5.69% and +5.59%** — outside the 5% band `MAX_GRADUATION_JUMP_BPS`
enforces at creation.

Nobody is being cheated: the money all lands in the reserve. But "graduation is
seamless" is the wrong sentence. "Graduation has no built-in jump, and the buy
that crosses it moves the price like any other buy of that size" is the right
one, and the UI should say the second thing.

## 6. Sealed-bid windows remove the early-arrival advantage — measured directly

The first version of this section reported "sniper edge" (sniper median outcome
minus retail median) and read a positive sealed figure as snipers gaining from
batching. That metric mixes entry price with exit timing and moves whenever
retail's baseline moves: under sealed-90 the snipers **lost** 19-40%, and the
"edge" rose only because retail lost more. It was the wrong instrument.

The claim sealed windows make is narrow: inside one window, arriving earlier
buys no better price. So that is what is now measured. Filled orders are
grouped into windows (sealed: by clearing price; continuous: by the same span
of blocks, which is the span a sniper races across), split by arrival height
into an early and a late half, and the average price per unit each half paid
is compared. Positive means early arrivals paid less.

5 seeds, 120 agents, 8 simulated days:

| arm | early-arrival advantage | range across seeds | windows | sniper net bps | retail net bps |
|---|---|---|---|---|---|
| continuous, 30-block spans | **+169 bps** | +130..+214 | 240 | 1285 | 7744 |
| continuous, 90-block spans | **+350 bps** | +254..+470 | 81 | 1285 | 7744 |
| sealed, 30 blocks | **0.0 bps** | 0..0 | 231 | 2325 | 4554 |
| sealed, 90 blocks | **0.0 bps** | 0..0 | 80 | -5253 | -7820 |

Under continuous fills, being first is worth 1.7-3.5%, in every seed: that is
the real sniper edge. Under sealed windows it is exactly zero in every one of
311 windows. **The claim holds**, measured by the engine, not argued.

The window length is a separate decision, and the data picks 30 blocks, the
current default: 90-block windows are equally fair but leave everyone worse
off (retail -7820 bps). Why is a model question — long waits change agent
behaviour — so treat the 90-block collapse as a warning, not a law.

A side finding from the same runs: the 1,210-1,671 "refused sells" under
sealed-30 were **4 one-unit notes**, retried by sim agents every tick. The book
refused them correctly (worth less than the exit fee), and the counter counts
attempts, not notes. Traced back to their orders, none was dust when issued:
each cost 1.8-6x twice the exit fee, then its market fell 74-92%. That is the
regressive flat exit fee from sections 4 and 7 stranding the smallest holders,
not a flaw in sealed clearing. A guard against notes that ARE dust at issue
was added anyway (`clearBatch` refunds them before the price is fixed), but it
would not have saved these four.

## 7. A bank run does not break the book, and strands the smallest holders

Every holder exiting from one tick onwards, over two arms:

```
  solvency breaches        0
  wallet breaches          0
  worst shortfall          0
  exits refused            "the proceeds do not cover the exit fee"
  notes stranded           5 and 55, out of ~1000 positions
  reserve left behind      3.47 and 3.65 XMR
```

The published solvency claim survives: at every sample the reserve covered a
simultaneous exit by every holder, and the wallet held at least what the book
said it owed. That is the headline and it is the good one.

Two things behind it are decisions, not bugs:

**Stranded positions.** Holders whose proceeds do not clear the flat exit fee
cannot sell at all. In a panic that is the smallest positions, locked in by a
constant rather than by the market. A percentage fee would shrink with them; a
flat one cannot.

**Reserve that does not drain.** Once a market has graduated, exits sell into a
constant-product pool, and such a pool cannot be emptied. After every holder had
gone, about **3.5 XMR** remained against pool units nobody owns. Whether that is
operator surplus, a deliberate buffer, or value that should have reached the last
sellers is a decision nobody has made in writing. `/api/solvency` currently
reports it as reserve, which is true and also not the whole story.

## 8. Escrow returns 99.5% of a failed launch, and the missing 0.5% is the exit fee

| arm | failed | refunded XMR | share returned |
|---|---|---|---|
| goal 40k, deadline mid-run | 0/2 | – | never failed |
| goal 100k (shipped), mid-run | 0/2 | – | never failed |
| goal 180k, mid-run | 0/2 | – | never failed |
| goal 199k, deadline at 5% | 2/2 | 8.094 | **99.495%** |

The promise is kept, minus one network fee per buyer. Worth saying out loud on
the create page: *"if this launch misses its goal you get your money back, less
the network fee it costs us to send it"*. Not saying it is how a 0.5% surprise
becomes an accusation.

The cost while the deadline runs is also measurable: a market with an
out-of-reach goal refused 731–785 exit attempts. That is the mode working as
designed, and it is also money that cannot be withdrawn for as long as the
deadline lasts.

## 9. Waiting for confirmations is variance, not a systematic tax

| market | buy fills | median drift | mean drift | filled worse than quoted |
|---|---|---|---|---|
| quiet (40 agents) | 4720 | 0.0 bps | 88.2 bps | 46.0% |
| normal (120) | 12760 | -33.0 bps | 107.5 bps | 43.5% |
| busy (220) | 23889 | -61.0 bps | 178.8 bps | 41.4% |

This is the question `docs/settlement.md` says decides whether offering per-order
and credit side by side is a genuine choice or a trap. A credit trade fills at
the price quoted when it is submitted, so the gap between the quote the engine
gave when an order was signed and the fill it performed three confirmations later
IS the cost of per-order settlement.

Measured, that cost is **not systematically against the buyer**: fewer than half
of fills landed worse than quoted, and the median drift is zero or slightly in
the buyer's favour. But the mean is well above the median in every arm, which
means a minority of fills land much worse. The honest headline is therefore
**variance, not a tax** — and the UI's "a quote, not a promise" is the right
phrasing, with the tail worth naming.

## What to do next

1. Decide §1 — charge the discount or stop showing it. It is the only finding
   here that is a defect rather than a trade-off.
2. Write down what the undrainable pool residue in §7 belongs to, and publish it
   as its own line in `/api/solvency` rather than as reserve.
3. Replace the sniper archetype in §6 with one that races a specific event, then
   re-run. Until then the sealed-bid claim is untested, not disproved.
4. Re-run §3 and §4 at the pool rate as well, because §2 says that is where five
   sixths of the trading happens and no experiment sweeps it yet.
