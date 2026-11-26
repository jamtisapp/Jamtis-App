# Add funds with SOL: paying from the wallet people already have

The one-tap on-ramp. A person with SOL or USDC in Phantom, Solflare or Backpack
taps **Add funds with SOL**, picks an amount, approves once in their wallet, and
watches a status bar until the XMR is in their xmrpad balance. They never copy
an address, scan a QR or leave the page.

The swap itself is done by a third-party exchange, called by our server. The
browser only asks the book for a quote and a deposit, builds the one transfer,
and hands the bytes to the wallet.

## Files

| File | What it does |
|---|---|
| `web/js/addfunds.js` | The sheet: account step, wallet step, amount + quote, pay, status bar, toast, pill, cash-out placeholder |
| `web/js/addfunds-words.js` | Plain words: swap state → status bar, wallet errors → what to do. Pure, tested |
| `web/js/solana-wallet.js` | Wallet discovery and signing, no SDK |
| `web/js/solana-tx.js` | base58, compact-u16, amounts, instructions, ATA derivation, legacy message + transaction, decode + self-check. Pure, tested |
| `web/js/passkey-create.js` | Passkey creation, moved out of `account.js` so the sheet can make the account in place |
| `web/addfunds.css` | Styles, loaded by `addfunds.js` itself |
| `web/vendor/noble-ed25519-3.2.0.js` | The on-curve check (below) |

Entry points: the home page (`#addfunds`, under the hero), and every balance card
(`mountBalanceCard` in `balance.js`), which covers the Wallet page, the buy panel's
balance strip and the empty-balance state. A page opened with `?addfunds=sol` or
`?addfunds=usdc` opens the sheet by itself (that is how the phone deep link lands).

## Server contract (consumed, not implemented here)

```
POST /api/swap/quote  {from:'SOL'|'USDC-SOL', amount:"<decimal>", target:{kind:'balance',balancePk}|{kind:'order',orderId}, refundAddress}
  -> {quoteId, from, amountIn, expectedXmrAtomic, minXmrAtomic, etaMinutes, expiresAt, provider}
POST /api/swap/create {quoteId} -> {swapId, depositAddress, depositAmount, depositAmountBase, mint, memo, expiresAt}
GET  /api/swap/:swapId -> {swapId, state, etaMinutes, xmrAtomic?, providerStatus, supportUrl?}
GET  /api/solana/blockhash -> {blockhash, lastValidBlockHeight}
GET  /api/solana/token-account?owner=&mint= -> {exists}
```

Responses may be bare or wrapped in the book's usual `{success, data}`; both are
read. `refundAddress` is always the connected wallet's address. `target` is this
device's balance key (`balance.js` `balanceKey()`); `openAddFunds({ target })`
accepts an order target too, but no button passes one yet.

## Wallet detection

1. **Wallet Standard** (github.com/wallet-standard/wallet-standard). The page
   dispatches `wallet-standard:app-ready` with `{ register }` and listens for
   `wallet-standard:register-wallet`, whose `detail` is a callback to call with
   the same `{ register }`. Either side may go first. A wallet is used when it has
   a `solana:` chain, `standard:connect` and `solana:signAndSendTransaction`.
   Phantom, Solflare and Backpack all register this way.
2. **Legacy Phantom** (`window.phantom.solana`), only when no standard wallet
   showed up: `connect()`, then `request({ method: 'signAndSendTransaction',
   params: { message: base58(message) } })`. Solflare's and Backpack's legacy
   objects want an SDK `Transaction` object, so they are reached through the
   Wallet Standard only.
3. The last wallet used is remembered (`localStorage xmrpad.solwallet.last`) and
   reconnected silently (`connect({ silent: true })`) when it still trusts the site.

Signing: `signAndSendTransaction({ account, chain: 'solana:mainnet', transaction:
<Uint8Array wire bytes>, options: { preflightCommitment: 'confirmed' } })`. The
wallet simulates, signs and broadcasts; we get the signature back.

### Phones

A phone browser has no wallet extension. With no wallet on a phone, the sheet
shows **Open in Phantom** / **Open in Solflare**: universal links that reopen this
exact page inside the wallet's own browser, where the wallet injects itself:

```
https://phantom.app/ul/browse/<url-encoded page URL>?ref=<url-encoded origin>
https://solflare.com/ul/v1/browse/<url-encoded page URL>?ref=<url-encoded origin>
```

The page URL carries `?addfunds=sol`, so the sheet is already open when it lands.
On a desktop with no wallet, the sheet links to phantom.com/download.

### CSP

Nothing remote is loaded: the extension (or in-app browser) injects its own
code into the page, which no CSP blocks. Pages keep `script-src 'self'` and
`connect-src 'self'`. The links above are navigations, not fetches.

## The transaction

A legacy transaction, built byte by byte (`solana-tx.js`):

```
compact-u16 signature count, then 64 zero bytes per signature
message:
  header [numRequiredSignatures, numReadonlySigned, numReadonlyUnsigned]
  compact-u16 key count, 32-byte keys
  32-byte recent blockhash (from /api/solana/blockhash)
  compact-u16 instruction count, each:
    u8 program index, compact-u16 + u8 account indexes, compact-u16 + data
```

Account order is the reference SDK's: fee payer first, then writable signers,
read-only signers, writable others, read-only others, each in first-seen order
(a program id is seen before its accounts).

