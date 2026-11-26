# Multiple wallets, in-app XMR balances and wallet-to-wallet transfers

Spec: `tasks/multi-wallet-trading-balance.md` sections 1-3, folded with
`tasks/lp-ui-autocompound-wallets.md` section 3 (linked payout wallets,
account switcher). Code: `server/balances.js` (book side), the balance
opcodes in `shared/ops-codec.js`, `web/js/wallets.js` (browser derivation and
op builders, no UI). Tests: `test/balances-*.test.mjs` (V-BAL1..V-BAL17,
`audit/vectors.md`).

**Behind `XMRPAD_BALANCES=on|off`, default off.** On mainnet the book also
needs `XMRPAD_BALANCES_MAINNET=i-understand` or it refuses to start. Off: the
book never constructs the module, no `bal_*` table exists, every
`/api/balance*` route answers 404, the tick result has no `balances` key, no
liability leaf or manifest section appears, and the new opcodes are refused
by every route (V-BAL15). Transfers to other users are a second flag,
`XMRPAD_TRANSFERS_TO_OTHERS=on|off`, default off.

This is more custody: money rests on the platform between trades. A legal
opinion must cover it before it is switched on in public (spec section 2).

## 1. Wallets from one master

```
wallet 0 root = seed                                   (today's wallet, unchanged)
wallet i root = sha256("XPAD-WALLET-V1" || seed || "i")   i = 1, 2, ...  ("i" is the decimal string)

under any root:
  note / position key n   sha256("XPAD-NOTE-V1"     || root || "n")
  creator key             sha256("XPAD-CREATOR-V1"  || root)
  referrer key            sha256("XPAD-REFERRER-V1" || root)
  NFT key                 sha256("XPAD-NFT-V1"      || root)
  balance key             sha256("XPAD-BALANCE-V1"  || root)     (new)
```

Each 32-byte value is an Ed25519 private seed, exactly as `web/js/core.js`
uses them. Because wallet 0's root *is* the seed, every key an existing user
has is wallet 0's key, byte for byte: nobody loses anything and no migration
exists. The account key (`sha256("XPAD-ACCOUNT-V1" || seed)`, docs/accounts.md)
stays the master's; derived wallets have no account key of their own and are
protected by linking their keys to the master's account (section 6).

