# Hooks, reward containers, and permissionless dispersal

Status: **specification, not yet implemented.** Written before the code so the
commitments are designed in rather than retrofitted.

## The problem

Uniswap v4 has hooks because it has a VM: a third party deploys code, the runtime
executes it, and anyone can verify it ran correctly. Solana has CPI for the same
reason. Monero has neither. There is no VM, no contract, no runtime.

So we cannot offer trustless hooks. What we can offer is the next best thing, and
the thing that actually matters to a user:

> **Committed, auditable hooks.** You cannot verify our execution the way a VM
> would guarantee it. You *can* prove which hooks were declared when you bought,
> and what they did to what you are owed, signed by us, in a set we cannot
> retroactively rewrite.

No trustless execution, but no deniability either.

## Lifecycle points

These already exist as functions in `server/book.js`. Turning them into declared
extension points is mechanical.

| point | fires | typical use |
|---|---|---|
| `beforeOrder` | an order is submitted, before a subaddress is issued | allowlist, cooldown, per-buyer caps |
| `beforeFill` | a payment confirmed, before the quote is applied | dynamic fee, price adjustment |
| `afterFill` | a fill is written, before the receipt is issued | referral split, reward accrual, vesting |
| `onClear` | a sealed-bid window closes | clearing rules beyond the default |
| `onDecide` | an escrow launch succeeds or fails | consolation rewards, side effects |
| `beforeExit` | an exit is submitted | lockups, exit tax, cooldown |
| `afterExit` | an exit is paid | buyback, burn, container top-up |
| `onGraduate` | the curve closes and the pool opens | liquidity rules |

A hook is a pure function of `(context, config)` returning a **declared effect**,
never arbitrary mutation. Effects are a closed set: adjust a fee, credit a
container, block with a reason, split an amount. A hook that could do anything
would be a hook nobody could audit.

## Declaration and commitment

1. A market declares its hooks **at creation**, as an ordered list of
   `{ point, hook, config }`.
2. That declaration is canonically encoded and hashed into `metadataHash`.
3. `metadataHash` is already a field in every signed receipt — it exists in
   `server/receipts.js` today and is currently empty. This is what fills it.
4. Hook effects are recorded per fill and committed into the liability root.

So a buyer's receipt says, in a signature we cannot repudiate: *these hooks were
declared when you bought, and this is what they did to your position.*

Changing a market's hooks after launch changes `metadataHash`, which no longer
matches the receipts already issued. The change is therefore **visible**, not
silent. That is the whole security model.

## Reward containers

A container is a labelled pot of XMR inside a market, held separately from the
reserve because it is a different debt.

```
  container {
    id            per market, per purpose
    balanceAtomic accrued, unspent
    threshold     the calibration knob
    policy        pro-rata by units at a snapshot, or flat per holder
    snapshotMode  'at-trigger' | 'at-accrual'
  }
```

Hooks credit containers. `afterFill` might route part of the platform fee into
`rewards`. `afterExit` might route an exit tax into `buyback`.

### Why a threshold exists

Distribution costs a Monero network fee per payout. If a holder's share is worth
less than the fee to send it, distributing **destroys value** — the network takes
more than the holder receives.

So a container does not disperse continuously. It accrues until

```
  balance >= threshold
```

where `threshold` is calibrated so that the **smallest** eligible holder's share
still exceeds the measured network fee by a sensible margin. That number is not a
guess: the hostile drill measures real fees from the `fee` field of every
`transfer` response, and the threshold is set from that measurement.

Calibration is per market, because a market with 20 holders and a market with
2,000 have very different per-head economics.

## Permissionless dispersal

**Anybody can fire a container, and whoever fires it pays the network fees.**

This is the crank pattern from Solana and the keeper pattern from Ethereum, and it
fits here for one specific reason: the expensive part of a distribution is not
computation, it is N Monero transactions. Someone has to pay for those. Making it
permissionless means it is not always us, and it means a distribution cannot be
withheld by an operator who does not feel like paying.

The flow:

```
  1. anyone calls GET /api/container?asset=&id=
     -> { balance, threshold, ready: true, holders: 100,
          estimatedFeeAtomic, feeDepositAddress, quoteExpiresHeight }

  2. the caller sends estimatedFeeAtomic to feeDepositAddress
     (a normal Monero payment, same machinery as every other deposit)

  3. once confirmed, the book executes the distribution, paying the
     network fees out of the deposited budget

  4. leftover budget is returned to the caller's refund address;
     a shortfall pauses the run rather than eating the container
```

### Rules that make this safe

- **The container is never touched to pay fees.** Fees come only from the
  caller's deposit. A dispersal that runs out of budget stops and resumes later;
  it never silently takes from what it is distributing.
- **Below threshold, it cannot be fired.** Otherwise an attacker triggers
  hundreds of dust distributions to burn holder value and operator time.
- **One run at a time per container**, with the snapshot height fixed at the
  moment the run starts, so concurrent triggers cannot double-pay.
- **Resumable.** A run that dies mid-way records how far it got. A restart
  continues; it does not start over. This is the failure that would double-pay.
- **Every payout is a chain transaction**, reconcilable against the wallet. The
  book's claim of what it distributed must match what the chain shows, to the
  piconero.
- **The caller may take a tip**, declared in the market's hook config, so cranking
  can be profitable rather than charitable. A tip is an effect like any other and
  is committed the same way.

### Pull as the fallback

Push is right when shares are comfortably above the fee. For long-tail holders it
never will be. So a container also supports **claim**: a holder proves their share
with their receipt plus a Merkle proof, supplies a payout address, and pays their
own fee out of the amount. Dust holders wait and claim when it is worth it, or
never — and unclaimed value stays a visible debt rather than quietly becoming
operator revenue.

## Liabilities — the gap this closes

Today `/api/solvency` reports the reserve, escrow, undelivered payouts and
unreturnable change. The liability root commits to **units owned**.

A container balance is a **different debt**: XMR owed to unit holders. It is not
in the root. That means in a guardian recovery right now, guardians could pay out
everyone's tokens and have no idea holder rewards were owed on top.

(Since written: the creator-fee splits that exist today, `creator` and
`rewards` only, are fixed at launch and committed in `metadataHash`; holder
rewards and creator balances are counted as liabilities. `pool` and `buyback`
are refused: no fee is kept in the pool and nothing is bought back or burned
(owner decision 2026-10-14). The buyback and burn examples in this spec are not
built. See [fees.md](fees.md).)

That is a hole in the escape hatch, and this spec closes it:

- container balances appear in `/api/solvency` as their own pot
- container leaves are committed into the liability root alongside note leaves
- `walletShouldHoldAtLeast` includes them

## Not permissionless in the way a VM is

Worth stating plainly. A third party cannot write a hook and deploy it. Every hook
is our code, reviewed by us, declared per market. This is a plugin system with a
gatekeeper, not Uniswap v4.

Making it genuinely permissionless would need a sandboxed deterministic
interpreter with the hook's bytecode hashed into the commitment. That is real work
and a real attack surface — but it is the closest thing to a VM Monero has ever
had, and this design is the honest first step toward it.
