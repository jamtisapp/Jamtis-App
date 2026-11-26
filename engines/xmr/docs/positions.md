# Positions and Claim all

Spec: `tasks/lp-ui-autocompound-wallets.md` section 1 (positions dashboard,
one "claim all" button). Code: `server/positions.js`, `guardBatch` /
`proofUsedFor` in `server/protections.js`, the route hunk in
`server/index.js`, the page `web/positions.html` + `web/js/positions.js` +
`web/positions.css`, `api.positions` / `api.claimBatch` / `signAsKey` in
`web/js/core.js`, the nav entry in `web/js/shell.js`. Tests:
`test/positions.test.js`, `test/protections-claim-all.test.mjs`,
`V-PROT1c` in `test/protections-bypass.test.mjs`.

No new money logic: every claim is still the signed op it always was, settled
by the handler it always went through. Never a yearly rate or a forecast:
every amount is owed now or was earned in the past (wording test POS3).

## 1. Read: `GET /api/positions?keys=<hex>,<hex>,...`

Public, like the per-key reads it gathers (`/api/lp/positions`,
`/api/pair/positions`, `/api/characters`, `/api/rewards/holder-position`,
`/api/creator`, `/api/referral/dashboard`): each part is already public per
 key. At most 64 keys; each a 64-hex public key. No payout address, account,
recovery key, note identifier or protection setting is returned in a token
holding (test POS2).

Privacy note: one request naming several keys tells the server they were
asked for together, the same thing N reads from one browser at one moment
tell it. Nothing about the request is stored. The browser sends only keys it
derives from its own recovery key.

```
{
  height, claimFloorAtomic, finalityConfirmations, keyLimit,
  tokenHoldings:   [{ assetId, symbol, name, units, noteCount,
                      shareOfCirculatingBps,
                      stage: "bonding curve" | "pool" | "escrow" | "paused" | "refunded",
                      finality: { status, finalNotes, waitingNotes, reviewNotes,
                                  requiredConfirmations, minKnownConfirmations? },
                      sellability: { status, reason },
                      estimatedSell?: { payoutAtomic, noteCount,
                                        venue: "terminal", quoted: true } }],
  launchpadPools: [{ key, assetId, symbol, name, positions, shares, shareOfPoolBps,
                     valueAtomic, valueUnits, depositedAtomic, depositedUnits,
                     withdrawnAtomic, withdrawnUnits,
                     feeShare: "none", lock: "withdrawable" | "paused", note }],
  pairPools:      [{ key, pairId, assetA, assetB, symbolA, symbolB, shares, shareOfPoolBps,
                     unitsA, unitsB, depositedA, depositedB,
                     feesEarnedA, feesEarnedB,           // units, past swaps only
                     lock: "withdrawable", note }],
  liquidNfts:     [{ key, characterId, collectionId, collectionName, serial,
                     backingAtomic, lock: "locked-forever", note }],
  claimables:     [{ kind, key, assetId? | collectionId?, label,
                     amountAtomic,        // what a claim would take now
                     heldBackAtomic,      // waiting for deposits to be final, or the project's state
                     floorAtomic,         // the live exit fee
                     claimableNow,        // amount >= floor and nothing holding it
                     reason }],           // why not, in plain words
  totals: { claimableNowAtomic, claimableNowCount, waitingCount },
  note
}
```

`kind` is one of `holder-rewards` (CLAIM), `creator-earnings`
(CREATOR_CLAIM), `referral` (REFERRAL_CLAIM), `collector-rewards`
(CHAR_REWARD_CLAIM), `nft-creator` (CHAR_CREATOR_CLAIM).

`tokenHoldings` groups every unspent note for the requested keys by project.
It never includes the note key, owner key, note identifier, funding order, or
recovery material. Finality is conservative and is rechecked live by the sell
handler. `estimatedSell` exists only when every grouped note is final, trading
is open, and the current terminal quote can pay after the terminal fee and one
withdrawal/network charge per note. It is an estimate of selling now, not fiat
value, cost basis, profit/loss, or a forecast.

