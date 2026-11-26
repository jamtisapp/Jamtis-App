# On-ramp: getting XMR in without holding XMR

## Phase 1: the ChangeNOW widget (shipped 19 Oct 2026)

### What it is

A "Swap SOL on ChangeNOW" button on the home page and the wallet page. It opens a sheet with
ChangeNOW's own exchange widget in an iframe, preset to SOL → XMR, labelled
"Swap from SOL powered by ChangeNOW (third party)". This is the same thing mixrp.com does:
mixrp.com is a page with ChangeNOW's widget iframe
(`https://changenow.io/embeds/exchange-widget/v2/widget.html?...&from=sol&to=xrp&link_id=2bad1f2ee99626`)
plus ChangeNOW's `stepper-connector.js` (fetched from https://mixrp.com on 19 Oct 2026).

There is no backend. The money path is:

```
user's Phantom ──SOL──▶ ChangeNOW ──XMR──▶ the user's own xmrpad deposit address ──▶ balance (existing deposit code)
```

xmrpad never touches the SOL, holds no SOL, and carries no inventory. The XMR arrives like any
other deposit to that address, so the balance's normal progress bar and crediting apply.

Code: `web/js/changenow-widget.js` (URL builders, address check, the box),
`web/js/changenow-mount.js` (the button and sheet), `web/changenow.css`,
`test/changenow-widget.test.js`.

### Owner setup

