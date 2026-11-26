# Liquid NFTs (backed characters)

A **Liquid NFT** is an NFT with locked liquidity backing. In the code and the
API paths these are "characters" (`server/characters.js`, `/api/character/*`);
what users read says "NFT" and "Liquid NFT", and every collection and NFT view
carries `product: { name: 'Liquid NFT' }`.

NFTs are collectibles. A creator opens a **collection** with fixed terms;
anyone can **mint** a character from it at the mint price; holders can
**list** a character and anyone can **buy** it. Every resale pays the platform,
the creator (**creator royalties**) and the other holders of the collection
(**collector rewards**, a share of trading fees). Part of every mint price is
**backing**: a fixed amount of XMR locked to that character for ever.

Spec: `tasks/backed-characters.md`. Code: `server/characters.js`. Tests:
`test/attack/characters-*.test.mjs` (vectors V-CHR1..V-CHR28 in
`audit/vectors.md`). This is phase 1: no pool.

## Web pages

| page | what |
|---|---|
| `/nfts.html` | every collection: art, mint price, minted / supply, backing per NFT, royalty and collector rewards, state |
| `/collection.html?id=` | locked terms and terms hash, the mint split and the resale fee against the collection's locked ceiling (5%; 6% for collections opened before 2026-10-29), the mint flow, listings with the buy flow, every NFT |
| `/nft.html?id=` | art, holder, backing with the backing statement and the value warning in full, listing state; for its holder: list, delist, collector rewards claim |
| `/nft-create.html` | create a collection (shared Moneritar art from `/characters/parts/moneritar.json`, or an upload that waits for approval), live fee math within the bounds in force, the create fee; the key's creator balances and claims |
| `/wallet.html` | "Your NFTs", shown only when the book has Liquid NFTs |

The browser signs every op with one NFT key per recovery seed (domain
`XPAD-NFT-V1`, `web/js/core.js`), so the recovery key restores the NFTs and
the collections it created. A book without the feature answers 404 and the
pages say "Liquid NFTs are not open on this book"; the nav link appears only
when the public `/api/health` reports `liquidNfts.enabled` (the same fact the
signed rules already publish as `characters.mode`). Orders a browser placed
are kept in its storage so a reload never loses a payment address.

Wording, everywhere public (owner update, 17 Oct): "NFT", "Liquid NFT",
"collectibles", "creator royalties", "collector rewards (a share of trading
fees)", "backing". Never "dividends", "yield", "returns", "raise" or "invest";
"profit" stays banned too as the stricter default. A test greps the source and
every response for them (V-CHR27).

## Switching it on

| setting | meaning |
|---|---|
| `XMRPAD_BACKED_CHARACTERS=on` | turns characters on. Default `off`: no character table is created, every character route answers 404, the signed rules are byte-for-byte what they were, liabilities and the liability root are unchanged. |
| `XMRPAD_BACKED_CHARACTERS_MAINNET=i-understand` | required as well on mainnet, or the process refuses to start (same gate as coin-coin pools). |
| `XMRPAD_TEST_CHAR_MIN_PRICE_ATOMIC` | lowers the price floor off mainnet (refused on mainnet like every `XMRPAD_TEST_*`). |
| `XMRPAD_ALLOWLIST_FILE` | the team-only allowlist applies exactly as for markets and orders (below). |

With the flag on, the signed rules gain a `characters` section:

```
characters.mode            on
characters.platformBps     100
characters.maxTotalBps     500      platform + royalty + collector rewards, every resale
                                    (600 until 2026-10-29; a collection keeps the one it locked)
characters.maxRoyaltyBps   500
characters.maxCollectorBps 500
characters.maxBackingBps   9000     of the mint price
characters.maxSupply       10000
characters.minPriceAtomic  1000000000   (0.001 XMR, mint and listing floor)
characters.backingKind     xmr-locked
characters.transfers       none
```

On a fresh book they are in force at once. On a running book adding the
section is a change like any other risky change: it is published as pending
and every character route says when it takes effect (test V-CHR7b). Raising
any bound later also waits out the notice. A collection already open keeps
the terms it locked.

