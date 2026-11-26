# Gold Rush: test-network implementation and remaining release work

## Release boundary

This is an unfinished test-network feature, not a release approval. `XMRPAD_GOLD`
defaults to `off`. Local/stagenet development does not require mainnet legal
approval. Mainnet is hard-disabled in this build: even setting the separate
`XMRPAD_GOLD_LEGAL_RELEASE` value cannot enable it. Qualified approval covering
real prizes, jurisdictions, age/exclusions, entry, claims and published terms is
required before a separately reviewed real-prize release.

All work remains uncommitted. No existing accepted LP, referral or terminal wallet
was reused, no live funding was sent, and no funded Gold acceptance is claimed.
The new pre-funding driver foundation has no monetary CLI mode; it is not yet a
complete funded acceptance runner. See `docs/gold-funded-acceptance.md`.

Reference research: https://docs.trojan.com/trojan-arena . Only the progression
and manually claimed quest concepts were used; the implementation and interface
are independent. Gold uses net paid fees, not the reference's raw dollar volume.

## Implemented

- An optional signed `gold` rules section. Enabling it on an existing book waits
  for the ordinary 72-hour risk-change notice. Mainnet is rejected independently
  of test flags or legal-release strings.
- Account-key-signed registration/actions with a separate domain, network,
  strictly typed parameters, nonce and block expiry. Private state is a signed
  action, not an unauthenticated account-key lookup. Stored first responses and
  exact replays are normalized identically, including SQLite prize rows.
- Lifetime/spendable Gold, eight ranks, fee multipliers, final-source trading
  streaks and daily trading caps. Fractional trading Gold carries within its day.
  Quest targets/rewards, streak cap/bonus, minimum free-entry age, shared free
  allowance, leaderboard grace/top-N/daily Gold and monthly/seasonal budget
  fractions now appear in validated signed terms. Changes wait for the ordinary
  72-hour risk notice; there is no fallback that silently fills unsigned terms.
   Exact, validated older experimental Gold documents can now boot the ordinary
   book and publish a hash-linked upgrade with the full 72-hour notice. Gold
   actions and new source capture stay paused during that notice; ordinary
   trading remains available. No missing economics are passed to the reward
   engine, inserted into historical signed documents, or retrospectively
   credited for the paused interval. Arbitrary partial/malformed schemas still
    fail closed. Legacy pending sources and periods require a separately explicit
    signed historical-economics supplement; omitted economics are never guessed.
- Fee-day trade counts/volume, without treating descriptive trade labels as IDs
  or counting a terminal fee as a second trade. Actual finalized launchpad LP
  additions supply the liquidity quest. Daily/seasonal quests are manually claimed.
- Check-in and the Moonero visit quest use authoritative Accounts metadata.
  Recovery-key login alone never verifies a person. Age must be at least 24
  hours and a real email/passkey record must exist. Check-in and non-trading
  quest Gold share a one-ticket-per-day free allowance; check-in tops up the
  remaining allowance. A World visit is an account-signed acknowledgement, not
  proof of human play or proof of an external site's activity.
- Tickets burn available Gold, preserve lifetime Gold and have an account cap.
  Ticket identifiers are random per draw, not hashes of public account keys.
  Ticket count and Gold source confer exactly the same per-ticket odds.
- A fixed future block, signed ticket Merkle-root commitment, finalized block
  entropy, deterministic integer weighted selection without account replacement,
  multiple winners, exact splits and explicit rollover of unfilled places/dust.
  Missed commitment windows abort and refund burned Gold; they never retarget
  the old draw. Public draw responses include the ticket list, root, commitment,
  block hash, splits, winners and signed receipt. `server/gold-proof.js` is the
  independent recomputation implementation. An external observer must retain
  the commitment before the target block; a self-reported timestamp alone is
  not an external timestamp or proof of publication.
  To check a downloaded draw offline, run
  `node tools/verify-gold.mjs public-draw.json <independently-known-operator-pk>`.
  It checks both signatures, the commitment, signed finality height and winner
  recomputation. It explicitly does not verify Monero consensus or publication
  time; compare the hash with an independent daemon and your retained commitment.
