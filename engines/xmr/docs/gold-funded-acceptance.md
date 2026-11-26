# Gold funded acceptance: pre-funding foundation

## Current boundary

The release is **NOT READY**. `tools/gold-funded-check.mjs` implements preparation,
source binding, read-only daemon discovery, and tested write-ahead journal
primitives. It is not the complete five-account funded runner. Its CLI has no
wallet creation, transfer, trade, account enrollment, or acceptance override mode.
The default monetary budget is exactly zero. No wallet or real-age account set
has been created and no funding has been sent.

No new dependency, service installation, bot restart, or production monetary
change was needed. The existing Node/SQLite stack supplies hashing, file locking,
durable transactions, HTTP and bounded cancellation.

## Safe commands

From the xmrpad checkout:

```powershell
node tools/gold-funded-check.mjs prepare gold-funded-check-<unique-name>
node tools/gold-funded-check.mjs inspect gold-funded-check-<unique-name>
node tools/gold-funded-check.mjs daemon gold-funded-check-<unique-name>
```

Use a new isolated name for a genuinely new pre-funding source revision. Never
delete or rebind an existing run to get past a source mismatch. Preparation writes
only ignored `data/gold-funded-check-<name>/` evidence. It refuses other names,
existing unknown state files, junctions/symlinks, concurrent locks and source
drift. Preserve a crashed run's lock until its process and history are reconciled;
there is no stale-lock auto-deletion feature.

The source manifest includes tracked and untracked files under server, shared,
web, audit, tools and test, plus package/lock files, and records tracked deletions.
It excludes private data/wallet directories. Both the exact manifest and base
revision are bound into the SQLite journal. Any subsequent source change refuses
continuation instead of adopting a different build silently.

All RPC URLs are literal loopback HTTP `/json_rpc` endpoints with no credentials,
query or redirects. Daemon, funder and proposed isolated wallet endpoints must
differ. Ports 38116 and 38117 are forbidden under every role. The proposed wallet
port 38118 is only a configuration value: this unit did not start or contact it.
`daemon` sends only `get_info` to 38081, with a 10-second timeout and 64 KiB response
bound; it requires a synchronized trusted stagenet response. It does not open a
book or wallet. Mainnet and testnet are refused.

## Journal safety, not permission to fund

The library's `AcceptanceJournal.executeOnce` is a primitive for the future
reviewed runner. The CLI never supplies its external-send callback. Tests use
inert callbacks, not wallet transfers.

- Persist and commit the attempted marker with SQLite `synchronous=FULL` before
  invoking any external operation.
- Bind operation ID to the exact serialized request, amount and maximum fee.
- Reserve the whole amount plus maximum fee, including unresolved operations.
- Refuse a changed payload or budget, and cap a run at 128 operations.
- Return the stored response for an exact completed replay.
- Refuse an interrupted, failed or response-lost attempt, including after an
  actual child-process exit. Never automatically resend it.
- Keep append-only attempt/completion events. Do not publish private journal
  requests or results when monetary phases are eventually added.

There is deliberately no generic “mark paid” or reconciliation override. A future
reconciliation phase must verify actual wallet history, destination, amount,
transaction identity and server receipts, rather than accepting an operator flag.
The primitive does not itself validate a monetary response or bound runtime source
changes during an operation. Those checks belong to the not-yet-implemented
reviewed execution layer; it must recheck provenance and readiness before each
external side effect and bind actual signed policy and monetary budgets.

## Remaining phases before money

1. Obtain human-operated native/platform passkey registration and login evidence
   at the real acceptance origin. CDP virtual authenticators do not satisfy this.
   Complete remaining full UI/error/claim acceptance rather than treating a
   limited checklist as whole-product approval.
2. Implement and review explicit monetary phases and a total amount/network-fee
   budget. Bind the full signed Gold terms, operator key, configured services,
   upstream source provenance and isolated wallet identity before any funding.
   The current foundation manifest is not enough to authorize those phases.