1. Create a ChangeNOW affiliate account (https://changenow.io/affiliate) and copy the `link_id`.
2. Set `XMRPAD_CHANGENOW_LINK_ID=<link_id>` and restart. It is published read-only in
   `/api/health` as `swapWidget.linkId` (it is visible in the iframe's URL anyway).
   Unset, the widget still works and nobody earns the affiliate share. ChangeNOW's widget page
   advertises "Start from 0.4% or higher" (https://changenow.io/widget, 19 Oct 2026).

### What the widget accepts (checked in ChangeNOW's code, 19 Oct 2026)

Read from `stepper-connector.js`, `widget-bundle_130ee58df59892a63060.js` and
`stepper-bundle_53feedcfdf4b234049c5.js` under https://changenow.io/embeds/exchange-widget/v2/,
and from the builder snippet on https://changenow.io/widget. The documentation it links to is a
Notion page (https://cuddly-larch-5bc.notion.site/Widget-Documentation-3bb74cdb18308043bb97df9e5e8ca8a4)
that was not readable here, so the code is the source.

- Widget URL params: `from`, `to`, `amount`, `amountFiat`, `fromFiat`, `toFiat`, `isFiat`,
  `link_id`, `lang`, `locales`, `logo`, `FAQ`, `horizontal`, `darkMode`, `primaryColor`,
  `backgroundColor`, `toTheMoon`, `isLedger`, `amountTo`, `isReverse`, `address`, `userId`,
  `currencies_from`, `currencies_to`, `stepperDarkMode`, `stepperBackgroundColor`,
  `stepperFullScreen`, `closeButtonHidden`, and the top-up set `topUpMode`, `topUpCurrency`,
  `topUpNetwork`, `topUpAddress`, `topUpExtraId`.
- **Can the receiving address be prefilled? Yes, but not with `address`.** The bundles parse
  `address` into `recipientAddress`, but in Chromium the steps' "Recipient Wallet" field stayed
  empty with it. Top-up mode works: `topUpMode=true&topUpCurrency=xmr&topUpNetwork=xmr&topUpAddress=<addr>`.
  The steps then dispatch `ADD_RECIPIENT_ADDRESS` with `topUpAddress` and render the field
  `disabled: topUpMode`, so the address is filled in and locked, and the received coin is fixed
  to XMR. Verified in Chromium on 19 Oct 2026: with top-up mode on, the steps frame held our
  address and the user could not edit it. So the "paste this address" step is gone. The box still
  shows the address with a Copy button and asks the user to check the last 6 characters.
- **We do not load `stepper-connector.js`.** It is a remote script on our origin. All it does is
  listen for the widget's `postMessage({messageText: "Open modal", dataQuery}, "*")` and open
  `stepper.html` (the actual exchange steps) in a full-screen iframe. Our own code does the same
  job. It checks the message's origin (`https://changenow.io`) and source (our iframe), copies
  only a fixed list of keys with plain values, and always puts our own affiliate id and checked
  address into the URL. The sheet's CSP keeps `script-src 'self'`.
- **Sandbox.** `allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox`.
  `allow-scripts allow-same-origin` alone was enough to render the box and open the steps
  (measured). `allow-forms` is kept because the steps submit forms. The two popup flags are kept
  because ChangeNOW opens its terms, support and ID check in a new tab (`window.open(url, "_blank")`
  in the steps bundle). Top navigation, modals and downloads are not allowed.
  Both frames have `referrerpolicy="no-referrer"`. Side effect: ChangeNOW's notice reads
  "Funds will be sent to the address provided by [blank]", because it takes the site name from
  the referrer.
- **Blocked frame (privacy browsers).** The widget posts `WIDGET_INITIALIZED` to the parent when
  it boots. If that has not arrived 12 s after the box is on screen, the frame is hidden and a
  "Open ChangeNOW in a new tab" button appears. That link is always shown small under the box
  too (`stepper.html` with the same params, `target=_blank rel="noopener noreferrer"`). Verified
  with every changenow.io request blocked in Playwright, and the new-tab page on its own also
  holds the prefilled address.
- **Address gate.** An address goes into ChangeNOW's URL only on a real mainnet book
  (`network: "mainnet"`, `simulated: false` in `/api/health`), and only if it is a 95-character
  Monero base58 address whose prefix byte is 18 (standard) or 42 (subaddress). ChangeNOW pays out
  on mainnet only, so a stagenet or test address must never reach it. On a test book the box
  shows a warning ("This is a test book… Do not send anything") and fills in nothing.

### CSP

Only `web/index.html` and `web/wallet.html` gain `frame-src 'self' https://changenow.io`.
`'self'` keeps what `default-src 'self'` already allowed for frames. Nothing else in either
policy changes, and no other page gets a `frame-src` (enforced by `test/changenow-widget.test.js`).
Both the box and the steps are served from `https://changenow.io`. Inside the frame, ChangeNOW
loads `api.changenow.io`, `content-api.changenow.io` and Google Tag Manager. Those requests
belong to the frame's own document, so our CSP does not govern them and nothing beyond
`frame-src` is needed. The KYC check opens in a new tab, not a frame.

Privacy: nothing from changenow.io loads until the user taps the button, and closing the sheet
removes the frame. Once it is open, ChangeNOW and Google see the user's IP, like on any site.

### Risks, in plain words (from `docs/onramp-providers.md` §3.3)

- **ChangeNOW can hold a swap for ID checks.** Its AML/KYC terms say users from some countries
  must do KYC, and any swap that "looks unusual or suspicious" can be put on hold until the user
  verifies (Sumsub). Users have reported holds of weeks: $700 held in 2024, 2 ETH held 1.5
  months, a 25 ETH swap held even after ID was sent. If the user refuses KYC, they get a refund
  minus the network fee. Refunds can take up to 20 business days, and ChangeNOW's decisions are
  final. xmrpad cannot speed any of this up. The box says ChangeNOW "can ask for ID or hold a swap".
- **Personal, non-commercial use only.** ChangeNOW's general terms say the service is "only for
  the purposes related to personal non-commercial use". Phase 1 fits that: each user swaps their
  own SOL into their own address, and xmrpad never sends funds through ChangeNOW for anyone. A
  Phase 2 flow where xmrpad moves user money would sit in the gap between the general terms and
  the API terms. Ask ChangeNOW in writing first.
- **Seize-and-donate clause.** Terms §11: the UK, USA, India, Russia and sanctioned countries are
  prohibited, and §11.4 says ChangeNOW "may seize any funds from the Users in these jurisdictions
  and donate them to a charity". A user in one of those countries can lose the whole swap. xmrpad
  cannot check where a user is. The box tells the user ChangeNOW's terms apply. The owner may want
  a one-line country warning added.
- **XMR outages.** ChangeNOW buys XMR on centralized exchanges and has been "closed occasionally"
  for XMR (r/Monero, Aug 2025). When it is, the widget refuses the pair or quotes badly.
- **Who ChangeNOW is.** CHN Group LLC, Saint Vincent and the Grenadines. If something goes wrong,
  the user deals with ChangeNOW support, not xmrpad.

### Owner test before relying on it (mainnet only)

Stagenet cannot test this: ChangeNOW sends real mainnet XMR. On the mainnet book, open the wallet,
get a deposit address, tap "Swap SOL on ChangeNOW", and swap a small amount (just above
ChangeNOW's minimum). Check that the steps show the receiving address ending in the same 6
characters, that the XMR arrives at the deposit address, that the balance credits it after the
usual wait, and that the affiliate dashboard shows the swap under the `link_id`.

### Phase 2

The one-tap "Add funds with SOL" flow (provider API, one Phantom approval) is being built
separately. It replaces this box as the main path. This box can stay as the fallback.

## Phase 2: the one-tap swap API (server side, 19 Oct 2026)

Code: `server/swap.js` (desk, routes, reconciliation), `server/swap-providers.js` (adapters,
SOCKS5), `server/solana.js` (base58, associated token account, RPC proxy). Tests:
`test/swap-*.test.mjs` (26 vectors, V-SWAP1..26 in `audit/vectors.md`). Behind
`XMRPAD_ONRAMP=trocador|mock` (`exolix` is accepted by the config and refused at boot: the
adapter is not built). Off, or `sim`/`off`, every route below is the ordinary 404. Mainnet
refuses `mock` and `sim`.

```
on-ramp   Phantom --SOL/USDC--> provider deposit --XMR--> fresh xmrpad subaddress
          (balance) or the order's subaddress --> existing deposit/fill code credits it
off-ramp  signed BALANCE_WITHDRAW/EXIT --> normal payout path + protections --> provider's
          per-swap XMR address --> provider pays SOL/USDC to the typed address
          failed swap: provider refunds XMR --> per-swap xmrpad subaddress = a deposit
          address of the paying balance --> re-credited by the deposit code
```

### The contract

Every response is wrapped like the rest of the API: `{ success: true, data: <below> }`, errors
`{ success: false, error }` with a 4xx/5xx status. Atomic amounts are decimal strings; times
are Unix milliseconds.

| Route | Body / query | `data` |
|---|---|---|
| `POST /api/swap/quote` | `{from:'SOL'\|'USDC-SOL', amount:"<decimal, coin units>", target:{kind:'balance', balancePk:"<64hex>"}\|{kind:'order', orderId}, refundAddress:"<solana>"}` | `{quoteId, from, amountIn, expectedXmrAtomic, minXmrAtomic, etaMinutes, expiresAt, provider}` |
| `POST /api/swap/create` | `{quoteId}` | `{swapId, depositAddress, depositAmount, depositAmountBase, mint, memo, expiresAt}` |
| `GET /api/swap/:swapId` | | `{swapId, state, etaMinutes, providerStatus, xmrAtomic?, supportUrl?, note?}` |
| `GET /api/solana/blockhash` | | `{blockhash, lastValidBlockHeight}` |
| `GET /api/solana/token-account` | `?owner=<base58>&mint=<base58>` | `{exists}` (the owner's associated token account for the mint) |
| `POST /api/swap/withdraw-quote` | `{to:'SOL'\|'USDC-SOL', xmrAtomic, destAddress}` | `{quoteId, to, xmrAtomic, exitFeeAtomic, sendAtomic, expectedOut, expectedOutBase, minOut, minOutBase, depositAddress, allowlistEntry, etaMinutes, expiresAt, provider}` |
| `POST /api/swap/withdraw` | `{quoteId, op:"<signed op hex>"}` + `x-xmrpad-second-factor` header when 2FA is on | `{swapId, state, xmrAtomic, payoutStatus, expiresAt}` |
| `GET /api/swap/policy` | | provider, assets (decimals, USDC mint), KYC floors, caps, the XMR floor, notes |
| `POST /api/swap/webhook/:id` | provider's POST, `Webhook-Key` header | `{ok:true}` |
| `GET /api/swap/operator` | `x-operator-token` | every live swap with provider ids, and XMR in flight |
| `POST /api/swap/mock/advance` | `{swapId, steps?\|state?}`, `x-operator-token`; mock only | the swap's status |

Additions beyond the fixed contract, flagged: `note` on the status (plain-words reason, e.g.
"arrived on chain, 3 of 10 confirmations"); the whole response shape of the two off-ramp
routes (the contract named only their inputs); `policy`, `webhook`, `operator`,
`mock/advance`. Nothing in the fixed contract changed.

Details the browser needs:

- `amount` must be a plain decimal string with at most 9 (SOL) or 6 (USDC) decimals.
- `depositAmountBase` is lamports or USDC base units, exactly what the transfer must carry;
  `mint` is the USDC mint for `USDC-SOL` and `null` for SOL; `memo` is non-null only if the
  provider requires one (put it in a Memo instruction).
- `expiresAt` on create is the provider's own deposit deadline (30 min if it gives none).
- A balance target needs in-app balances on. If any deposit cap is set (the PoC sets them),
  the balance must already name a Monero refund address (a past `BALANCE_DEPOSIT`, or a default
  payout address), because XMR over a cap is refunded there. A brand-new balance with none is
  refused with 409 and a sentence saying so. See "Open questions".
- Quotes live 10 minutes and are single-use. `create` claims the quote; if the provider call
  fails the quote is handed back, if the provider changes the terms (another amount, a payout
  under the floor, a non-Solana deposit address) the quote is burned and nothing was sent.
- `etaMinutes` on-ramp = provider leg (provider's `eta`, else 20) + 2 min per required
  confirmation; it counts down on the status and is 0 when terminal.

### States

| state | on-ramp means | off-ramp means |
|---|---|---|
| `waiting_payment` | provider waits for the SOL/USDC | our XMR payout is queued / not yet sent |
| `confirming` | provider confirming the deposit | paid; provider confirming our XMR |
| `exchanging` | provider exchanging (desks that report it) | same |
| `sending` | provider sending, **or provider says finished but our wallet has not seen it** | provider sending the SOL/USDC |
| `arrived` | a transfer in the amount window is on the swap's subaddress (mempool counts) | provider says it paid the destination (its word; terminal) |
| `credited` | the book credited it (balance credit row exists / order left awaiting_payment) | not used |
| `held` | provider holds it for checks (Trocador `halted`, `paid partially`) | the same, or our payout outcome is uncertain, or provider says refunded/expired but the XMR has not arrived yet |
| `refunded` | provider says it refunded the user's Solana address (nothing for us) | the refund XMR was credited back to the balance |
| `failed` | provider failed the swap | same |
| `expired` | nothing paid before the deadline + 1 h | nothing was sent |

Reconciliation runs on every watcher pass (`startWatcher`, after `book.tick`) for every swap
younger than 14 days not in `credited`/`refunded`/(off-ramp) `arrived`, and on a valid webhook.
It polls the provider, then reads our own wallet. It never moves money. Rules:

- **The provider's word never credits** (V-SWAP4). Arrival needs a transfer on the swap's
  subaddress with amount in `[minXmr × 0.9, expected × 1.1]` (the 10% is
  `DELIVERY_TOLERANCE_BPS`), at or after the swap's creation height, not already matched by
  another swap (unique txid index, V-SWAP9). A matched transfer that leaves the wallet (reorg,
  dropped from the pool) unmatches the swap (V-SWAP10).
- **Balance targets get a fresh subaddress per swap**, registered as one of the balance's
  deposit addresses (a `bal_deposits` row with empty `op_hex`), so the ordinary deposit code
  credits it with every cap and finality rule, and the provider never learns the balance's other
  addresses. Any amount there is the user's: an out-of-window amount is credited as a normal
  deposit and named in `note`.
- **Order targets** pay the order's own subaddress. The order's TTL is extended on create and on
  every live poll (`XMRPAD_ONRAMP_TTL_BLOCKS`, bounded by `MAX_ONRAMP_HOLD_BLOCKS`, as the legacy
  on-ramp). A matched transfer is mirrored into `onramp_swaps` as `delivered`, so
  `book.settleOrders` reopens an order that expired before a late swap landed.

### Quote refusals and caps

- Floor: `minXmrAtomic` must clear the minimum buy plus the on-ramp margin
  (`requiredDeliveryAtomic()`, 25%) or the quote is refused (409, V-SWAP3).
- Fixed rate when the provider offers it (`fixed: True` on the best rate): then
  `minXmrAtomic = expectedXmrAtomic`. Floating: `min = expected × (1 − XMRPAD_SWAP_SLIPPAGE_BPS)`.
- Order: `expected × 1.1` must fit `XMRPAD_MAX_ORDER_ATOMIC`. Balance: it must fit the
  per-deposit, per-balance, all-balances and book liability caps **after the swaps already in
  flight to it** (they reserve their room).
- `XMRPAD_SWAP_MAX_ATOMIC` per swap and `XMRPAD_SWAP_DAY_ATOMIC` per 24 h per direction
  (swaps not failed/expired), V-SWAP7.

### Off-ramp and account protections

- `withdraw-quote` creates the provider trade at once (its XMR deposit address is what the user
  signs), with `refund` = a fresh xmrpad subaddress and `address` = the user's Solana address.
  The provider's address is vetted by the wallet (integrated addresses refused) and the amount it
  asks for must equal `xmrAtomic − exitFeeAtomic`.
- `withdraw` checks the op pays exactly that address (and, for BALANCE_WITHDRAW, exactly
  `xmrAtomic`), registers the refund subaddress as a deposit address of the paying balance (an
  EXIT refunds to the in-app balance of the note key), then calls the **existing**
  `balances.submitWithdraw` / `book.submitExit` with the request's second factor. Everything those
  enforce applies unchanged: freeze, second factor bound to the op digest, the daily limit, the
  team allowlist, money-out halts, the network fee.
- **The 48 h allowlist applies to the destination the user typed.** Allowlist entries gain a
  kind `swap-dest`, written `sol:<solana address>` (`address-add` with that string; canonical
  base58; it waits 48 h like any address; it can never be the default Monero payout address).
  While an off-ramp quote is open, `Protections` checks its provider deposit address as the
  quote's `sol:<dest>` (a `payoutAlias` hook the desk attaches). Once the quote is used the alias
  is gone: paying the same deposit address again through `/api/balance/withdraw` is checked as
  itself and refused (V-SWAP13). A deposit address paid outside `/api/swap/withdraw` while its
  quote is open is adopted and tracked (V-SWAP16).
- A quote pays exactly one op. A refused op (wrong proof, frozen, over the limit) commits nothing
  and hands the quote back.
- Liabilities: XMR already paid to a provider has left the book. It is **in flight**
  (`/api/swap/operator`, `inFlightOutAtomic`), not a user liability. A refund becomes a
  liability again the moment the deposit code credits it to the balance. The on-ramp adds no
  liability until the book credits a deposit.
- Fee: the off-ramp charges the same network fee as any withdrawal (`exitFeeAtomic`). The spec's
  "1% withdrawal fee" does not exist in the withdrawal code today; nothing extra is charged.

### Privacy and transport

- Every provider call is server-side. Nothing from the user's request is forwarded: no IP, user
  agent, cookie or email. The API key travels in the `API-Key` header only.
- `XMRPAD_ONRAMP_SOCKS=host:port` sends every provider call through a SOCKS5 proxy (Tor) with
  the host name resolved by the proxy, zero dependencies (`socksConnect`). Found and fixed while
  testing (V-SWAP25): Node ignores `createConnection` when any agent is set, even `agent: false`,
  and then dials and DNS-resolves the host itself; the tunnel is now used alone. Use the onion
  URL with it so not even the server's IP reaches Trocador. Over SOCKS, https is wrapped in TLS
  inside the tunnel (that path is written, not tested).
- Webhooks: only when `XMRPAD_PUBLIC_ORIGIN` is https. URL
  `/api/swap/webhook/<swapId>` (off-ramp quotes: `q<quoteId>`), a random per-swap
  `webhook_key` stored as its sha256 and compared in constant time. A valid call only triggers a
  poll of the provider API; nothing in the webhook body is read.
- The Solana proxy caches the blockhash 10 s and account reads 30 s, and spends at most 120
  upstream calls a minute; both routes also take a token from the `expensive` rate-limit bucket.

### Trocador endpoints used

Read on 2026-10-19 at https://noscript.trocador.app/en/docs/ (verified = in the docs).

| Endpoint | Used for | Fields relied on | Status |
|---|---|---|---|
| `GET new_rate` | quotes | params `ticker_from/to`, `network_from/to`, `amount_from`, `min_kycrating`, `markup`, `best_only`; result `trade_id` (rate id), `provider`, `fixed`, `amount_from`, `amount_to` | verified |
| | | `quotes.quotes[].eta` (minutes) | **unverified** (shape of the per-quote list is from Cake Wallet's driver; `eta` is a guess, defaulted when absent) |
| `GET new_trade` | create (both directions) | params `id`, `provider`, `fixed`, `address`, `address_memo=0`, `refund`, `refund_memo=0`, `webhook`, `webhook_key`, `min_kycrating`, `markup`; result `trade_id`, `address_provider`, `address_provider_memo`, `address_user`, `refund_address`, `amount_from`, `amount_to`, `fixed`, `quotes.expiresAt` | verified |
| `GET trade?id=` | status polling | `status`, `amount_to`, `details.hashout`, `quotes.support` | verified (Cake Wallet reads a list; both list and object are accepted) |
| statuses | `new`/`waiting` → waiting, `confirming`, `sending`, `finished`, `failed`, `expired`, `halted` → **held**, `refunded`, `paid partially` → held | | verified |
| auth | `API-Key` header | | verified |
| onion base | `http://trocadorfyhlu27aefre5u7zri66gudtzdyelymftvr4yjwcxhfaqsid.onion/api/` | | verified (docs list it; Cake Wallet uses it) |

**Unverified, to check with a real key before mainnet:** the coin codes (`sol`/`Mainnet`,
`usdc`/`sol` for USDC on Solana: the USDC network name is inferred from Cake Wallet's driver,
which lowercases its SOL tag; `xmr`/`Mainnet`), whether desks pay Monero subaddresses
(`8…`), the support link (`quotes.support` shape; the fallback
`https://trocador.app/en/checkout/<trade_id>` is a guess), the markup values the API accepts
today, the rate limit.

### Owner test (mainnet, small amounts; stagenet cannot do this)

1. Get a partner API key (commercial@trocador.app), set `XMRPAD_ONRAMP=trocador`,
   `XMRPAD_ONRAMP_API_KEY`, `XMRPAD_ONRAMP_SOCKS` + the onion URL, `XMRPAD_SOLANA_RPC`,
   `XMRPAD_PUBLIC_ORIGIN` (for webhooks), low `XMRPAD_SWAP_MAX_ATOMIC`/`XMRPAD_SWAP_DAY_ATOMIC`.
2. Read `coins` once with the key and confirm the SOL and USDC-on-Solana codes in
   `TROCADOR_COINS` (`server/swap-providers.js`). Fix them there if they differ.
3. On-ramp ~$25 of SOL to an in-app balance: record quote vs delivered XMR, time per state,
   whether the webhook fired, that the state went `arrived` → `credited` only after our wallet
   saw it, and the balance credited.
4. The same with USDC (fixed and floating if both are offered).
5. Off-ramp ~$25 of XMR to a `sol:` allowlisted address (listed 48 h before): record the same,
   and that the SOL reached the address.
6. Forced refund each way (below the minimum or after expiry): the SOL comes back to the Phantom
   address; the XMR comes back to the per-swap subaddress and the balance is re-credited.
7. Write the pass/fail table with txids into `docs/onramp-providers.md` §8.

### Open questions for the owner

- Partner account and API key (owner creates; never committed). Which desks: we pass
  `min_kycrating` B on-ramp / A off-ramp and let Trocador pick the best desk; an explicit desk
  allow/deny list is not built.
- A brand-new user under the PoC deposit caps has no Monero refund address, so a balance
  on-ramp is refused until one exists. Options: lift the per-balance cap for swap deposits, let
  the flow ask for a refund address once, or accept that over-cap XMR is refunded to an xmrpad
  address and owed manually (not built: it would hide a debt).
- Exolix fallback adapter (docs only so far; Cloudflare blocked server fetches, see
  `docs/onramp-providers.md` §3.4).
- Geography: Trocador's terms exclude US and EEA users; no geofence is built.
