# Account protections (part B)

Spec: `tasks/account-login-security.md` section 2. Code: `server/protections.js`,
schema `ensureProtectionSchema` in `server/db.js`, hooks in `server/book.js`,
`server/characters.js`, `server/pairs.js`, `server/outbox.js`, routes in the
marked `/api/security/*` block of `server/index.js`, browser helpers in
`web/js/account-link.js`. Tests: `test/protections-*.test.mjs` and, with the
real part A attached, `test/accounts-protections-e2e.test.mjs` (both run by
`npm test`).

**Protections are set on the account key and reach the user's other keys
only through links** (section 9). A browser signs with a fresh note key per
order and separate creator, referrer and NFT keys; without links, protecting
the account protects none of them.

Behind `XMRPAD_ACCOUNTS=on|off` (default **off**). Off: the book never
constructs the module, no `prot_*` table exists, `outbox.hold` is null, every
`/api/security/*` route is 404, and every op is handled exactly as before.
On: protections are opt-in per account key. A key that never turned one on
behaves exactly as before (property-tested, V-PROT16); its payouts are only
recorded in `prot_payouts` so that a later freeze can hold them and a later
limit can count them.

## 0. Money-out inventory (every path that sends XMR to a user-chosen address)

Every opcode is classified in `OP_CLASS` (`server/protections.js`). A new
opcode without a class, or a payout/spend opcode without a route in
`test/protections-bypass.test.mjs` `MONEY_ROUTES`, fails `V-PROT0`.