3. Enroll five distinct actual Accounts through real verification ceremonies.
   Retain authoritative creation/verification evidence and wait at least 24 real
   hours. No fixture clock, backdating, database metadata injection or shared
   accepted account/wallet reuse is permitted.
4. Create a new wallet only after readiness, then fund exactly the bounded plan.
   Record intent before each call. Any ambiguous result stops for independent
   reconciliation; no automatic repeat transfer or alternate-wallet escape.
5. Execute actual trades, manually claimed quests and ticket entries for all five
   accounts. Verify finalized source fees and signed outcomes. Wait at least 60
   actual blocks; simulated heights are not acceptable.
6. An independent observer must retain the signed ticket commitment before its
   fixed target block. A local self-reported timestamp is insufficient. Bind its
   retained bytes to the final proof, check the actual block independently,
   recompute winners, claim backed rights and independently verify unspent reserve
   coverage. Publish a source-bound pass/fail table without secrets.

Actual isolated local universe-social integration is now covered. Acceptance of
the separately deployed upstream remains an operational deployment gate; local
HTTP and a source digest must never be relabeled as deployed-service proof. An
isolated source-bound local upstream may be used for the stagenet driver without
claiming that deployment gate passed.

## Evidence from this unit

- Full suite: **1,583 passed, 0 failed, 1 optional skip; 1,584 total**,
  **59,512.9989 ms**, `data/gold-driver-final-full.log`. Includes all 15 new
  foundation tests, including a real child-process death, two concurrent journals,
  source drift, endpoint isolation, monetary CLI refusal and mainnet refusal.
- Browser PIN and PRF lanes: actual browser WebAuthn APIs with explicitly VIRTUAL
  authenticators, actual Accounts and isolated actual universe-social HTTP. Each
  lane: four Gold/World scans, **94 rules per scan, 0 skipped, 0 violations**, no
  page errors. `data/gold-driver-ui-pin-proof-final.log` and
  `data/gold-driver-ui-proof-final.log`. Wallet, time, prize and chain are simulated.
- Original software-HTTP browser mode also passed after the origin correction:
  `data/gold-driver-browser-http-final.log` (before the final closed-draw expansion).
- Gold chaos seed 20261030: **200 operations, 144 accepted, 56 expected refusals,
  0 invariant failures, 2.648 s**, `data/gold-driver-release-chaos.log`.
- Original cycle, Gold OFF, same seed: **150 rounds, 0 failures, 82 s**,
  `data/gold-driver-release-base-chaos.log`. Bounds remain 3 minutes/256 MiB.
- Final prepared runtime source SHA-256:
  `934c9f709aa5f32df2238218c1fa7feb8d8dc483968cfb970907f62982af8a0a`.
  `data/gold-funded-check-prefunding-20261020-final/` contains only provenance,
  zero-budget journal and report. Accounts 0, wallet false, attempted 0, complete 0.
  Read-only synchronized stagenet height **2,234,123**:
  `data/gold-funded-foundation-final-daemon.log`.
- An earlier preparation was preserved and then correctly refused after the last
  browser-only source expansion: `data/gold-funded-foundation-drift-refusal.log`.
  This is an expected fail-closed characterization, not a funded attempt.

Earlier failing intermediate logs record a helper syntax error, the invalid IP
WebAuthn relying-party choice, the correct `passkey+pin` method name, Windows test
cleanup ordering and the second visit's incremented progress. Final logs above
are green. None of these changes weakened production account or monetary guards.

The scoped Critique attempt rendered all eight edited paths (110,641 diff bytes)
but upload failed `Unable to connect`; no review URL exists.
`data/gold-driver-critique.log`. Inspected phone/desktop Gold screenshots uploaded
successfully through the compatible CLI. No private account or journal material
was published. These publication results do not change the NOT READY assessment.
