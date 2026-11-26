# Swap providers for the on-ramp and off-ramp: research and recommendation

Research note for `tasks/swap-onramp-offramp.md`. Written 2026-10-19. Every source was read on 2026-10-19 unless a different date is given. The owner makes the final choice. This note does not sign xmrpad up for anything.

How to read the labels:

- **Verified**: I read it on the provider's own page or docs, or saw it myself.
- **Reported**: it comes from a third party, a user report or a competitor. Treat it as a lead.
- **Unverified**: I could not confirm it. It goes on the list of questions to ask the provider.
- **Inference**: my own reasoning from the evidence. It is not a fact.

## 1. The decision

xmrpad needs a third party that does two things:

1. **On-ramp.** A user sends SOL, USDC, BTC or another coin. The provider pays XMR straight to an xmrpad subaddress, either an order's subaddress or the user's balance subaddress. If the swap fails, the provider refunds to the user's address on the source chain.
2. **Off-ramp.** xmrpad sends XMR from the custodial balance to the provider. The provider pays SOL, USDC or BTC to the address the user gave. If the swap fails, the provider refunds the XMR to a subaddress xmrpad owns, and xmrpad re-credits the user.

The integration we already have: `server/onramp.js` defines a provider interface with `assets()`, `quote()`, `create()` and `status()`, plus the fields `kyc` and `custody`. The `sim` provider is the only one that exists. `server/config.js` (`XMRPAD_ONRAMP`) allows only `sim` or `off`, and mainnet forces `off`. A real adapter has to map its provider's states onto `awaiting_deposit | confirming | exchanging | delivered | failed | refunded | expired`. One stale comment: `server/onramp.js:239` names "an exch or a Majestic Bank" as example drivers. Both services are gone (see §3.7).

## 2. Subject map

- **Core subject.** Non-custodial "instant swap" desks, plus the aggregators that route to them. Common names: instant exchange, swap service, no-KYC exchange, exchange aggregator, swap API, affiliate API, partner API, white label. These desks hold the user's coin only while the swap runs, but they *do* hold it. That is why they can freeze it.
- **Industry schema.** Most desks do not hold their own XMR. They buy it on centralized exchanges (CEXs) or from liquidity partners. A user's report from 2024 says ChangeNOW "just buy on Kucoin or Kraken" (https://www.reddit.com/r/monerosupport/comments/1eft7hy/). When those CEXs stop XMR withdrawals, the desks stop too. In August 2025 r/Monero listed FixedFloat as "closed" and ChangeNOW as "closed occasionally" for XMR (https://www.reddit.com/r/Monero/comments/1mp00w0/). Desks earn the spread. Partners (us) earn a share of that spread, or a markup they add on top. Before paying out, desks screen deposits with blockchain analytics. A flagged deposit gets held until the user passes KYC, gets refunded, or, in the worst cases, is kept indefinitely.
- **The tension xmrpad must handle.** On the on-ramp, the provider's AML screening runs on the *user's* source coin. A hold there strands the user's coin with the provider, not with us. On the off-ramp, xmrpad itself sends the XMR, so a hold strands *our* custodial money. That money stays a liability on our books until the provider releases or refunds it.

## 3. Providers

### 3.1 Trocador (aggregator) — trocador.app

