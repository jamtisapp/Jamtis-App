# Bookkeeping that cannot silently go wrong: the ops log, snapshots, restore

This is the safety net under the book's own database. It has five parts:

| Part | File | What it does |
| --- | --- | --- |
| Ops log | `server/oplog.js` | Append-only, hash-chained record of every row change, written by SQLite triggers in the same statement as the change |
| Snapshots | `server/snapshot.js` | Signed, consistent copies of the whole book (online backup API) plus an AES-256-GCM sealed off-box mirror; restore |
| Reconciliation | `server/reconcile.js` | Every tick: log chain, log vs tables, ledger sanity, wallet vs reserves vs liabilities, every outgoing transfer vs the book. Any mismatch freezes new money in |
| Rebuild from chain | `server/rebuild.js` | When the database is gone: replay the signed log and hold it against the wallet's own transfer history |
| Tools | `tools/restore-drill.mjs`, `tools/recovery.mjs` | Prove a restore works; run restore, rebuild, repair, acknowledge |

The book wires it in with two hooks: `this.recovery = new Recovery(this)` at the end of the
`Book` constructor, and `await this.recovery.onTick()` at the end of every tick. `openDb()`
registers the log's hash function on every connection. `/api/health` shows the result under
`recovery` and every active freeze under `safety.freezes`.

## 1. The ops log

### How a change gets into the log

Every table in the book file gets three `AFTER INSERT/UPDATE/DELETE` triggers. Each trigger
appends one row to `oplog` inside the statement that changed the table. SQLite then guarantees
the property this exists for: **a change and its log entry commit together or not at all.**
A throw, a crash or a killed process between the row write and the log append aborts the
statement, so both are gone. There is no window in which one exists without the other. The
tests check this at every entry of a fill (`test/oplog.test.js`, the crash sweep) and with a
real process killed with `process.exit` at every entry of a market activation.

Each entry is `{seq, ts, tbl, op, rid, old_rid, kind, data, types, prev_hash, hash}`:

- `op` is `ins`, `upd` or `del` for a row change, `table` or `drop` for a schema change, and
  `event` for a statement that changes no row (see the event list below).
- `data` is the row image as SQLite's `json_object` wrote it. BLOBs are hex and REALs are
  written as exact text. `types` gives one storage class letter per column, so replay writes
  back exactly the type that was there.
- `kind` is a human label (`market.active`, `fill.create`, `exit.paid`, `payout.sent`,
  `lp.add`, `lp.remove`, `claim.dividend.*`, `flag.halt=on`, `root.create`, ...). Replay never
  reads it; auditors do.
- `hash = sha256(prev_hash + "\n" + canonical JSON of the entry)`. The canonical form is a
  fixed-order JSON array, so there is exactly one serialisation. The first entry chains from
  64 zeros.

The `oplog` table is guarded by triggers. `UPDATE` and `DELETE` are refused, and so is an
`INSERT` whose `seq` and `prev_hash` do not extend the current head. Rewriting, removing or
reordering an entry breaks every hash after it. `verifyChain` names the first bad entry.

### What replay rebuilds, precisely

`replay()` applied to an empty database, or to a snapshot whose head is the entry before the
tail, reproduces:

- **Every table in the book file at the time it was adopted:** `markets`, `orders`, `notes`,
  `spend_markers`, `exits`, `fills`, `onramp_swaps`, `lp_positions`, `lp_removals`,
  `lp_events`, `payout_intents`, `receipts`, `liability_roots`, `dividend_pots`,
  `dividend_shares`, `dividend_payouts`, `dividend_claim_nonces`, `dividend_inflows`,
  `creator_inflows`, `creator_payouts`, `reward_events`, `referrals`, `referred_by`,
  `custody_sweeps`, `payout_fees`, `chain_checkpoints`, `reorg_incidents`, `ops_actions` and
  `book_flags`. A table created later (for example by the directory) is adopted on the next
  tick: its `CREATE` statement, its indexes, then every row it holds.
- **Row for row and rowid for rowid,** with the same storage class in every column. The table
  digests (`sha256` over `quote()` of every value, in rowid order) are therefore identical. So
  is the liability root, which is computed from `notes` and `lp_positions`.
- **The schema as it was recorded:** each table's `CREATE` statement (as SQLite rewrites it
  after an `ALTER`) and its indexes. The indexes matter because they decide what an
  `INSERT OR REPLACE` replaces. A schema change re-adopts the table whole (`schema.reset`).
