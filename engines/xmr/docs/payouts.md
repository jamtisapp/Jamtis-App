# Payouts under Monero's output lock

Every Monero payment the book makes (exits, LP withdrawals, order refunds and
change, escrow refunds, holder-reward and creator claims, vault sweeps) goes
through the outbox (`server/outbox.js`). This page covers one constraint that
shapes how fast that money can leave, how the book behaved under it, and what
now keeps a burst of payouts moving.

## The constraint

Monero locks every output a wallet receives for 10 blocks
(`CRYPTONOTE_DEFAULT_TX_SPENDABLE_AGE`, about 20 minutes). That includes the
change from the wallet's own sends. A payout spends at least one unlocked
output and returns its change locked. So a hot wallet holding `n` unlocked
outputs can make at most `n` payouts per 10 blocks, whatever its balance.
Further sends are refused by monero-wallet-rpc with:

```
not enough unlocked money (-37)      WALLET_RPC_ERROR_CODE_NOT_ENOUGH_UNLOCKED_MONEY
```

Two related refusals: `not enough money (-17)` means the balance itself is short.
`Transaction would be too large. try /transfer_split. (-16)` means the send
would need more than one transaction. wallet2 raises all three before it builds
or relays a transaction (`wallet2.cpp`, `create_transactions_2`), so nothing has
left the wallet when one of them comes back.

## How the book handled it before this change

This section was found by reading the code and confirmed with the locking sim
(`test/payout-locking.test.js`, "the stall").

**The error is classified as safe to retry.** `RpcWallet.transfer` turns the
RPC error into `monero-wallet-rpc transfer -> not enough unlocked money (-37)`.
`PREFLIGHT_REFUSAL` matches it, so the intent goes `sending -> refused`. That
is correct, because no transaction exists.

**What each kind does on a refusal:**

| kind | business row | user sees | retried? |
|---|---|---|---|
| exit (sell), LP withdrawal | `exits.status = 'payout_failed'`, `reason` = the raw wallet text | HTTP 200 with `status: 'payout_failed'` and that reason; no txid | yes, every tick |
| order refund, escrow refund | order stays `refunding`, reason "refund is queued and will be retried" | order status | yes, every tick |
| change | order reason "change of N is queued and will be retried" | order status | yes, every tick |
| holder-reward claim, creator claim | intent **cancelled**, entitlement restored, claim nonce released | HTTP **503** "the payout could not be sent and your claim was restored" | **no**; the holder must submit the claim again |
| vault sweep | intent cancelled | health `custody` | the next tick decides again |

**Retry cadence.** `retryPayouts()` runs on every tick (`XMRPAD_WATCH_MS`,
default 5 s). It sends every queued or refused intent, oldest first, one wallet
call each, with no backoff, and it does not stop after the first refusal.
`RpcWallet.transfer` makes two RPCs per attempt (`validate_address`, then
`transfer`). So 58 stuck payouts cost about 116 refused wallet calls every 5
seconds until change unlocks. `payout_attempts` counts every one.

**Double-sends and lost payouts.** Neither happens. The `queued|refused ->
sending` claim is a single guarded UPDATE, a -37 is raised before any
transaction exists, and every debt has its intent in the same database
transaction. An ambiguous error (a dropped socket) is `uncertain` and is never
resent. The cost is latency, not money.

**Throughput.** Measured in the sim with 60 exits inside 2 blocks against a
wallet holding two large outputs:

- 2 paid at once
- 10 of 60 paid after 40 blocks
- all 60 paid after about 290 blocks, which is roughly 9.7 hours at 2-minute blocks

Each lock period frees exactly the two change outputs.

**Side effects:**

- Custody sizes the float from `unlockedAtomic`. While change is locked the
  float looks smaller than it is, so `refill-needed` can be flagged spuriously
  and sweeps come out smaller. This is conservative, not unsafe.
- An `uncertain` payout is counted both as still owed and as gone from the
  wallet, so solvency can read short until `resolve()` settles it. This was
  already true before this change.

## What changed

### 1. A locking sim wallet (tests)

`new SimWallet({ locking: true, unlockBlocks: 10, feeAtomic, feePerOutputAtomic })`
models outputs:

- each output (a deposit, a self-transfer arrival, or change) is spendable once
  it has 10 confirmations
- a transfer consumes whole outputs: the smallest single unlocked output that
  covers the send, otherwise largest first
- change becomes a new output, locked
- a send the unlocked outputs cannot cover fails with the same text as
  wallet-rpc: `not enough unlocked money (-37)`, or `not enough money (-17)`
  when the balance itself is short

`consolidate(pieces)` is a test control that leaves the wallet holding a few
large outputs. Locking is off by default, so every older test keeps an
always-spendable wallet.

### 2. Hot float output splitting (`server/hotfloat.js`)

