# Project links and art hardening

Spec: `tasks/project-links-and-art.md`. Code: `shared/links.js` (the rules,
loaded by the book and the browser), `server/project-links.js` (history and
edits), `server/identity.js` (launch links), `server/book.js`
`submitLinksUpdate` / `linksView` / `decorate`, routes in `server/index.js`,
`server/media.js` (art stripping and fetch-by-URL), `web/js/create.js`,
`web/js/project-links.js`, `web/js/links-view.js`. Tests:
`test/links.test.js`, `test/links-update.test.js`, `test/media-strip.test.js`,
`test/media-ssrf.test.js`, `test/media.test.js`, `test/protections-bypass.test.mjs`
(V-PROT0/V-PROT1 inventory).

## 1. Which links, and the rules

Four optional links: **Website, X, Telegram, GitHub**. One module,
`shared/links.js`, decides validity and the stored form for both the create
form and the book (served at `/shared/links.js`), so they cannot disagree.

Common to all four (refused with a sentence the creator can act on):

- longer than 300 characters (input) or 255 (stored, one op string);
- any character outside printable ASCII, including spaces. This refuses every
  IDN homograph, mixed-script host, fullwidth dot, zero-width joiner and
  right-to-left override at once, because none of them can be written in
  ASCII;
- `<>"'\`\\{}|^`;
- percent-escapes that hide a separator or a control: `%2f %5c %2e %25 %00-%1f %7f`,
  and any `%` not followed by two hex digits;
- any scheme but `https` (and `http` for `.onion`): `javascript:`, `data:`,
  `vbscript:`, `file:`, `ftp:`, `blob:`, `mailto:`...;
- a `user@` part (`https://x.com@evil.test/`), a port other than the scheme's
  own, `./` or `../` segments, a path starting with `//`.

The book parses links itself with one grammar instead of the WHATWG URL
parser, whose IPv4, IDN and backslash rules differ between implementations.

| field | accepted | canonical |
|---|---|---|
| X | `@handle`, `x.com/handle`, `twitter.com/handle` (+ `www.`/`mobile.`, http or https, trailing slash, query and fragment dropped) | `https://x.com/<handle lowercased>` |
| Telegram | `@name`, `t.me/name`, `telegram.me/name` | `https://t.me/<name lowercased>` |
| GitHub | `github.com/<owner>[/<repo>]`, `.git` dropped | `https://github.com/<owner>[/<repo>]`, lowercased |
| Website | `https://<public domain>[/path?query#fragment]`; `.onion` (bare, `http://` or `https://`) | scheme and host lowercased, `:443` dropped, path kept as written; bare onion becomes `http://<onion>` |

Name rules: X handle 1-15 of `[A-Za-z0-9_]`; Telegram 5-32 of
`[A-Za-z0-9_]`, starting with a letter, not ending with `_`, no `__`; GitHub
owner 1-39 letters, digits and single inner hyphens, repo 1-100 of
`[A-Za-z0-9._-]` and not `.`/`..`. Site pages that are not accounts are
refused (`x.com/home`, `t.me/joinchat`, `github.com/settings`, ...).
**Telegram invite links (`t.me/+...`, `t.me/joinchat/...`) are refused**: an
invite can be revoked and reissued pointing anywhere, silently.

Website host: at least two labels, each a valid LDH label, a letters-only TLD
(so no IPv4 in any notation: `127.0.0.1`, `2130706433`, `0177.0.0.1`,
`0x7f.1`, `127.1`; no `[::1]`), no `xn--` label anywhere, no trailing dot, no
empty label, not `localhost`/`.local`/`.internal`/`.lan`/`.home`/`.corp`/`.arpa`/`.invalid`.
`.onion`: exactly 16 or 56 base32 characters, no subdomain, as the form has
always accepted. Plain `http://` is refused for every other host.

`identity.js` keeps its old `safeLink` for the other identity link keys
(`discord`, `onion`, `docs`); the create page does not offer them.

## 2. Launch links and the commitment

At launch, links are part of the identity, and `identityHash` (the
`metadataHash` in every receipt) commits to them exactly as before. The
change is backward compatible:

- `identityBytes` is untouched: same key order, same length-prefixed bytes.
  An identity whose links were already canonical hashes to the same value
  (golden hash in `test/links.test.js`).
- Stored identities are read back with `JSON.parse`, never re-validated, so
  an old market whose website is `http://...` or 260 characters long still
  loads and still verifies; only new launches meet the stricter rules.