| Item | Finding | Label | Source |
| --- | --- | --- | --- |
| What it is | Software that routes to partner exchanges. "Trocador does not ever take custody of your funds, even for a second." | Verified | Terms: https://noscript.trocador.app/en/termsofuse/ |
| API | `coins`, `new_rate`, `new_trade`, `trade`, `validateaddress`, `exchanges`, `new_bridge` (two swaps with XMR in the middle). Base `https://api.trocador.app/`. | Verified | https://noscript.trocador.app/en/docs/ |
| Tor / I2P | Onion `http://trocadorfyhlu27aefre5u7zri66gudtzdyelymftvr4yjwcxhfaqsid.onion/api/` and I2P `trocador.i2p/api/` | Verified | docs, same URL |
| Auth | `API-Key` header. "To enable your API key send us an email at commercial@trocador.app", stating requests per minute. | Verified | https://noscript.trocador.app/en/register/affiliate |
| KYC filter per request | `min_kycrating` A to D on `new_rate` / `new_trade`. Rating scale: "A (no KYC) to D (may hold user's funds indefinitely until verification)". Also `min_logpolicy` A to C. | Verified | docs |
| Fixed vs floating | `fixed` True/False per trade. `payment=True` gives a fixed-output "payment" (`amount_to`). The `trade` response carries `quotes.expiresAt`. | Verified | docs |
| Webhook | `webhook` URL gets a POST on every status change. `webhook_key` is echoed back in a `Webhook-Key` header so we can authenticate the call. | Verified | docs |
| Statuses | new, waiting, confirming, sending, finished, failed, expired, **halted** ("some issue happened… contact support"), refunded ("exchange claims to have refunded"). `paid partially` applies only to AnonPay and cards. | Verified | docs |
| Refunds | `refund` and `refund_memo` on `new_trade`. Refunds go to that address. | Verified | docs |
| Revenue | `markup` in %: with markup 0 (or none), "Trocador will share half of its commission with the partner". Allowed markup values are inconsistent inside the same docs page: "0, 1, 1.65 or 3" in one place and "0, 1, 2 or 3%" in another. A 2022 search snapshot also showed "1.85". Referral programme: "You earn 50% of our commission profits", paid in XMR, minimum 0.002 BTC equivalent. | Verified (the inconsistency is observed) | docs; register/affiliate page |
| Guarantee | Trocador reimburses up to a per-trade "protected amount" if the exchange neither completes nor refunds. Exclusions: D-rated exchanges, and cases where the exchange shows "unusually high AML risk", a liquidity-provider AML block, a police request or a legal order. Funds from mixers are also excluded. | Verified | https://noscript.trocador.app/en/about/ ; terms |
| Data kept | Trade details (destination, refund, amount) are deleted after 14 days. UserAgent, AcceptLanguage and IP are retained longer "only disclosed… if required by law enforcement". Partner exchanges keep their own records. | Verified | https://noscript.trocador.app/en/privacypolicy/ |
| Restricted users | Users must not be in the **USA or any EEA country**, or in a sanctioned country. "OFAC sanctioned addresses are automatically refused." | Verified | terms |
| Entity | "Reta Development Assets LLC" (page footer). Country of registration not stated where I looked. | Entity name verified; jurisdiction unverified | footer of noscript pages |
| Clearnet access from a server | `trocador.app` returned a JS challenge (HTTP 503) to plain server fetches. `noscript.trocador.app` worked. `api.trocador.app` and the onion endpoint are separate hosts and were not tested without a key. | Verified (observed) | fetches from this machine |
| Real-world use | Cake Wallet's Trocador driver calls the onion endpoint first and falls back to clearnet. It passes `min_kycrating: 'C'` and a `markup`. | Verified (third-party source code) | https://laantungir.net/git/zapstore-mirror/com.cakewallet.cake_wallet/raw/commit/ab83f5b67fe085c993abb7738e7d692364ebb5e7/lib/exchange/provider/trocador_exchange_provider.dart |
| XMR, SOL, USDC-on-Solana support; XMR min/max | XMR is Trocador's core asset (`new_bridge` uses it as the intermediary). Per-coin min/max and network names come from the `coins` endpoint, which needs a key. I did not confirm SOL or USDC-SPL network names or XMR limits. | XMR verified; the rest unverified | docs |
| Terms on resale / custodial use | The terms ban automated access to "the App" ("Use any robot, spider…"). The API is offered to "Companies", so that clause appears to cover the website, not the API (inference). There is no explicit clause about a custodial platform sending on behalf of its users. | Unverified, so ask | terms |

### 3.2 SimpleSwap — simpleswap.io

| Item | Finding | Label | Source |
| --- | --- | --- | --- |
| API | v3 REST at `https://api.simpleswap.io/v3/`: currencies, pairs, `estimates`, ranges, `exchanges/check`, `POST /exchanges`, `GET /exchanges/:publicId` | Verified via SimpleSwap's help-desk guide and an indexed copy of the docs | https://simpleswap.io/en/affiliate-program/help-center/article/public-api-guide ; https://context7.com/websites/api_simpleswap_io/llms.txt (index of https://api.simpleswap.io/docs) |
| Auth | `x-api-key` header. Keys are created in the affiliate dashboard. Crypto and fiat keys are separate. | Verified | help-desk guide |
| Fixed rate | `fixed=true` returns `rateId` and `validUntil`, and `rateId` is passed to create. No fixed validity window is published. | Verified (fields); window unverified | docs index |
| Revenue | 0.4% by default, customisable up to 5% through `customFee` (0.4 to 5). A higher fee worsens the user's rate. Paid in USDT. | Verified | https://simpleswap.io/affiliate-program ; help-desk guide |
| IP | Optional `x-client-ip` header for the end-user's IP. We should **not** send it. Terms: "you will not utilise circumvention or obfuscating technologies to conceal your IP address." That conflicts with calling the API over Tor. | Verified | docs index; https://simpleswap.io/terms-of-service (in force 2026-09-07) |
| KYC / AML | Real-time blockchain analytics. "SimpleSwap reserves the right to temporarily freeze any transaction if deemed necessary for the duration of a review or client checks." | Verified | https://simpleswap.io/aml-kyc |
| Refunds | Orders in Confirming, Exchanging, Sending or Finished are "non-refundable" except case by case. Assets "involved in illicit activities" are excluded from refunds. | Verified | terms §6 |
| Restricted locations | Includes the **USA, UK, India, Japan and most EU member states** (Austria … Sweden are listed), plus sanctioned countries. | Verified | terms §4.3 |
| Webhook | No webhook found in the docs index. Poll `GET /exchanges/:publicId`. | Unverified | — |
| Onion | None found. | Unverified | — |
| XMR | Lists Monero (`/coins/xmr` page; XMR pairs in the site nav). Limits and SOL/USDC-SPL networks not checked (needs a key). | XMR verified; rest unverified | https://simpleswap.io/coins/xmr |

