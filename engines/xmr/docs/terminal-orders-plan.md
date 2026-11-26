# Terminal pro orders: implementation plan

Status: planning while the existing funded referral claims wait for Monero
finality/unlocked outputs. This document does not claim these features exist.
Do not repeat the paid withdrawal or add funding to that rehearsal.

## Scope and economics

- Resting limit buys and whole-note limit sells; whole-note stop-loss and
  take-profit sells; signed cancellation and bounded block-height expiry.
- Executions use the existing in-app balance buy/sell settlement. They are
  signed with `venue=terminal` and pay the active, separately signed 1%
  terminal fee exactly once, in addition to pad/creator/LP trading fees.
- Internal proceeds remain balances: no withdrawal/network fee until XMR is
  intentionally paid on-chain. Manual project-page trades remain pad venue.
- Orders do not promise reserved funds or notes. Balances and note ownership
  are rechecked at execution; an order with insufficient funds, spent notes,
  changed account permissions or an unmet execution limit does not fill.
  The UI must state this rather than imply guaranteed execution.
- Default off pending verification. Turning the feature off stops fills but
  does not make existing signed orders executable through another endpoint.
  Cancellation remains available for existing orders.

## Signed authorization

Use the existing binary codec, Ed25519 verification, network byte and signature
domain; do not introduce a separate crypto or untrusted-JSON signing scheme.

- `TERMINAL_ORDER` binds owner key, unique nonce, trigger kind/price, bounded
  expiry and SHA-256 of a complete signed execution op.
- The inner op is a `BALANCE_BUY` or `BALANCE_SELL`, with the same owner and
  expiry, a required positive execution limit and terminal venue. Stop-loss
  and take-profit are sell-only. The server derives asset and side from the
  signed inner op rather than trusting HTTP metadata.
- `TERMINAL_CANCEL` binds owner, order ID, nonce and expiry. Only that owner
  can cancel. A filled or expired order cannot be resurrected by a replay.
- Stored signed execution ops are private authorization material and must
  never be returned in dashboard, tape or public order read responses.
- Register the inner execution hash permanently. Normal balance endpoints
  must refuse registered execution ops without an unforgeable in-process
  execution capability, including after cancellation, expiry or disabling the
  feature. Otherwise possession of an old signed payload could bypass its
  trigger or cancellation. HTTP JSON cannot carry that capability.

## Trigger and limit semantics

- Limit buy: quote all-in execution spend (including terminal fee) and compare
  with the signed maximum using BigInt cross multiplication, not a truncated
  per-unit division. A required trigger/limit price must agree with the signed
  execution maximum.
- Limit sell: compare trading-net balance credit against both the signed
  per-unit trigger price and signed total minimum proceeds.
- Stop-loss: latch when the book's current marginal market price is at or
  below the signed trigger. Take-profit: latch at or above it. Record trigger
  height/price once. Both are stop-limit orders, not guaranteed market stops:
  after triggering, execution still requires the signed net-proceeds floor.
- A gap can trigger without filling. A later recovery does not erase the
  trigger. No quote or trigger permits mutation of the signed execution op.
- Use the market/LP fee state at the actual execution height. No external
  price oracle, client-side trigger or fabricated price feed is authoritative.
- Check expiry before triggering and again before committing a fill. Process
  a bounded fair batch at most once per order per observed height.

## Atomic settlement and account protections

- Placement verifies both signatures, team gates, market, expiry, required
  limits and account perimeter. Derived note/balance keys must already be
  correctly linked for a protected account.
- Verify second factor at placement against the exact signed execution
  digest. Persist only a bounded authorization grant, never an OTP, passkey
  assertion or reusable second-factor secret.
- A protection grant must bind current account resolution and an explicit
  monotonic protection revision. Account changes invalidate it; a freeze
  always stops execution. Do not treat a timestamp as a collision-free revision.
- Recheck the grant and account perimeter at execution, and synchronously
  recheck protection state inside the actual settlement transaction.
- The balance debit/credit, note consumption/minting, fees/referrals, ordinary
  receipt and terminal order's filled state/receipt must commit in one SQLite
  transaction through balance-settlement hooks. Do not mark filled only after
  an asynchronous settlement response; that leaves a crash window.
- Order/cancel mutexes serialize this process's attempts. Persistent status
  compare-and-update and the existing nonce/spend-marker constraints defend
  against multiple processes. Cancellation winning before the fill commit
  must roll back that fill, not merely change the dashboard label.
- A refusal leaves the order active with a useful reason until cancellation
  or expiry; a filled, cancelled or expired row is never overwritten by a
  late error handler. Bound per-owner/global open-order counts and cycle work.

## UI and hotkeys

Operate mode: retain the terminal's incumbent visual identity and components.
Phone-first order entry, progressive disclosure for trigger/limit details, an
open/triggered/history view, and clear cancel controls. Never show a control
as working before its write is persisted.

- Show pad fee, terminal fee, required maximum/minimum, expiry and the
  unreserved-funds/stop-limit caveats before signing.
- Preserve note-key metadata locally before posting a resting buy so closing
  the browser or losing the HTTP response cannot lose a subsequently minted
  note. Cancelled/expired records must not make key indices reusable.
- Hotkeys are opt-in, ignore repeats/composition and editable fields, and
  never bypass confirmation, limits or terminal venue signing. Provide
  equivalent labelled touch buttons; phone use must not require a keyboard.
- Verify at 390×844 before desktop, click/place/cancel real simulated orders,
  inspect screenshots, fix in a bounded pass and run live accessibility checks.

## Verification and funded evidence

Tests must cover exact fee/referral receipts; required and crossed limits;
trigger equality/gaps/latching; cancellation/expiry; signed-op tampering;
wrong owners/networks/venues; nonce and raw-inner replays; direct endpoint
bypasses after cancellation; parallel cycles/cancels/manual sells; atomic
rollback on a failed terminal state update; restart recovery; protection
changes/freezes/derived-key boundaries; disabled mode and bounded work.

For each finding, first preserve a failing regression test and its evidence,
then fix and verify. No standalone exploit tooling; local/stagenet only.

After referral acceptance, the terminal funded rehearsal must use only
already-funded, explicitly accounted-for balances; no new funding is approved
by the latest continuation instruction. Keep the accepted LP wallet isolated.
Disclose the actual source snapshot and deposit provenance, and record a
pass/fail table and transaction/receipt references. A simulated test is not a
substitute for that funded evidence.