Launchpad pools pay providers no fee share (pools are seeded by the team), so
their rows say `feeShare: "none"`. Pair pools have the dynamic LP fee
(docs/liquidity-pool-fees.md); their rows carry the fee units attributed so
far, which are already inside the position. "Deposited" is the sum of the
key's `lp_events` / `pair_events` adds; "withdrawn" the removes.

`claimableNow` mirrors the rules of each claim handler, read only: the live
exit-fee floor (`minProceeds` can only lift it), holder rewards from
deposits not yet final held back (Book.submitClaim), escrow launches not
yet decided, a paused pot, a frozen project, and a collection whose latest
mint or sale is not final (CharacterBook #assertClaimable). The handler
re-checks all of it at claim time; the read can only be more hopeful than the
handler by what changed in between, never pay more.

## 2. Claim all: `POST /api/claims/batch`

Body `{ "ops": ["<op hex>", ...] }` (1 to 32 ops, unknown fields refused).
Header `x-xmrpad-second-factor` when the account has a second factor.

Every op must be one of the five claim opcodes, signed by the key it claims
for, appear once, and no two may claim the same balance (400 otherwise).

### Order

1. Decode and verify every op (400 on any bad one; nothing happens).
2. A batch already settled (same batch digest) answers its recorded result
   and pays nothing again (`replayed: true`). If it was sent with a second
   factor, only that same proof reads it again; any other request is 403.
3. Each op is quoted exactly like the read. One that cannot be paid now
   (under the floor, money not final, nothing owed) is **skipped**: reported
   with its reason, never sent, its nonce not burned.
4. Account protections over **every** op, all or nothing (below). Any refusal
   refuses the whole batch and pays nothing.
5. The ops left settle **one after another, each through its own handler**
   (`submitClaim`, `submitCreatorClaim`, `submitReferralClaim`,
   `characters.submitRewardClaim`, `characters.submitCreatorClaim`), each
   in its own transaction with its own outbox intent, receipt and result.

Decision: one database transaction for the whole batch is not possible
without rewriting the five handlers (each awaits the wallet and sends its
payout before the next). So the **checks** are all or nothing and the
**settlements** are independent: an item that fails later (for example a
wallet refusal, which restores that claim) does not undo one already paid.
Nothing is paid twice: every claim op carries a single-use nonce recorded in
the same transaction as its debit, and a retried batch answers from its
record. Results are kept in `claim_batches` (created on the first batch; one
row per batch digest, per-item results updated as each settles, so a crash
mid-way resumes with the same proof and the nonces stop any repeat).

Answer:

```
{ batchDigest, replayed, totalPaidAtomic, note,
  results: [{ index, opDigest, kind, key, assetId? | collectionId?,
              status: "paid" | "queued" | "skipped" | "failed" | "unknown",
              amountAtomic, claimId?, txid?, floorAtomic?, reason?, httpStatus? }] }
```

No result carries the payout address. `unknown` is the handlers' 502 (the
payout's outcome is under review): do not resubmit that claim.

## 3. Account protections: one proof for the batch

With account protections a one-time code works once per account, so one
proof must cover the whole batch:

```
batchDigest = sha256( "XPAD-CLAIM-BATCH-V1\n" + <network name> + "\n" +
                      the batch's op digests, lowercase hex, sorted, joined by "\n" )
```

The domain line keeps it apart from every op digest
(`sha256("XPAD-SIG-V1" || op)`), security requests and link statements; even
a one-op batch has a digest different from its op's. Sorting makes the
digest independent of the order the browser lists the ops in.

`Protections.guardBatch(entries, proof, batchDigest)`:

- resolves every op's signer to its account (links, section 9 of
  docs/account-protections.md), so mixed keys of one account (note,
  creator, referrer, NFT keys) are one account;
