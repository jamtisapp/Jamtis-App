// Adapter for the vendored chat panel (../js/chat.js imports checkText and
// MAX_CHAT_CHARS from here). The code below is the universe server's own chat
// filter, copied as is (only checkText, MAX_CHAT_CHARS and what they use). The
// browser checks first so a refusal is instant; the server still decides.
// See ../NOTICE.md for the source and commit.

export const MAX_CHAT_CHARS = 1000;

/** Control and invisible characters, including zero-width and bidi overrides. */
const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;

/** A Solana mint address as written in a message. */
export const ADDRESS = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;

/* Bare domains. The TLD list is long because a short one lets "nice.com" through,
   but it is not the defence here: the link rule is absolute, so this is a belt on
   top of a rule that has no allowlist to be evaded from. */
const TLD = "com|net|org|io|xyz|fun|app|co|me|tv|cc|site|link|shop|vip|gg|live|pro|ai|dev|info|top|one|space|club|online|store|bid|fund|finance|exchange|lol|wtf";
const LINK = new RegExp(
  `(?:https?:\\/\\/|ftp:\\/\\/|www\\.|\\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9-]+)*\\.(?:${TLD})\\b)`,
  "i",
);

/* Paid promotion and fake-call spam, measured in the live group on 2026-10-10:
   "owner of X, we promote ... DM me", "DM for raid low cost", "shared in my
   private at $88k marketcap now at $1M". Each needs a selling word AND a
   contact/brag word, so ordinary chat passes. Copied from bot/moderation.mjs. */
export const PROMO = Object.freeze([
  /\b(promot\w*|raids?|shill\w*|marketing|exposure|trending|listing|calls? channel|kols?)\b[\s\S]{0,120}\b(dm|inbox|pm|d\.m|contact)\b/i,
  /\b(dm|inbox|pm|d\.m)\b[\s\S]{0,60}\b(promot\w*|raids?|shill\w*|marketing|exposure)\b/i,
  /\b(owner|admin|ceo) of\b[\s\S]{0,80}\b(promot\w*|calls?|channel|gems|community|pump)\b/i,
  /\braid (team|service|support|setup)\b|\blow cost\b[\s\S]{0,20}\braid|\braid\b[\s\S]{0,20}\blow cost\b/i,
  /\bshared in my (private|vip|channel)\b/i,
  /\b\d+(\.\d+)?x on \$\w+/i,
  /\bfree promotion\b|\bpromotion\b[\s\S]{0,40}\b(before payment|no upfront)\b|\bno upfront payment\b/i,
]);

/** Telegram invite links and the usual shorteners, which are never legitimate here. */
export const INVITE = /(?:t\.me\/\+|telegram\.me\/\+|\.joinchat\/)/i;
export const SHORTENER = /\b(?:bit\.ly|tinyurl\.com|t\.co|is\.gd|cutt\.ly|shorte\.st|rebrand\.ly)\b/i;

/* Secrets and non-base58 addresses. ADDRESS above is base58 only, so a raw hex key
   (it has a 0 in it) or a bech32 / 0x address slipped between its runs. These are
   REFUSED, not held: a held post is stored and shown to moderators, and a key or a
   seed must not be stored anywhere. */
export const HEX_KEY = /[0-9a-f]{64}/i;
export const BECH32 = /\b(?:bc|tb|bcrt)1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{25,87}\b/i;
export const EVM = /\b0x[0-9a-f]{40}\b/i;
export const MONERO = /[48][1-9A-HJ-NP-Za-km-z]{94}(?:[1-9A-HJ-NP-Za-km-z]{11})?/;
/* Seed phrases. A run is whitespace/comma separated tokens of 3-12 letters. A run of
   24+ is a seed (BIP39 24, Monero 25: no chat sentence has 24 words with no short word
   and no punctuation). A window of 12 with at most 2 common English words is a seed
   (BIP39 12+): real sentences of 12 such words carry several of these words. */
