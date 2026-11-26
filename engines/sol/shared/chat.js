/* The chat content filter and the token bucket. Pure functions, no I/O, no clock
   of its own, so all of it is testable and none of it can be bypassed by a client.

   Three rules, in the order they are checked, cheapest first:

     1. shape      control characters, invisible characters, length. A message that
                   is not plain text never reaches the rest of the filter.
     2. the coin   only THIS room's mint may be named. A CA pasted into a room is
                   how a fake token gets its audience, so the pattern matches the
                   room's own address and nothing else.
     3. links      no URLs and no bare domains at all. There is no allowlist and
                   no link unfurling, so nothing needs one.

   Then the promotional filter, ported from the live bot's bot/moderation.mjs PROMO
   patterns (2026-10-10) which were measured against our own Telegram spam. Those
   patterns require a selling word AND a contact or brag word, so "dm me the link"
   as ordinary chat is not what trips them.

   A message that trips the link or promo rules is not published. It is HELD for a
   human, because both patterns have false positives and a launchpad chat that
   deletes a legitimate post is worse than one that keeps a spam post for two
   minutes. */

export const MAX_CHAT_CHARS = 1000;
/** Messages a room keeps, in memory and on disk. */
export const CHAT_HISTORY = 500;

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

export const HOLD = Object.freeze({
  EMPTY: "empty",
  TOO_LONG: "too_long",
  INVISIBLE: "invisible",
  FOREIGN_MINT: "foreign_mint",
  LINK: "link",
  PROMO: "promo",
});

/** What the caller does with a `HOLD` result, spelled out for the UI. */
export const HOLD_MESSAGE = Object.freeze({
  [HOLD.EMPTY]: "Write something first.",
  [HOLD.TOO_LONG]: `Keep it under ${MAX_CHAT_CHARS} characters.`,
  [HOLD.INVISIBLE]: "That message contains invisible or control characters.",
  [HOLD.FOREIGN_MINT]: "Only this room's coin address can be posted here.",
  [HOLD.LINK]: "Links are not allowed in chat.",
  [HOLD.PROMO]: "Held for a moderator: that reads as promotion.",
});

/** True when text is a plausible Solana mint address, ignoring case. */
export function isMintAddress(value) {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(value || ""));
}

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

  // Any address at all is suspect. The room's own is the single exception.
  const found = body.match(ADDRESS);
  if (found) {
    const own = roomMint ? String(roomMint) : null;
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

/**
 * The token bucket from the spec: 5 messages, then 1 more every 2 seconds.
 *
 * `now` is passed in so a test can walk the clock. `cost` lets a heavier action
 * cost more: a mute is not a message, and should not be rate limited like one.
 */
export function tokenBucket({ capacity = 5, refillMs = 2000, now = Date.now } = {}) {
  // `now` may be a FUNCTION, which is how both a test and a stored per-wallet
  // bucket get a clock that moves: the caller mutates whatever the closure reads.
  // A fixed number would freeze the bucket at construction, and a bucket stored
  // per wallet would then never refill for anyone after their first message.
  const clock = typeof now === "function" ? now : () => now;
  let tokens = capacity;
  let at = clock();
  return {
    /** Tokens available right now, without spending any. */
    available() {
      const t = clock();
      if (t > at) {
        tokens = Math.min(capacity, tokens + (t - at) / refillMs);
        at = t;
      }
      return Math.max(0, Math.floor(tokens));
    },
    /**
     * Spends `cost` tokens. Returns true when allowed, false when the caller must
     * wait. A bucket that never refills beyond capacity cannot be drained by
     * waiting: the cap is the point.
     */
    take(cost = 1) {
      this.available();
      if (tokens < cost) return false;
      tokens -= cost;
      return true;
    },
    /**
     * Milliseconds until `cost` tokens are available, or null when no amount of
     * waiting helps because the cost exceeds what the bucket can ever hold.
     *
     * Returning a number for an impossible cost would be a lie the UI would show:
     * it would tell someone to retry in 2s and then refuse again.
     */
    waitMs(cost = 1) {
      if (!(cost <= capacity)) return null;
      this.available();
      const short = cost - tokens;
      return short <= 0 ? 0 : Math.ceil(short * refillMs);
    },
    state: () => ({ tokens, at }),
  };
}

/** Room names. One per pad coin plus the global room. */
export function validRoom(value) {
  return typeof value === "string" && /^(global|coin:[1-9A-HJ-NP-Za-km-z]{32,44})$/.test(value);
}

export function roomForMint(mint) {
  return `coin:${String(mint || "")}`;
}

/** Short address for a chat line, the same shape the rest of the site uses. */
export function shortAddress(value) {
  const s = String(value || "");
  return s.length > 10 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s;
}