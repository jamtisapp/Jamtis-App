# Accounts: passkey, email + password + TOTP, sessions (part A)

Spec: `tasks/account-login-security.md` §1, the session/alert/anti-phishing/brute-force
parts of §2, §3 and the login half of §4. Code: `server/accounts.js`, schema
`openAccountsDb` in `server/db.js`, wiring in the marked `/api/account/*` block
of `server/index.js`, browser library `web/js/account-crypto.js`. Tests:
`test/accounts-*.test.mjs`. Part B (2FA on payouts, address allowlist, limits,
freeze) lives in `server/protections.js` under `/api/security/*` and calls the
functions in [For part B](#for-part-b).

**Off by default.** `XMRPAD_ACCOUNTS=on` turns it on. Off, every `/api/account/*`
path returns the same 404 body as any unknown route, no cookie is ever set, and
the only visible difference anywhere is `accounts: { enabled: false }` in public
`/api/health`.

## Design in one page

- **The account is a key.** The browser derives an Ed25519 *account key* from the
  recovery seed: `sha256("XPAD-ACCOUNT-V1" || seed)` as the private seed, the same
  per-domain pattern as the creator, referrer and NFT keys. The account record is
  keyed by its public key (`accountPk`, 64 hex). An account comes into existence
  only when the browser proves it holds that key (`key/login`), so nobody can
  attach 2FA, an email or a lockout to somebody else's key.
- **What is wrapped is the 32-byte recovery seed**, in the browser, with AES-256-GCM
  (`v1.<iv>.<ct>` base64url, AAD binds account and use). The server stores the blob
  and hands it back after a successful login. It never receives the seed, the
  password, the PIN, a PRF output or any key derived from them.
- **Three ways in**, all ending in the same seed in the browser:
  1. *Seed / key*: sign a server challenge with the account key. Max privacy.
  2. *Passkey* (WebAuthn, discoverable, user verification required). With the
     PRF extension the authenticator derives the wrap key. Without PRF, a PIN is
     stretched with Argon2id and mixed with a per-passkey server share released
     only after a valid assertion *and* the right PIN verifier (5 tries, then
     locked).
  3. *Email + password + TOTP*: Argon2id(password) → HKDF → wrap key + login
     verifier. TOTP is mandatory for this method (it must be on before email
     sign-in can be added, and cannot be turned off while it exists).
- **Sessions** are random 256-bit tokens in an `HttpOnly; SameSite=Strict; Path=/`
  cookie (`Secure` and the `__Host-` prefix on https), stored as SHA-256. Every
  login issues a new token and revokes any token the browser presented.
- **State-changing endpoints** need the cookie, the per-session CSRF header
  (`x-xmrpad-csrf`, an HMAC of the token under a server key), an allowed `Origin`,
  and `content-type: application/json`. Every POST, signed in or not, needs the
  allowed `Origin` and JSON.
- **Security changes** (passkey add/remove, TOTP on/off, recovery codes, email
  set/change/remove, password change, anti-phishing code) need a fresh second
  factor once the account has one (TOTP on or any passkey). Writing a wrapped-key
  blob (password set/change, passkey add) also needs a fresh account-key signature
  (`keyProof`), so a stolen session cookie cannot overwrite a backup with junk.
- **A separate database file** (`XMRPAD_ACCOUNTS_DB`, default `data/accounts.db`).
  Every table of the book is copied into the append-only ops log; logins are not
  money and must stay deletable (revoked sessions, used tokens, old ciphertexts).

## Data stored (the minimum)

| Table | Holds | Never holds |
|---|---|---|
| `accounts` | accountPk, a WebAuthn user handle (HMAC of pk), created time; email as AES-GCM ciphertext + HMAC lookup key + verified time (+ the same for a pending change and its effective time); password salt, KDF params, peppered slow hash of the verifier, the wrapped seed (sealed again under the server secret); TOTP secret (sealed) and last accepted step; anti-phishing code (sealed) | names, phones, IPs, user agents, the email or any secret in clear |
| `account_passkeys` | credential id, SPKI public key, COSE alg, sign counter, PRF flag, wrapped seed (sealed), PIN salt/params/peppered verifier hash/sealed server share/failure count, a label, created/last used | attestation, AAGUID, device data |
| `account_recovery_codes` | HMAC-SHA256 of each code (server key), used time | the codes |
| `account_sessions` | SHA-256 of the token, a public id, method (`key`/`passkey`/`passkey+pin`/`password`), created/last seen/expiry | the token, IP, user agent |
| `account_tokens` | SHA-256 of email-link tokens (verify, cancel change, unlock), kind, expiry, used | the token |
| `account_alerts` | kind, a small details object, time, read flag (last 200 per account) | addresses, emails |

Memory only (gone on restart): challenges (2 min, single use), PIN tickets,
rate-limit and lockout buckets (keys are HMACs under a per-process random key of
an email HMAC, an account key, or the rate limiter's own per-boot client
pseudonym; entries expire 6 h after last use), mail quotas.

`XMRPAD_ACCOUNT_SECRET` (>= 32 random bytes, hex or base64) is the root of every
server key: email sealing and lookup, sealing of blobs/TOTP/PIN shares, the
verifier pepper, CSRF, recovery-code hashing, fake salts. Losing it makes every
sealed field unreadable (users fall back to their seed); leaking it together
with the database gives the offline guessing described below.

## Argon2id parameters and the guessing cost

Browser KDF: **Argon2id v19, m = 64 MiB, t = 3, p = 1, 32-byte output**, 16-byte
random salt per account (`PASSWORD_KDF`). The server refuses weaker parameters
at setup (m >= 64 MiB, t >= 3); the browser library refuses weaker parameters
returned at login (a malicious server cannot downgrade them).

Measured on this machine (AMD Ryzen AI 5 340, Node 24.21; 3 runs each):

| What | Time per hash |
|---|---|
| Vendored hash-wasm (WASM, what browsers run), 64 MiB t=3 | 145 / 148 / 162 ms |
| Native `crypto.argon2` (what an attacker's CPU runs), 64 MiB t=3 | 99 / 107 / 130 ms |
| Server verifier hash, Argon2id 19 MiB t=2 p=1 | 20 / 21 / 21 ms |

Phones are typically 3-6x slower than this laptop core: ~0.5-1 s per login, which
is acceptable once per sign-in. The two implementations give identical output
(test V-ACC31).

Guess cost against the password backup (all of it is *inferred* from the
measurement and published hardware numbers, not measured on GPUs):

- CPU: ~10 guesses/s per core; a 64-core server ~600/s.
- GPU: memory-hard, so bounded by memory bandwidth. One guess moves about
  64 MiB × 3 passes × 3 (two block reads, one write) ≈ 0.6 GB; at ~1 TB/s a
  high-end consumer GPU does **at most ~1,700-2,000 guesses/s**, using 384 lanes of
  its 24 GB. We use 2,000/s per GPU below as the attacker's upper bound.

| Secret | Space | 1 GPU (2,000/s) | 100 GPUs |
|---|---|---|---|
| 4-digit PIN | 10^4 | 5 s | instant |
| 6-digit PIN | 10^6 | 8 min | 5 s |
| a leaked-password list | 10^7 | 1.4 h | 50 s |
| a big list with mangling rules | 10^9 | 5.8 days | 1.4 h |
| 8 random lowercase letters | 2.1×10^11 | 3.3 years | 12 days |
| 4 random diceware words | 3.7×10^15 | 58,000 years | 580 years |
| 5 random diceware words | 2.8×10^19 | 4.5×10^8 years | — |

(Full search; the expected time is half.) What it means: **Argon2id slows guessing;
it does not rescue a weak password.** Anything on a leaked list falls in hours to a
GPU. Four random words is the floor the UI should push; a password manager's 16+
random characters is out of reach.

Who can run this table at all:

- **Online** (anyone): no. Login needs the password *and* a TOTP or recovery code
  in the same request, with per-email and per-network delays and lockouts (below).
- **A copy of the database alone** (a leaked backup): no. Blobs are sealed under
  the server secret, and verifiers are peppered with it before the slow hash, so
  there is nothing to test a guess against.
- **The database plus `XMRPAD_ACCOUNT_SECRET`** (the server itself, or whoever owns
  it): yes, at the cost above. The PIN fallback is the weak spot: a 6-digit PIN
  falls in minutes to its holder. Use PRF passkeys or a real password.

## Passkeys without CBOR

- Registration: `attestation: 'none'`, `residentKey: 'required'`,
  `userVerification: 'required'`, algorithms EdDSA (-8), ES256 (-7) and RS256
  (-257, for older Windows Hello). The browser sends
  `response.getPublicKey()` (SPKI DER), `getPublicKeyAlgorithm()` and
  `getAuthenticatorData()`. The server checks clientData (`webauthn.create`,
  challenge, exact origin, not cross-origin), the authenticator data (rpIdHash,
  UP, UV, AT, credential id equal to the one sent) and that the SPKI key's
  coordinates appear in the signed COSE key at their fixed labels (-2/-3, or n for
  RSA). That last check ties the browser-reported key to what the authenticator
  signed, without a CBOR parser.
- Assertion: clientData `webauthn.get`, single-use challenge, exact origin,
  rpIdHash, UP (and UV for sign-in), signature over `authData || sha256(clientDataJSON)`
  via `node:crypto` (ES256 DER, Ed25519, RSA PKCS#1 v1.5).
- Sign counter: if either the stored or presented counter is non-zero, the
  presented one must be strictly greater; otherwise the assertion is refused and a
  `passkey-clone-suspected` alert is raised. **Authenticators that always report 0**
  (synced platform passkeys: iCloud Keychain, Google Password Manager, most
  Windows Hello) stay at 0 and are accepted; for them cloning is not detectable by
  counter, which is the platform's design (the credential is meant to be copied
  across the user's devices).
- Discoverable credentials only, so sign-in options carry no account hint
  (`allowCredentials: []`).
- `XMRPAD_PUBLIC_ORIGIN` sets the origin and the rpId (its hostname). Passkeys are
  bound to that host: a passkey made on the clearnet origin does not work on an
  `.onion` mirror (see open questions).

## Rate limits and lockouts

| Bucket | Keyed by | Delay | Lock | Unlock |
|---|---|---|---|---|
| `login-acct` | HMAC of the email (whether or not an account exists) | after 3 failures: 1, 2, 4 … 60 s | 10 failures → 1 h | email link (`unlock`), or a request whose TOTP / recovery code is right |
| `login-net` | rate limiter's per-boot client pseudonym | after 20: 1 … 30 s | 100 → 1 h | expiry only |
| `2fa` | account key | after 2: 1 … 30 s | 5 → 15 min | expiry, or the email link |
| `passkey-net`, `key-net` | client pseudonym | after 20: 1 … 30 s | 200 → 15 min | expiry |
| PIN | per passkey, in the database | — | 5 wrong PINs | email link, or remove and re-add the passkey |
| mail quotas | account / email HMAC / client | — | 6 transactional and 30 alert mails per account per hour, 3 stranger-triggered mails per address per hour, 20 per client per hour | — |

A delayed or locked request is refused before anything is checked (429 with
`retry-after`), so it costs the attacker a request and reveals nothing. While an
email bucket is locked, the password is only looked at when the same request's
second factor is right, and every failure reads the same. Anyone can lock an
email's password sign-in for an hour by failing ten times; passkey and seed
sign-in are unaffected, and the owner gets the unlock link.

## Email

Transport, no library: `XMRPAD_MAIL=spool` (default off mainnet; `.eml` files in
`XMRPAD_MAIL_SPOOL`, default `data/mail-spool`), `sendmail` (`XMRPAD_SENDMAIL` is
the binary, `XMRPAD_SENDMAIL_ARGS` a JSON array, default `["-i"]`; spawned with an
argument array, no shell, recipient last) or `off` (default on mainnet without
`XMRPAD_SENDMAIL`; email sign-in is refused). `XMRPAD_MAIL_FROM` sets From.
Addresses are validated strictly (no whitespace, no leading `-`, no quotes), and
header values are stripped of CR/LF. The spool holds plaintext addresses: it is
outgoing mail, meant for stagenet.

Every message ends with the account's anti-phishing code ("Your anti-phishing
code: …"), or says none is set, plus "xmrpad never asks for your recovery seed,
password or codes by email". Links use the fragment
(`/account.html#verify-email=<token>`) so tokens never reach server logs or
`Referer`.

## API

All bodies are JSON; every response is `{"success": true, "data": …}` or
`{"success": false, "error": "…", …extra}` with `content-type:
application/json`. "S" = needs the session cookie (and for POST, `x-xmrpad-csrf`).
Every POST needs `Origin: <XMRPAD_PUBLIC_ORIGIN>` and `content-type:
application/json`, else 403 / 415. Base64url (`b64u`) is unpadded. `keyProof` is
`{ challenge, signature }` from `key/challenge {purpose:'wrap'}` (see
`signAccountProof`). `secondFactor` is `{ totp }`, `{ recoveryCode }` or
`{ passkeyAssertion }` (from `2fa/challenge {action}`); it is required only when the
account already has a second factor, and a missing/wrong one answers **403
`{secondFactorRequired: true, action}`** (429 when the 2FA bucket is delayed).

Signing in sets the cookie and returns `{ accountPk, csrf, session: { id, method, expiresAt } }`
(called *SESSION* below). Keep `csrf` in memory; `GET me` returns it again.

| Endpoint | Request | Success `data` | Failures |
|---|---|---|---|
| `POST key/challenge` | `{ purpose: 'login' }` or `{ purpose: 'wrap' }` (wrap: S, no CSRF needed) | `{ challenge, expiresAt }` | 400, 401 |
| `POST key/login` | `{ accountPk, challenge, signature }` — Ed25519 over `sha256("XPAD-ACCOUNT-V1" 0x00 "login" 0x00 challengeBytes)`, hex | SESSION + `{ created }` (true the first time: the account now exists) | 401, 429 |
| `POST login/params` | `{ email }` | `{ salt, kdf: {alg,v,m,t,p} }` — a stable fake salt when no account | 400 |
| `POST login/password` | `{ email, verifier (64 hex), totp: '123456' }` or `{ …, recoveryCode }` | SESSION + `{ wrappedKey }` | 400 shape; **401 `that email, password or code is not right`**; 429 delay/lock |
| `POST recover/request` | `{ email }` | `{ message }` (always the same) | 400 |
| `POST unlock` | `{ token }` from the email | `{ unlocked: true|false }` | — |
| `POST email/verify` | `{ token }` | `{ verified: true, effectiveAt }` | 400 |
| `POST email/cancel` | `{ token }` from the old address's warning | `{ cancelled: true }` | 400 |
| `POST passkey/login/options` | `{}` | `{ challenge, expiresAt, rpId, timeout, userVerification: 'required', allowCredentials: [], extensions: { prf: { eval: { first } } }, prfSalt }` (b64u) | — |
| `POST passkey/login` | `{ credentialId, clientDataJSON, authenticatorData, signature, userHandle }` (b64u) | PRF: SESSION + `{ credentialId, prf: true, wrappedKey }`. PIN: `{ pinRequired: true, pinTicket, expiresAt, credentialId, pinSalt, pinKdf }` (no session yet) | 401 `{ why }`; 429 (`pinLocked`) |
| `POST passkey/pin` | `{ pinTicket, pinVerifier }` (ticket single use: each try needs a fresh assertion) | SESSION + `{ credentialId, prf: false, wrappedKey, pinShare }` | 401 `{ attemptsLeft }`; 429 `{ pinLocked }` |
| `GET me` (S) | — | `{ accountPk, csrf, session, createdAt, email: { set, pending: null|{confirmed, effectiveAt} }, password, totp, passkeys, secondFactor, recoveryCodesLeft, antiPhishingSet, unreadAlerts }` | 401 |
| `GET sessions` (S) | — | `[{ id, method, createdAt, lastSeenAt, expiresAt, current }]` | 401 |
| `POST sessions/revoke` (S) | `{ id }` | `{ revoked }` | |
| `POST logout` (S) | `{}` | `{ loggedOut: true }` (cookie cleared) | |
| `POST logout-all` (S) | `{}` | `{ revoked: n }` (all sessions, this one too) | |
| `POST totp/setup` (S) | `{}` | `{ secret (base32), otpauthUri, periodSec: 30, digits: 6, window: 1, algorithm: 'SHA1' }` | 409 already on |
| `POST totp/enable` (S) | `{ code, secondFactor? }` | `{ enabled: true, recoveryCodes? }` — 10 codes, shown once, only when the account had none | 400, 403, 409 |
| `POST totp/disable` (S) | `{ secondFactor }` | `{ enabled: false }` | 403, 409 while email sign-in exists |
| `POST recovery-codes/regenerate` (S) | `{ secondFactor }` | `{ recoveryCodes }` (replaces all) | 403, 409 |
| `POST email/setup` (S) | first time: `{ email, salt, kdf, verifier, wrappedKey, keyProof, secondFactor }`; change: `{ email, secondFactor }` | `{ message }` (same whether or not the address is taken) | 400, 401 keyProof, 403, 409 TOTP not on, 503 mail off |
| `POST email/cancel-pending` (S) | `{}` | `{ cancelled: true }` | |
| `POST email/remove` (S) | `{ secondFactor }` | `{ removed: true }` (email, password and blob deleted) | 403 |
| `POST password/change` (S) | `{ salt, kdf, verifier, wrappedKey, keyProof, secondFactor }` | `{ changed: true }` | 400, 401, 403, 409 |
| `POST passkey/register/options` (S) | `{}` | `{ challenge, expiresAt, rp, user: { id, name, displayName }, pubKeyCredParams, timeout, attestation: 'none', authenticatorSelection, excludeCredentials, extensions: { prf }, prfSalt, pinShare, pinKdf }` | |
| `POST passkey/register` (S) | `{ credentialId, clientDataJSON, authenticatorData, publicKey, publicKeyAlgorithm, label, prf: bool, wrappedKey, keyProof, pin?: { salt, kdf, verifier }, secondFactor? }` | `{ id, prf, recoveryCodes? }` | 400 `{ why }`, 401, 403, 409 duplicate |
| `GET passkeys` (S) | — | `[{ id, label, unlock: 'prf'|'pin', pinLocked, createdAt, lastUsedAt }]` | |
| `POST passkey/remove` (S) | `{ id, secondFactor }` | `{ removed: true }` | 403, 404 |
| `POST 2fa/challenge` (S) | `{ action }` (account changes: the action names above, e.g. `'passkey-add'`) or `{ digest }` (64 hex, part B) | `{ challenge, expiresAt, rpId, timeout, userVerification: 'preferred', allowCredentials, digest }` | 400 |
| `POST anti-phishing` (S) | `{ code (3-32 chars), secondFactor? }` | `{ set: true }` (never returned later) | 400, 403 |
| `GET alerts?limit=50` (S) | — | `[{ id, kind, details, createdAt, read }]` newest first | |
| `POST alerts/read` (S) | `{ upTo? }` | `{ marked }` | |

Step-up action names: `passkey-add`, `passkey-remove`, `totp-enable`, `totp-disable`,
`recovery-codes`, `email-set`, `email-remove`, `password-change`, `anti-phishing`.

UI flows, in order:

- **New user, passkey**: generate seed → `accountKeyFromSeed` → `key/challenge` +
  `key/login` → `passkey/register/options` → `navigator.credentials.create` →
  if `prfEnabled`, get the PRF output (from create's results, or one local `get()`
  with the same `prfSalt`) → `prfWrapKey` → `wrapSecret(seed, wrapContext.passkey(pk, credId))`;
  else ask a PIN → `derivePinKeys(pin, salt, pinShare)` → wrap → `passkey/register`
  with `keyProof`. Show the recovery codes once.
- **Sign in, passkey**: `passkey/login/options` → `get()` → `passkey/login` →
  PRF: unwrap with the PRF output; PIN: ask PIN → `derivePinKeys(pin, pinSalt, ?)`
  gives the verifier first → `passkey/pin` → unwrap with the returned `pinShare`.
- **Email**: (signed in) `totp/setup` → show `otpauthUri` → `totp/enable` (codes
  shown once) → `newSalt` + `deriveLoginKeys` → `wrapSecret(seed, wrapContext.password(pk))`
  → `email/setup` with `keyProof` and `secondFactor` → user opens the link → page
  calls `email/verify`.
- **Sign in, email**: `login/params` → `deriveLoginKeys(password, salt, kdf)` →
  `login/password` with the TOTP code in the same request → `unwrapSecret`.
- Pages that load `account-crypto.js` must use this CSP (adds only
  `'wasm-unsafe-eval'` to the house policy; test V-ACC32 enforces it both ways):
  `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'`

## For part B

`server/accounts.js` exports module-level functions bound to the running
service (no-ops when accounts are off):

```js
import { verifySecondFactor, secondFactorChallenge, alert, hasSecondFactor, sessionFromRequest, requireSession } from './accounts.js'

await verifySecondFactor(accountPk, factor, boundDigestHex)
// factor: { totp } | { recoveryCode } | { passkeyAssertion: { credentialId, clientDataJSON, authenticatorData, signature } }
//         or the header string: '123456', 'abcd-efgh-ijkl', or JSON of the object form.
// boundDigestHex: 64 lowercase hex. A passkey assertion must answer a challenge from
//   secondFactorChallenge(accountPk, boundDigestHex) (or POST /api/account/2fa/challenge {digest});
//   TOTP and recovery codes cannot carry a binding but work exactly once each.
// -> { ok: true, method: 'totp'|'recovery-code'|'passkey' }
//  | { ok: false, reason: 'missing'|'wrong'|'locked'|'no-account'|'bad-digest'|'accounts-disabled', retryAfterSec? }
alert(accountPk, kind, details)   // in-app + email; kind like 'withdrawal-requested'; details small, no secrets
hasSecondFactor(accountPk)        // TOTP on or any passkey
sessionFromRequest(req)           // { accountPk, sessionId, method } | null (no CSRF check)
requireSession(req)               // same, but enforces Origin + CSRF; throws AccountError(401/403)
```

Failures share the `2fa` bucket (delay after 2, lock after 5 for 15 min) with
account-page step-ups and password-login codes.

**Wiring.** `createServer` (`server/index.js`) attaches `verifySecondFactor`
and `alert` to `book.protections` whenever both exist. The account a
payout's proof is checked against is the account key the op's signing key is
**linked** to (part B, `docs/account-protections.md` section 9): a TOTP code
or passkey of this account authorises ops signed by its linked note,
creator, referrer and NFT keys. The email change stays here (second factor,
24 h, cancel link); part B has no email path of its own.

## Linking and privacy

Logging in with an account links nothing: the account key never signs an
op, and the server cannot tell which note keys are yours. **Turning money
protections on does link them**, by your choice: the browser signs a link
statement (with both the note key and the account key) for each key it knows
and for every new note from then on, so the book can gate them. From that
moment the operator, and anyone who obtains the book database, its
append-only ops log or a backup, can see which notes, markets launched,
referrals and characters belong to one account; unlinking stops the gating
but does not erase the history. The links are stored in the book database,
not in this one; this database holds the same account key next to your
email (sealed). Only if both databases leak **together with**
`XMRPAD_ACCOUNT_SECRET` can an email be tied to the linked trading history.
No public API returns links. Seed-only use, or an account without
protections, keeps today's unlinkability.

## Threat model

| Layer | Protects against | Does not protect against |
|---|---|---|
| Seed wrapped in the browser | the server, its operator, a database thief reading the seed | malicious JavaScript served by a compromised server (it can read the seed as the user types); malware on the device |
| Argon2id 64 MiB + server pepper/sealing | offline guessing from a leaked database alone; fast GPU guessing | the server owner (DB + secret) guessing weak passwords and short PINs (table above) |
| TOTP mandatory for email sign-in, one use per code | stolen/reused/phished passwords alone; replay of a seen code | real-time phishing that relays the password and a live code (passkeys resist this; TOTP does not) |
| Recovery codes (hashed, single use) | lost authenticator | codes stored next to the password |
| Passkeys (UV, rpId/origin, counters) | phishing on another origin; replayed assertions; cloned counting authenticators | cloned synced passkeys (counter 0); a compromised platform account (iCloud/Google) syncing them |
| PIN fallback | someone holding the device without the PIN (online, 5 tries per assertion) | the server owner guessing a short PIN offline |
| Sessions (HttpOnly, Strict, hashed, rotated, idle 365 d / absolute 400 d) | XSS reading the token, cross-site requests, session fixation, a DB thief using tokens | XSS acting inside the page while it runs (it can call the API with the CSRF value from `me`) |
| CSRF header + Origin + JSON | cross-site forms and fetches, login CSRF | a same-origin XSS |
| Step-up + key proof on security changes | a stolen session changing 2FA, email, passkeys or overwriting the backup | an attacker who has both the seed and a second factor |
| Email change: 2FA + 24 h + old-address warning + cancel link | silent email takeover | an attacker who also controls the old mailbox for 24 h |
| Generic answers, fake salts, dummy hashing | account existence probing by response or (coarse) timing | someone who can send mail to the address and see if a message arrives (mail is the only signal, and only to the owner) |
| Throttle (HMAC keys, memory, 6 h) | password spraying, credential stuffing from one address, code guessing | a large botnet spread over many addresses (each email still locks at 10) ; lockout used as a denial of password sign-in (passkey/seed still work) |
| Anti-phishing code | fake "xmrpad" emails | a compromised server (it knows the code) |

Account protections for money (2FA on payouts, allowlist delay, limits, freeze)
are part B.

## Defaults

See `docs/decisions-defaults.md` rows AC-1 to AC-8. Environment:

| Variable | Default | Meaning |
|---|---|---|
| `XMRPAD_ACCOUNTS` | off | `on` enables everything here |
| `XMRPAD_ACCOUNT_SECRET` | — (required) | >= 32 random bytes, hex or base64; missing = accounts stay off |
| `XMRPAD_PUBLIC_ORIGIN` | `http://localhost:$PORT` | origin and rpId; mainnet requires https |
| `XMRPAD_ACCOUNTS_DB` | `data/accounts.db` | the accounts database file |
| `XMRPAD_MAIL` | `spool` off mainnet, `off` on mainnet; `sendmail` when `XMRPAD_SENDMAIL` is set | transport |
| `XMRPAD_MAIL_SPOOL`, `XMRPAD_SENDMAIL`, `XMRPAD_SENDMAIL_ARGS`, `XMRPAD_MAIL_FROM` | `data/mail-spool`, —, `["-i"]`, `xmrpad <no-reply@host>` | transport details |

## Vendored Argon2id

| | |
|---|---|
| File | `web/vendor/hash-wasm-4.12.0-argon2.umd.min.js` (29,467 bytes) |
| Package | hash-wasm 4.12.0, `dist/argon2.umd.min.js` |
| Source | https://registry.npmjs.org/hash-wasm/-/hash-wasm-4.12.0.tgz |
| Tarball integrity | `sha512-+/2B2rYLb48I/evdOIhP+K/DD2ca2fgBjp6O+GBEnCDk2e4rpeXIK8GvIyRPjTezgmWn9gmKwkQjjx6BtqDHVQ==` (equals the registry's `dist.integrity`) |
| File sha256 | `dcec617a2e1b700fa132d1583a186cb70611113395e869f2dd6cc82b415d3094` — **identical** to the registry file (verified 18 Oct 2026; nothing replaced) |
| SRI (used when loading) | `sha384-tP0Wy54CKmng7i9EoTlPySD0hBx6Octj0VS6MfwlnUu111MPa+JLm0CCbep6XJ1W` |
| Licence | MIT, © 2020 Dani Biró — `web/vendor/hash-wasm.LICENSE` (byte-identical to the package's LICENSE) |
| Credit | hash-wasm by Dani Biró, https://github.com/Daninet/hash-wasm |

The UMD build embeds its WebAssembly as base64 and compiles it at runtime, which
is why pages using it need `'wasm-unsafe-eval'` (and nothing broader). Pinned by
sha256 in `test/accounts-crypto.test.mjs`.

## Test results (pass/fail)

Run: `node --import ./test/setup.mjs --test test/accounts-*.test.mjs` — 18 Oct 2026.

| Id | Attack / property | Test | Result |
|---|---|---|---|
| V-ACC0 | flag off changes nothing; fails closed without secret / https on mainnet; health shows only `enabled` | accounts-flag | pass |
| V-ACC1 | key login: forged, replayed or cross-purpose proofs | accounts-session | pass |
| V-ACC2 | cookie flags; token stored only hashed | accounts-session | pass |
| V-ACC3 | session fixation: token not rotated at login / planted token adopted | accounts-session | pass |
| V-ACC4 | idle and absolute expiry | accounts-session | pass |
| V-ACC5 | session list, revoke, log out, log out everywhere; no cross-account revoke | accounts-session | pass |
| V-ACC6 | missing/wrong CSRF header on every session POST; foreign/missing Origin and non-JSON on every POST | accounts-session | pass |
| V-ACC7 | any HTML or echoed markup from the account API (XSS) | accounts-session | pass |
| V-ACC8 | email sign-in end to end; stolen session writing a backup without key proof; weak KDF | accounts-password | pass |
| V-ACC9 | email/verifier/TOTP/recovery codes in clear at rest; email returned by any GET | accounts-password | pass |
| V-ACC10 | account-existence probing: params, login, recover, setup identical; timing medians within tolerance | accounts-password | pass |
| V-ACC11 | repeated passwords from a list against one account; right password while locked | accounts-password | pass |
| V-ACC12 | lockout lifted by email link (single use) or valid second factor | accounts-password | pass |
| V-ACC13 | credential stuffing across many addresses from one network address | accounts-password | pass |
| V-ACC14 | email change takeover: needs 2FA, 24 h delay, old address warned, cancel link | accounts-password | pass |
| V-ACC15 | anti-phishing code in every email; set needs 2FA; never returned | accounts-password | pass |
| V-ACC16 | TOTP code reuse; ±1 step window | accounts-totp | pass |
| V-ACC17 | recovery-code reuse; ten, hashed, regenerate replaces | accounts-totp | pass |
| V-ACC18 | second-factor guessing bounded (delay, lock) | accounts-totp | pass |
| V-ACC19 | security changes need the second factor once enabled | accounts-totp | pass |
| V-ACC20 | ES256 + EdDSA, several passkeys, second needs the first | accounts-passkey | pass |
| V-ACC21 | wrong rpId / origin / type, missing UV or UP, swapped public key, wrong credential id | accounts-passkey | pass |
| V-ACC22 | challenge reuse, expiry, cross-purpose, 2FA binding to digest | accounts-passkey | pass |
| V-ACC23 | sign-counter regression (cloning) refused + alert; zero-counter authenticators accepted | accounts-passkey | pass |
| V-ACC24 | PIN fallback: no blob/session before PIN, ticket single use, 5-try lock | accounts-passkey | pass |
| V-ACC25 | one account's passkey used for another | accounts-passkey | pass |
| V-ACC26 | progressive delay schedule and lock | accounts-ratelimit | pass |
| V-ACC27 | bucket keys salted HMACs, expire within hours | accounts-ratelimit | pass |
| V-ACC28 | no address or email in the database, logs or bucket keys | accounts-ratelimit | pass |
| V-ACC29 | spool transport | accounts-mail | pass |
| V-ACC30 | sendmail without a shell; option/header injection via the address | accounts-mail | pass |
| V-ACC31 | browser crypto: Argon2id equals native; wrap/unwrap; downgrade refused; PIN share; PRF; account key accepted by the server | accounts-crypto | pass |
| V-ACC32 | CSP: `'wasm-unsafe-eval'` only (and always) on pages loading account crypto | accounts-crypto | pass |
| — | offline brute force of the encrypted backup | computed above | documented, not a test |
| V-LINK10..18 | parts A + B together: wiring, real TOTP on payouts, linked and birth-linked keys, unlink, freeze, no link leaks | accounts-protections-e2e | pass (see docs/account-protections.md section 10) |

## Open questions

1. TOTP is mandatory for email sign-in (default). Say if password-only email
   sign-in should be allowed.
2. `.onion` mirror: passkeys are bound to one rpId. A second origin needs its own
   passkeys (allowed by WebAuthn, not wired: `XMRPAD_PUBLIC_ORIGIN` is one value).
3. Losing every second factor *and* the recovery codes leaves only the seed, and
   2FA cannot be removed without a factor. There is no operator reset (the safe
   default); say if one is wanted (it would need a long delay and alerts).
4. No account deletion endpoint yet (sessions, passkeys, email can each be
   removed). Add `account/delete` with step-up?
5. ~~Part B maps money operations to an account by the account key's own
   signature~~ Resolved (F-LINK2): keys are linked to the account by a
   statement both keys sign, opt-in when protections are turned on; see
    [Linking and privacy](#linking-and-privacy). R-LINK3 is now resolved:
    removing the last second factor is refused while part B still requires
    one, including its 24-hour disable wait. Add another factor first or wait
    for payout 2FA to actually turn off before removing the last one.
6. Mainnet mail: spool is stagenet-only in practice; mainnet needs a local MTA
   (`XMRPAD_SENDMAIL`), which means the operator's mail host sees addresses.
