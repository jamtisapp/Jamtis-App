# Social layer: accounts, identities, chat

Self-contained, so it can run on xmrpad (the Monero side) where people have no Solana
wallet. Entry point: `handleSocial(req, res, url, { body, limit, respond })` in
`server/social.mjs`, behind `V2_SOCIAL_ENABLED=1`.

## Accounts and identity sources

An **account** (`acc_` + 16 hex) owns the profile and chat messages. It is never a
wallet address. **Identities** attach to it (`server/social/identity.mjs`):

| source     | sign in | proof                                          | file                  |
|------------|---------|------------------------------------------------|-----------------------|
| `telegram` | yes     | Login Widget hash, keyed with SHA256(bot token)| `sources/telegram.mjs`|
| `solana`   | yes     | signMessage over a one-time server challenge   | `sources/keys.mjs`    |
| `xmrpad`   | yes     | ed25519 hex key over the same challenge (off: `SOCIAL_XMRPAD_KEYS=1`) | `sources/keys.mjs` |
| `x`        | no      | one-time code in a tweet (<24 h) or the bio    | `sources/x.mjs`       |

Rules: one identity per account per source; an identity belongs to one account; every
proof is single-use; an identity that is another account's only way in cannot be taken;
the last way in cannot be unlinked.

A new source is one file that returns `{ subject, handle, proof }` from a verified proof,
plus a route that calls `signIn()` or `link()` with it.

## What depends on the Solana pad

Only `sources/keys.mjs` (Solana half), `server/leaders.mjs` (launcher board) and the
chat room naming for coin mints (`shared/chat.js`). Accounts, chat and the other sources
do not.

## Storage

One SQLite file (`server/store.mjs`), `SOCIAL_DB` (falls back to `XP_DB`, default
`.data/social.sqlite`). On a host it must be on a volume.

## Routes

- `GET /api/social/status`
- `GET /api/session/challenge`, `POST /api/session/verify` (Solana),
  `POST /api/session/telegram`, `POST /api/session/xmrpad`
- `GET /api/account/me`, `POST /api/account/link/{telegram,solana,xmrpad,x/code,x}`,
  `POST /api/account/unlink`
- `/api/chat/*`
- `GET /api/leaders/launchers`