- **The log itself,** entry for entry, so a restored book continues the same chain.

Replay does **not** rebuild:

- `sqlite_sequence`, the `AUTOINCREMENT` counters. These come back as the highest surviving
  id, so if the newest rows of an `AUTOINCREMENT` table had been deleted, the next id after a
  restore can differ from the one the old file would have issued. The book never deletes from
  those tables.
- In-memory state: freezes, the daemon quorum state, the last solvency reading, the outbox's
  in-flight set, rate-limit counters and fee caches. All of these are re-derived on the first
  tick.
- Anything outside the book file: `operator.key`, the wallet and its keys, `.env`
  configuration, media files, and other databases (the reward container's database, for
  example).
- What a connection without the triggers wrote. A tool that drops the triggers, or a hex
  editor, can change rows without logging them. That is not prevented, but it is
  **detected**: reconciliation replays the log, compares every table digest, and freezes on
  any difference (see "Repair" below).
- Intermediate states of a table between its creation and its adoption. The adoption entry
  records the rows as they were at that moment.

### Events

These entries change no row: `snapshot.taken`, `restore.performed`, `restore.verified`,
`repair.from-log`, `repair.accept-live`, `reconcile.baseline` (the wallet height that
outgoing transfers are checked from), `reconcile.ack-outflow`, and `oplog.disabled`.

### Switching it off

`XMRPAD_OPLOG=off` drops the row triggers and writes an `oplog.disabled` event. When the log
comes back on, every table that changed while it was off fails the state check until it is
repaired or accepted. Do not run a real book this way.

## 2. Snapshots and the off-box mirror

- **When:** on the first tick of a book file and then every `XMRPAD_SNAPSHOT_EVERY_MS`
  (default 1 hour). They are written to `XMRPAD_SNAPSHOT_DIR` (default `<db dir>/snapshots`),
  and the newest 24 are kept. In-memory books are never snapshotted.
- **How:** `node:sqlite`'s `backup()` (the online backup API) copies the live file while the
  book keeps writing. The copy is switched to rollback journal mode, so it is a single
  self-contained file. Every claim in the manifest is then recomputed from the copy itself.
  Node 24's `node:sqlite` exports `DatabaseSync`, `StatementSync`, `Session`, `constants` and
  `backup`, and `DatabaseSync` has `serialize`/`deserialize`. The book file runs in WAL mode
  (`openDb`).
- **Manifest** (`snap-<seq>-<height>.json`, beside `snap-<seq>-<height>.db`): `height` and
  `blockHash` (read from the daemon, or `sim:<height>` for the simulated wallet), the log head
  `{seq, hash}`, every table digest, the row counts, the `stateDigest`, the
  `liabilityRoot {root, leafCount, totalUnits}`, the latest published signed root, and the
  file's size and sha256. It is signed with ed25519 by **the operator key that `receipts.js`
  already uses**, over `XPAD-SNAPSHOT-V1\n` plus the key-sorted JSON.
- **Checking:** `checkSnapshot` verifies the signature (and the expected key, when one is
  given) and the file hash. It then opens the bytes and recomputes the log head, every digest,
  the liability root and the snapshot's own log chain. A snapshot that fails any of these is
  skipped by `latestSnapshot` and named in `rejected`.
- **Log segments:** entries are exported as signed NDJSON segments
  (`snapshots/oplog/seg-<from>-<to>.ndjson`: one header line, then one entry per line) with
  every snapshot and every `XMRPAD_OPLOG_EXPORT_MS` (default 60 s). Each header is signed over
  `XPAD-OPLOG-SEGMENT-V1` and carries the sha256 of the entries.
- **Mirror:** when `XMRPAD_SNAPSHOT_MIRROR_DIR` and `XMRPAD_SNAPSHOT_KEY` are both set, every
  snapshot (`.xpsnap`) and every segment (`oplog/*.xpseg`) is also written there, sealed:
  `magic(8) | salt(16) | iv(12) | tag(16) | AES-256-GCM ciphertext`. The key is
  `scrypt(XMRPAD_SNAPSHOT_KEY, salt, 32, N=2^15, r=8, p=1)` and the magic is authenticated as
  AAD. **With a mirror directory but no key, nothing is mirrored and health says so.** A
  plaintext copy of the book would leak every holder's note identifiers.

## 3. Restore