Test vectors (`test/balances-derivation.test.mjs` V-BAL1a checks them, and
checks the formulas against `web/js/core.js`'s source):

| what | value |
|---|---|
| seed | `000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f` |
| wallet 0, note key 1 (public) | `a9503df3737ab9261514cff0f053275d0ce8d631a40a3cfb0f629bf6095fe10b` |
| wallet 0, balance key (public) | `35e9c873e468e70f896f3bb5bbd314dbc8b9b7483557ec8acb648eaa424a23da` |
| wallet 0, creator key (public) | `e4e5a9fbebbea2cfc2d6bd66e5429b44fd153c0cca2526007b8f7a4f41403a6e` |
| wallet 0, NFT key (public) | `7906fe500a513915b2247646b00040b2c4739d27e02fa248dee94e04eee9e8b8` |
| wallet 1 root | `be9ab8c53d51458f638163839bac9c1c3a192a74b005ef44035ac2590aedc7f1` |
| wallet 1, note key 1 (public) | `3e4ca9e0638428e030ebd40900f7787713273d478b54e127ca68a956208b5a32` |
| wallet 1, balance key (public) | `4631cb67a024ea517b6a7eadf7c269feeb03c4aa09d9a82ad518f7889c8ce05e` |

### What one backup restores, and what it does not

- **Restores:** every derived wallet's keys, so every balance, note, position,
  character and claimable those keys hold. `Wallets.restoreWallets({ probe })`
  scans wallet 1, 2, ... and asks `probe(publicKeys)` whether a wallet was
  used (for example `GET /api/balance?pk=` history and `/api/notes?owner=`
  for its first note keys), stopping after 3 empty wallets in a row (gap
  limit; V-BAL1d).
- **Does not restore:** names, colours, order and hidden flags. The account
  backup (docs/accounts.md) wraps the 32-byte seed and nothing else, and no
  server-side per-account settings store exists, so these live in this
  browser's localStorage only (`xmrpad.wallets.v1`). On a new device wallets
  come back with default names.
- **Imported accounts** (`importAccount(seedHex)`, label `imported`) keep their
  own seed, stored in the same localStorage as the main seed with the same
  protection. **The main seed does not restore them**; each needs its own
  backup. The UI must say so when importing.
- A gap of more than 3 unused wallets between used ones is not found by the
  default scan; pass a larger `gap`.

### Account switcher

Several xmrpad accounts on one device (personal + project) are imported
wallets: each keeps its own seed and its own account key; switching is
`setActive(id)`, no logout. Each needs its own passkey or backup.

## 2. Balances

A balance belongs to a **balance key**. The book stores `bal_accounts(balance_pk,
atomic)` and a signed-delta ledger `bal_ledger` (I17: balance = sum of ledger).

### Deposit (BALANCE_DEPOSIT, 25)

The balance key signs a request for a deposit subaddress, with a mandatory
refund address. Each op gives a new subaddress; every address stays watched.
At **DEPOSIT_CONFIRMATIONS** (the fill depth, 10) a transfer is credited, once
per txid (`bal_credits`). The same rails as an order:

- the op is refused when new money is refused (`assertMoneyIn`: halt, chain
  doubt, known insolvency, liabilities cap);
- at credit time only `capDeposit` (the per-order cap, per transfer) and the
  room under the liabilities cap are credited; the excess goes back to the
  refund address less the network fee (`balance-refund` outbox kind), or is
  kept as listed residue when below the fee;
- while the book holds fills (halt, unreconciled bookkeeping) nothing is
  credited; the money waits.

### Finality (mirrors the note rule exactly)

Today a deposit fills an order at 10 confirmations, and the note can be
**traded** (it exists, it can be moved into a pool or a swap) but not
**sold** until 15 (EXIT_FINALITY_CONFIRMATIONS), read live from the wallet.
The balance mirrors it:

| | credited from a deposit with < 15 confirmations |
|---|---|
| buy with it | allowed (an order fills at the same depth) |
| sell units bought with it | refused until every deposit that was not final at the buy is final (live), via the book's own `#assertDepositFinal`; the same message as a note |
| move those units to another key | allowed; the funding moves with them, so the rule follows (V-BAL6) |
| withdraw, transfer XMR out, pay a royalty | only `balance - (credited from deposits not yet final)` may leave; finality read live from the wallet at the request |
| deposit no longer on chain as recorded | the credit is marked voided; nothing leaves the balance and no buy spends from it until an operator reviews it |

The "not final" amount is the sum of not-final credits, whether or not they
were spent since; this is conservative (it can hold back final money after a
buy) and resolves itself at finality.

On a detected chain reorganization, the book pauses payouts and fills before
refreshing the wallet, then re-verifies all recorded balance credits, including
previously final credits. It checks transaction presence, amount and confirmation
depth. Missing, reduced or unverifiable funding retains a persistent
`book_flags` hold named `balance-reorg` across process restarts. An intact review
clears only the temporary hold created for that incident, never a prior failed
review. Operator action is required after a failed review: reconcile actual
wallet funds, credit dependencies, reserve/liability accounting and any affected
markets before an explicitly reviewed database repair/reopening. An ordinary
tick, restart or restored transaction does not erase a failed-review hold.

### Buy (BALANCE_BUY, 26)

Signed by the balance key; names the market, the **note key** that will own
the units, the note identifier `rho`, the most to spend and the price limit
(`maxPricePerUnit`, mandatory, > 0). Under the balance's lock and the
market's lock, in **one synchronous database transaction**: nonce, protection
re-check, balance read, debit of exactly what the fill costs, the fill through
the book's own `#applyBuy` (reserve, fees, creator and referral parts,
holder-rewards sync, fills, receipt). Node's single thread plus a synchronous
transaction means nothing can interleave between the read and the debit, so
concurrent buys can never overspend (V-BAL5, `Promise.all` on the book).