The fix is more outputs, not more money. On every tick, after payouts and
before custody, `HotFloat.maintain()`:

1. Does nothing while money-out is paused. The paused tick returns before it
   runs, and the job checks `moneyOutBlocked()` itself as well.
2. Does nothing while an earlier split is `sending` or `uncertain`, or is sent
   but not yet mined. Its outputs are not listed until they are mined.
3. Counts the unspent outputs of at least the split size. Locked outputs are
   counted too: they unlock within 10 blocks, and counting only unlocked ones
   would split again on every tick of the lock that follows each split.
4. If the count is under `XMRPAD_HOT_OUTPUTS_TARGET`, it refills to 1.5x the
   target. The overshoot stops it sending a 1-output split every time a payout
   takes the count one under. Each split transaction sends `k` outputs of the
   split size (`k` from 2 to 15) to the book's own `xmrpad-hot-float`
   subaddress. That subaddress is created once and stored in `hot_float_state`.
   Inputs are restricted with `subaddr_indices` to the subaddress holding the
   most unlocked money, never the hot-float subaddress itself. That way a split
   never spends the payout-sized outputs it is making. At most 4 split
   transactions run per tick, and each needs its own unlocked source.

**Money owed is never touched.** The destination is our own wallet, so the
balance changes by the network fee and nothing else. The job refuses to run
(`no-surplus`) unless the book's live surplus (wallet plus vault, minus
liabilities and escrow, from `Safety.liveSolvency`) covers 4x a payout fee for
each split. It also refuses (`solvency-unknown`) when that surplus cannot be
read.

**Fees.** The fee is recorded in the fee meter under kind `split`. Like a
sweep, it is outside `PAYOUT_KINDS`, so it never moves the exit price. It comes
out of the surplus like every other network fee, and solvency sees it in the
wallet balance.

**Idempotent across crashes.** Each split transaction is one outbox intent of
kind `split`:

- `address` is the hot-float subaddress
- `amount_atomic` is the size of each output
- `meta.split = { count, fromSubaddr }` and `meta.sentHeight`

A refusal cancels the intent; the next tick decides afresh. An ambiguous
failure or a crash leaves it `sending` or `uncertain`. `resolve()` then looks
for a transaction paying `count` outputs of that size to that address and marks
the intent sent. Nothing is resent, and no new split runs until the intent is
settled.

`OWN_MONEY_KINDS = ['sweep', 'split']` are never counted as owed (outbox
`status()`, custody `mustHold`, health). They are still checked by
reconciliation (their txids are known) and by rebuild. Rebuild skips the
hot-float subaddress when it compares deposits.

**RPC.** The job uses `transfer`, not `transfer_split`, with up to 15
destinations. `transfer` builds exactly one transaction or refuses before
relaying (-16), so one intent maps to one txid. `transfer_split` may spread
destinations, and even one destination's amount, over several transactions,
and a crash between them could not be settled per intent.

Why 15: a transaction holds at most 16 outputs (`BULLETPROOF_PLUS_MAX_OUTPUTS`)
and wallet2 keeps one slot for change (`BULLETPROOF_MAX_OUTPUTS - 1`). See
`MAX_TX_DESTINATIONS` in `server/config.js`.

`RpcWallet.outputs()` reads `incoming_transfers` (`transfer_type: available`),
which returns each output's `unlocked` flag. When an older wallet-rpc build
omits that flag, `outputs()` falls back to the 10-block rule.

### 3. Batched payouts

When the tick finds two or more queued or refused payouts, it sends them oldest
first, up to `XMRPAD_BATCH_MAX` (at most 15) per transaction, through
`Outbox.payBatch`.

**What counts as safe to batch.** Only intents that are already in the outbox
as `queued` or `refused`, of the payout kinds (`exit`, `refund`,
`escrow-refund`, `change`, `dividend`, `creator`). Every one of those was
written in the same database transaction that debited the holder. Sweeps and
splits are never batched. Inline sends at submission time still go out one by
one, at once. Batching only applies to what is waiting.

**Per-payout idempotency is kept:**

- **Before the wallet call.** All intents are claimed (`-> sending`) in one
  database transaction.
- **Wallet accepts.** Every intent is `sent` with the shared txid and an equal
  share of the fee. The shares sum exactly to the fee, and the fee meter learns
  the real per-payout cost.
- **Wallet refuses (preflight).** Every intent is `refused`, so all stay
  retryable and none is marked sent. If every intent in a chunk is refused, the
  chunk is halved and each half tried, down to single sends. That way one bad
  address or a thin unlocked balance cannot hold the rest back. Outcomes reach
  business rows only once final for the pass, so a reward claim refused inside
  a big batch is not restored to its holder while a smaller batch is about to
  pay it. When even the smallest send is refused for funds (-37 or -17), the
  pass stops (`stalled`) instead of costing a refused call per remaining
  payout.