### 3.3 ChangeNOW — changenow.io

| Item | Finding | Label | Source |
| --- | --- | --- | --- |
| API | v2 `https://api.changenow.io/v2/`: `exchange/currencies`, `range`, `min-amount`, `estimated-amount`, `POST /exchange`, `exchange/by-id`, plus `exchange/actions`, `continue` and `refund` | Verified (official dapps page; npm SDK readme) | https://changenow.io/for-partners/dapps ; https://npmx.dev/package/changenow-sdk |
| Auth | `x-changenow-api-key` header. An optional "private API key" for transaction listing. Rate limit 1800/min, 30/s. | Verified | https://documenter.getpostman.com/view/8180765/SVfTPnM8 |
| Fixed rate | `flow: fixed-rate` with a `rateId`. The docs tell partners to show the user a **10-minute** deposit window. | Verified | Postman docs |
| Statuses | waiting, confirming, exchanging, sending, finished, failed, refunded, **verifying** (KYC hold) | Reported (integrator write-up; matches the SDK) | https://truetech.dev/blockchain-development/services/exchange/changenow-api-integration.html |
| Optional user tracking | `userId` and `payload` fields ("personal and permanent identifier"). We should **not** use them. | Verified | Postman docs |
| KYC / AML | "users from certain jurisdictions may be required to complete mandatory KYC". For others, KYC is triggered by fraud reports, AML/CFT, "transactions that look unusual or suspicious". "The transaction may be placed on hold." Sumsub handles verification. | Verified | https://changenow.io/terms-of-use/aml-kyc |
| Refunds | Refund to the "original address or to the refund address after deducting fees". "Any decisions by ChangeNOW with respect to refunds or exchanges are final." Extraction "can take up to twenty (20) business days". | Verified | https://changenow.io/terms-of-use/changenow-terms §2, §6 |
| Prohibited jurisdictions | UK, USA, India, Russia, sanctioned countries. **§11.4: "ChangeNOW may seize any funds from the Users in these jurisdictions and donate them to a charity at ChangeNOW's sole discretion."** | Verified | terms §11 |
| Use-case conflict | The general terms require use "only for the purposes related to personal non-commercial use and you do not represent any third party". The separate API Terms define a "Customer" who transacts through a partner's integration. A custodial platform sending its users' funds sits between these two documents. | Verified text; how it applies to us is unverified, so ask | terms; https://changenow.io/terms-of-use/changenow-api |
| Entity | CHN Group LLC, Company No. 3010 LLC 2023, Kingstown, **Saint Vincent and the Grenadines** | Verified | footer of https://changenow.io/terms-of-use |
| Reputation | Several user reports of long holds: $700 BTC→XMR held for KYC (2024-03); 2 ETH held for 1.5 months (2024-03); 25 ETH→XMR held despite KYC documents (2024-11); a $440k dispute thread (2025-06). The 2025-06 thread quotes a ChangeNOW statement that people who refuse KYC get a refund minus the network fee and the deposit address is blacklisted. | Reported (self-selected complaints, not a rate) | https://www.reddit.com/r/monerosupport/comments/1b9r8cy/ ; https://www.reddit.com/r/monerosupport/comments/1bn7q30/ ; https://www.reddit.com/r/ChangeNOW_io/comments/1h39thh/ ; https://bitcointalk.org/index.php?topic=5545617.20 |
| Revenue share % | There is an affiliate programme. I did not get the percentage (the page renders client-side). | Unverified | https://changenow.io/program-affiliate |
| Webhook / onion | Not found in the docs I could read. | Unverified | — |

### 3.4 Exolix — exolix.com

