# Auto-compound

Team decision, 19 Oct 2026, from the owner's MVP item
(`tasks/lp-ui-autocompound-wallets.md` section 2). Code: `server/autocompound.js`
(the money logic), `shared/ops-codec.js` (`AUTOCOMPOUND_SET`), hooks in
`server/characters.js` (sale and transfer) and `server/book.js` (tick), the
read in `server/positions.js`, the slider in `web/js/positions.js`. Tests:
`test/autocompound-nft.test.mjs`, `test/autocompound-pair.test.mjs`,
`test/autocompound-api.test.mjs`, `test/attack/autocompound.test.mjs`
(V-AC1..V-AC9), `test/autocompound-check-dryrun.test.mjs`. Stagenet check:
`tools/autocompound-check.mjs`.

## In plain words

Each position gets a slider: **"X% of what this earns is added back to it
automatically."** The rest stays yours to claim. Never a rate, never a
forecast: the page shows the setting and what was added back so far.

| position | what it earns | X% added back means | the rest | default |
|---|---|---|---|---|
| Liquid NFT | collector rewards (a share of every resale of the other NFTs) | added to **that NFT's backing**, which is **locked forever** and moves with the NFT when it is sold | claimable, as before (Claim all) | **0%** |
| Liquidity (pair) pool position | the pool's LP fee, in units of both coins | stays in the pool as part of the position | taken out of the position each block, at the pool's ratio, as notes of both coins in your wallet | **100%** |
| Launchpad pool (coin vs XMR), market created with the LP fee (owner decision 20 Oct) | the pool's LP fee, in XMR | stays in the pool as part of the position | taken out of the position each block, at the pool's ratio: the XMR part to the key's in-app balance, the coin part as a note in the wallet | **100%** |
| Launchpad pool (coin vs XMR), market created before | nothing: no LP fee | no slider | | |

Before a Liquid NFT slider goes up, the page says, and asks the holder to
tick: *what is added becomes backing and is locked to this NFT forever.*
Turning a slider down later never unlocks what was already added.

## The default, and why

The owner spec says default 0. Today a Liquid NFT's rewards are all
claimable (0% compounded) and a pair position's LP fee is all kept in the
pool (100% compounded, by construction: the fee stays in the reserve and
every share redeems for more). The rule the team set is that nobody's
position may change without their action. So:

- **Liquid NFTs: 0%**, the spec's default, which is exactly today's
  behaviour. It is also the only safe default, because compounding there
  locks value forever.