| opcode | route | handler | outbox kind | class |
|---|---|---|---|---|
| EXIT (2) | `POST /api/exit` | `Book.submitExit` | `exit` | payout |
| CLAIM (4) holder rewards | `POST /api/dividends/claim`, `/api/rewards/holder-claim` | `Book.submitClaim` | `dividend` | payout |
| LP_REMOVE (6) | `POST /api/lp/remove` | `Book.submitLpRemove` | `exit` | payout |
| CREATOR_CLAIM (7) | `POST /api/creator/claim` | `Book.submitCreatorClaim` | `creator` | payout |
| REFERRAL_CLAIM (12) | `POST /api/referral/claim` | `Book.submitReferralClaim` | `referral` | payout |
| CHAR_LIST (19) | `POST /api/character/list` | `CharacterBook.submitList` (sale pays later in `releaseSales`) | `character` `sale:` | payout (deferred) |
| CHAR_REWARD_CLAIM (22) | `POST /api/character/claim` | `CharacterBook.#claim` | `character` `claim:` | payout |
| CHAR_CREATOR_CLAIM (23) | `POST /api/character/creator-claim` | `CharacterBook.#claim` | `character` `claim:` | payout |
| LP_ADD (5) with a note | `POST /api/lp/add` | `Book.submitLpAdd` | — | spend |
| PAIR_SWAP (14) | `POST /api/pair/swap` | `PairBook.submitSwap` | — | spend |
| PAIR_LP_ADD (15) | `POST /api/pair/lp/add` | `PairBook.submitLpAdd` | — | spend |
| PAIR_LP_REMOVE (16) | `POST /api/pair/lp/remove` | `PairBook.submitLpRemove` | — | spend |
| CREATOR_TRANSFER_OFFER (8) | `POST /api/creator/transfer` | `Book.submitCreatorTransfer` | — | spend |
| LINKS_UPDATE (24) | `POST /api/token/links` | `Book.submitLinksUpdate` | — | spend (moves no money; a stolen creator key swapping a project's links, docs/project-links.md) |
| BALANCE_WITHDRAW (28) | `POST /api/balance/withdraw` | `BalanceBook.submitWithdraw` | `balance` | payout (docs/balances.md; with `XMRPAD_BALANCES` on) |
| BALANCE_BUY (26) | `POST /api/balance/buy` | `BalanceBook.submitBuy` | — | spend |
| BALANCE_SELL (27) | `POST /api/balance/sell` | `BalanceBook.submitSell` | — | spend |
| TRANSFER (29) | `POST /api/balance/transfer` | `BalanceBook.submitTransfer` | — | spend (to another user: also a verified second factor) |

BALANCE_DEPOSIT (25) is `inflow`; its over-cap part goes back to the refund
address signed in the same op (`balance-refund`), like change.

Pair-pool withdrawals (PAIR_LP_REMOVE) pay **notes**, not XMR; the XMR only
leaves later through an EXIT, which is a payout. They are still gated as
**spend** ops, together with swaps and pool deposits: a key holder can route
value to whoever priced a thin pool (sell a note into an attacker's pool at
any price) without ever naming an address. Handing the creator role away
gives future earnings away. Finding F-PROT1.

Not covered, on purpose (class `inflow` / `safe`):

- **Refunds and change** (`refund`, `escrow-refund`, `change`, character
  `refund:`/`late:`/`change:`/`fee-refund:`, pair-request refunds). A refund
  returns money that arrived at one op's own subaddress, to the refund address
  signed in **that same op** (ORDER, ROUTE_ORDER, LP_ADD, CHAR_MINT, CHAR_BUY,
  CHAR_COLLECTION, pair create). It can never pay out value the book already
  holds for the key: a thief with the key who signs a new order with their own
  refund address can only get back money they paid in themselves, and the
  refund addresses of the victim's existing orders were signed before the
  theft and cannot be changed. Gating them would only strand depositors'
  money (a refund is often the only way back for a failed deposit).
- **Operator recovery** (`server/guardians.js`): when the operator is gone,
  guardians pay every holder from the signed manifest, off the book. The book
  is not running, so no protection can or should apply; the manifest's
  addresses are the ones each holder signed into a buy (refund address) or a
  claim (payout address), so a thief cannot change a victim's manifest row
  without a payout op, which the second factor and allowlist already gate.
  A frozen account's held payouts stay owed liabilities, exactly like any
  other queued payout (how the manifest presents queued payouts is unchanged).
  Recovery must stay possible without the operator; it does.
- **Hot-float splits and sweeps** move the book's own money.
- **Team allowlist** (`server/allowlist.js`): independent. It runs first; a
  payout must pass both.
- **Finality holds**: unchanged; the protection guard runs before them.
- **Solvency, liabilities, receipts**: unchanged. A held payout stays queued
  and owed (V-PROT5 asserts liabilities are identical before and after a hold).
  Op bytes are untouched, so signatures and receipts are byte-identical.

## 1. Second factor: how the proof travels

**Side channel, never the op.** The proof is the HTTP header
`x-xmrpad-second-factor` on the same request that posts the op hex. The op
bytes, its signature, its digest, its id and its receipts are exactly what
they were. A handler receives `(opBytes, { secondFactor })`.

The proof is **bound to the op digest**: `hex(opDigest(raw, bodyLen))`, the 32
bytes the account key signed (`sha256("XPAD-SIG-V1" || header || body)`). For a
security request it is that request's digest (below). The book calls
`verifySecondFactor(accountPk, proof, boundDigestHex)`; a proof bound to one op
is useless for any other. Belt and braces for factors that cannot be bound
cryptographically (a TOTP code): the book records `sha256(accountPk || "\n" || proof)`
with the digest it was used for (`prot_proofs`) and refuses that proof for any other
digest of the same account (V-PROT2, V-PROT7). Per account, because six digits
repeat across accounts (V-PROT2c). Retrying the **same** op with the same proof is
allowed on the book's side (the op itself is single-use).

Order inside every gated handler: decode + signature, team allowlist, then
`guardOp`: frozen? → address listed? (payouts) → second factor. Cheap
refusals first, so a doomed op does not burn a one-time code. Then, inside the
same synchronous database transaction that enqueues the payout,
`commitPayout` re-checks freeze, factor, allowlist and the limit and records
the payout, so a freeze or a newly enabled factor that lands while the op
awaits the wallet still applies (V-PROT1b).

### Contract with part A (`server/accounts.js`), and the wiring

```js
book.protections.attach({
  // true or { ok: true } when `proof` is a valid second factor for `accountPk`
  // bound to `boundDigestHex`. MUST be single-use. Passkeys: the WebAuthn
  // challenge is the digest. TOTP: verify the code and consume it (and its
  // time step) for this digest. Throwing = 503 to the client; false = 403.
  verifySecondFactor: async (accountPk, proof, boundDigestHex) => boolean,
  // Fire-and-forget. Kinds: security-change, address-added, address-removed,
  // change-requested, change-applied, change-cancelled, withdrawal-requested,
  // withdrawal-sent. Details never carry a whole address. Errors are logged
  // and swallowed; an alert can never block money or a change.
  alert: (accountPk, kind, details) => void,
})
```

**Wired in `createServer` (`server/index.js`)**: when both the accounts
service and `book.protections` exist, part A's `verifySecondFactor` and
`alert` are attached. With `XMRPAD_ACCOUNTS=on` but the accounts service off
(no `XMRPAD_ACCOUNT_SECRET`, or mainnet without an https origin) nothing is
attached: the verifier keeps refusing every proof, so no key can turn the
second factor on (freeze and the other brakes still work on the key alone).

The `accountPk` handed to the verifier is the **account** that gates the op:
the key the op was signed with, resolved through its link (section 9). So the
TOTP or passkey checked is the account's, never a note key's.

The header value is passed to the verifier verbatim (at most 16384 characters;
Node's default limit on all headers together is 16 KB). Part A's
`parseFactor` reads it as a 6-digit TOTP code, a recovery code, or the JSON of
`{"passkeyAssertion":{...}}`, and resolves `{ ok, method }`, which this side
accepts as is. Passkey assertions answer `secondFactorChallenge(accountPk,
digest)`, so the browser asks part A for a challenge for the op digest before
signing in.

**Email change is part A's alone** (second factor, 24 h, warning to the old
address with a cancel link; V-ACC14). An earlier draft of this module also
offered `scheduleExternal`/`onExternalDue` for it; nothing called them, so
they were removed (F-LINK3) and there is one path to audit.

## 2. Security requests (`/api/security/*`)

- `GET /api/security/policy` — delays, header name, actions. Public.
- `POST /api/security/state` — body action `state`. Signed; no factor.
- `POST /api/security/change` — any other action.

Body: `{ accountPk, action, nonce, params, signature }`. Unknown fields or
params are **refused** (400), so nothing a client sends can set a time, a
delay or a flag. `nonce` is 32–64 hex, single-use per key. The key signs
`sha256(message)` where `message` is these lines joined by `\n`:

```
XPAD-SECURITY-V1
<network name, e.g. stagenet>
<accountPk hex>
<action>
<nonce>
<key>=<value>   (one per param, sorted by key)
```

The second-factor proof is bound to the same digest. CSRF cannot forge a
request (it needs the key); a replay is refused by the nonce.

| action | factor | effect |
|---|---|---|
| `enable-2fa` | always (proves the factor works) | instant; cancels a pending `disable-2fa` |
| `disable-2fa` | if on | **24 h**, cancelable |
| `allowlist-on` | if on | instant; cancels a pending `allowlist-off` |
| `allowlist-off` | if on | **24 h**, cancelable |
| `address-add` `{address}` | if on | entry pending **48 h**, then active |
| `address-remove` `{id}` | none (brake) | instant (also cancels a pending entry) |
| `limit-set` `{atomic}` | if on | lower or first limit: instant, cancels pending raises; higher: **24 h** |
| `limit-clear` | if on | **24 h** (a raise to unlimited) |
| `freeze` | **none** (brake) | instant; cancels a pending `unfreeze` |
| `unfreeze` | if on | **24 h**, cancelable |
| `cancel-change` `{id}` | none (brake) | instant |
| `unlink` `{key}` | if on | **24 h**, cancelable; the key stays linked and gated meanwhile |
| `state` | none | read (includes the account's linked keys) |
| `address-label` `{id, label}` | if on | names a listed address (1-40 printable ASCII, spaces inside allowed); state shows `label` |
| `address-default` `{id}` | if on | one **active** listed address becomes the default (state `isDefault`); a pending one is refused, so the 48 h wait is never shortened. Where a recovery pays the account's in-app balances (docs/balances.md section 7) |

A request whose `accountPk` is a **linked** key is refused (409): a linked key
has no settings of its own, its account's apply. Linking itself is not a
security request: `POST /api/security/link` (section 9).

"if on" = required once the key has the second factor on. The **brakes**
(freeze, cancel a pending change, drop an address) need only the account key:
a user who lost the second factor must still be able to stop money leaving,
and each brake only ever reduces what can leave. A new request of a pending
kind supersedes the old one with a full new delay, so re-requesting never
shortens a wait.

## 3. Allowlist and address normalisation

When the allowlist is on, a payout op's `payoutTo` must match an entry whose
48 h has passed. Matching is on a canonical form (`normalizeAddress`): trim
surrounding whitespace, decode Monero block base58, verify the Keccak checksum
and this book's network, re-encode, and require it to equal the input. Block
base58 has one encoding per byte string, so the same destination cannot be
written two ways; anything else (zero-width or look-alike characters, a
`monero:` URI, a wrong checksum, another network) is refused.

**Integrated addresses and subaddresses are distinct entries.** An integrated
address embeds a standard address plus a payment ID; listing one never allows
the other, and each waits its own 48 h. (The book refuses integrated payout
addresses by default anyway, `ALLOW_INTEGRATED`.) `SIM-` addresses are
accepted only on a simulated wallet. State shows addresses shortened
(`5abcde...uvwxyz`), never whole.

Re-adding a listed address keeps its countdown; cancel-and-re-add starts a new
48 h; concurrent adds produce one entry (partial unique index).

## 4. Daily limit

Rolling 24 h window of everything recorded in `prot_payouts` for the key whose
outbox intent is not `cancelled` (pending, sending, sent, uncertain all
count; a claim the wallet refused and restored stops counting). Checked and
recorded in the same synchronous section as the enqueue, inside the database
transaction, so concurrent payouts in different markets (different locks) and
split payouts cannot both use the same room (V-PROT4). Character sale proceeds
are recorded and counted but never refused (the buyer has paid; see R-PROT3).

## 5. Freeze

Instant, key signature only. Refuses every payout and spend op at the guard
and again at commit. Queued and refused payouts already in the outbox are
**held**: `Outbox.pay` and `payBatch` ask `hold(kind, ref)` before claiming an
intent, and a held intent stays `queued`, owed, counted in liabilities, and is
retried on every tick. Payouts already `sending`, `sent`
or `uncertain` cannot be recalled: the money has (or may have) left; freeze
cannot undo a Monero transaction. Unfreeze: second factor (if on) + 24 h.

## 6. Clock

The book's own `now` (`db.js`). Nothing in a request is read as a time;
`Date`/custom headers have no effect (tested). Delayed changes are applied on
the first read or check at or after `effectiveAt`, never a millisecond early
(V-PROT10).

## 7. Threat model

Stops:

- **A stolen session or browser (the account key) without the second
  factor**: no payout, claim, listing, swap, pool move or role handover; no
  security change except brakes; no address can be added; nothing weakens.
- **Stolen key + stolen second factor**, within the delays: a new address
  waits 48 h, a limit raise / allowlist off / 2FA off / unfreeze waits 24 h;
  every step alerts, and the owner (key only) can freeze and cancel pending
  changes. Loss is bounded by the daily limit to already-active addresses.
- Replay of a proof across ops; replay of a signed security request.

Does not stop:

- Stolen key + stolen second factor **beyond** the delays, if the owner never
  reacts: after 48 h any address, after 24 h any limit.
- An attacker with the key alone freezing the account or cancelling pending
  changes (a 24 h denial of service; never a loss).
- A TOTP code phished in real time and used first for the attacker's own op
  (TOTP is not origin-bound; passkeys are). The allowlist and delays are the
  backstop.
- The operator (custodial book; can edit the database). Protections are a
  user-side control, not an operator-side one.
- Payouts already broadcast before a freeze.
- A seed thief creating **new** notes with **their own new money**: those keys
  are unlinked and theirs to spend. That is fine; it is not the victim's
  money (section 9).

## 8. Pass/fail (2026-10-18, `npm test`)

| vector | attack | result | test |
|---|---|---|---|
| V-PROT0 | new money-out op without the hook | **pass** (inventory enforced) | protections-bypass `V-PROT0` |
| V-PROT1 | second-factor bypass on every payout/spend route over HTTP, no proof / other op's proof / frozen | **pass** (14/14 routes refuse; LINKS_UPDATE added 2026-10-18) | protections-bypass `V-PROT1` |
| V-PROT1b | protections enabled or freeze during an in-flight op | **pass** | protections-bypass `V-PROT1b` |
| V-PROT2 | proof replay across ops; unbound one-time code reuse | **pass** | protections-bypass `V-PROT2`, `V-PROT2b` |
| V-PROT2c | the same TOTP digits on two accounts (ledger was book-wide: the second account's valid code was refused) | **pass** after fix (ledger keyed per account) | protections-proof-scope |
| V-PROT3 | unlisted / pending / integrated-of-listed / other subaddress; whitespace form | **pass** | protections-bypass `V-PROT3` |
| V-PROT4 | limit: concurrent, split, raise-then-withdraw, window roll | **pass** | protections-bypass `V-PROT4` |
| V-PROT5 | freeze bypass via retry/batch; unfreeze delay | **pass** | protections-bypass `V-PROT5`, `V-PROT5b` |
| V-PROT6 | forged/replayed/cross-network security request, smuggled params | **pass** | protections-settings `V-PROT6` |
| V-PROT7 | enable 2FA with another request's proof; TOTP reuse | **pass** | protections-settings `V-PROT7` |
| V-PROT8 | alternate address encodings | **pass** | protections-settings `V-PROT8` |
| V-PROT9 | allowlist delay bypass: re-add, cancel-and-re-add, races | **pass** | protections-settings `V-PROT9` |
| V-PROT10 | delayed change applied early; raise kept after lowering | **pass** | protections-settings `V-PROT10` |
| V-PROT11 | freeze needs factor? unfreeze without factor / early | **pass** | protections-settings `V-PROT11` |
| V-PROT12 | weakening without second factor | **pass** | protections-settings `V-PROT12` |
| V-PROT13 | change without alert; alert failure blocks change | **pass** | protections-settings `V-PROT13` |
| V-PROT14 | a second, unwired email-change path | **pass** (removed; part A owns it, V-ACC14) | protections-settings V-PROT14 |
| V-PROT15 | withdrawal alerts | **pass** | protections-bypass `V-PROT15` |
| V-PROT16 | behaviour change for unprotected keys | **pass** (4 seeds x 40 steps, exits, failed payouts, retries, holder and creator claims) | protections-nochange |
| — | snapshot/restore keeps protection state | **reasoned, not tested**: `prot_*` tables are covered by the ops log automatically (`oplog.trackableTables`) | — |
| — | character and pair full flows under protection | **guard tested over HTTP only** (V-PROT1); full sale/claim/swap flows with a protected key not run | — |

## 9. Key linking

### Why

Protections live under the account key (`sha256("XPAD-ACCOUNT-V1" || seed)`),
but no op is ever signed by it. Ops are signed by:

| key | derivation (web/js/core.js) | how many |
|---|---|---|
| note / position key | `sha256("XPAD-NOTE-V1" || seed || index)` | one per order or XMR-only deposit; pair and LP ops reuse the key of the note they spend |
| creator key | `sha256("XPAD-CREATOR-V1" || seed)` | one |
| referrer key | `sha256("XPAD-REFERRER-V1" || seed)` | one |
| NFT key | `sha256("XPAD-NFT-V1" || seed)` | one |

These are unlinkable on purpose (privacy). So keyed by signer alone, a
protected account protected none of the user's money, and every new note was
unprotected (F-LINK2).

### The link statement

Both keys sign `sha256(message)`, message = lines joined by `\n`:

```
XPAD-LINK-V1
<network name, e.g. stagenet>
<accountPk hex>
<key hex>          (the key being linked)
<nonce>            (32-64 hex, single use per account)
```

Body / header JSON: `{ accountPk, key, nonce, accountSignature, keySignature }`
(unknown fields refused). The domain line keeps it apart from op signatures
(`sha256("XPAD-SIG-V1" || op)`), security requests (`XPAD-SECURITY-V1`) and
part A's login proofs (`XPAD-ACCOUNT-V1`); the network line keeps a stagenet
link off mainnet. The key's signature is its owner's consent to be gated; the
account's signature is the account's consent to take it. A stranger can do
neither.

- `POST /api/security/link` (body = statement): link an existing key. Instant,
  no second factor (it only adds gates). Answer `{ linked, already }`.
- `x-xmrpad-account-link` header (value = the statement's JSON) on
  `POST /api/order`, `/api/pair/route`, `/api/lp/add`, `/api/character/mint`,
  `/api/character/buy`: the **birth link**. The op's own signer must be the
  linked key. The link is committed (one synchronous transaction) **before the
  op is processed**: if the link is refused, the op is refused and nothing is
  created; if the op is later refused, the key just stays linked (harmless).
  So a note whose request said "account A" is gated from its first moment.
  The header on a book without protections is refused (400), never ignored:
  the browser must not believe an unprotected note is protected.
- Refused: a key already linked to another account (409; moving it would be a
  weakening, so unlink first, which waits); a key with protections of its own
  (409; they would be silently replaced); an account key that is itself
  linked; linking an account key to itself. Linking a key to the account it is
  already under is a no-op (`already: true`) and does not cancel a pending
  unlink (use `cancel-change`).
- Unlinking: the `unlink {key}` security change: second factor (if on) +
  24 h, cancelable by the account key alone, alerted (`change-requested`,
  `change-applied` / `change-cancelled`). One pending unlink per key.

### Op formats: unchanged

No op gained a field, a flag or a trailer; `shared/ops-codec.js` is not
touched by this change. The link travels beside the op in a header, like the
second factor. Proof: the book stores `op_hex` exactly as sent, and the tests
compare it byte for byte for an order placed with a link (V-LINK6, V-LINK11);
old clients and seed-only users send no header and take the exact code path
they took before (`readBirthOp` returns the bytes untouched).

### Resolution

Every gate resolves the op's signer → its account (`#resolve`), then applies
that account's settings: the guard before the op, the re-check inside the
commit transaction (a key linked while its op was in flight is re-resolved,
and a proof checked for the old key counts for nothing; V-LINK7), the outbox
hold (a payout queued under a key before it was linked is held by the
account's freeze), the daily-limit window (counts the account's payouts and
its linked keys' earlier ones), and withdrawal alerts. The second-factor proof
is verified against the **account** key and bound to the op's digest.

### What a seed thief can and cannot do

The seed gives every key, the account key included, but not the second factor.

| attempt | result |
|---|---|
| exit / claim / spend with a linked key | second factor of the account required |
| unlink a key | second factor + 24 h; the owner sees the alert and cancels with the account key alone |
| link a linked key to an account the thief controls | 409 already linked |
| give a linked key settings of its own | 409 (linked keys sign no security requests) |
| disable 2FA, allowlist off, raise the limit, unfreeze | second factor + 24 h (section 2) |
| freeze, cancel pending changes | allowed (brakes; denial of service at worst) |
| new notes with the thief's own new money | allowed, unlinked: that is the thief's money, not the victim's |
| race the owner at turn-on: link a still-unlinked key to the thief's account first | possible; the owner's link is refused (409) and they learn of it; those keys were unprotected until then anyway (R-LINK1) |

### Privacy: what linking tells the server

Linking is **opt-in**: it happens only when the user turns protections on in
the browser (`web/js/account-link.js` `turnOnLinking`). A seed-only user, or
anyone who never turns protections on, links nothing and the server learns
nothing new.

When protections are on, the server learns **which of your keys belong
together**: every linked note key (so every order and note those keys made,
with amounts and times), your creator key (so which markets you launched),
your referrer key (whom you referred), your NFT key (your characters), all
tied to one account key. That is the price of protecting them; it cannot be
avoided, because the book must know a key is gated in order to gate it.

Where it is stored and who sees it:

- `prot_links` lives in the **book database**, not the accounts database.
  The book database is copied into the append-only ops log and into backups
  and snapshots, so **unlinking stops the gating but does not erase that the
  link existed**.
- Whoever gets the book database, ops log or a backup (the operator, a
  thief of a backup) can group all linked keys of each protected user.
- The accounts database (part A) holds the same account key with the email
  (as ciphertext) and TOTP/passkeys. **If both leak together with
  `XMRPAD_ACCOUNT_SECRET`, an email address can be tied to every linked key's
  trading history.** The accounts database alone holds no links; the book
  database alone holds no email.
- No public API reveals a link (V-LINK18, `test/leak.test.js`): public reads
  never name the account, a refused op says only that a second factor is
  needed, and the list of links is returned only by `POST /api/security/state`
  signed by the account key. A linked key signing its own state request learns
  only that it is linked, not to which account.

### Browser (`web/js/account-link.js`)

- `turnOnLinking()`: sets the flag first (so an order built meanwhile is
  birth-linked), then links every key the browser knows (note and position
  indices, creator, referrer, NFT). Returns `{ linked, failed }`; failures are
  reported, never hidden.
- While the flag is on, `core.js` `buildOrder` and XMR-only `buildLpAdd` sign a
  birth link for the new key **before** anything is sent; if it cannot be
  signed the build throws, so a protected browser never sends an unprotected
  note. `api.submitOrder` / `api.submitLpAdd` attach it automatically.
- `stopAutoLinking()` stops linking new keys; existing links stay until
  unlinked (`requestUnlink(key, secondFactor)`).
- `signLinkStatement`, `signSecurityRequest`, `prepareSecurityRequest`,
  `sendSecurityRequest`: the byte formats, mirrored from the book and tested
  against it (V-LINK17).
- Not wired (no builder exists yet in `web/js`): route orders. Character mint
  and buy are signed by the NFT key, which `turnOnLinking` links once; the
  routes also accept the header.

## 10. Pass/fail: key linking and parts A + B together (2026-10-18, `npm test`)

| vector | attack | result | test |
|---|---|---|---|
| V-LINK1 | forged, half-signed, cross-network, replayed link; smuggled fields; self-link | **pass** | protections-links |
| V-LINK2 | exit with a linked key: no proof / proof for the key itself / for another op | **pass** (refused; account proof accepted) | protections-links |
| V-LINK3 | relink to the thief's account; settings on a linked key; link an account | **pass** (409) | protections-links |
| V-LINK4 | unlink without factor / before 24 h / after cancel | **pass** | protections-links |
| V-LINK5 | freeze reaches linked keys and payouts queued before the link; window counts them | **pass** | protections-links |
| V-LINK6 | birth link for another key, malformed, oversized; op bytes changed | **pass** (refused; bytes identical) | protections-links |
| V-LINK7 | key linked while its op is in flight | **pass** (refused at commit) | protections-links |
| V-LINK8 | unprotected keys changed | **pass** (no row, no link) | protections-links |
| V-LINK10 | boot wiring: real TOTP enables 2FA; wrong code refused | **pass** | accounts-protections-e2e |
| V-LINK11 | birth-linked order: bad link creates no order; good link committed before the note | **pass** | accounts-protections-e2e |
| V-LINK12 | exit: no code / code spent on another request / right code / same code again | **pass** (403 / 403 / 200 / 403) | accounts-protections-e2e |
| V-LINK13 | seed-only user on the same book | **pass** (unchanged) | accounts-protections-e2e |
| V-LINK14 | unlink over HTTP without / with factor; cancel | **pass** (403; pending 24 h; cancelled, still gated) | accounts-protections-e2e |
| V-LINK15 | note born while linked | **pass** (gated from its first exit) | accounts-protections-e2e |
| V-LINK16 | freeze by account key alone | **pass** (notes and creator key refused even with a valid code; others unaffected) | accounts-protections-e2e |
| V-LINK17 | browser helpers vs book formats | **pass** | accounts-protections-e2e |
| V-LINK18 | link leaked by a public API; header ignored on a book without protections | **pass** | accounts-protections-e2e, leak.test.js |
| — | funded stagenet rehearsal `tools/accounts-rehearsal.mjs` (init / run / sweep) | **dry run pass, 73/73** on an in-process sim book (accounts-rehearsal-dryrun); **stagenet not run yet** | accounts-rehearsal-dryrun |
| — | character list/claim, pair swap, LP remove with a linked key over HTTP | **not run end to end**: same guard path as V-PROT1 (resolution is inside `guardOp`), creator claim covered in V-LINK16 | — |
| — | browser `turnOnLinking` / birth link inside a real page | **not run in a browser**: pure signing functions tested in Node against the book (V-LINK17); the DOM/localStorage path is untested until the UI exists | — |