- `identity.links` is **never rewritten** after launch. It is the commitment.

## 3. Changing links after launch: LINKS_UPDATE (opcode 24)

```
header  "XPAD" | version 1 | network | opcode 24
body    assetId(32) ownerPk(32) nonce(32) notAfterHeight(u64)
        website(len+bytes) x(len+bytes) telegram(len+bytes) github(len+bytes)
sig     ed25519 over sha256("XPAD-SIG-V1" || header || body)
```

- The op carries the **whole new set**; an empty string removes that link.
- Each string must already be canonical; the book refuses anything else
  (`the telegram link must be signed in its canonical form: ...`). So the
  signature covers exactly what is stored and shown.
- `notAfterHeight` is mandatory (zero refused at encode and decode) and at
  most 720 blocks ahead (the claim cap). The nonce is single-use per key;
  the op digest is single-use.
- Signed by `ownerPk`, which must be the key that holds the market's creator
  role **now** (`book.activeCreatorPk`): the launch key until a handover takes
  effect (`server/creator-transfer.js`: offer, accept, 48 h), then the new key.
  A market that published no creator key has no one who can change its links.
- The art (logo, banner) is not in the op. Art stays as launched.
- Old ops are unchanged: no existing layout gained a byte (golden hashes of
  ten existing op kinds in `test/links-update.test.js`), and the decoder only
  gained a new branch for opcode 24.

Route: `POST /api/token/links` (body: op hex; header `x-xmrpad-second-factor`
when needed). Errors: 400 bad/non-canonical link, 403 not the creator role /
second factor / frozen, 404 no market, 409 replay / expired / nothing changed /
no creator key, 429 rate limit.

### Gating by account protections

`OP_CLASS[LINKS_UPDATE] = 'spend'` (`server/protections.js`): it moves no
money, but swapping a project's Telegram for a scam group is exactly what a
stolen creator key would do, so it is gated like a spend:

- the creator key's account is **frozen**: refused, even with a valid factor;
- the account has the **second factor** on: the proof in
  `x-xmrpad-second-factor`, bound to this op's digest, is required; a proof
  for another op is refused (and recorded in `prot_proofs`);
- a creator key **linked** to an account is gated by that account (the proof
  is the account's);
- the in-transaction re-check (`assertSpend`) applies, like every spend.

It is in the V-PROT0 inventory (`MONEY_ROUTES` in
`test/protections-bypass.test.mjs`), so V-PROT1 runs it over HTTP with no
proof, another op's proof, the right proof and frozen. The team allowlist
(`server/allowlist.js`) refuses it from a key not on the list in a dry run.

### Rate limit

At most **3 changes per market in any rolling 24 h** (`LINKS_UPDATE_MAX_PER_WINDOW`,
`LINKS_UPDATE_WINDOW_MS` in `server/project-links.js`), by the book's clock.
The fourth is 429. It bounds history churn by a hijacked key; the cost is that
an owner racing a thief who used all three has to wait out the window, while
the page already shows the thief's change as recent (residual risk, ledger
R-LINKS1).

### History

`market_link_events`: one row per change, append-only (UPDATE and DELETE
abort by trigger), tracked by the operations log (`links.update.create`).
Each row: old set, new set, time, height, signer, op digest, and the signed
op itself, so anyone can re-verify every change.

### What the API shows

| where | field | meaning |
|---|---|---|
| `/api/tokens`, `/api/token` | `links` | the links shown now: the newest change, or the launch links |
| | `linksChangedAt` | ms of the newest change, `null` if never changed |
| | `linksChanges` | number of changes since launch |
| | `identity.links` | the launch links (the commitment; unchanged) |
| `/api/token` | `linkHistory` | every change: `{ old, new, at, height, signerPk, opDigest, op }` |
| `/api/token/links` | all of the above plus `launchLinks`, `maxChangesPerWindow`, `windowMs`, `now`, `note` | |

## 4. On the page

- **Create** (`web/create.html`, `web/js/create.js`): X, Telegram and GitHub
  fields beside Website, checked with `shared/links.js` before the step can be
  left and again before sending; the canonical forms are sent.