| Item | Finding | Label | Source |
| --- | --- | --- | --- |
| API | `https://exolix.com/api/v2`: `currencies`, `currencies/{code}/networks`, `rate`, `POST /transactions`, `GET /transactions/{id}` | Verified | https://exolix.com/developers |
| Auth | `api-key` header or `apiKey` query. The rate and create endpoints do not *require* a key, but "For 'affiliate program' please pass the API key to all requests". | Verified | same |
| Fixed / float | `rateType` float or fixed. `slippage` (%) on create, which requires a refund address. | Verified | same |
| Statuses | wait, confirmation, confirmed, exchanging, sending, success, overdue, refund, refunded | Verified | same |
| Refund | `refundAddress` / `refundExtraId` on create | Verified | same |
| XMR | The docs' own example is an XMR→ETH transaction. The deposit address shown starts with `8…`, so Exolix itself hands out subaddresses. That does not prove it *accepts* subaddresses as payout addresses (inference). The site nav lists XMR↔BTC/ETH/USDT pairs. | Verified (example) | same |
| Revenue | "Up to 50% revenue share from each transaction", income in BTC. Rates can be varied through the API. | Verified (marketing page) | https://exolix.com/affiliate-program |
| Webhook / onion | None in the docs | Verified as absent from the docs | developers page |
| Server-side access | Cloudflare **blocked** plain fetches and `curl` from this machine (HTTP 403 "Sorry, you have been blocked"). The webfetch tool got through to the docs page, but its rate calls returned HTTP 422 with no readable body. | Verified (observed) | fetches from this machine |
| KYC, terms, entity | The terms and AML pages were blocked by Cloudflare. Third-party comparison sites say KYC is "possible if funds are flagged". | Unverified (reported only) | https://silentxmr.com/compare/ (a competitor) |

### 3.5 FixedFloat — ff.io

