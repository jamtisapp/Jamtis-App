# Three-tier referral settlement

This documents the referral settlement and withdrawal-fee implementation, not
completion of the funded acceptance, terminal pro features or Gold Rush.
`XMRPAD_REFERRALS_V2=off` remains the default.
The mainnet deployment template and preflight keep it off. Do not activate it
for the final release until withdrawal charging, the referral UI and the funded
four-account rehearsal have passed their separate acceptance checks.

## Signed terms and migration

With the flag on, the book proposes `referralsV2` in its signed rules. On an
existing book the new section waits the notice, normally 72 hours. Until it
takes effect, the existing single-tier rates continue. Once active, existing
permanent links and existing markets use the new trading distribution:

| Tier | Share of actual platform fee |
|---|---|
| L1, trader's direct referrer | 24.5% |
| L2, L1's referrer | 7% |
| L3, L2's referrer | 3.5% |
| Total maximum | 35% |

This overrides only the distribution of platform revenue, not a market's
locked platform, creator or LP trading fee. Create-fee referrals retain their
existing locked terms, normally 20%, and never acquire upper tiers. Old accruals
are not repriced. Each fraction floors independently; missing ancestors and
rounding remain platform-owned. Creator fees and deposits never enter the split.
Pad and opt-in terminal fees are separate fee events, each with its own split.

## Ownership and accounting

Bindings remain signed, single-use and permanent, before the referred key's
first use. A person's distinct accounts may form a chain; literal self-loops,
cycles and rebinding are refused. All ancestry is checked at binding, including
ancestors beyond the three paid levels. A cyclic legacy chain fails closed
instead of paying an account twice; investigate such data before activation.

Each new tier credit names its exact `platform_revenue` event. A unique
`(revenue_id, tier)` index prevents a second credit for that event and tier.
The fee event, all allocations and the trade debit commit together. The
invariant checker verifies ancestry at the recorded tier, exact floor amounts,
event ownership/fee identity, individual tier ceilings and the combined 35%
ceiling. All three tiers use the existing claim, liabilities, reserve-root and
recovery-manifest accounting. Failed escrow fees and their tier credits are
voided together.

## Receipts and dashboard data

Buy receipts use version 8 when V2 is active, including on markets predating
activation. They sign the actual per-tier atomic amounts for the pad fee and
terminal fee separately. Curve LP base/variable fields are zero; dynamic pool
fields retain their actual values. Earlier receipt versions remain unchanged.
Both standalone verifiers understand v8. Balance-sell receipts sign the same
per-tier fields under their existing receipt domain.

For v8, `referrerAtomic` is the total paid across the three tiers, not the
amount received by the direct `referrerPk`. The individually signed tier fields
remove that ambiguity. No L2/L3 public keys or downline graph are added to a
receipt. The referral dashboard's `tiers` adds counts and past earnings per
tier, not identities, balances or PnL of downstream users.

## Verification boundary

`test/referrals-v2.test.js` covers exact settlement, notice migration of old
links/markets, creator isolation, signed receipts and claims.
`test/attack/referrals-v2.test.mjs` attacks duplicate allocations, corrupted
ancestry/event/budget records, failed escrow and refused price limits, and
checks the recovery manifest. The pure arithmetic and cycle tests remain in
`test/referral-v2-math.test.js`.

These are simulated unit/attack checks, not the required funded four-account
trading/withdrawal/claim rehearsal. See the working ledger for its status.
Gold Rush is not implemented or active.

## Intentional on-chain withdrawal fees

The V2 rules now also sign `withdrawalBps=100`,
`withdrawalMinimum=network-fee`, and `withdrawalNetworkCharge=separate`.
All three additions wait the 72-hour notice on an existing book, including a
book that already activated the earlier three-tier-only rules. The active
signed rules, not the environment flag alone, control charging. Until those
fields take effect, old payout amounts remain unchanged.

The platform takes the greater of floor(gross withdrawal / 100) and the
quoted network fee. The separately disclosed network charge is also deducted.
The withdrawal gross is the XMR leaving an internal entitlement, after any
trading fees; returned token units are not part of it. The remaining amount
must be positive and meet the user's signed net minimum before any nonce,
note, shares or entitlement is consumed.

Coverage includes balance withdrawals, curve/pool exits, ordinary and zap-out
LP removals, holder/creator/referral claims, character seller proceeds, and
character creator/collector claims. Swap off-ramps delegate to the same balance
withdrawal or exit handlers and are not charged twice. Deposits, returned
overpayments, failed-order/deposit refunds, internal balance sells, token-only
pair removals, auto-compound credits and operator custody transfers do not
pay this withdrawal fee.

`withdrawal_charges` records the gross, network charge, platform charge, net,
source payout reference and a signed receipt. A global `platform_revenue`
event (`asset_id=''`, source `withdrawal`) feeds the same three referral tiers;
creator trading accruals are untouched. The source debit, charge, tier credits,
receipt and net outbox debt commit together. Claims still debit their gross
entitlement; only the net payment is queued. Existing liabilities, reserve-root
leaves and recovery manifests already carry the net queued debts and the
global referral balances, without adding the platform's retained fee as debt.

Withdrawal tier credits remain held until the source payout is confirmed sent.
A proven preflight refusal of a reversible holder/creator/referral claim cancels
the net intent, restores its gross entitlement and voids the charge and tier
credits in one transaction. Ambiguous outcomes never restore an entitlement.
Balance, exit and character refusals retain their original net debt and retry
without charging again.

Balance withdrawals and balance-deposit refunds are included in the network
fee meter's observed one-destination payouts, alongside exits and claims.
Previously they were recorded but excluded from the observation window, so a
balance-heavy book could keep using an estimate despite having real payout
costs. Operator sweeps and hot-output splitting remain excluded. The regression
in `test/feemeter-balance.test.js` failed before that correction.

Character listings support an optional trailing signed u64 `minPayout`; old
encodings remain byte-compatible. New listings require it once withdrawal fees
are active. At settlement a higher network fee cannot short-pay the seller:
the buyer is refunded instead. Legacy listings without a net floor must be
relisted after activation. Payouts already settled before activation keep their
recorded net amounts.

The wallet shows link/QR, anonymous tier counts and past earnings, fee/net
review before signing, and gross/net claim history. Claim all, creator and NFT
claims request withdrawal quotes and sign the quoted net minimum. Public
positions continue to omit payout addresses and account links. The new I20
invariant verifies charge arithmetic, receipt signatures/fields, exact tier
credits, source revenue and matching net payout debts.

`test/withdrawal-fees.test.js` exercises every payout family, internal-sell and
refund exclusions, required net floors, concurrent/replayed withdrawals,
refused/ambiguous claims, tampering and character price-floor protection.
`tools/referral-withdrawal-ui-check.mjs` drives a real Book with SimWallet in a
browser; it is explicitly not funded evidence. The separate
`tools/referral-withdrawal-check.mjs` uses an isolated real stagenet wallet and
a bounded funding plan; private state remains under ignored `data/`.