- for each protected account, cheap refusals first: frozen; allowlist (every
  op's `payoutTo` listed and past its 48 h); the **daily limit against the
  batch total** plus what the window already used;
- then the second factor, **once**, bound to `batchDigest`, recorded in
  `prot_proofs` against `batchDigest`. That ledger row is what refuses the
  same proof for any single op (its digest differs) and any other batch;
  a proof already spent on a single op is refused for a batch the same way;
- keys of two accounts that both have a second factor in one batch: 400.
  Unprotected keys beside one protected account need nothing more;
- hands back an in-process token (a frozen object in a module-private
  `WeakSet`) that `guardOp` accepts as the proof of exactly the ops it
  covers, for the account it was made for. It cannot be sent over HTTP
  (headers are strings); a copy of it is not a token (CA8).

Every op then goes through `guardOp` (freeze, allowlist again) and
`commitPayout` inside its own transaction (freeze, factor, allowlist and the
limit re-checked, the payout recorded) exactly as if it came alone. So a
freeze or a link that lands mid-batch still stops the rest (V-PROT1b, V-LINK7
logic unchanged). No opcode was added; `OP_CLASS` is unchanged.

The browser (`web/js/core.js` `req`) reads "second factor required ... digest
<batchDigest>" from the first 403, asks for the factor once (a passkey answer
is challenged for that digest) and sends the same batch again with it.

### Payout address

Each claim op names its `payoutTo`, signed. The server never sends a whole
address to the browser (security state shows them shortened), so the page
asks for the address once and keeps it in this browser (`xmrpad.claimto.v1`,
per wallet). With the allowlist on, it reads the signed security state and
shows the default payout wallet's label and shortened form, and says when the
saved address is not it; the server refuses the batch whole if any op names
an address that is not listed and active.

## 4. Page: `/positions.html`

Mobile first. Project-token inventory comes first: grounded project name and
symbol, aggregated units and note count, circulation share when available,
stage, confirmation state, sellability, and a current sell estimate only when
the API supports it. A snapshot line names the wallet block behind the live
read and states that the page is current inventory, not transaction history.
Project and sell links are direct. The terminal links Positions in both its
header and phone section bar. The earnings card shows total claimable
now, how many are ready and how many wait (and why), the payout address
(shortened once saved), one
**Claim all** button showing the total and count. "What gets claimed" lists
every claimable with its amount and floor; the skipped ones say why. Below:
every pool (share, worth now, put in, taken out, fees earned for pair pools,
"No fee share" for launchpad pools, lock status) with the impermanent-loss
warning in plain words; Liquid NFTs with their backing labelled locked
forever. Tokens, claims, pools, and Liquid NFTs remain visible when empty. Each
resolved empty or failed section has one enabled link to its next useful step;
loading indicators are transient and have no action. The nav entry appears once this browser has a buy, a pool position,
or has seen something on this page.

## 5. Pass/fail (2026-10-19)

| test | what | result |
|---|---|---|
| POS1 | one read shows launchpad and pair pools, NFTs, all five claim kinds, floors | pass |
| POS2 | the read names no address, account or link | pass |
| POS3 | wording: served JSON, page, script, this doc | pass |
| POS4 | bad keys, too many keys, an unknown key | pass |
| POS5 | Claim all pays every claim above the floor, skips the one below it; replay pays nothing | pass |
| POS6 | non-claim op, repeated op, two claims of one balance, oversize, bad hex | pass |
| CA1 | linked mixed keys of one account, one proof bound to the batch; no proof / a single op's proof refused; factor asked once | pass |
| CA2 | replay without / with another proof refused; with its proof: recorded result, nothing paid twice | pass |
| CA3 | one-time code: batch then single, batch then other batch, single then batch | pass (all refused) |
| CA4 | frozen account | pass (whole batch refused) |
| CA5 | daily limit over the batch total | pass (whole batch refused) |
| CA6 | allowlist: unlisted refused whole; listed pays | pass |
| CA7 | two protected accounts refused; unprotected key beside one account | pass |
| CA8 | token covers only its own ops; a copy is not a token | pass |
| V-PROT1c | HTTP: every batch opcode is a payout with a single route; no proof / single proof / frozen refused | pass |
| — | browser Claim all with a real second-factor sheet | not run in a browser with accounts on; the sim screenshots run without protections |

Auto-compound (docs/auto-compound.md): every pair row and Liquid NFT row of
the read carries `autoCompound` (`pct`, `isDefault`, what was added back or
taken out so far, the plain-words note), and the page shows the slider on
those rows only; launchpad pool rows have none. Each change is its own signed
`AUTOCOMPOUND_SET` op, not part of Claim all.