| Item | Finding | Label | Source |
| --- | --- | --- | --- |
| API | `https://ff.io/api/v2/`: `ccies`, `price`, `create`, `order`, `emergency`, `setEmail`, `qr`. Public XML rate feeds at `/rates/fixed.xml` and `/rates/float.xml`. | Verified | https://ff.io/api |
| Auth | `X-API-KEY` plus `X-API-SIGN` = HMAC-SHA256(secret, JSON body). Limit: 250 weight units per minute; `create` costs 50. | Verified | same |
| Fees | Service base fee: **1% fixed, 0.5% floating**. Partner `afftax` is added on top, using the formula in the docs. | Verified | same |
| Order lifetime | The example order has `left: 1800` (30 min). The XML feeds list min and max per pair. | Verified (example) | same |
| Refund / problems | Status `EMERGENCY` (EXPIRED, LESS, MORE, LIMIT). The partner chooses `EXCHANGE` or `REFUND` with an address. That is a clean API for under- and over-payment. | Verified | same |
| Webhook | None. Email notification only (`setEmail`), so poll. | Verified | same |
| Incidents | Hacked 2024-02-16/17 for **$26.1M**, confirmed by FixedFloat. Hacked again 2024-03-31/04-01 for about $2.8M through its hosting provider. Service was down for about two months. FixedFloat says user orders were completed. | Verified (FixedFloat's own blog) + press | https://ff.io/en/blog/news/ff-is-back ; https://ff.io/en/blog/news/reasons-for-hacking ; https://www.coindesk.com/markets/2024/04/02/bitcoin-lightning-exchange-fixedfloat-sees-suspicious-transfers-of-3m-to-ethereum-tron |
| XMR status | Listed as "closed" for XMR in an August 2025 community snapshot. A competitor comparison says FixedFloat lists XMR on 2026-10-19. | Reported (conflicting); current status unverified | https://www.reddit.com/r/Monero/comments/1mp00w0/ ; https://silentxmr.com/compare/ |
| Server access | Cloudflare blocked plain fetches. The webfetch tool got through. | Verified (observed) | — |
| Terms, KYC, entity | Not read (the pages were blocked). Public reporting places it in Estonia / the EU. | Unverified | https://onchainattack.org/document/examples/2024-02-fixedfloat/ (secondary) |

### 3.6 StealthEX — stealthex.io

| Item | Finding | Label | Source |
| --- | --- | --- | --- |
| API | v4: `POST /v4/rates/range`, `/v4/rates/estimated-amount`, `/v4/exchanges`. The fixed rate returns `rate.id` and `valid_until`. An `additional_fee_percent` sets the partner fee. | Verified (Cake Wallet's production driver; StealthEX Postman for v2) | https://laantungir.net/git/zapstore-mirror/com.cakewallet.cake_wallet/raw/commit/4fb2fc47ad26f08d2eaeffebd486f9cf4e3ffd41/lib/exchange/provider/stealth_ex_exchange_provider.dart ; https://documenter.getpostman.com/view/24333719/2s9YJZ54yN |
| Auth | v4 uses an `Authorization` bearer token. v2 used an `api_key` query parameter. Register at stealthex.io/pp/. | Verified | same |
| Revenue | "standard profit of 0.4% from the initial transaction sum". A custom fee is possible (floating rate only, per the v2 docs). | Verified | Postman; https://stealthex.io/partners/ |
| XMR, SOL, USDC | The coin page lists Monero. The site footer lists Solana and USD Coin. The USDC network(s) were not checked. | XMR verified; networks unverified | https://stealthex.io/coin/monero/ |
| KYC, terms | The terms and AML pages returned 404 at the URLs I tried. A comparison site says "May be required at any time". | Unverified | https://silentxmr.com/compare/ |

### 3.7 Others checked

| Service | Status | Label | Source |
| --- | --- | --- | --- |
| eXch | **Gone.** It announced it would shut on 2025-05-01. Reports say German authorities seized its servers on 2025-04-30 after it laundered Bybit-hack funds. | Verified announcement; seizure reported | https://monero.observer/exch-instant-exchange-to-shut-down-may-1-2025/ ; https://skipkyc.com/reviews/exch/ |
| Majestic Bank | **Gone.** Shut down 2025-07-23 and promised refunds for 30 days. Later reports say some refunds were never paid. | Verified announcement; unpaid refunds reported | https://monero.observer/majesticbank-instant-exchange-shuts-down/ ; https://medium.com/@changerella/wheres-tradeogre-the-exchange-has-vanished-and-we-re-getting-worried-f1fb9486771e |
| LetsExchange | Reported closed 2026-10-01 | Reported (competitor site); unverified | https://silentxmr.com/compare/ |
| intercambio.app | Cloudflare blocked my fetch. No current status. | Unverified | — |
| Swapzone, ChangeHero, GoDex, Changelly | Still listing XMR according to third-party comparisons. Not evaluated in depth. Trocador already routes to several of them. | Reported | https://silentxmr.com/compare/ ; https://pro.edgex.exchange/en-US/news/article/btc-to-xmr-swap-services-2026 |

## 4. Facts I could not verify

- **Live spreads and XMR min/max.** No measurement was possible. CoinGecko reference prices at 2026-10-19 23:58 UTC were XMR $605.82, SOL $104.95, BTC $81,893, USDC $0.9999. But every provider quote endpoint either needs a partner key (Trocador, SimpleSwap, ChangeNOW, StealthEX) or blocked this machine with Cloudflare (Exolix, FixedFloat). The only fee figures in this note are published ones: FixedFloat 1% / 0.5%, and the partner shares above. Measure live with keys before choosing (§8).
- **Subaddress (`8…`) payouts.** No provider documents this either way. Indirect signs: Exolix itself issues `8…` deposit addresses, and Cake Wallet (which uses subaddresses by default) integrates Trocador and StealthEX (inference). None of these APIs has a Monero payment-ID field. Integrated addresses (106 characters) are likely to be rejected by some providers. THORChain, for comparison, explicitly rejects them (https://dev.thorchain.org/concepts/querying-thorchain.html). xmrpad uses plain subaddresses and needs no payment ID. **Test it with each provider.**
- **USDC-on-Solana support** and network codes at each provider.
- **Jurisdiction** of SimpleSwap, Exolix, StealthEX and FixedFloat, and the country of Trocador's LLC.
- **Webhooks and onion endpoints** for anyone other than Trocador.
- **ChangeNOW's affiliate percentage.**

## 5. Comparison table

| | Trocador | SimpleSwap | ChangeNOW | Exolix | FixedFloat | StealthEX |
| --- | --- | --- | --- | --- | --- | --- |
| Type | Aggregator (routes to about 20 desks) | Desk | Desk | Desk | Desk | Desk |
| XMR in/out | Yes (core) | Yes | Yes | Yes | Disputed (§3.5) | Yes |
| SOL / USDC-SPL | Unverified | Unverified | Unverified | Unverified | Unverified | SOL and USDC listed; network unverified |
| API auth | `API-Key` header, by email request | `x-api-key` | `x-changenow-api-key` | `api-key` (optional) | key + HMAC signature | Bearer token |
| Fixed rate | Yes, `expiresAt` | Yes, `rateId` + `validUntil` | Yes, 10-min window | Yes, plus `slippage` | Yes, 30-min order | Yes, `valid_until` |
| Webhook | **Yes, with `Webhook-Key`** | Not found | Not found | No | No (email only) | Not found |
| Tor endpoint | **Onion + I2P** | No; terms forbid hiding your IP | Not found | No; Cloudflare | No; Cloudflare | Not found |
| Refund address param | Yes | Yes | Yes | Yes | Yes (via emergency choice) | Yes |
| KYC policy | Per-desk rating A–D, filterable per request | Freeze "if deemed necessary" | Hold if "unusual"; mandatory KYC in some countries | Unverified | Unverified | Unverified |
| Partner revenue | 50% of Trocador's commission, or markup 1–3% | 0.4% default, up to 5% | Unverified | "Up to 50%" | `afftax` on top of 1% / 0.5% | 0.4% default, custom possible |
| Restricted users | US + EEA + sanctioned | US, UK, most EU, India, Japan | US, UK, India, Russia; **§11.4 seize-and-donate** | Unverified | Unverified | Unverified |
| Notable incidents | None found in this sweep | None found in this sweep | Many long-hold complaints | None found in this sweep | $26.1M + $2.8M hacks (2024) | None found in this sweep |
| Data retention | Trade data 14 days; IP/UA longer | Unverified | Sumsub keeps KYC documents | Unverified | Unverified | Unverified |
| Entity | Reta Development Assets LLC | Unverified | CHN Group LLC, St Vincent & Grenadines | Unverified | Unverified (reported EU) | Unverified |

"None found in this sweep" means only that this short search did not find any incidents. It does not mean the provider has a clean record.

## 6. Risks

### 6.1 AML holds

- **On-ramp (user's coin → XMR to our subaddress).** The provider screens the user's source coin. If it is flagged, the coin stays with the provider until the user does KYC with them, or the user gets a refund to their source-chain refund address. xmrpad never receives anything, so there is no liability on our side. What we need to handle:
  - The order must not sit open forever. The existing `MAX_ONRAMP_HOLD_BLOCKS` ceiling already covers this.
  - The UI must say plainly that the provider, not xmrpad, holds the coin. `STAGES.failed` already says this.
  - The UI needs a support link to the provider (Trocador returns `support` data inside `quotes`).
  - Map `halted` (Trocador) and `verifying` (ChangeNOW) to a new visible "held by provider for checks" state. Do not map them to `failed`. Neither the refund nor the outcome is final at that point.
- **Off-ramp (our XMR → provider → user's coin).** This one is more dangerous. XMR deposits cannot be traced to a source, so the screening most likely falls on the **user's destination address** (inference). If that address is flagged, *our* XMR is held, and the provider may ask the **sender** for KYC. The sender is xmrpad. Off-ramp swaps in flight are xmrpad liabilities until they finish. Mitigations:
  - Always send `refund` set to a dedicated xmrpad subaddress per swap.
  - Use a per-swap amount cap well below the levels where users report KYC triggers. One unverified report puts ChangeNOW's threshold around $10–20k (https://pro.edgex.exchange/en-US/news/article/btc-to-xmr-swap-services-2026).
  - Filter Trocador routes with `min_kycrating=A` or `B` for the off-ramp.
  - Never auto-retry.
  - Show swaps in flight as their own line under liabilities.
- **ChangeNOW's §11.4** allows it to seize and donate funds from users in prohibited jurisdictions. A custodial platform cannot prove where its users are located. Do not route the off-ramp to ChangeNOW without a written partner agreement.

### 6.2 Privacy

- **Calls go server-side only, so providers see the xmrpad server IP, not the user's.**
  - Trocador keeps that IP and UserAgent longer than 14 days for law enforcement. Calling over its onion endpoint avoids handing over even our server IP.
  - Never send SimpleSwap's `x-client-ip` or ChangeNOW's `userId` / `payload`.
  - Send no email field. FixedFloat `setEmail` and ChangeNOW `contactEmail` are optional; leave them empty.
- **What a provider still learns:**
  - On-ramp: the user's source address and refund address, linked to an xmrpad subaddress. The disclosure in `onramp.js` already says this.
  - Off-ramp: the user's destination address, linked to an XMR deposit from xmrpad.
  - Over time, the provider can tell that one platform originates many swaps. **Inference:** that pattern may itself trigger a review. Disclose it up front in the partner agreement.
- **Cloudflare.** Exolix, FixedFloat and intercambio blocked server-side and curl fetches from this machine. A production server, and Tor in particular, may get the same treatment. Ask for an allowlist or an API host that is not behind the bot filter.

### 6.3 Single-provider outage

- Desks depend on CEX liquidity for XMR. When CEXs stop XMR withdrawals (August 2025), desks stop too.
- Three XMR-friendly services disappeared in 15 months: eXch, Majestic Bank and, reportedly, LetsExchange.
- An aggregator protects against any *one* desk failing, but it is itself a single point of failure.
- So: run one primary plus one independent fallback behind the existing adapter interface. Pick per swap with a health check (a recent successful quote). Never retry automatically after funds have moved.

### 6.4 User geography

Every provider here excludes the US, and most exclude the UK and/or the EU/EEA. Their terms make the *user* promise eligibility. If xmrpad submits swaps on users' behalf, xmrpad may be making that promise for them (inference; legal question). The owner needs to decide whether to geofence the on-ramp and off-ramp, or at least show each provider's restricted list before the swap. I am not giving legal advice here. Have a lawyer read the partner terms before mainnet.

## 7. Recommendation

**Primary: Trocador.** Reasons, all from verified items above:

1. It is the only option with an **onion and I2P API**. That matches the spec's "server-side, Tor-friendly" rule.
2. Its **authenticated webhook** (`webhook_key`) fits `OnRamp.tick()`. Keep polling as a backstop.
3. **`min_kycrating`** gives a per-swap filter on the very risk that worries us most. Use `B` for the on-ramp to keep reasonable liquidity, and `A` for the off-ramp if quotes exist (otherwise `B`).
4. A **refund** parameter, **fixed or floating**, a **guarantee** (with large AML exclusions), and **50% of Trocador's commission** at markup 0. Showing the user the commission share "transparently" fits the spec better than adding a markup.
5. Desks come and go, and Trocador's list changes with them. One integration absorbs that churn.

**Caveats:**
- The allowed markup values are inconsistent in Trocador's own docs.
- The entity's jurisdiction is unknown.
- Its terms exclude US and EEA users.
- The guarantee does not cover AML holds, which are the main risk.

**Fallback: one direct desk, not reached through Trocador.** My pick is **Exolix**, with **StealthEX** as the alternate. Exolix has public, readable docs, a refund address, a `slippage` guard, clear statuses and up to 50% revenue share. StealthEX has a production-proven v4 API (Cake Wallet) and 0.4% default revenue. Before either one, the owner must resolve: Cloudflare access (Exolix), terms and KYC wording (both unverified here), and SOL/USDC-SPL support.

**Do not use as the default:**
- **ChangeNOW.** Repeated reports of long holds, the "personal non-commercial use" clause, and the §11.4 seize-and-donate clause.
- **FixedFloat.** Two 2024 hacks and an unclear XMR status. Its API, especially the `EMERGENCY` handling, is otherwise good.
- **SimpleSwap.** Its terms forbid hiding your IP, which conflicts with Tor, and it reserves the right to freeze "if deemed necessary". It is acceptable as a third option if the owner is comfortable with that.

**Status: hypothesis, not tested.** Everything above needs the live checks in §8 before it is a decision.

## 8. Questions to ask before signing up, and the money test

Ask **every** provider in writing:

1. We are a custodial platform calling your API **server-side for our users**. Is that allowed under your API and partner terms? Do your consumer terms (personal use, not representing third parties) apply to our users or to us?
2. On the off-ramp, xmrpad is the XMR sender. If a swap is flagged, who do you ask for KYC: xmrpad or the end user? Do you always refund to the refund address we supplied if KYC is refused? How long does that take?
3. Do you pay out to Monero **subaddresses** (`8…`, 95 characters)? Integrated addresses? Do you need a payment ID? (We send none.)
4. Exact network codes for SOL and USDC on Solana. Current XMR min/max for both directions.
5. How long a fixed quote stays valid, the order lifetime, and what happens when a deposit arrives late, short or over.
6. Webhooks: do you have them, and how are they authenticated? Onion or other non-Cloudflare API access, and can our server IP be allowlisted?
7. What do you log about API partners and their swaps, and for how long? Do you need any end-user data (IP, email)? We intend to send none.
8. Your revenue share, how it is paid, and in which asset. Can the fee be shown to the user itemised?
9. Your legal entity and jurisdiction. Your incident and status page.
10. Trocador only: which markup values are valid today (0/1/1.65/2/3)? Does the Guarantee apply to API trades? What is the API rate limit?

**Real-money test** (owner, on mainnet, small amounts; this cannot be done on stagenet):

1. On-ramp: about $25 of SOL to a fresh xmrpad **subaddress**, floating rate. Record:
   - quote vs delivered XMR (spread against CoinGecko at the same minute)
   - time per stage
   - whether the webhook fired
   - whether the subaddress was credited after 10 confirmations
2. The same with USDC-SPL and with fixed rate.
3. Off-ramp: about $25 of XMR to the provider. Pay out to a SOL address. Record the same items, plus confirm the payout reached the right address.
4. Forced refund: send below the minimum, or after the quote expires, with a refund address set. Confirm the refund lands on (a) the user's SOL refund address on the on-ramp and (b) xmrpad's XMR refund subaddress on the off-ramp.
5. Write a pass/fail table into this document with txids, minus anything that identifies the owner.

## 9. Sources

All read on 2026-10-19 unless marked otherwise.

- Trocador: API docs https://noscript.trocador.app/en/docs/ ; terms https://noscript.trocador.app/en/termsofuse/ ; privacy https://noscript.trocador.app/en/privacypolicy/ ; about/guarantee https://noscript.trocador.app/en/about/ ; partner signup https://noscript.trocador.app/en/register/affiliate ; 2022 API launch post https://www.reddit.com/r/Monero/comments/yja2t5/
- Cake Wallet drivers (third-party code): Trocador https://laantungir.net/git/zapstore-mirror/com.cakewallet.cake_wallet/raw/commit/ab83f5b67fe085c993abb7738e7d692364ebb5e7/lib/exchange/provider/trocador_exchange_provider.dart ; StealthEX https://laantungir.net/git/zapstore-mirror/com.cakewallet.cake_wallet/raw/commit/4fb2fc47ad26f08d2eaeffebd486f9cf4e3ffd41/lib/exchange/provider/stealth_ex_exchange_provider.dart
- SimpleSwap: terms https://simpleswap.io/terms-of-service ; AML/KYC https://simpleswap.io/aml-kyc ; affiliate https://simpleswap.io/affiliate-program ; API guide https://simpleswap.io/en/affiliate-program/help-center/article/public-api-guide ; docs index https://context7.com/websites/api_simpleswap_io/llms.txt ; XMR page https://simpleswap.io/coins/xmr
- ChangeNOW: terms https://changenow.io/terms-of-use/changenow-terms ; AML/KYC https://changenow.io/terms-of-use/aml-kyc ; API terms https://changenow.io/terms-of-use/changenow-api ; API docs https://documenter.getpostman.com/view/8180765/SVfTPnM8 ; dapps page https://changenow.io/for-partners/dapps ; SDK https://npmx.dev/package/changenow-sdk ; statuses https://truetech.dev/blockchain-development/services/exchange/changenow-api-integration.html
- ChangeNOW user reports: https://www.reddit.com/r/monerosupport/comments/1b9r8cy/ (2024-03-08) ; https://www.reddit.com/r/monerosupport/comments/1bn7q30/ (2024-03-25) ; https://www.reddit.com/r/ChangeNOW_io/comments/1h39thh/ (2024-11-30) ; https://bitcointalk.org/index.php?topic=5545617.20 (2025-06-04) ; https://www.reddit.com/r/monerosupport/comments/1eft7hy/ (2024-07-30)
- Exolix: https://exolix.com/developers ; https://exolix.com/affiliate-program
- FixedFloat: https://ff.io/api ; https://ff.io/en/blog/news/ff-is-back ; https://ff.io/en/blog/news/reasons-for-hacking ; https://www.coindesk.com/markets/2024/04/02/bitcoin-lightning-exchange-fixedfloat-sees-suspicious-transfers-of-3m-to-ethereum-tron ; https://cointelegraph.com/news/fixed-float-confirms-26m-exploit-bitcoin-ether ; https://onchainattack.org/document/examples/2024-02-fixedfloat/
- StealthEX: https://documenter.getpostman.com/view/24333719/2s9YJZ54yN ; https://stealthex.io/partners/ ; https://stealthex.io/coin/monero/
- Shutdowns and market state: https://monero.observer/exch-instant-exchange-to-shut-down-may-1-2025/ ; https://skipkyc.com/reviews/exch/ ; https://monero.observer/majesticbank-instant-exchange-shuts-down/ ; https://medium.com/@changerella/wheres-tradeogre-the-exchange-has-vanished-and-we-re-getting-worried-f1fb9486771e ; https://www.reddit.com/r/Monero/comments/1mp00w0/ (2025-08-13) ; https://www.reddit.com/r/Monero/comments/1mt05ls/ (2025-08-17)
- Comparisons (competitor or sponsored; leads only): https://silentxmr.com/compare/ ; https://pro.edgex.exchange/en-US/news/article/btc-to-xmr-swap-services-2026 ; https://coinvast.io/articles/monero-delisting-tracker
- Monero addresses: https://docs.getmonero.org/public-address/ ; https://dev.thorchain.org/concepts/querying-thorchain.html
- Reference prices: https://api.coingecko.com/api/v3/simple/price?ids=monero,solana,bitcoin,usd-coin&vs_currencies=usd (2026-10-19 23:58 UTC)