- Cashback, prizes and pools are explicit liabilities. A finalized source
  allocation debits `markets.fees_atomic` before creating pots/rights. Creator
  fees are untouched. Only terminal platform fees fund Jackpot at 10%; trading
  platform fees contribute up to 5% to the leaderboard budget. Referrals at most
  50%, rank cashback at most 10%, Jackpot 10%, leaderboards 5% leave at least 25%.
  Existing referral allocations above the bound are refused, not silently cut.
- Cashback is subtracted from trading Gold's net fee, as are same-account or
  declared own-chain rebates. Legacy referral rows without source IDs are
  conservatively deducted in full. Opt-in dual-signed key links define ownership;
  unlinked physical-person identity cannot be inferred or guaranteed. Earning
  keys cannot migrate their already-earned Gold to another account.
- Prize claims bind an account or its dual-signed linked balance key in the
  signed action. The browser chooses its actual balance-role key, not an
  inaccessible account-key balance. Claiming moves a backed right into a balance
  atomically. Repeated credits cannot mint money. Expired draw/leaderboard prizes
  roll over once; cashback rights have no expiry.
- Daily/monthly/42-day-seasonal Gold leaderboards, handles only after opt-in,
  countdowns and budgeted period rewards. Daily awards are Gold; each monthly or
  seasonal closure defaults to half of the then-available leaderboard budget,
  equally among up to ten leading accounts, with dust retained. Closure waits
  for a full day of grace and earlier pending sources. This allocation policy
  is now explicit in signed terms and the signed period receipt. Monthly
  closures run before seasonal closures: these are sequential remaining-budget
   fractions, not two disjoint halves of the original pot.
   Daily/monthly economics now lock to the policy active at period opening,
   or the first activated policy for the initial partial period. A signed
   season-length change applies at the next existing season boundary, not by
   re-dividing the epoch and overlapping the old season. Pending or superseded
   publications cannot seed the schedule. The same history reconstructs it on
   restart. Earlier undecided sources hold closure; later sources for the same
   account wait so delayed escrow cannot reorder source-day streaks. A changed
    signed fee-unit denominator has separate fractional carry.
- Optional signed `goldHistory` rules supplements resolve one exact legacy
  snapshot to explicitly supplied complete terms. They cannot change any field
  already signed in that snapshot. Publication uses the ordinary full risk notice;
  pending or superseded supplements cannot execute. The first activated supplement
  remains the historical authority after removal/restart; conflicting activated
  replacements fail closed. Source snapshots and historical rule bytes remain
  unchanged. Each migrated source/period retains an operator-signed append-only
  `gold_history_uses` receipt identifying the authority version and both policies.
  Recovery replay preserves those receipts; I22 checks their signature, activated
  authority and matching settled source/period. Voided sources need no invented
  economics and allocate nothing. A successful delayed escrow now has a direct
  regression proving ordered source-day streaks, final period scores and replay.
- Source/draw block hashes remain pinned beyond the rolling reorg-watch window.
  A changed source/draw block freezes Gold persistently; no debt is erased or
  automatically reopened. Unavailable chain checks refuse Gold actions. A Gold
  pause does not prevent unrelated queued book payouts/refunds from progressing.
  Configured secondary-daemon quorum is refreshed before each Gold action/tick,
  and source/draw hashes are compared against both daemons, not just the primary.
- An account-signed `social` action verifies authenticated upstream `/api/u/me`,
  `/api/u/card` and `/api/chat/room/global` responses. It permanently binds one
  public profile to one Gold account. Profile completion requires the upstream
  chosen-handle flag, display name, bio and look; chat progress requires a
  non-deleted accepted message owned by that authenticated session today.
  Browser-supplied progress is never accepted. These two manually claimed quests
  share the verified-age one-ticket free allowance with check-in and World visits.
  No upstream bearer token is stored in the database, action receipt or recovery
  log. Public profile/chat rank badges require explicit signed opt-in and expose
  only rank name/badge, never account keys, balances or Gold totals. Signed opt-out
  works without upstream availability; already-open chat refreshes badges every
  minute. The vendored chat files remain byte-identical to their upstream source.