`restore({snapshot, tail, targetPath})`:

1. Checks the snapshot as above.
2. Writes it to `<target>.restoring` and replays the tail. The tail must chain from the
   snapshot head with no gap and no fork, or nothing is applied.
3. Re-installs the triggers, verifies the whole chain, and replays the log against the
   restored tables (every digest must match). It also compares the result with `expect`
   (`stateDigest`, `liabilityRoot`, `oplogHash`) when one is given.
4. Appends `restore.performed` and renames the file into place. A failed restore leaves no
   file that a server could open by mistake.

When a book starts and its newest `restore.*` event is `restore.performed`, **new money stays
frozen** (`safety.freezes.restore`). Exits, refunds and withdrawals stay open. The first
reconciliation forces a full log replay. The `restore` freeze is lifted, and
`restore.verified` written, only when every check has a known answer and all of them passed:
chain, state, ledger, solvency and outflows. A restored book whose wallet does not cover what
it owes stays closed.

## 4. Rebuild from the chain

`rebuildFromChain({wallet, snapshot, entries})` replays the signed log into memory, then reads
`wallet.incomingTransfers()` and `wallet.outgoingTransfers()`. Both are implemented on
`SimWallet` and `RpcWallet` (`get_transfers`, exact above 2^53). It reports every
disagreement:

| kind | severity | meaning |
| --- | --- | --- |
| `payout.unknown` | critical | money left the wallet for nothing the rebuilt book knows |
| `payout.sent-unrecorded` | critical | the wallet paid an intent the rebuilt book still owes: resuming would pay twice |
| `payout.missing` | critical | the book says it paid; the chain has no such transfer |
| `payout.amount-mismatch` | critical | paid a different amount than recorded |
| `deposit.missing` | critical | the book credited money that never arrived |
| `log.behind-snapshot` | critical | a snapshot is newer than the log you have |
| `deposit.unrecorded` | warn | more arrived than was credited |
| `deposit.unknown` | warn | money on a subaddress the rebuilt book never issued (usually an order placed after the last exported entry) |
| `deposit.unsettled` | info | arrived for an order that has not filled yet |

It also diffs the rebuilt state against the snapshot it started from (`changedTables`, and
both liability roots). It never decides for you.

## 5. Continuous reconciliation

Every tick (`Recovery.onTick`) runs these checks:

