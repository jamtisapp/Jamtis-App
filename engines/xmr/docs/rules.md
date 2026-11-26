# The rules

## What the rules are

Every number your money depends on is published in one document, signed with
the operator key, at **`/rules.json`** (also `/api/rules`, and readable at
**`/rules`**):

| Part | What it says |
| --- | --- |
| `fees.platformBps` | the platform fee on every trade of markets created while it is in force (100 = 1%); each market locks it at creation |
| `fees.maxTotalBps`, `fees.creatorMaxBps` | the most a trade of a market created under these rules can cost in fees (5%; 6% until 2026-10-29), and the most a creator may add (4%; 5% until 2026-10-29). A market keeps the ceiling it was created under ([fees.md](fees.md#the-5-ceiling-owner-decision-2026-10-29)) |
| `fees.poolLpBps`, `fees.poolCreatorMaxBps` | the LP cut new LAUNCHPAD markets lock for pool trades (coin-coin pairs have their own dynamic LP fee, `pairs.lpFee`, team decision 18 Oct), always 0: no LP cut, liquidity providers earn no fee share, pools are seeded by the team (`config.js POOL_LP_BPS`, a constant with no knob; owner decision 2026-10-16), and the most a creator part charges on a pool trade (400 = 5% - 1% - 0, the same as on the curve; 500 under the 6% ceiling until 2026-10-29). Kept as fields so the books that signed the 2026-10-15 values (25 / 475) move to 0 / 500 through the ordinary diff, and older manifests keep verifying. Both `higher-costs`: a raise waits out the notice ([fees.md](fees.md#no-lp-cut-on-pool-trades)) |
| `graduation.reserveAtomic` | the curve reserve at which a new market graduates into its pool (10 XMR). Each market stores the graduation point it derived at creation. Classified `any`: every change waits out the notice |
| `fees.defaultCreatorBps` | the creator fee of a standard launch |
| `fees.createFeeAtomic`, `fees.createFeeWaivers` | the create fee, and the creator keys that do not pay it |
| `fees.referralPlatformShareBps`, `fees.referralCreateShareBps` | the XMR referral shares (2500 = 25% of the platform fee; 2000 = 20% of a paid create fee), taken from the platform's cut, never added to what a trader pays; each market locks both at creation. Every change to either waits out the notice period ([fees.md](fees.md#referral-payouts)) |
| `exitFee.*` | how the exit fee is priced: the method in words, then fallback, floor, ceiling, margin and the payout size used |
| `confirmations.fill`, `confirmations.sell` | blocks before a buy fills (10) and before a note can be sold (15) |
| `caps.*` | per-order, per-market and book-wide caps (`0` = no cap) |
| `custody.*` | whether a multisig vault is used, its address, and the hot wallet float policy |
| `allowlist.mode` | whether the book is team-only. Counts are shown live beside the document; entries never are |
| `notice.hours` | how long a change that costs you is announced before it applies |

Each version has a number (`version`, +1 per change), the moment it takes
effect (`effectiveAt`), the hash of the version before it (`prevHash`), its
own `hash`, and the operator's `signature`. Every past version stays public:
`/api/rules/history`, or `/rules.json?version=N` for one.

Every receipt names the rules version the trade executed under
(`rulesVersion`, inside the signature).

The halt (kill switch) is not a rule. It stops new money coming in, takes
effect at once, and never stops exits.

## How changes work

The operator changes the rules by changing the book's configuration and
restarting it. At boot the book compares what the configuration asks for with
the latest published version, and judges every changed field:

**Applies now** — changes that only protect you: a lower fee, a lower fee
ceiling, a tighter or new cap, more confirmations, a longer notice period,
turning the allowlist on.

**Waits** — changes that make things cost more or riskier for you: a higher
fee of any kind, a higher ceiling or creator maximum, a cap loosened or
removed, fewer confirmations, a shorter notice period, turning the allowlist
off, any change to custody, any change to the create-fee waiver list, any
change to how the exit fee is priced. These are published at once as a
**pending** version with `effectiveAt` = now + notice. The notice is 72 hours
by default (`XMRPAD_RULES_NOTICE_HOURS`); on mainnet anything under 48 refuses
to start. A change that shortens the notice still waits the old, longer one.

Why: a change that costs you should never land on you by surprise. During the
notice period every page shows a banner with what changes and a countdown
(`/api/rules/pending` has the same), an optional Telegram message goes out
when the change is queued and when it takes effect, and **the book keeps
enforcing the old rules until `effectiveAt`**. So you can sell, withdraw or
claim under the rules you joined with.

**Mixed changes are split.** If a restart brings both kinds, the protective
fields are published at once as their own version (`immediate-part`), and the
whole new configuration is published as `pending`. Splitting is safe because
every field is enforced on its own: each one is either its old value or a
value that only protects you, so the combination is never riskier than the
old rules for any field. Fields that move together are judged separately for
this reason: lowering the platform fee under the same 5% ceiling raises the
most a creator may add, so the fee cut applies now and the creator maximum
waits. If a split would leave a document that does not make sense on its own
(a note sellable before it can fill), the whole change waits instead.

**Reverting cancels.** Restart with the configuration that is in force and the
pending version is cancelled by a new `cancel` version. Restart with a
different risky change and the old pending version is superseded and the
notice starts again.

**How the book enforces it.** Enforcement never reads raw configuration. The
book reads the active version and puts each value where it is checked: the
platform fee new markets are created with, the create fee and waiver list, the fee
ceiling at launch, the exit fee tiers, the confirmation counts on fills and
exits, the caps, the vault address and float policy, the allowlist (kept in
force with its last entries while turning it off is pending). A pending
version takes effect on the first tick at or after its `effectiveAt`, never
before.

**Fees already agreed never move.** Every market stores its platform fee,
creator part and split when it is created and is priced from them for ever
(owner decision 2026-10-14, see [fees.md](fees.md)). So a change to
`fees.platformBps`, `fees.maxTotalBps`, `fees.creatorMaxBps`,
`fees.poolCreatorMaxBps`, `fees.defaultCreatorBps` or
`graduation.reserveAtomic` (after its notice, if it is a raise or an `any`
field) only reaches markets created after it takes effect. `fees.poolLpBps`
is always '0' (`config.js POOL_LP_BPS`, a constant, owner decision
2026-10-16) and new markets and pairs lock LP 0 whatever an older version
says. A book upgraded from before the LP fields publishes them and the
`graduation` field as a pending change; a book that signed the 2026-10-15
values (25 / 475) drops `poolLpBps` to 0 at once (protective) and, since
the 2026-10-29 cut, lowers `poolCreatorMaxBps` to 400 at once as well (under
the 6% ceiling it queued 500 behind the notice). A book that signed the 6%
ceiling (600 / 500 / 500) moves to 500 / 400 / 400 at its next boot with no
notice: every one of those fields is a lower cost. Markets created before keep their
locked LP cut (0, or 25 on the few 2026-10-15 stagenet markets) and their
stored graduation point for ever. The operator has no path to change an
existing market's trading fees, up or down. The create fee and the exit fee
are not per-market terms and apply to everyone once in force.

Which version is active at a moment: the highest version whose `effectiveAt`
has passed, ignoring any version that a later one replaced before it took
effect.

## Verify it yourself

Users download the standalone verifier from the book itself
(`/verify.mjs`, the file `web/verify.mjs`):

```
node verify.mjs rules https://the-book.example
node verify.mjs rules saved-rules.json --key <operator public key>
node verify.mjs https://the-book.example        # rules, liability root and reserve proof together
```

Operators can still run `node tools/verify-rules.mjs <same arguments>`; the
two give identical verdicts (`test/verify-standalone.test.js`).

Neither imports anything from this repository; copy either anywhere with
Node 18 or later. It checks every signature, that each hash matches its contents,
that every `prevHash` names the version before it, that versions run 1, 2, 3
with no gaps, that publication times never go backwards, and that every change
which raised cost or risk was published with at least the notice the rules in
force promised (and never under 48 hours on mainnet). It exits non-zero on any
failure. Save a copy of `/rules.json` now and then: a later history that does
not contain your copy, unchanged, has been rewritten.

`node verify.mjs receipt <receipt.json>` (and the operator's
`tools/verify-receipt.mjs`) prints the rules version a receipt was issued
under, and checks it is covered by the signature.

## What the operator can and cannot do

**Can:**

- lower fees, tighten caps, add confirmations, turn the allowlist on: at once
- raise anything, loosen caps, change custody or the waiver list: only after
  the notice period, announced in public first
- halt new money at any moment

**Cannot, without it showing:**

- apply a raise early. The book refuses: it enforces the active version. A
  modified server could ignore this, but the history it signed would then not
  match what it charged, and receipts name the version each trade ran under
- rewrite or remove a past version. Each one is hash-linked to the one before
  and signed; the verifier and anyone holding an old copy will see it
- publish a raise with less notice than promised. The verifier rejects it

**Cannot at all:** stop you exiting during the notice period because of the
coming change. Exits are only paused when the chain itself is in doubt (two
daemons disagree), never because of a halt, a cap or a rules change.

Honest limits: this is a custodial book. The rules document makes the
operator's promises explicit, signed and checkable; it does not make them
impossible to break. The operator key signs the rules; it cannot move money.

## Operator settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `XMRPAD_RULES_NOTICE_HOURS` | 72 | notice for changes that cost users; mainnet refuses under 48 |
| `XMRPAD_CREATE_FEE_WAIVERS` | empty | comma-separated creator public keys exempt from the create fee (keys in `XMRPAD_OWNER_KEYS` are exempt as well) |
| `XMRPAD_TELEGRAM_BOT_TOKEN`, `XMRPAD_TELEGRAM_CHAT_ID` | unset | post a message when a change is queued, cancelled or takes effect; a failed send is logged and never blocks |
| `XMRPAD_PAIR_POOLS` | off | coin-coin pools ([pairs.md](pairs.md)). When on, the rules gain `pairs.mode`, `pairs.createFeeAtomic`, `pairs.maxRouteSwaps`, `pairs.feeRule`, and `pairs.lpFee.*` (the dynamic LP fee new pairs lock: `mode`, `baseTiersBps` 5,30,100, `defaultBaseBps`, `variableControl`/`controlMax`, `variableCapBps`/`variableCapMaxBps`, `halfLifeBlocks` with min/max, `filterBlocks`/`filterMaxBlocks`, `maxVolatilityBps`; control, caps, half-life and volatility cap are `higher-costs`, the rest `any`; [liquidity-pool-fees.md](liquidity-pool-fees.md)); adding them to a running book waits out the notice like any risky change. Mainnet also needs `XMRPAD_PAIR_POOLS_MAINNET=i-understand` or refuses to start |
| `XMRPAD_BACKED_CHARACTERS` | off | backed characters ([backed-characters.md](backed-characters.md)). When on, the rules gain `characters.mode`, `platformBps`, `maxTotalBps` (500; 600 until 2026-10-29), `maxRoyaltyBps`, `maxCollectorBps`, `maxBackingBps`, `maxSupply`, `minPriceAtomic`, `backingKind` (`xmr-locked`) and `transfers` (`none`); the fee fields are `higher-costs`, the rest `any`. Adding the section to a running book waits out the notice. Mainnet also needs `XMRPAD_BACKED_CHARACTERS_MAINNET=i-understand` or refuses to start |

A waived creator proves the key is theirs: `POST /api/market` takes
`feeWaiverSig`, an ed25519 signature by `identity.creator.pubkey` over the
length-prefixed fields `XPAD-CREATE-FEE-WAIVER-V1`, the network byte, the
upper-case symbol and the trimmed name (`waiverMessage` in
`server/rules.js`). Without it the normal fee applies; a bad signature is
refused.

`XMRPAD_OWNER_KEYS` (empty by default) lists creator public keys of the
operator's own launches. Such a launch may send `fees.platformBps` (0 up to
the public platform fee) with `ownerTermsSig`, an ed25519 signature by
`identity.creator.pubkey` over the length-prefixed fields
`XPAD-OWNER-TERMS-V1`, the network byte, the upper-case symbol, the trimmed
name, the platform bps, the total bps and the splits as sorted `name=bps`
joined by commas (`ownerTermsMessage` in `server/rules.js`). Any other key, a
missing or wrong signature, or a fee above the public one is refused. This
list is configuration, not part of the signed rules document.

`XMRPAD_TEST_GRADUATION_RESERVE_ATOMIC` (test networks only, refused on
mainnet) lowers the 10 XMR graduation reserve for new markets (it is what
`graduation.reserveAtomic` then signs).

The first boot of a book publishes version 1 (`genesis`) from its
configuration. History lives in the `rules_versions` table, which refuses
updates and deletes.