Switching the flag **off** on a book that has characters: nothing new can be
created, minted, listed or bought (a deposit that arrives is refunded), but
reads, delists and claims keep working, and the backing stays a liability.

## Terms, locked at creation

A creator key signs a `CHAR_COLLECTION` op (opcode 17) naming: mint price,
supply, royalty bps, collector-rewards bps, backing bps, a name, the art hash
and a refund address. The book stores the terms as `terms_json` with
`terms_hash`, and names the hash in every receipt. They never change.

The collection id is the op's signed digest, so the same op cannot open two
collections. The create fee is a market's: the active rules' create fee, paid
to a subaddress; waived for owner keys (`XMRPAD_OWNER_KEYS`) and the signed
waiver list. The op's signature is the proof of holding the key. No referral
share is paid from it. Overpayment and late money to the fee address are
returned less the network fee.

## Fee math

All amounts in atomic XMR, all divisions floored. Rounding always goes to the
platform, so every split is exact (test V-CHR5, 20,000 random draws).

**Mint** at price P (`CHAR_MINT`, opcode 18), backing b bps:

```
backing  = floor(P * b / 10000)                   locked to the new character
creator  = floor(P * (10000 - 100 - b) / 10000)   creator's balance
platform = P - backing - creator                  >= 1% of P
```

Example: P = 0.0015 XMR, b = 50%: backing 0.00075, creator 0.000735,
platform 0.000015.

**Resale** at listed price S (`CHAR_LIST` then `CHAR_BUY`), royalty r,
collector c, T = 100 + r + c <= the locked ceiling (500 for a collection
opened now, 600 for one opened before 2026-10-29):

```
royalty   = floor(S * r / 10000)          creator's balance
collector = floor(S * c / 10000)          collector rewards pool for this sale
fee       = floor(S * T / 10000)
platform  = fee - royalty - collector     >= 1% of S
seller    = S - fee                       paid to the listing's payout address,
                                          less the live network fee
```

The fee is never above T bps of the price, and T is never above the
collection's locked ceiling (5%, or 6% for a collection opened before
2026-10-29). `maxRoyaltyBps` and `maxCollectorBps` stay 500, so under the 5%
ceiling the total, not those two, is what binds: royalty + collector rewards
together at most 4%.

**Collector rewards.** The collector part of a sale is split equally over every
character in the collection except the one being sold:
`per = floor(collector / (minted - 1))`. The remainder, and the whole part when
the collection has only one character, goes to the platform (`dust_atomic`).
Each part accrues to whoever holds that character at the time, through an
accumulator (`acc_atomic`, and a `reward_debt` per character): on a sale the
sold character's accrual is first settled to its seller, then its debt is
set to the new accumulator, so neither the seller nor the buyer earns anything
from that trade (test V-CHR15). A character minted later earns nothing from
sales before it existed.

Every resale pays: platform 1% + creator royalty + collector rewards, at most
5% in total (6% for a collection opened before 2026-10-29). There is no other way for a character to change hands, so the
royalty is enforced by the book.

## No transfers in v1

There is no transfer, gift or send op. A character changes owner only through
a sale (`#applySale`), which computes the locked split before it moves the
character (static test V-CHR1). A gift that pays royalty on a declared price
is possible later; it is not built.

What the book cannot see: a seller and buyer who agree a price above the
listing and settle the difference outside the book. Mitigations: a price floor
(0.001 XMR), and listings that are public and first-paid: anyone can buy a
floor-priced "friend" listing first (V-CHR4). Recorded as residual R-CHR1.

## Self-trade and wash trading

A key cannot buy its own listing (refused at submission and again at
settlement, V-CHR8). Character mints and trades award **no points (XP)** and
**no referral share** (V-CHR9), and nothing ranks collections by volume, so
fake volume earns nothing. Trading between two keys one person holds still
pays the platform 1% plus the collector share to the other holders; a creator
washing its own collection gets its royalty back but still pays the rest
(residual R-CHR3).

## Orders, refunds and finality

Mint and buy are deposit-funded orders like a token ORDER: a subaddress each,
the book's confirmation depth, a mandatory refund address and a price limit
(`maxPrice`). When the payment confirms:

| case | result |
|---|---|
| paid >= price, everything still open | fills; anything above the price comes back as change, in full (listed as owed if under the network fee) |
| sold out, collection frozen by the operator, art not approved, flag switched off, over the per-order cap | **refunded in full**, less only the network fee |
| listing delisted, sold, lapsed, re-priced (a new price is a new listing), seller no longer holds it | refunded in full, less only the network fee |
| paid less than the price, or price above the order's limit | refunded in full, less only the network fee |
| collection frozen by a chain reorganisation | the deposit waits, unfilled and unrefunded, for a human |
| money too small to send back | listed as owed (`residue`), never kept |
| money arriving after the order closed or expired | refunded, never fills a second time |

Two payments racing for the last character, or for one listing: the first to
settle under the collection lock wins, the other is refunded (V-CHR23, V-CHR4).

A character bought with a deposit that is not yet past exit finality cannot
be listed. A seller's proceeds are held until the buyer's deposit is final,
then paid. Claims in a collection wait until its latest mint or sale is final
(R-CHR2: a very busy collection delays claims until it pauses). A reorg cannot
turn a voided deposit into paid-out money.

## Claims

`CHAR_REWARD_CLAIM` (opcode 22) takes a key's collector rewards in one
collection: its settled balance plus what its characters accrued.
`CHAR_CREATOR_CLAIM` (opcode 23) takes the creator balance (mint shares plus
royalties); only the creator key may. Both have CLAIM's rules: a single-use
nonce, a mandatory expiry (at most 720 blocks), a payout address, and a floor
of the **live exit fee**; `minProceeds` can only raise it. A refused claim
burns no nonce and debits nothing. The claim, its debit and its queued payout
commit together; payouts go through the outbox (kind `character`) and are
retried until sent.

## Backing

Backing is held as **XMR in the book** (`backing.kind = 'xmr-locked'`):

- locked for ever: there is no op, route or code path that lowers or deletes
  a character's `backing_atomic` (static and runtime tests V-CHR10);
- it moves with the character: the new holder holds the character including
  its backing; the sale price is separate (V-CHR11);
- it is a liability: counted in `liabilitiesAtomic`, so in solvency, the
  reserve proof (which also shows `characterLiabilities`) and the liability
  root, where each character is a leaf (`assetId` = collection id,
  `rho` = `char:<characterId>`, amount = its backing);
- it is never paid out while the book runs.

Every character view says so in plain words: the backing is a fixed XMR
amount locked to the character, nobody can withdraw it, and the resale price
is set by buyers and can be more or less than the backing.

### Open owner question: pairing backing in a pool

The spec's "backing goes into a pool for the collection, paired with XMR, and
earns its own fee share" is **not built**. The interface is reserved:
`BACKING_KINDS` names `pool-lp` as not available, the terms carry
`backingKind`, and the rules carry `characters.backingKind`. Options for the
owner:

1. **Keep xmr-locked** (phase 1 as built). Simple, exact, fully covered by the
   reserve; no fee share for holders beyond collector rewards.
2. **A per-collection XMR / collection-token pool.** Needs a collection token
   (a book asset) for the other side; backing becomes LP shares assigned to
   the character. Holders take impermanent loss; the recovery manifest must
   value shares at units, never at a pool price (the pairs rule).
3. **Backing as LP in the main token's XMR pool** (Monero World characters
   "pair to XMR and the main token"). The pool's fee share would need an LP
   cut, which the owner removed on 2026-10-16; it would have to come back for
   backing positions only.
4. **Backing paired on the Solana side** with the main token: a cross-chain
   design, out of scope for v1 (no bridging of value).

Any pool option changes the wording ("the backing value can go down": a draft
impermanent-loss warning is prepared as `POOL_BACKING_WARNING_DRAFT`), the
recovery rule, and the liabilities, and is a new money path needing its own
attack suite and stagenet run.

## Freezes and recovery

| | operator freeze (`freeze` ops action on a collection id) | reorg freeze |
|---|---|---|
| mint, list, buy | refused | refused |
| deposit that arrives | refunded in full less network fee | waits for a human |
| delist | allowed | allowed |
| collector and creator claims | allowed | wait |
| held seller proceeds | paid when final | wait |
| backing | locked, unchanged | locked, unchanged |