const SEED_WORD = /^[a-z]{3,12}$/;
const COMMON = new Set(("the and for are but not you was our has his its who did had him she this that with have from they will what when your been them than then were there their which would into very just like some can get got too how may out about really should could think know here where why does doing done dont cant wont yes yeah lol lmao gonna wanna guys also more much many any all now see new want need going still even well good great nice cool thanks thank please because being over only other these those after before again ever every same each back make made take time today people someone something anyone anything everyone everything look looks seems team coin launch").split(" "));
export function seedLike(text) {
  const tokens = String(text || "").toLowerCase().split(/[\s,]+/).filter(Boolean);
  let run = [];
  const check = () => {
    if (run.length >= 24) return true;
    for (let i = 0; i + 12 <= run.length; i++) if (run.slice(i, i + 12).filter((w) => COMMON.has(w)).length <= 2) return true;
    return false;
  };
  for (const t of tokens) {
    if (SEED_WORD.test(t)) run.push(t);
    else {
      if (check()) return true;
      run = [];
    }
  }
  return check();
}
/** "secret" (a seed phrase), "address" (a 64-hex key or asset id, a bech32, 0x or
 *  Monero address), or null. 64-hex stays "address" (foreign_mint) as before: the
 *  same string is a pad asset id or a raw private key, and the reason was already
 *  part of the API. */
export function secretIn(text) {
  const body = String(text || "");
  if (seedLike(body)) return "secret";
  if (HEX_KEY.test(body) || BECH32.test(body) || EVM.test(body) || MONERO.test(body)) return "address";
  return null;
}

export const HOLD = Object.freeze({
  EMPTY: "empty",
  TOO_LONG: "too_long",
  INVISIBLE: "invisible",
  FOREIGN_MINT: "foreign_mint",
  SECRET: "secret",
  LINK: "link",
  PROMO: "promo",
});

/** What the caller does with a `HOLD` result, spelled out for the UI. */
export const HOLD_MESSAGE = Object.freeze({
  [HOLD.EMPTY]: "Write something first.",
  [HOLD.TOO_LONG]: `Keep it under ${MAX_CHAT_CHARS} characters.`,
  [HOLD.INVISIBLE]: "That message contains invisible or control characters.",
  [HOLD.FOREIGN_MINT]: "Only this room's coin address can be posted here.",
  [HOLD.SECRET]: "That looks like a private key or seed phrase. Never post one: anyone who sees it can take your funds.",
  [HOLD.LINK]: "Links are not allowed in chat.",
  [HOLD.PROMO]: "Held for a moderator: that reads as promotion.",
});

/**
 * Decides whether a message may be posted.
 *
 * Returns `{ ok: true }` when it may, or `{ ok: false, reason, message }` when it
 * is refused or held. Never returns anything a caller has to interpret.
 *
 * `roomMint` is the one address allowed in the room. Pass null for the global room,
 * where no address is allowed at all.
 */
export function checkText(text, { roomMint = null } = {}) {
  const body = typeof text === "string" ? text : "";
  if (!body.trim()) return hold(HOLD.EMPTY);
  if (body.length > MAX_CHAT_CHARS) return hold(HOLD.TOO_LONG);
  if (INVISIBLE.test(body)) return hold(HOLD.INVISIBLE);

  // Any address at all is suspect. The room's own is the single exception. The own
  // id is cut out before matching: a 64-hex pad asset id is longer than ADDRESS's
  // 44, so matching it whole never equalled the room's id and was always refused.
  const own = roomMint ? String(roomMint) : null;
  const scan = own && /^[0-9A-Za-z]+$/.test(own) ? body.replace(new RegExp(own, "gi"), " ") : body;
  const secret = secretIn(scan);
  if (secret === "secret") return hold(HOLD.SECRET);
  if (secret === "address") return hold(HOLD.FOREIGN_MINT);
  const found = scan.match(ADDRESS);
  if (found) {
    const allowed = own ? [own.toLowerCase()] : [];
    if (found.some((a) => !allowed.includes(a.toLowerCase()))) return hold(HOLD.FOREIGN_MINT);
  }

  if (LINK.test(body)) return hold(HOLD.LINK);
  if (INVITE.test(body) || SHORTENER.test(body)) return hold(HOLD.LINK);
  if (PROMO.some((re) => re.test(body))) return hold(HOLD.PROMO);

  return { ok: true, text: body.trim() };
}

function hold(reason) {
  return { ok: false, reason, message: HOLD_MESSAGE[reason] };
}