| check | how often | freezes on |
| --- | --- | --- |
| `oplog.chain` | every tick (new entries only) | a broken hash chain |
| `oplog.state` | first tick of a book file, then every `XMRPAD_RECONCILE_STATE_MS` (default 10 min), from the newest snapshot | any table differing from the replayed log |
| `reconcile.ledger` | every `XMRPAD_RECONCILE_LEDGER_MS` (default 60 s) | an amount column holding anything but a non-negative integer |
| `reconcile.solvency` | every tick (the tick's own reading) | wallet (+ vault) below reserves + unpaid exits + owed balances + escrow |
| `reconcile.outflow` | every tick | an outgoing transfer since the baseline height that is not a payout intent, a custody sweep, an in-flight intent (same address and amount), or acknowledged |

A failing check calls `safety.freeze(key, reason)`, and its own success calls `thaw`. A freeze
behaves exactly like a halt for money in: orders, liquidity deposits and market creation get
a 503 with the reason, and deposits that arrive meanwhile are **held** (not filled) until
the freeze clears. Refunds the book already owes still go out. Money out is untouched. An unreadable wallet is
"unknown": it neither raises nor clears a freeze. The timers use the monotonic clock.

## 6. The recovery manifest: who is paid what from a reserve

If the operator disappears, guardians pay holders from a signed recovery manifest
(`server/guardians.js`, served at `/api/recovery-manifest`). Creator and referral balances
were charged on top of prices, outside any reserve, so they are listed and totalled on top.
Everything else a market owes is paid from that market's reserve. This section is the rule
for dividing it. It is `recoveryRule: 2` in the manifest.

The wallet side (making the 2-of-3 vault, syncing it, and how two guardians sign payouts without
the operator) is in `docs/vault-ceremony.md`.

### What the reserve backs

After graduation a market's reserve is the XMR side `x` of a constant-product pool whose
other side is `y` pool units. The pool has `S` shares: `L` locked when the pool opened
(owner `locked`, nobody's, never withdrawable; `server/amm.js`) and the rest held by
liquidity providers. Two kinds of claim rest on the same `x`:

- **Units held outside the pool**: notes, and units sitting in coin-coin pairs (one
  `pair:<lpRho>` leaf per coin). A holder can only turn them into XMR by selling into this pool.
- **Provider positions**: `s` shares redeem for `s·x/S` XMR and `s·y/S` units
  (`removeShares`).

The old rule divided the whole of `x` between the holders and then also paid every
provider `2·s·x/S` (both sides marked at the pool price). That paid the providers' part of
the reserve twice. With a holder and one 0.5 XMR provider on a real book it promised
4.004229544333 XMR from a 3.487549727185 XMR reserve.

### The rule

The manifest pays what an orderly unwind would pay if every provider withdrew at once and
then everybody holding units shared what is left:

1. **Each provider takes its slice of the pool's XMR**: `poolAtomic = floor(U·x / 2y)`,
   where `U = floor(2·s·y/S)` is the units figure its liability leaf already commits to.
   This is what a withdrawal would hand it now, rounded down.
2. **Each provider's slice of the pool's units joins the units held outside**:
   `heldUnits = floor(U/2)`.
3. **The rest of the reserve is shared by units.** `sharedAtomic = x − Σ poolAtomic` is
   divided over `claimUnits = (note and pair units) + Σ heldUnits`. Each note gets
   `floor(sharedAtomic·units / claimUnits)`. Each provider gets the same for its
   `heldUnits`, and its row pays `atomicOut = poolAtomic + heldShareAtomic`.
4. Rounding dust is `undistributedAtomic`. It is never negative. It only grows past dust when
   no unit is held anywhere, and then the leftover is the locked depth's XMR, which is nobody's.

### Why this is fair

- **Every unit is worth the same.** A unit in a note, in a pair or on a provider's side of the
  pool fetches the same slice of the residual. The old rule paid a provider's units at the
  pool price, which no holder's unit could get once everybody leaves at once.
- **Providers get back exactly what they can withdraw.** Their XMR side comes straight from
  the pool. It is not diluted by holders, and it does not dilute them, because it is the XMR
  they added along with their shares.
- **Adding liquidity is neutral.** A two-sided deposit adds `a` XMR and `u` units at the
  pool's ratio. In a recovery the depositor gets `a` back as its pool slice, and its `u` units
  count once, as before when they were a note. Every other row is unchanged beyond rounding.
  This is tested in `test/recovery-split.test.js`.
- **The locked depth backs holders.** Its XMR, `x·L/S`, is what remains after step 1. It is
  the depth every holder's exit was priced against, so it goes to the units. Its units,
  `y·L/S`, have no owner and no leaf, so they claim nothing.
- **Nobody is paid for arriving first.** As before, this is a pro-rata split, not quoted exit
  values. Quoted values would pay early claimers along the curve and leave the last ones with
  nothing.
- **It never pays more than the reserve.** `Σ poolAtomic ≤ x·(S−L)/S`, and the residual
  shares round down.

Pair positions are unaffected. They hold units only, so their per-coin leaves are paid as
units from the residual like any note, and no pair price is ever read
(`test/attack/pair-recovery.test.mjs`). Their units left the notes table when they entered
the pair, and they are not part of the XMR pool's `y`, so nothing is counted twice.

### Checking it

The signature covers the rule number, each market's `poolUnits`, `claimUnits` and
`sharedAtomic`, and each provider's `poolAtomic`, `heldUnits` and `heldShareAtomic`.
`verifyManifest` recomputes every row from the committed leaves and the signed pool figures,
so XMR cannot be moved from one row to another, even inside the reserve total. It also
refuses any manifest whose total exceeds a reserve or whose `undistributedAtomic` is negative.
Manifests signed before rule 2 have no `recoveryRule`. They keep their bytes and verify under
the older checks, which still refuse a manifest that would run out of money. The public
(hashed-address) copy and the guardian copy are built from one build and carry identical
figures.

## What is protected, and what is not

Protected:

- A change without its log entry, or a log entry without its change, through the book's own
  code. This cannot happen: they are the same SQLite statement. The tests crash both ways.
- Silent edits to the tables or the log, offline or online. Detected on the first tick or
  within one state interval, and new money freezes.
- Losing the book file. Recoverable from the newest snapshot plus the exported segments, up to
  the last export (at most `XMRPAD_OPLOG_EXPORT_MS` behind). Anything newer is found by
  `rebuild` from the wallet history and reported, not guessed.
- Losing the machine. The same applies from the sealed mirror, if it lives on another box.
- Someone spending from the hot wallet behind the book's back. New money freezes within a
  tick.

Not protected:

- **An attacker who holds the operator key and the file.** They can rewrite the log, re-hash
  it and re-sign snapshots. The defence against them is outside this box: the mirror, and the
  signed liability roots that holders already keep.
- **The window between the last segment export and a disk loss.** That window is
  `XMRPAD_OPLOG_EXPORT_MS`. Payouts sent inside it show up in `rebuild` as `payout.unknown`
  or `payout.sent-unrecorded`, which is why rebuild exists.
- **Wallet keys.** Restoring the book does not restore the wallet; back up the wallet seed
  separately.
- **Mistakes the book makes correctly.** The log records exactly what the code did. A
  mispriced fill is logged faithfully.
- **Log growth.** Every row change is an entry, including confirmation counters while an
  order waits. There is no compaction yet. A snapshot bounds replay time, not disk use.

## Operator runbook

Stop the server before running any command that writes (`restore`, `repair`, `accept-live`,
`ack-outflow`). `--operator-key` defaults to `XMRPAD_OPERATOR_KEY` or `data/operator.key`.

**Routine:**

- Set `XMRPAD_SNAPSHOT_MIRROR_DIR` to a mount that is not on this machine, and
  `XMRPAD_SNAPSHOT_KEY` to a long random secret. Store that secret off-box too: without it the
  mirror is unreadable.
- Weekly, and after every deploy:

  ```text
  node tools/restore-drill.mjs --db <book.db> --operator-key <key>
  ```

  Exit 0 means a wiped copy was restored, from the newest snapshot and from a synthetic
  midpoint, and is identical in every table digest, the liability root and the log history.
  Exit 1 is a difference: treat it as an incident. Exit 2 means the drill could not run.
- Watch `/api/health`: `recovery.ok`, `recovery.checks`, `safety.freezes`, and
  `recovery.snapshots.mirror.problem`.

**A freeze appeared** (`safety.freezes` is not empty, and new money gets a 503):

| freeze | meaning | do |
| --- | --- | --- |
| `reconcile.outflow` | money left the wallet that the book did not send | Find the txid(s) in `recovery.checks`. If it was you: `node tools/recovery.mjs ack-outflow --db <book.db> --txid <txid> --reason "<what and why>"`. If it was not you, the hot wallet keys are compromised: move the funds and rotate. Exits are still paying out of the same wallet. |
| `reconcile.solvency` | the wallet holds less than the book owes | Refill the wallet. The freeze lifts on the next tick that reads it solvent. |
| `oplog.state` | the tables differ from the log | `node tools/recovery.mjs verify --db <book.db>` names the tables. If the log is right (a tool or an edit changed rows): `repair --db <book.db> --reason "..."`. If the tables are right and you can say why: `accept-live --db <book.db> --tables a,b --reason "..."`. Both are written into the log for good. |
| `oplog.chain` | the log itself was altered | Treat as an incident. Restore from the newest snapshot that verifies plus the mirror's segments into a NEW file and compare. Never repair from a broken log (the tool refuses anyway). |
| `reconcile.ledger` | an amount column holds a non-integer or a negative | Usually also `oplog.state`: repair from the log. |
| `restore` | this book was restored and has not reconciled yet | Wait one tick. If it stays, the other freezes say why. |

**The book file is lost or will not open:**

1. Keep whatever is left of the old file. Do not delete it.
2. Restore into a new file:

   ```text
   node tools/recovery.mjs restore --to <new.db> --snapshots <dir> [--mirror <dir>] [--log-from <old.db>]
   ```

   `--log-from` adds the old file's log if it still opens and verifies. That is the freshest
   tail there is.
3. Check the chain against it **before** starting:

   ```text
   node tools/recovery.mjs rebuild --snapshots <dir> [--mirror <dir>]
   ```

   Any `critical` row means the log you have is behind what the wallet did. Resolve each one
   (mark payouts the wallet made as sent, account for unknown deposits) before you let
   payouts resume.
4. Start the server on the new file. New money stays closed until the first reconciliation
   passes, and health shows the reason until then.

**The machine is lost:** do the same from the mirror. Copy it locally and pass
`--mirror <dir>` with `XMRPAD_SNAPSHOT_KEY` set.