Refused: sealed-window markets and undecided escrow launches (their clearing
and refunds run through orders; pay per order there), frozen or inactive
markets, price above the limit (nothing spent), less than 0.001 XMR, above
the per-order cap; the per-market cap limits the budget as for an order.

### Sell (BALANCE_SELL, 27)

Signed by the note key, names the balance to credit. Exactly an exit
(`#submitExitLocked`: whole note, derived spend marker, the finality rule,
platform/creator/referral parts, fills) except that the proceeds are credited
to the balance instead of paid out, so no network fee is charged
(`exitFeeAtomic = 0`). `minProceeds` is mandatory (shared slippage rule).

### Withdraw (BALANCE_WITHDRAW, 28): the money-out op

Signed by the balance key: amount, `minPayout` floor, payout address. The
amount leaves the balance; `amount - live exit fee` is paid through the
outbox (kind `balance`), retried on refusal exactly like an exit, never resent
when uncertain. It is classified **payout** in `OP_CLASS`, so it gets every
account protection (section 6).

### Deposits have no custody cap

Creating an address is a signed, halt-aware money-in action. Once the address
exists, every confirmed transfer to it is credited in full: received XMR is the
user's money. Operational liability limits can stop new address creation, but
they never clip, seize, or automatically return funds already received at a
reusable address. `XMRPAD_MAX_BALANCE_DEPOSIT_ATOMIC`,
`XMRPAD_MAX_BALANCE_ATOMIC`, and `XMRPAD_MAX_BALANCES_TOTAL_ATOMIC` are
deprecated and ignored. Trade and order limits remain separate.

## 2b. Launch a project from the balance (BALANCE_LAUNCH, 30)

`balancePk(32) assetId(32) payAtomic(u64) notePk(32) rho(32) spendAtomic(u64)
maxPricePerUnit(u64) nonce(32) notAfterHeight(u64)`, signed by the balance
key, POSTed to `/api/balance/launch` (header `x-xmrpad-account-link` for the
note key when protections are on, as a buy).

- The market is created as today (`POST /api/market`, status `awaiting_fee`).
  The op pays exactly `payAtomic` = create fee + pool seed (0 when the fee is
  waived for an owner key); any other amount is refused, so a change between
  the quote and the signature cannot take more than was agreed.
- `spendAtomic > 0` adds the creator's first buy (price limit required), priced
  on the market as it stands once live.
- One transaction under the balance's lock and the market's: nonce, protection
  re-check, debit of the fee (ledger kind `launch`), activation exactly as an
  on-chain fee activates (`fee_paid`, `seed_paid`, referral share, sealed window
  or escrow deadline from that height; `fee_txid = balance:<launchId>`), then
  the first buy through the same debit-and-fill as BALANCE_BUY. Anything
  refused (not enough, price limit) rolls back the whole launch.
- A waived (free) launch goes live by itself on the next tick; the op is still
  accepted on that live market for its first buy (`payAtomic = 0`).
- Refused: a market not waiting for its fee (unless free and buying), a
  payment already seen at the market's fee address (it goes live from that
  one; paying from the balance as well would pay twice), a first buy on a
  sealed or undecided escrow market (pay per order there; the fee itself may
  come from the balance), a voided deposit on the balance.
- The fee may be paid from money credited at the fill depth, as an on-chain fee
  activates at the fill depth; a first buy bought with such money waits for
  finality to sell, like any balance buy.
