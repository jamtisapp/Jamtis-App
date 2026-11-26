# Vendored from monero-side (the shared chat panel)

The pad's live chat is the same panel Monero World uses, talking to the same
universe social server through the pad's own proxy (`/api/u/*`, `/api/chat/*`).

## Copied byte for byte (do not edit; re-copy to update)

| here | source (monero-side repo) | commit |
|---|---|---|
| `js/chat.js` | `world/js/chat.js` | `b74e6ef057a78491af9168aefb40d2c3c342540f` (2026-10-18) |
| `js/chat-extras.js` | `world/js/chat-extras.js` | `b74e6ef057a78491af9168aefb40d2c3c342540f` |
| `css/social.css` | `world/css/social.css` | uncommitted profile/PFP sync (2026-10-22) |

`test/social-ui.test.js` checks these three are still identical to the source
whenever a `monero-side` checkout sits next to this repo.

## Adapters (pad files, so the copies above need no edits)

`chat.js` imports `./app.js`, `./shell.js`, `./session.js`, `../shared/xp.js`
and `../shared/chat.js`. Those five files here are small pad adapters:

| here | what it is |
|---|---|
| `js/app.js` | the World's `el()` helper, copied as is (the rest of the World's app.js is its page chrome) |
| `js/shell.js` | `notice()`: a text-only status line |
| `js/session.js` | re-exports the pad sign-in (`/js/social-signin.js`) under the names the panel imports |
| `shared/chat.js` | `checkText` + `MAX_CHAT_CHARS`, the code copied as is from `universe/shared/chat.js` (commit `5886025afb3a022e7bc7eeb6b729c3d88037bdfd`), only those exports and what they use |
| `shared/xp.js` | `levelFromXp` + `emojiSetFor`, copied as is from `world/shared/xp.js` (commit `b74e6ef`), only those exports |

Why the two shared modules are extracts and not whole copies: the full files
carry comments that name internal planning documents (the pad's leak rules
forbid serving those), and `xp.js` is 26 KB of which the panel uses two
functions. The test above runs the extracts against the originals on the same
inputs.

Not vendored: `world/js/profile-card.js` (its comments name internal planning
documents, and the pad renders cards itself in `/js/social-card.js`, links as
plain text) and `world/js/session.js` / `universe-client.js` (the pad signs in
with its own account seed instead).