- Liability-root leaves, public/guardian manifest rows and signatures, reserved
  pool/draw instructions, recovery log replay and invariant I22. Reserved Gold
  budget rows must never be paid to the operator key. Missing recovery addresses
   remain explicitly unpayable, not invented.
   Recovery payout enumeration now excludes reserved Gold pools/draws entirely.
   Both private and public manifest verification reject a nonempty payout
   destination for a reserved row, including a newly operator-signed manifest;
    public rows must commit to the empty address. Explicit tests cover missing
    prize addresses, exact-row address commitments and attempted reserved payouts.
- Explicit account-signed World consent binds a separate ephemeral Ed25519
  session key. Heartbeats have their own authority domain, process epoch, short
  time window and monotonic sequence; anonymous client-selected IDs cannot
  overwrite authenticated players. Responses dynamically re-read consent and
  expose only the rank name/badge. Opt-out and session replacement revoke the old
  badge immediately without contacting upstream. Private session keys stay in
  page memory. Normal World loads send no Gold account statement.
- A server-issued local daily chip, collected through a second signed action,
  supplies authoritative kiosk progress, not proof of human play, movement or
  upstream activity. Gold is still claimed manually and shares the one-ticket
  verified-age free allowance. Issuance/collection are append-only, account/day
  bound and included in recovery replay and I22. The optional `daily-chip`
  quest's target/reward are signed; adding it waits for the ordinary full notice.
  Earlier complete policies remain valid without synthesizing this omitted quest.
- The World now supports an actually empty directory without an Infinity-sized
  allocation or invented listings. Rank labels use actual rendered sprite anchors
  at both zooms and HiDPI, with nearby ranks also available as text. Named HUD
  status/control groups are keyboard-focusable, including when they scroll.
- `/gold.html` with real browser signatures, registration, eligibility, check-in,
  signed key linking, quests, tickets, prizes, ranks and period reads. It inherits
  the existing shell. Simulated-wallet mode is labeled visibly.

## Verification boundaries

`test/gold.test.js` exercises monetary policy, actual simulated source trades/LP
events, finality, signature/expiry, caps, races/replay, multi-winner draw,
conservation, expiry, recovery and deep reorg refusal. `test/gold-accounts.test.js`
uses actual HTTP account creation and software WebAuthn registration, with a
simulated wallet and explicitly advanced test time. Neither is live funded proof.

`tools/gold-ui-check.mjs` uses real Accounts creation and software WebAuthn HTTP
registration rather than injecting verification metadata. It explicitly advances
test time instead of proving a real 24-hour wait. Wallet, upstream social and one
prize fixture remain simulated. It verifies profile/chat manual claims, public
badge rendering/opt-out, dual-signed key linking, a linked-balance claim, a World
visit round trip, World consent/opt-out, signed presence, chip issuance/collection/
manual claim, retry and off states, empty-directory rendering, keyboard HUD focus
and rank anchor positions at normal/changed zoom and DPR2. It does not prove
funded payouts, actual upstream activity, every prize/error state or every World
interaction. `tools/gold-chaos.mjs` checks I22 after every bounded randomized
operation. The original cycle chaos remains separate and does not enable Gold.

With `--real-upstream`, the browser runner uses the actual sibling
`universe-social` implementation over isolated loopback HTTP and a separate
temporary database, without a response adapter or injected activity. Browser
sign-in, profile edits and an accepted Global chat post produce the authoritative
Gold evidence. The report includes upstream revision and source digest. This is
actual local-service integration, not acceptance of a deployed upstream, native
platform passkey UI, a real 24-hour wait or funded money. No upstream source or
existing database is modified. The bounded browser fixture exempts only its own
bare loopback requests from throttling; production limits are unchanged.