- Class `spend` for account protections; signed receipt `balance-launch` on the
  balance; I17 checks each launch's ledger entry and that the market records it
  as its fee. Tests V-BAL18..V-BAL22b (`test/balances-launch.test.mjs`).

## 2c. The browser (balance as the default)

`web/js/balance.js`, mounted on the Wallet page (`web/js/balance-mount.js`),
the project page (`web/js/trade.js`), the terminal (`web/js/terminal.js`) and
the create page (`web/js/create.js`). With balances off on the book (policy
404) nothing of it shows and every page keeps pay-per-order.

- One deposit address per wallet, reused for every top-up; QR, copy, a wallet
  link, and live progress from `GET /api/balance` (`pending` with each
  transfer's depth, "Waiting for confirmations (x/10)").
- Buy buttons pay from the balance ("Buy now", quick presets plus Max); not
  enough opens the deposit instead of an error. Price protection is the
  wallet's instant-trade slippage (default 1%).
- Max privacy mode (per wallet, remembered in this browser): pay per order,
  nothing kept on the platform. The pay-per-order flow is the unchanged one.
- Sealed-bid and undecided escrow markets say why in one sentence and route to
  pay-per-order automatically.
- Sells default to "Sell to my balance"; a note bought with a deposit that is
  not final yet shows a live "Ready to sell in ~m:ss" countdown (from the
  credits' live depth, re-read every 30 s) instead of an error. Paying out to
  an address stays one tap away.
- Create: "Pay from your balance" with an optional first buy, live in one
  step; the address below stays the other way to pay.
- Protections on in the browser: the balance key is linked to the account on
  first use (and by `turnOnLinking`, which now includes it), and each new
  note key is linked from birth.

## 3. Balances are liabilities

- `book.liabilitiesAtomic()` adds balances + refund residue + undelivered
  `balance`/`balance-refund` payouts. Live solvency, the liabilities cap and
  custody sizing all read it.
- **Liability root:** one leaf per non-zero balance, asset `xmr-balance`,
  rho `bal:<balancePk>`, units = atomic XMR (`server/receipts.js`). A holder
  proves their balance with `/api/liability-proof?owner=<balancePk>&rho=bal:<balancePk>`.
- **Recovery manifest:** a `balances` section, rule `balance-in-full-v1`:
  each balance is paid in full, on top of every market reserve, like creator,
  referral and character rows. Balances are XMR held 1:1, never exposed to a
  curve or pool, so they are not divided with note holders. If what guardians
  can spend is short of everything owed on top of the reserves,
  `balanceRecoveryShares({ rows, availableAtomic })` cuts every balance by
  the same fraction (pro-rata by amount owed, integer remainder listed, never
  invented). Each row is in the signed bytes, its leaf is recomputed and its
  proof checked by `verifyManifest`; its payout address is the account's
  **default payout wallet** (section 7), else the last paid withdrawal
  address, else the newest deposit's refund address; the public copy hashes
  it like every other row (V-BAL17).
- Notes, positions and characters that arrived by transfer are paid at a
  recovery to the transfer's `recoveryTo` address when one was given.
- `audit/invariants.mjs` I5 counts balance buys as money in and balance sells
  as money out per market; I16 accounts for transfer royalties; I17 checks the
  ledger, every credit, buy, sell, withdrawal and transfer, and that the
  liability the book reports equals the balances held. The property test runs
  them after every step with live solvency (V-BAL16).

## 4. Transfers (TRANSFER, 29)

One op for four kinds: `1` XMR between balances, `2` a whole note, `3` pool
shares (partial allowed), `4` a character. Fields (big-endian):

```
kind(1) flags(1: bit0 = to another user) fromPk(32) toPk(32) subject(32) ref(32) newRef(32)
amount(u64) nonce(32) notAfterHeight(u64) payerPk(32) recoveryTo(len+bytes) toSig(64) payerSig(64)
+ the outer signature by fromPk, as every op
```

| kind | fromPk / toPk | subject | ref -> newRef | amount |
|---|---|---|---|---|
| XMR | balance keys | zeros | zeros | atomic |
| note | note keys | assetId | rho -> fresh rho | the note's units (whole) |
| pool position | position keys | assetId | lpRho -> fresh lpRho | shares |
| character | NFT keys | characterId | zeros | 0 |

**Proof that both wallets agree.** `toPk` cosigns
`sha256("XPAD-COSIGN-V1" || 0x01 || header || body up to the cosignatures)`;
a royalty payer cosigns the same with role `0x02`; the outer signature by
`fromPk` covers the cosignatures. A transfer is single-use (nonce per sender
and the op digest), carries a mandatory expiry (at most 720 blocks ahead) and
the network byte. For notes and positions the old identifier is spent (the
note's derived spend marker is published as for an exit) and the funding
reference moves with the units, so finality follows them.

**What the server learns.** That `fromPk` and `toPk` each signed this exact
op, and nothing about a master: the op carries no wallet index, no account key
and no proof of a shared seed. The book stores the op, so whoever reads the
book database (operator, backups, ops log) can link the two keys; that is the
same exposure as any op that names two keys. Public reads never name the
counterpart: `GET /api/balance` history shows only the transfer id, and
transfer receipts carry no counterpart key (V-BAL2). **Residual:** the public
recovery manifest lists every leaf with its owner key and amount, so someone
diffing two manifests can see a balance shrink and another grow by the same
amount at the same time, or a note of N units vanish and reappear under a new
key. Exits and buys already leak timing the same way; hiding it would need
blinded leaves (open question).

**Why "own wallets" cannot be proven to the server.** Proving two keys come
from one seed without revealing the seed needs a zero-knowledge proof; the
derivation is plain SHA-256. So "own" is a claim, except in one case the book
can check: **both keys under the same protected account** (each linked with a
statement both it and the account key signed). The rules:

- **Without protections on the sender:** a transfer needs only the two
  signatures. `XMRPAD_TRANSFERS_TO_OTHERS=off` cannot stop someone who holds
  both keys from handing one to another person; it is a product gate, not a
  security boundary. The security boundary is the sender's own signature.
- **With protections on the sender's account:** the receiving key (and a
  royalty payer) must resolve to the **same account**, or the transfer is
  refused (link the destination first, `POST /api/security/link`, instant).
  The same perimeter applies to a sell into a balance and to the note key a
  balance buy mints (the buy request may carry the `x-xmrpad-account-link`
  birth link for the new note key). Value that a protected key holds can
  therefore only leave the account through a payout op, which the allowlist,
  limit and second factor gate. Spend class: freeze refuses, the second
  factor is required when on.
- **To another user** (flag bit 0): refused unless `XMRPAD_TRANSFERS_TO_OTHERS=on`
  **and** the sender's account has a second factor and this op carries a proof
  bound to its digest. An account without a second factor cannot send to
  another user at all. The UI must show the anti-scam warning first.

## 5. Characters: a transfer is not a sale

A transfer settles the sender's accrued collector rewards, moves the
character with its locked backing (the only way backing ever moves), and
pays no platform or collector share. The abuse to prevent: sell a character
off-platform and "transfer between own wallets" to skip the royalty.

- **Royalty:** `royaltyBps` of the character's **last sale price** (the mint
  price if it never sold), paid by a balance that cosigns the op (`payerPk`),
  from its final money. Quote: `GET /api/balance/transfer/quote?character=`.
- **Waived only when both NFT keys are under the same protected account.**
  A buyer would have to put their key under the seller's account, which hands
  the seller control of it; there is no gain in faking it.
- **Rate limit:** a character moves at most once per 720 blocks (~1 day), and
  one key moves at most 5 characters per 720 blocks.
- A listed character must be delisted first; a frozen collection refuses.

Trade-off: an honest user without protections pays a small royalty to move a
character between their own wallets. That is deliberate: without a check the
book can make, "own wallet" would be a free royalty bypass. The off-platform
price can still be higher than the last price; the royalty is a floor, not a
match.

## 6. Account protections on the new ops

| opcode | class | gates |
|---|---|---|
| BALANCE_DEPOSIT 25 | inflow | refund address vetted; new-money rails |
| BALANCE_BUY 26 | spend | freeze, second factor, own-account perimeter for the note key |
| BALANCE_SELL 27 | spend | freeze, second factor, perimeter for the balance |
| BALANCE_WITHDRAW 28 | **payout** | freeze, second factor (proof bound to the op digest, header `x-xmrpad-second-factor`), 48 h allowlist on `payoutTo`, daily limit (checked and recorded in the commit transaction), held payouts while frozen, alerts |
| TRANSFER 29 | spend | freeze, second factor, perimeter; to another user also the flag and a verified second factor |

Order inside every handler: decode + signature (+ cosignatures), team
allowlist, then the protection guard, then the money; `commitPayout` /
`assertSpend` re-check inside the commit transaction (V-BAL13). `OP_CLASS`
and `test/protections-bypass.test.mjs` `MONEY_ROUTES` include all of them.
**Link every wallet's keys** to the account (balance key included) when
protections are turned on; `web/js/account-link.js` `turnOnLinking` currently
links wallet 0's keys only (UI work, see open questions).

## 7. Linked payout wallets (labels and a default)

On top of the protections allowlist, two security requests
(docs/account-protections.md section 2):

| action | params | factor | effect |
|---|---|---|---|
| `address-label` | `id`, `label` (1-40 printable ASCII, spaces inside allowed) | if on | names a listed address ("Cake phone") |
| `address-default` | `id` | if on | makes one listed, **active** (48 h over) address the default; clears the old default |

Adding an address never removes another; the 48 h rule is unchanged and a
pending address cannot be the default. `POST /api/security/state` returns
each entry with `label` and `isDefault` (addresses still shortened). The
default is where a recovery pays the account's balances; withdrawals still
name their address in the signed op (the UI preselects the default).

## 8. API (for the UI)

All amounts are decimal strings of atomic units in JSON. Ops are POSTed as a
hex string body (`content-type: text/plain`), like every other op. Errors are
`{ success: false, error }` with the HTTP status; protection refusals are 403
with the same texts as exits (the second-factor retry in `core.js` `req`
matches them).

### `GET /api/balance/policy`

```json
{ "enabled": true, "transfersToOthers": false,
  "confirmations": { "credit": 10, "withdraw": 15 },
  "minBuyAtomic": "1000000000", "maxOrderAtomic": null, "exitFeeAtomic": "<live network fee>",
  "maxOpBlocks": 720, "nftTransferLimits": { "windowBlocks": 720, "perKey": 5 },
  "opcodes": { "deposit": 25, "buy": 26, "sell": 27, "withdraw": 28, "transfer": 29 },
  "networkByte": 2 }
```

### `GET /api/balance?pk=<balancePk>`

Public to whoever holds the public key, like `/api/notes?owner=`. Reads
finality live first.

```json
{ "balancePk": "…", "balanceAtomic": "…", "withdrawableAtomic": "…",
  "awaitingFinalityAtomic": "…", "underReview": false,
  "confirmations": { "credit": 10, "withdraw": 15 },
  "deposits": [ { "depositId": "…", "payTo": "8…", "createdAt": 0,
                  "credits": [ { "txid": "…", "amountAtomic": "…", "creditedAtomic": "…",
                                 "refundedAtomic": "0", "residueAtomic": "0",
                                 "final": true, "voided": false, "at": 0 } ] } ],
  "withdrawals": [ { "withdrawalId": "…", "amountAtomic": "…", "exitFeeAtomic": "…",
                     "payoutAtomic": "…", "status": "paid|pending|payout_failed|payout_uncertain",
                     "reason": "", "txid": "…", "at": 0 } ],
  "history": [ { "kind": "deposit|buy|sell|withdraw|transfer-in|transfer-out|royalty",
                 "deltaAtomic": "-500000000000", "ref": "<own id>", "at": 0 } ] }
```

### `GET /api/balance/receipts?pk=<pk>`

Signed receipts (`XPAD-BALANCE-RECEIPT-V1`, canonical JSON, operator key):
`balance-deposit`, `balance-sell`, `transfer-in`, `transfer-out`. Buy
receipts are the ordinary note receipts (`/api/receipt`).

### `POST /api/balance/deposit` — BALANCE_DEPOSIT

`balancePk(32) nonce(32) notAfterHeight(u64) refundTo(len+bytes, required)`.
Answer: `{ depositId, balancePk, payTo, creditedAfterConfirmations,
withdrawableAfterConfirmations, maxCreditAtomic, note }`. 503 when new money
is refused; 400 bad refund address.

### `POST /api/balance/buy` — BALANCE_BUY

`balancePk(32) assetId(32) notePk(32) rho(32) spendAtomic(u64)
maxPricePerUnit(u64 > 0) nonce(32) notAfterHeight(u64)`. Optional header
`x-xmrpad-account-link` (a link statement for `notePk`). Answer: `{ buyId,
assetId, ownerPk, rho, unitsOut, spentAtomic, pricePerUnitAtomic, venue,
balanceAtomic, sellableNow, receipt }`. 409 price above limit / not enough /
sealed or escrow market / note key outside a protected account; 403
protections.

### `POST /api/balance/sell` — BALANCE_SELL

`ownerPk(32) assetId(32) rho(32) value(u64) minProceeds(u64 > 0)
spendMarker(32) balancePk(32) notAfterHeight(u64)`. Answer: `{ sellId, units,
grossAtomic, creditedAtomic, venue, balanceAtomic, receipt }`. 409 not final
yet (the note message), spent, below floor.

### `POST /api/balance/withdraw` — BALANCE_WITHDRAW

`balancePk(32) nonce(32) amountAtomic(u64) minPayout(u64)
notAfterHeight(u64) payoutTo(len+bytes)`. Header `x-xmrpad-second-factor`
when the account has one. Answer: `{ withdrawalId, status, reason,
amountAtomic, exitFeeAtomic, payoutAtomic, payoutTo, txid, balanceAtomic }`.
409 more than can leave now (the text says how much is waiting for
finality), fee above amount, below floor; 403 protections.

### `POST /api/balance/transfer` — TRANSFER

Layout in section 4. Answer: `{ transferId, kind, …, receipts: { in, out } }`
(XMR: `amountAtomic, fromBalanceAtomic, toBalanceAtomic`; note: `assetId,
units, ownerPk, rho`; position: `assetId, shares, ownerPk, lpRho`;
character: `characterId, ownerPk, royaltyAtomic, royaltyWaived`). 403 missing
cosignature, transfers to others off, second factor; 409 not under the
account, not enough final money, royalty due without a payer, listed
character; 429 rate limit.

### `GET /api/balance/transfer/quote?character=<id>`

`{ characterId, lastPriceAtomic, royaltyBps, royaltyAtomic, waivedWhen,
limits }` at the full rate; whether it is waived is decided at submit (a
quote by key pair would let anyone probe whether two keys share an account).

### Browser (`web/js/wallets.js`)

`walletRoot(seed, i)`, `roleKey(root, role, n)`, `walletPublicKeys(root)`,
`new Wallets({ store })` with `list/create/rename/recolour/hide/reorder/
setActive/active/importAccount/root/keys/restoreWallets`, and builders
`buildBalanceDeposit/Buy/Sell/Withdraw`, `buildTransfer` (cosigns locally
for own wallets; `toCosign` callback for another user's key). Set the network
byte first (`core.health()` does). Tested against the book in Node (V-BAL1d).

## 9. Threat model

Stops:

- A double spend between two quick buys, or a buy racing a withdrawal or a
  transfer (one synchronous transaction per debit, balance lock, V-BAL5,
  V-BAL13c).
- Withdrawing or moving out XMR credited from a deposit that a reorg could
  still remove, and selling units it bought (V-BAL6).
- Replay of any balance op (nonces, op digests, spend markers), a forged or
  missing cosignature, a cross-network op, an op valid for longer than 720
  blocks (V-BAL9).
- One wallet key spending another wallet's balance, notes or positions
  (V-BAL2).
- A stolen browser without the second factor, against a protected account:
  no withdrawal, buy, sell or transfer; nothing leaves the account's keys
  except by a payout op to an allowlisted address (V-BAL11, V-BAL13).
- Royalty bypass by "own wallet" character transfers between different
  owners (V-BAL12).

Does not stop:

- The operator (custodial: balances are database rows). Reserve proofs and
  the liability root make a shortfall visible, not impossible.
- Someone with both keys of an unprotected wallet: the keys are the authority.
- Linking by whoever reads the book database (transfers name both keys).
- Timing correlation by diffing public manifests (section 4).

## 10. Pass/fail (2026-10-18, sim book)

| vector | result | test |
|---|---|---|
| V-BAL1 derivation, wallet 0 compatibility, restore from one seed, browser builders vs book | **pass** | balances-derivation |
| V-BAL2 cross-wallet isolation, no counterpart in public views | **pass** | balances-transfer |
| V-BAL3 deposit credit depth, cap refund, liability, halt | **pass** | balances-money |
| V-BAL4 instant buy, price limit, replay, sealed market refused | **pass** (the escrow refusal is asserted only when the harness opens an active escrow launch) | balances-money |
| V-BAL5 concurrent buys (Promise.all, one and two markets, 12-way) | **pass** | balances-money |
| V-BAL6 finality of deposits and of units bought with them, across a move | **pass** | balances-money |
| V-BAL7 sell into a balance | **pass** | balances-money |
| V-BAL8 withdrawal, refusal retried | **pass** | balances-money |
| V-BAL9 transfer replay, forgery, cross-network, expiry | **pass** | balances-transfer |
| V-BAL10 note and position moves | **pass** (position row inserted directly; the add/remove flows are the LP suites') | balances-transfer |
| V-BAL11 own-account perimeter, transfers to others | **pass** | balances-transfer |
| V-BAL12 character royalty, waiver, rate limit, listing | **pass** | balances-transfer |
| V-BAL13 OP_CLASS, HTTP second factor / other proof / frozen on 4 routes, allowlist, limit, concurrent limit, held payout | **pass** | balances-protections |
| V-BAL14 payout wallet labels and default | **pass** | balances-protections |
| V-BAL15 flag off and mainnet gate | **pass** | balances-solvency |
| V-BAL16 property run, 3 seeds x 40 steps, invariants + live solvency every step | **pass** | balances-solvency |
| V-BAL17 liability leaf, manifest section, tampering, shortfall pro-rata | **pass** | balances-solvency |
| V-BAL18..V-BAL22b launch from a balance: fee + first buy, insufficient, launch racing buys, waived owner fee, refusals, HTTP | **pass** | balances-launch |
| V-BAL23 live deposit progress in the view | **pass** | balances-launch |
| V-BAL24 per-balance and total deposit caps | **pass** | balances-launch |
| stagenet run (deposit, instant trades, finality, races, transfers, protections, launch, sealed, liabilities / proofs / manifest) | **pass, 47/47** (`docs/stagenet-run.md`) | `tools/balances-rehearsal.mjs` |
| browser UI | **built** (section 2c), screenshots on a sim book | — |