`unfreeze` reopens. A reorg that voided nothing thaws by itself (V-CHR18b).

**Recovery manifest** (`/api/recovery-manifest`, `server/guardians.js`): a
`characters` section, present only when there are characters, so older
manifests keep their bytes and signatures:

- one holder row per character: its current holder, its leaf and Merkle
  proof, and `shareAtomic` = its backing. The collection's backing is divided
  pro-rata by each character's own backing, which pays each holder exactly
  its character's backing (rule `backing-to-holder-v1`). The payout address is
  the refund address of the order that delivered the character to its holder;
- balance rows on top: creator balances, collector rewards (settled plus
  accrued), seller proceeds still held, and residue owed to buyers.

The section is signed, hashed in the public copy like every row, and checked by
`verifyManifest` (every holder paid exactly its backing, every proof in the
root, balance rows positive and keyed). Its total equals the character part of
`liabilitiesAtomic` (V-CHR19).

## Moderation (uploaded art)

There was no moderation queue in the book, so phase 1 adds the smallest safe
one. Shared Moneritar art (body + part ids + manifest version, validated
read-only against `web/characters/moneritar/manifest.json`) is curated and
approved at once. Uploaded art (PNG, JPEG, WebP or GIF by magic bytes, at most
200 KB, stored in the book, never hotlinked) is **pending**: it is not served
and nothing can be minted until an operator signs `char-art-approve` for the
collection (`char-art-reject` with a reason closes it). Art cannot be
re-moderated after the first mint.

## Allowlist (team-only books)

| op | rule |
|---|---|
| `CHAR_COLLECTION` | creator key listed, refund address listed |
| `CHAR_MINT`, `CHAR_BUY` | key listed, refund address listed |
| `CHAR_LIST` | key listed, payout address listed |
| `CHAR_REWARD_CLAIM`, `CHAR_CREATOR_CLAIM` | key listed, payout address listed |
| `CHAR_DELIST` | never refused (moves no money) |

## Receipts

Signed by the operator key under `XPAD-CHAR-RECEIPT-V1`: every field except
`signature` and `operatorPk`, sorted by name, each name and value
length-prefixed. Kinds: `character-mint` (the full mint split and backing),
`character-list`, `character-delist`, `character-sale` (one for the buyer, one
for the seller: price, platform, royalty, collector, distributed, dust,
seller, network fee, payout, backing that moved), `character-collector-claim`,
`character-creator-claim`. Each names the rules version and terms hash.
`node tools/verify-receipt.mjs receipt.json [--against <book>]` and
`node verify.mjs receipt receipt.json` check them with their own copy of the
encoding.

## API

| route | what |
|---|---|
| `GET /api/collections` | every collection, the bounds in force |
| `GET /api/collection/<id>` | terms, fee math, backing, art, characters, live listings |
| `GET /api/collection/<id>/art` | uploaded art, only once approved |
| `POST /api/collection/create` | `{ op: hex, art, imageBase64? }` |
| `POST /api/character/mint`, `/buy` | order op (hex), answers a subaddress |
| `GET /api/character/order/<id>` | order status (no refund address) |
| `POST /api/character/list`, `/delist` | listing ops (hex) |
| `GET /api/character/listing/<id>` | one listing |
| `POST /api/character/claim`, `/creator-claim` | claim ops (hex) |
| `GET /api/character/<id>` | one character: holder, backing ("locked forever"), warnings, listing |
| `GET /api/character/<id>/proof` | its liability leaf and Merkle proof |
| `GET /api/characters?owner=` | a key's characters, claimable collector rewards, creator balances |
| `GET /api/character/receipts?owner=` | a key's character receipts |

## Rehearsal

`tools/characters-rehearsal.mjs` runs the funded stagenet flow (create, mint
10, resell 5, claims, reserve proof covering characters) with a pass/fail
table. Resumable; see its header.

## Launch gate (from the spec)

Team-only on the mainnet PoC first. Public only after: all tests green, the
funded stagenet run green, and **the owner's legal opinion covers this
feature** (it is the closest thing to an investment contract in the whole
product). Nothing in phase 1 changes that gate.