With `--browser-webauthn=pin` or `--browser-webauthn=prf`, the same runner clicks
the actual Account UI and calls Chromium's `navigator.credentials.create/get`.
It verifies server registration, sign-out, replacement of the fixture wallet key,
and restoration of the correct account key through passkey login. The PIN lane
also checks mismatched confirmation and a wrong PIN followed by successful retry.
The authenticator is explicitly CDP VIRTUAL, with simulated user verification:
this is stronger browser/API integration evidence, not a native device or human
biometric/screen-lock acceptance. Both lanes pass the Gold/World flow, including
invalid-handle refusal, manual Moonero claim, unlinked destination refusal,
claim-service failure/retry without credit, and committed/drawn proof navigation.
The zero-pot draw and 59/60-block boundary in this runner use simulated heights;
they do not prove real finality, funded prizes or independent pre-block retention.

## Still required: do not call the complete release lane passed

1. Complete native-platform passkey and remaining full-UI acceptance. Authenticated
   opt-in World ranks and the authoritative local chip quest are implemented and
   locally verified, including actual isolated `universe-social` HTTP integration.
   This does not certify a deployed upstream or a human-operated native passkey
   prompt. Never substitute the software HTTP authenticator for that evidence.
2. Review and explicitly supply any actual old test book's historical economics
   before migrating it. The noticed supplement mechanism is implemented and tested;
   no existing database was migrated and no production economics were selected.
   Direct tests cover historical daily/monthly
   economics, season changes/restart, delayed finality, undecided/failed escrow,
   same-account source ordering, changed fee-unit carry and recovery addresses.
   These supplement own-chain cashback, allocation, LP reorg and source-freeze
   tests, but do not certify every legacy/recovery boundary complete.
3. Exercise every new UI control/state, including linked-key prize claims,
   remaining World quest claims, browser-native passkey UI, additional off/error/empty
   states and payout/claim failures. Independent review resolved the two World
   kiosk/rank findings and returned SHIP at that narrow UI scope; it is not a
   whole-product finish approval. The mechanical detector remains degraded because
   parser packages were unavailable, not a clean design-system approval.
4. Build an isolated, bounded, idempotent five-account funded stagenet driver,
   source-bind it before funding, retain real passkey/email ceremonies and real
   account ages, and never blindly resend an ambiguous transfer. Do not reuse
   `:38116` or the accepted referral/terminal book. Capture the commitment before
   the future block; wait for real finality and verify reserve proof after claims.
   A source-bound, zero-budget pre-funding foundation now exists in
   `tools/gold-funded-check.mjs`, with exclusive locking and a durable
   write-ahead idempotency journal. It has no wallet creation or funding command.
   The reviewed monetary phases, wallet and five-account funding remain absent.
5. Re-run the full suite, both bounded chaos lanes and revised release assessment
    after the remaining implementation. Simulation is not funded acceptance.

## Explicit historical-economics configuration

There is deliberately no automatic migration, guessed default, or HTTP endpoint
that lets a participant choose historical rewards. In an operator-reviewed boot
configuration, `rulesFrom({ ...BOOT_CONFIG, gold: true, goldHistory: entries })`
includes an optional `goldHistory` section in the public signed rules. Each entry
has exactly `{ legacy, terms }`: the complete original legacy Gold snapshot and
the complete explicitly reviewed replacement economics. `validateGoldHistory`
checks both schemas, all original signed fields, uniqueness and the 32-entry bound.
The normal `Book` `rulesOptions.config` path publishes it with the full notice.
No supplement is included by default. No historical signed row is rewritten.

This is a new prospective authorization to resolve identified historical
obligations, not a claim that omitted economics were originally signed. Already
closed periods are not reopened, existing claim rights are not cancelled, and
new rewards are not credited for trading during the legacy pause. Retain the
published rules history and `gold_history_uses` receipts with recovery evidence.
No operator review or migration of an actual old database is claimed here.