- **Ambiguous failure or crash.** Every intent is `uncertain`. `resolve()`
  settles each from the batch transaction's destinations by address and amount.
  Credited outputs are counted per `(txid, address, amount)`, not per txid. One
  batch transaction can settle each of its intents exactly once, and two
  identical payouts in one batch settle once each. A third identical intent
  that was not in the transaction is never credited.
- **Rebuild.** Rebuild now matches every intent sharing a txid against its own
  destination.

### 4. The user-facing message

An exit refused for locked funds now reads:

> queued: the hot wallet's funds are waiting out Monero's 10-block lock;
> retried automatically on every tick (...)

The `payout_failed` status itself is unchanged, for API compatibility.
Reward and creator claims keep their existing semantics: on a refusal the claim
is restored and the holder gets HTTP 503. With splitting and batching that
should now be rare. Keeping such a claim queued instead of restoring it is a
possible follow-up, but it changes the claim API.

## Configuration

| variable | default | meaning |
|---|---|---|
| `XMRPAD_HOT_OUTPUTS_TARGET` | `24` | outputs of at least the split size to keep. `0` turns splitting off. Range 0 to 240. |
| `XMRPAD_HOT_OUTPUT_ATOMIC` | unset | size of each split output. Unset: the 90th percentile of the last 200 payouts, never below the floor. |
| `XMRPAD_HOT_OUTPUT_FLOOR_ATOMIC` | `10000000000` (0.01 XMR) | the smallest split output |
| `XMRPAD_BATCH_PAYOUTS` | `on`, except `off` on mainnet | batch same-tick payouts |
| `XMRPAD_BATCH_MAX` | `15` | destinations per batch, capped at 15 |

Splitting is inert on a wallet that cannot list its outputs (the default sim).

## Privacy of batching

One transaction paying many holders could suggest the payees share a payer.
They already do, because the book pays everyone. On chain, Monero's one-time
output keys mean an outside observer cannot see who received the outputs of a
transaction. What a batch adds is narrower:

- **What a payee can see.** A payee can see that their payout's transaction
  had several other outputs, and so roughly how busy the book was at that
  moment. They cannot see who received those outputs or how much.
- **Tx keys.** A transaction has one tx private key, plus one additional key
  per subaddress destination. If the book ever hands a user the tx key as a
  payment proof (`get_tx_key` / `check_tx_key`), that user could test whether
  an address they suspect was also paid in the same transaction, and how much.
  The book does not hand out tx keys today. If it ever does, it must use
  `get_tx_proof` per destination, or stop batching.
- **Spend-time heuristics.** Outputs of one transaction that are later spent
  together hint at common ownership. Payees spend their outputs independently,
  so this does not link them. It also makes no difference to the book's own
  change.

**Recommendation.** Leave batching `off` on mainnet until the stagenet load
test confirms the gains, and the book has committed to never sharing tx keys.
After that it is reasonable to turn `on`: splitting alone removes most of the
stall, and batching mainly helps once a burst outruns the split outputs. Keep
splitting `on` everywhere. It is a self-transfer and links nobody.

## Metrics (`/api/health` -> `payouts`)

- **`queue`**: `queued`, `refused`, `sending` and `uncertain` counts, `depth`
  (their sum), and `oldestWaitingMs`. Payout kinds only.
- **`timeToPaid`**: from the intent's creation (the debt) to the moment it was
  marked sent, over the last 200 payouts. Gives `p50Ms`, `p90Ms`, `p99Ms`,
  `maxMs`, `batchedShare`, and the last 50 as `{ kind, ms, attempts,
  batchSize, paidAt }`. No references or addresses are included.
- **`batching`**: `{ enabled, maxDestinations }`.
- **`hotFloat`**: the target, the split size and where it came from, and the
  last pass. The last pass gives its action (`none`, `split`, `no-source`,
  `no-surplus`, `paused`, `split-pending`, `split-unresolved`,
  `split-refused`, `split-uncertain`), the counts `outputs` and `unlocked` of
  split-sized outputs, and any splits it sent.

## Tests

`test/payout-locking.test.js` runs with the locking sim:

- the 60-exit burst, before (2 outputs, one payout at a time: 10 of 60 after
  40 blocks, all after about 290) and after (split plus batch: 32 paid inline,
  all 60 within 10 blocks)
- batching alone
- every intent paid exactly once, and wallet destinations summing to the ledger
- conservation (in - out - fees = balance) and solvency
- a crash mid-batch resolving every intent to the batch txid with zero sends
- a refused batch leaving everything retryable
- two identical intents in one batch
- a split being a fee-only self-transfer, idempotent across a crash and restart
- the split refusing while money-out is paused, and without surplus