- **Pair positions: 100%, existing and new.** 0% would silently start
  withdrawing every existing position's fees each block, which is the
  change the rule forbids; and for new positions 100% is how every AMM pool
  works and what the add-liquidity warning already says ("every swap leaves
  an LP fee in this pool, which adds to what every share redeems for"). A
  position with no setting writes nothing and moves nothing: its rows are
  byte-for-byte what they were (test: "existing positions are unchanged byte
  for byte across the upgrade and any number of cycles").

If the owner wants new pair positions to start at 0%, it is one constant
(`AC_DEFAULT_PCT.pair`) for positions made after the change, plus the UI
text; existing ones would keep 100% unless their owner moves the slider.
Open question 1.

## The accounting

### Liquid NFTs

Collector rewards already accrue per NFT through the collection's
accumulator (`acc_atomic - reward_debt`). Each cycle, for an NFT whose
holder set X > 0, with `d` its newly accrued rewards:

```
compounded = floor(d * X / 100)      -> char_characters.backing_atomic += compounded
claimable  = d - compounded          -> char_reward_balances.earned_atomic += claimable
reward_debt = acc_atomic             (the accrual is used up)
```

in one transaction, with a compare-and-set on the old `reward_debt`.
Rounding goes to the claimable side, never to the lock. The venue's total
liability does not move: collector rewards owed become backing owed, both
liabilities (test: "the compound itself moves nothing out of what the venue
owes, exactly"). Backing is never lowered by any path.

**Only from final sales.** Backing is locked forever, so rewards are only
compounded once the collection's latest mint or sale is past exit finality
(the same wait a claim has). Before that the cycle skips; a reorganisation
can never have rewards from a vanished deposit locked into backing (V-AC3).

**Sales and transfers.** A sale already settles the seller's accrued
rewards to the seller (unchanged). The seller's slider never binds the
buyer: a sale or transfer writes a reset row, so the buyer starts at 0% and
even a later buy-back does not revive the old setting. Compounded backing
moves with the NFT like all backing.

**Frozen or switched off.** A frozen collection, or a book with Liquid NFTs
switched off, never compounds: the accrual is settled claimable instead.

### Pair positions

A pair's LP fee is kept in its reserve and counted with a fee growth per
share per coin (`pair_fee_state.fee_growth_a/b`, 1e18 fixed point), the
accumulator the positions page already reads. A position set below 100%
gets a mark of its own (`ac_pair_marks`) at the growth when it was set.
Each cycle, with `s` the position's shares, `S` the pair's, `RA`/`RB` its
reserves:

```
eA = s * (growthA - markA) / 1e18           eB likewise     (earned since the mark)
cA = floor(eA * (100 - X) / 100)            cB likewise     (the part to take out)
burn = floor(S * (cA*RB + cB*RA) / (2*RA*RB))               (shares worth cA + cB at the pool's ratio)
```

and `burn` of the position's **own** shares are redeemed exactly like a
withdrawal (`pairRemove`, rounded down) into two notes of the owner's key,
at identifiers derived from the position and the mark
(`acNoteRho(lpRho, side, fromMark)`, so the browser can find them). The mark
moves to the current growth. X% stays in the pool, where it already was.

Why redeem shares and not take the fee units out of the reserve directly:
taking units out of the reserve without burning shares would lower every
other provider's share value, and burning shares while taking only one coin
would charge the claimer for the other. Redeeming the position's own shares
at the pool's own ratio moves nothing of anybody else's, at any price; every
floor rounds toward the pool (V-AC6, V-AC7: per-share reserves never go
down across a cycle). The claimable part therefore comes out in both coins
at the pool's ratio at that block, worth the fee earned (never more).

A frozen pair (operator freeze) or a closed coin takes out everything
earned instead of compounding (applied as 0%). A pair frozen by a
reorganisation waits, like a withdrawal. Coin-coin pools cannot swap while
frozen, so nothing new is earned then.

### Launchpad pool positions (kind 3, added 20 Oct 2026)

A launchpad market created with the dynamic LP fee
([liquidity-pool-fees.md](liquidity-pool-fees.md) "Launchpad pools") keeps
that fee, in XMR, in its pool reserve and counts it with a fee growth per
share (`market_lp_fee_state.fee_growth`, 1e18). It is the pair model on one
pool. A position set below 100% gets a mark (`ac_pool_marks`). Each cycle,
with `s` the position's shares, `S` the pool's, `R` its XMR reserve:

```
e    = s * (growth - mark) / 1e18          (XMR earned since the mark)
c    = floor(e * (100 - X) / 100)          (the part to take out)
burn = floor(S * c / (2 * R))              (shares worth c: a share is R/S XMR plus as much in units)
```

and `burn` of the position's **own** shares are redeemed exactly like a
withdrawal (`amm.js removeShares`, rounded down). The XMR part is credited to
the position key's **in-app balance** (`balances.js creditLpFees`, ledger
`lp-fees:<event>`; withdrawn with `BALANCE_WITHDRAW` like any balance), the
coin part becomes a note of that key at `acNoteRho(lpRho, 'u',
'<assetId>:<fromMark>')`. Nothing new is owed: the XMR left the market's
reserve and joined a balance in one transaction.

- **Default 100%**, existing and new: nothing is written, nothing moves.
- **Balances off**: a setting below 100% is refused (409); the XMR part
  would have nowhere to go. At 100% nothing needs it.
- **Frozen** by an operator, or a closed market: applied as 0% (everything
  earned is taken out, never compounded into it). **Frozen by a
  reorganisation**: the cycle waits, like a withdrawal.
- **A market without the LP fee**: refused (409, nothing to compound).
- Minimum: 0.000001 XMR of value taken out (`AC_MIN_POOL_ATOMIC`).
- Receipts: `pool-autocompound` and `pool-autocompound-setting`, flat and
  signed under the pair receipt format (`verifyPairReceipt` accepts both).

### Both

- **Minimum per compound** (dust does not churn): 0.000001 XMR for an NFT
  (`AC_MIN_NFT_ATOMIC`), 5 units of the pair's first coin for a pair
  (`AC_MIN_PAIR_UNITS`; a unit is about 0.0002 XMR at graduation). Below
  it nothing moves and the accrual keeps adding up.
- **One pass per block**: the book's tick runs `runCycle(height)` once per
  new height. Each target settles in its own transaction under its own lock.
- **Idempotent**: every event is UNIQUE on (target, the mark it started
  from), and each update is a compare-and-set against that mark. A replayed
  or interrupted pass is a no-op for what is done; a target refused this way
  is reported and never stops the tick (V-AC2).
- **Signed receipts**: `character-autocompound` (character receipt domain,
  also in `GET /api/character/receipts`) and `pair-autocompound` (pair
  receipt domain, `GET /api/pair/receipt?ref=ac:<id>`); each slider change
  gets a `*-autocompound-setting` receipt.
- **Liabilities, reserve proof, recovery**: no new liability kind.
  Compounded backing is backing: `liabilityParts().backingAtomic`, the
  liability root leaf `char:<characterId>`, the reserve proof, and the
  recovery manifest, which pays each holder its character's whole backing
  and pro-rata by backing if guardians hold less (V-AC8). Realised pair fees
  are ordinary notes.

## The op

`AUTOCOMPOUND_SET` (opcode 31), a fixed 106-byte body:

```
ownerPk(32) targetKind(1: 1 pair position, 2 Liquid NFT, 3 launchpad pool position)
target(32: lpRho or characterId) pct(1: 0..100) nonce(32) notAfterHeight(u64, required, at most 720 blocks ahead)
```

Backward compatible: a new opcode, no existing op's bytes or meaning
change; kind 3 (20 Oct) is a new value of the same byte, so a kind 1 or 2 op
encodes and decodes exactly as before. Refused: a replayed op (digest) or
nonce (409), expired (409), too long-lived (400), a target the signer does
not hold (403 NFT, 404 pair or pool position), a kind other than 1, 2 or 3
or a share above 100 (codec, 400).

**Account protections: `spend`.** It moves nothing out, but turning up a Liquid
NFT's slider locks that NFT's future rewards forever, and a pair slider
decides what is withdrawn into notes. A hijacked key could lock value the
owner never agreed to, so it is gated like a swap: refused while the
account is frozen, and the second factor when the account has one (V-AC5,
`test/protections-bypass.test.mjs`).

**When it applies.** A change is recorded at once and applies from the next
cycle. In the same transaction, what accrued since the last cycle is first
settled under the old share; for an NFT, anything left below the minimum is
made claimable, so rewards that accrued under 0% are never locked by turning
the slider up later. For a pair, a leftover below the minimum stays in the position
(nothing is lost: it is part of what the position redeems for).

## API

| route | what |
|---|---|
| `POST /api/autocompound/set` | the signed op (hex body); the second factor in `x-xmrpad-second-factor` when the account has one |
| `GET /api/autocompound?owner=` | a key's settings and every compound event, with receipts |
| `GET /api/positions` | per pair row and per Liquid NFT row: `autoCompound { pct, isDefault, compoundedAtomic (NFT) / takenOutA, takenOutB (pair), note }`; per launchpad row of a market with the LP fee: `feeShare 'lp-fee'`, `feesEarnedAtomic`, `lpFee` (now / most), and `each[]` per position with `feesEarnedAtomic` and `autoCompound { pct, isDefault, takenOutAtomic, takenOutUnits, needsBalances, note }` |

## Invariants

`audit/invariants.mjs`:

- **I16** (characters), updated: a character's backing is exactly its
  locked share of the mint price plus what it auto-compounded; collector
  rewards conserve as `accrual + settled + compounded = distributed`; and
  the collection's money conserves with compounded backing counted once.
- **I18** (new): settings are whole percents 0..100; an NFT event splits
  its accrual exactly and locks exactly `floor(accrued * pct / 100)` (0 when
  made claimable) with its mark moving forward; a pair event redeems no more
  shares than its earned fee was worth at the recorded reserves, pays
  exactly their pro-rata slice, made the notes it says, and the pair
  recorded the same flow (so I14's per-coin unit conservation covers it);
  no target has two events from one mark; no position's mark is behind an
  event it took. Launchpad pool events (`pool-claim`) likewise: no more
  shares than the earned XMR was worth at the recorded reserve, exactly the
  pro-rata slice, the balance credit and the note they say.
- **I20** (launchpad LP fee): see liquidity-pool-fees.md.

## Open questions

1. New pair positions at 0% (the spec's literal default) instead of 100%?
   Built: 100% for all pair positions (see above).
2. Should the pair claimable part be held as a claimable balance and paid on
   Claim all instead of becoming notes each block? Notes need no new
   liability kind and no new claim path; a balance would.
3. Minimums: 0.000001 XMR and 5 units are guesses; one constant each.
4. A funded stagenet run of pair positions needs two graduated coins; the
   stagenet tool covers Liquid NFTs only. Pairs are covered by the sim suite.
