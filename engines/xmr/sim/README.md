# The simulation

An agent-based simulation that drives the **real engine**. Every market it opens
is a real `Book` over a real `node:sqlite` database and a real `SimWallet`. Every
buy is a signed `ORDER` op paid to a real subaddress and settled by the real
watcher after real confirmations. Every sell is a signed `EXIT` op with a real
spend marker. Nothing in `sim/` computes a price, a fee, or a balance.

That constraint is the whole point. A simulation that reimplements the pricing
proves only that the simulation agrees with itself. This one exercises the
product, so when it says a fee earns 0.14 XMR, that number came out of
`markets.fees_atomic` after the engine put it there.

```
  sim/                                     server/
  ────                                     ───────
  agents.js      when to trade    ──────>  book.js       submitOrder / submitExit
  world.js       the clock, the   ──────>  curve.js      every price
                 population               rewards.js    points and tiers
  metrics.js     reads results    <──────  receipts.js   receipts, liability root
  report.js      renders them              wallet.js     SimWallet (unmodified)
```

## Running it

```bash
node sim/run.mjs list                        # what each experiment decides
node sim/run.mjs fee-sweep                   # one experiment
node sim/run.mjs all --quick                 # everything, small and fast
node sim/run.mjs fee-sweep --seeds 5 --days 20 --agents 200
npm run sim -- graduation                    # same thing through npm
```

Flags: `--seeds N` (repeats per arm, to stop one lucky run speaking), `--days N`
(simulated days at 720 two-minute blocks each), `--agents N`, `--quick`.

Results print as markdown tables and are written to `sim/out/` as JSON and CSV.
`sim/out/` is gitignored: it is evidence, not repository contents.

Runtime, measured: `--quick` finishes in seconds. `all --seeds 2 --days 6
--agents 100` took **912 s**. Cost grows faster than the tick count because the
engine republishes the liability root on every tick that fills an order, and that
root covers every outstanding note — which is the product's real behaviour, not
an artifact of the harness.

Findings from the first full sweep are written up in
[`docs/simulation.md`](../docs/simulation.md).

## The experiments

| experiment | question it replaces an argument with a number for | decides |
|---|---|---|
| `fee-sweep` | is 1% the right platform buy fee | `FEES.buyBps` |
| `exit-fee` | who actually pays the flat exit fee | `FEES.exitAtomic` |
| `graduation` | is the price really continuous across graduation | `CURVE_DEFAULTS.supply`, `MAX_GRADUATION_JUMP_BPS` |
| `rewards` | do tier discounts pay for themselves | `TIERS[].feeDiscountPct` |
| `sealed-vs-continuous` | do sealed windows remove the sniper edge | default fill mode, `SEALED_DEFAULTS.windowBlocks` |
| `escrow` | what does a failed escrow launch cost its buyers | `ESCROW_DEFAULTS` |
| `bank-run` | does a simultaneous exit break the book | the published solvency claim |
| `latency` | do per-order buyers get a worse price than quoted | whether credit is a different product or a better one |

## Engine or model: the line every result is graded against

Every table is labelled. The distinction is not decoration.

**Engine.** Revenue, reserves, prices, payouts, refunds, residue, solvency,
points, tiers, receipts, liability roots. These come out of the product. Change
the agents and you change the scenario, not the arithmetic.

**Model.** Whether an agent trades at all, how much it sends, and whether it
walks away when trading gets expensive. This lives entirely in `agents.js` plus
one elasticity rule in `world.js`:

```
  cost      MEASURED: the engine is asked what this exact buy fills at, and what
            selling those units straight back would pay
  reaction  ASSUMED:  abandonment rises linearly once that cost passes
            `toleranceBps` (300), reaching certainty `spreadBps` (1500) above it
```

So the LEVEL of a revenue number is engine. The SHAPE of a revenue-versus-fee
curve depends on that assumption, and any experiment that leans on it says so in
its own output.

## How the constants are swept

By assignment to the constant the engine reads, not by passing a different number
into a copy of the engine:

```js
FEES.buyBps = 200n          // curve.js reads FEES per call, so the product is
                            // now running at 2% everywhere it would run at 2%
```

`world.js` records every original value and restores it when the run ends, and
`test/sim.test.js` asserts that restoration. Constants exported as plain BigInt
(`REFERRAL_BPS`, `POINTS_PER_MILLI_XMR`, `STREAK_*`, `MIN_BUY_ATOMIC`,
`DEPOSIT_CONFIRMATIONS`) cannot be swept this way. Where one of those is the
subject, the experiment says how to re-run the whole thing against a different
setting instead of pretending it swept it — see `latency`.

## Time

Two parts of the engine read wall-clock time: row timestamps, and the
consecutive-day rule behind reward streaks. `sim/lib/clock.js` replaces
`Date.now` for the duration of a run so the engine experiences days passing at
the rate its blocks say they should, then puts it back. The streak rule itself is
never reimplemented.

## Reproducibility

Agent keys, note identifiers, arrival times and order sizes all derive from the
run's seed. The same seed produces the same book: `test/sim.test.js` asserts it.
Quote a seed with any result.

## What it does not simulate

Named because a simulation's silences mislead more than its numbers:

- **A real chain.** No reorgs, no fee market, no mempool. `SimWallet` confirms
  what it is paid, and network fees are whatever `FEES.exitAtomic` says.
- **Onramp swaps.** Runs with `XMRPAD_ONRAMP=off`; the cross-chain leg that can
  outlive an order is not exercised here.
- **Multiple simultaneous markets.** One market per run, so contention for the
  wallet and the shared reserve across launches is untested.
- **Adversaries with a strategy.** Agents follow fixed policies. Nothing in here
  searches for an exploit, so a clean run is evidence of no ACCIDENT, never
  evidence of no ATTACK.
- **Credit / pXMR.** Not built, so not simulated. `latency` measures the gap that
  credit would close rather than modelling credit itself.