- **Project page** (`web/token.html` `#projectlinks`, `web/js/project-links.js`):
  each link as its full address in text with the real host in bold,
  `target="_blank" rel="noopener noreferrer nofollow" referrerpolicy="no-referrer"`;
  a link that is not canonical is shown as `code`, never as a link. Under them:
  "These links leave xmrpad... that site sees your IP address unless you use
  Tor". Then "Links changed N hours ago" (a warning box for 72 h after a
  change) and the change history (open by default while recent). The browser
  holding the creator role gets a form: canonicalise, show the diff, ask
  twice, sign, send; the second-factor prompt is the existing one in `core.js`.
- The crowdfund panel (`web/js/trade.js`) shows the current website.

## 5. For the World stall card (another team's files)

The stall card lives in `web/world*` and `web/js/moneritar-world.js`, which
this change does not touch. Everything it needs is already in the API it
reads:

- `GET /api/tokens` (and `/api/token?asset=`) carry `links` (the links to show
  now, canonical, keys `website` `x` `telegram` `github`, each optional),
  `linksChangedAt` and `linksChanges`. **Use `links`, not `identity.links`**:
  `identity.links` is the launch record and goes stale after a change.
- To render safely: import `isCanonical` and `linkHost` from `/shared/links.js`;
  only make an `<a>` when `isCanonical(field, url)` is true; show the host as
  text; use `target="_blank" rel="noopener noreferrer nofollow" referrerpolicy="no-referrer"`;
  say the link leaves xmrpad.
- If `linksChangedAt` is within 72 h, show "links changed N hours ago" (the
  wording helper is `changedLine` in `web/js/links-view.js`, no imports, no DOM).

## 6. Art hardening (`server/media.js`)

Art is not re-encoded (no image library, no dependency). Instead
`stripMetadata` walks the **container only** and never decodes a pixel; image
data segments are copied byte for byte (tested by comparing them before and
after, and the PNG data still inflates).

| format | kept | dropped | refused |
|---|---|---|---|
| PNG | IHDR PLTE tRNS gAMA cHRM sRGB IDAT IEND; APNG acTL fcTL fdAT | tEXt zTXt iTXt eXIf tIME **iCCP** pHYs sBIT and every other ancillary chunk | bad signature or CRC; IHDR not first; bad IHDR fields; duplicate critical chunks; PLTE/tRNS/gAMA/cHRM/sRGB out of order; IDATs not consecutive; no IDAT; unknown critical chunk; any byte after IEND |
| JPEG | SOF (one), DHT DQT DRI DAC, SOS + scans, EOI; APP0 rebuilt as bare JFIF **without thumbnail**; APP14 `Adobe` (12 bytes) | APP1 (EXIF, XMP), APP2 (ICC), APP13 (IPTC), all other APPn, COM, JFXX | scan before SOF; two SOFs; zero height (DNL); DNL/DHP/EXP/TEM/JPGn/stray RST; any segment running past the end; any byte after EOI (JPEG+ZIP) |
| WebP | VP8X (ICC/EXIF/XMP flags cleared, reserved bits zero), ANIM, ANMF (rebuilt from ALPH/VP8/VP8L sub-chunks), ALPH, VP8, VP8L | ICCP, EXIF, XMP, unknown chunks (top level and inside frames) | RIFF size not equal to the file (truncation or appended data); extra chunks in a simple WebP; missing or repeated image; image size not the canvas; chunk past its end |
| GIF | header, screen descriptor, colour tables, graphic control blocks, image blocks; NETSCAPE2.0/ANIMEXTS1.0 loop count rebuilt to its 3 bytes | comment, plain text (with its graphic control), every other application extension (XMP, ICC...) | unknown block or extension; bad LZW code size; data past the end; no frame; any byte after the trailer |

Decisions: **iCCP / APP2 ICC / WebP ICCP dropped** (profiles carry
device and vendor strings; cost: a wide-gamut image is shown as sRGB);
**APP14 Adobe kept** (CMYK/YCCK decode needs its transform flag);
**JFIF kept, thumbnail removed**; **NETSCAPE loop kept** (animation would
otherwise play once). Dimensions are checked from the header against the kind
(logo 512x512, banner 1500x500), every GIF frame and WebP frame too, before
anything else; nothing is ever decompressed, so a decompression bomb has
nothing to inflate. `store()` also refuses a declared type or a **file name
extension** that does not match the magic bytes (`.png.html`, a PNG named
`.gif`), stores only the stripped bytes, and hashes what it stores.