| Pay with | Instructions |
|---|---|
| SOL | System Program transfer: `u32 LE 2`, `u64 LE lamports`; keys from (signer, writable), to (writable) |
| USDC | `CreateIdempotent` (ATA program, data `[1]`) for the exchange's token account when `/api/solana/token-account` says it does not exist; then SPL Token `TransferChecked` (`[12]`, `u64 LE amount`, `u8 decimals = 6`) from the payer's USDC account to the exchange's |
| either, when `memo` is set | Memo program v2, data = memo bytes, no accounts |

Before any wallet sees the bytes, they are decoded again and refused unless they
pay exactly the deposit: one transfer, the amount in base units equal to
`depositAmountBase` *and* to `depositAmount` parsed as a decimal, to the deposit
address (or its USDC account), the memo exactly as given, only the payer signing,
no other program. A USDC mint other than `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`
is refused, and so is a deposit address that is not a wallet key (off the curve).

Amounts are never floats: `parseUnits("0.25", 9)` → `250000000n`.

### Token account addresses and the vendored curve check

An associated token account is `findProgramAddress([owner, TOKEN_PROGRAM, mint],
ATA_PROGRAM)`: SHA-256 (WebCrypto) of the seeds, a bump byte, the program id and
`"ProgramDerivedAddress"`, taking the first bump from 255 down whose hash is
**not** a point on ed25519. That last check is curve math and is not written here:

| | |
|---|---|
| File | `web/vendor/noble-ed25519-3.2.0.js` (39,841 bytes), served from `/vendor/` |
| Package | `@noble/ed25519` 3.2.0, `index.js` (zero imports) |
| Source | https://registry.npmjs.org/@noble/ed25519/-/ed25519-3.2.0.tgz |
| Tarball integrity | `sha512-criDgRlnUA09hchYrTy/JUWPIEap5rZxQe6wDWzRx51oWWpDRcUpuNzlgPxDJaOK6AsW9c0wKcj3rKRv6t+bPQ==` (equals the registry's `dist.integrity`, checked 19 Oct 2026) |
| File sha256 | `a4f631d1876b5d9e43a86cd71194ca27b5e1451edf4ba4db9a418f40a475569a`, byte-identical to the tarball's `package/index.js`; pinned in `test/solana-pay.test.js` |
| Licence | MIT, © 2019 Paul Miller, `web/vendor/noble-ed25519.LICENSE` (the package's LICENSE, unchanged) |
| Use | `Point.fromBytes(bytes)` in strict RFC 8032 mode, as `@solana/web3.js` does with `ed25519.ExtendedPoint.fromHex` |

**Audit status, stated plainly:** the noble README says v3 "has not been
independently audited"; it is a rewrite of v1, which Cure53 audited in Feb 2022,
and it is cross-tested against the audited `@noble/curves`. `@noble/curves`
itself ships as many files on npm, so it could not be vendored as one
registry-identical file. Our own check: every ATA and on-curve vector in
`test/fixtures/solana/ata.json` was produced by `@solana/web3.js` 1.99.0 (which
uses `@noble/curves`) and matches.

## Fixtures

`test/fixtures/solana/*.json` were generated once, at test-authoring time, by
`test/fixtures/solana/generate.mjs` with `@solana/web3.js` 1.99.0 and
`@solana/spl-token` 0.4.15 (from another local project's `node_modules`; neither
is a dependency here, nothing calls them at runtime). Keys come from fixed seeds.
Every fixture message and transaction is byte-identical to what `solana-tx.js` builds.

## The flow

1. **Account.** The balance belongs to this device's xmrpad key. If the person is
   not signed in and has not confirmed a backup here before, the sheet makes the
   account first: **Create account with passkey** when sign-in is on and the
   authenticator can unlock the key itself (WebAuthn PRF), otherwise the recovery
   key with "I wrote it down". A passkey that needs a PIN is sent to the recovery
   key path: the PIN's Argon2 runs only on the sign-in page (its CSP allows WASM;
   no other page does). The Solana wallet never signs anyone in.
2. **Wallet.** Connect (or silent reconnect).
3. **Amount.** SOL or USDC tab, presets, live quote ("You get ~X XMR in your
   balance, arriving in ~N min"). There is no USD toggle: the quote has no price.
4. **Pay.** An expired price is renewed without asking. One wallet approval.
5. **Status.** Polled every 5 s (15 s after 20 min, 30 s while held): Sending →
   Exchanging → Arriving in ~N min → Ready to trade. A toast when it lands, and the
   balance refreshes. A swap in flight survives a reload (`localStorage
   xmrpad.addfunds.v1.<wallet id>`) and shows as a pill on any page with a balance.

Errors in plain words: closed the wallet ("Nothing was sent"), not enough SOL for
the amount plus the network fee, price expired (re-quoted), exchange held the
swap (with the exchange's support link), refunded, failed, expired.

**Cash out to Phantom** opens a form with the connected address filled in; its
button is disabled and says so until the off-ramp routes exist.

## Checking it

- `npm test` runs `test/solana-pay.test.js`.
- `node tools/addfunds-shots.mjs [outDir] [playwright index.mjs]` runs the whole
  flow, phone and desktop, against a throwaway stub on port 5293 (an in-memory
  book behind it for everything but the swap routes) with a fake Wallet Standard
  wallet injected by `addInitScript`. It decodes the bytes the fake wallet
  received and checks them, and writes screenshots.