Not covered: uploaded **character** art (`server/characters.js`) still stores
its bytes as uploaded (another team's file; open question). Pixel-level
steganography is untouched by design.

### Fetch by URL (SSRF)

`ingestUrl` never lets the network library resolve or redirect on its own:

1. URL: `https://` only, at most 2048 characters, and the Website rules above
   (no userinfo, port 443 only, no IP literal in any notation, no punycode, no
   trailing dot, no encoded slash). `.onion` is refused: **the book cannot
   reach onion addresses** (it has no Tor client; `server/probe.js` says the
   same).
2. DNS: `dns.lookup(name, { all: true })`; **any** answer that is private or
   internal refuses the name: `0/8 10/8 100.64/10 127/8 169.254/16 172.16/12
   192.0.0/24 192.0.2/24 192.88.99/24 192.168/16 198.18/15 198.51.100/24
   203.0.113/24 224/4 240/4`, `:: ::1 fc00::/7 fe80::/10 fec0::/10 ff00::/8
   100::/64 2001:db8::/32 2001::/32 (Teredo)`, the IPv4-compatible `::/96`,
   and the IPv4-mapped `::ffff:0:0/96`, NAT64 `64:ff9b::/96` and 6to4
   `2002::/16` forms of a private IPv4; `64:ff9b:1::/48`. Unparseable is
   private.
3. Connect: to the checked address only (`lookup` pinned, no second DNS query,
   so a rebinding answer cannot swap it), TLS name and Host header the name,
   port 443, `agent: false`, no cookies or credentials.
4. Redirects: not followed by the library; at most 2, each re-checked through
   steps 1-3.
5. Caps: one time budget for the whole fetch (default 8 s, DNS included);
   `content-length` over the kind's limit refused before reading; the body is
   counted while streaming and the connection dropped the moment it passes the
   limit; a `content-type` that is not one of the four image types refused.
6. The bytes then go through `store()`: magic bytes, declared type, stripping.

Tests inject a stub resolver and a stub transport: rebinding (public first,
private second: one lookup, connected to the public address), redirect to an
internal name, to an IP, to http, to `file:`, a third hop; endless body; slow
host; and the default https transport's options (pinned lookup, servername).
**Not run against a live TLS server**: no certificate tooling without a
dependency; the default transport's options are asserted instead.

`Media` is not wired to any HTTP route today (nothing calls `store` or
`ingestUrl` outside tests); the hardening is in place for when it is.

## 7. Pass/fail (2026-10-18)

| vector | attack | result | test |
|---|---|---|---|
| V-LINKS1-3 | lookalike/odd spellings of X, Telegram, GitHub; reserved paths; invite links | **pass** | links.test.js |
| V-LINKS4 | script schemes, http, userinfo, ports, IP literals, private names | **pass** | links.test.js |
| V-LINKS5 | homographs: Cyrillic, punycode, fullwidth, zero-width, RTL override | **pass** | links.test.js |
| V-LINKS6 | encoded slashes/dots/NUL, double-encoding, backslash, dot segments, markup | **pass** | links.test.js |
| V-LINKS7 | very long input | **pass** | links.test.js |
| V-LINKS8 | edit rewrites the launch identity, its hash or the art | **pass** (unchanged) | links-update.test.js |
| V-LINKS9 | stranger, other market's creator, replay, nonce reuse, expired, far expiry | **pass** | links-update.test.js |
| V-LINKS10 | non-canonical / script / lookalike link signed in | **pass** | links-update.test.js |
| V-LINKS11 | churn past 3 per 24 h | **pass** (429) | links-update.test.js |
| V-LINKS12 | old creator after a handover; new creator before it takes effect | **pass** | links-update.test.js |
| V-LINKS13 | rewrite or delete the history | **pass** (append-only, oplog-tracked) | links-update.test.js |
| V-LINKS14 | second factor missing / for another op | **pass** | links-update.test.js, protections-bypass V-PROT1 |
| V-LINKS15 | frozen account; linked creator key | **pass** | links-update.test.js |
| V-ART1-8 | metadata, polyglots, truncation, CRC, order, bombs, per format | **pass** | media-strip.test.js |
| V-ART9 | type spoofing by declared type and file name | **pass** | media-strip.test.js |
| V-SSRF1-6 | private ranges, odd IP literals, mixed answers, rebinding, redirects, size and time | **pass** | media-ssrf.test.js |
| — | stripped JPEG/WebP decoded by a real decoder | **not run**: fixtures are structurally exact containers; only PNG and GIF fixtures are real images | — |
| — | page rendering of links and history in a browser | **not run in a browser**: wording helpers tested in Node | links-update.test.js (HTTP), links-view helpers |
