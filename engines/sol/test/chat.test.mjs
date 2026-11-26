import test from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import {
  MAX_CHAT_CHARS, HOLD, HOLD_MESSAGE, PROMO, isMintAddress, checkText, tokenBucket, validRoom, roomForMint, shortAddress,
} from "../shared/chat.js";

const MINT = "87sezD3dkRJfmVtJfFivMKTjd4afSDahTjq664Yapump";
const OTHER = "WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp";
const room = { roomMint: MINT };
const ok = (text, opts = room) => assert.equal(checkText(text, opts).ok, true, `should allow: ${JSON.stringify(text)}`);
const held = (text, reason, opts = room) => {
  const r = checkText(text, opts);
  assert.equal(r.ok, false, `should refuse: ${JSON.stringify(text)}`);
  assert.equal(r.reason, reason, `expected ${reason}, got ${r.reason}: ${JSON.stringify(text)}`);
  assert.ok(r.message, "a refusal carries a message the UI can show");
};

/* ---------- ordinary chat must pass ---------- */

test("ordinary conversation is allowed in the room", () => {
  for (const line of [
    "anyone else watching this curve",
    "gm",
    "that was a clean launch",
    "i think the floor is here",
    "what time is the next one?",
    "dm me the link",           // one half of a promo pattern only
    "raid tonight?",            // ditto
    "is this the one from before?",
    "0.5 looks cheap to me",
  ]) ok(line);
});

test("surrounding whitespace is trimmed, not rejected", () => {
  const r = checkText("  hello  ", room);
  assert.equal(r.ok, true);
  assert.equal(r.text, "hello");
  held("   ", HOLD.EMPTY, room); // nothing but spaces is still nothing
});

/* ---------- shape ---------- */

test("empty and over-long messages are refused", () => {
  held("", HOLD.EMPTY);
  held("   ", HOLD.EMPTY);
  held("\n\t ", HOLD.EMPTY);
  held(null, HOLD.EMPTY);
  held(undefined, HOLD.EMPTY);
  held(42, HOLD.EMPTY);
  // "-" is not in the base58 alphabet, so this cannot trip the address rule first.
  held("-".repeat(MAX_CHAT_CHARS + 1), HOLD.TOO_LONG);
  ok("-".repeat(MAX_CHAT_CHARS));
});

test("invisible and control characters are refused, including zero-width and bidi", () => {
  held("hel\u0000lo", HOLD.INVISIBLE);
  held("hel\u0007lo", HOLD.INVISIBLE);
  held("hel\u200blo", HOLD.INVISIBLE, room);       // zero width space
  held("hel\u200flo", HOLD.INVISIBLE, room);       // right-to-left override
  held("hel\u202elo", HOLD.INVISIBLE, room);       // left-to-right override
  held("hel\ufefflo", HOLD.INVISIBLE, room);       // BOM
  held("a\u2060b", HOLD.INVISIBLE, room);          // word joiner
  // Newlines are normal in chat, so they must NOT trip the rule.
  ok("line one\nline two");
  ok("tab\there");
});

/* ---------- addresses: the anti fake-CA rule ---------- */

test("only this room's own mint may be named", () => {
  ok(`this is ${MINT} right?`, room);
  ok(`CA: ${MINT.toLowerCase()}`, room);
  held(`try ${OTHER}`, HOLD.FOREIGN_MINT);
  held("buy 6u7rpMujMmWnpn4FDaXhsi3ru5oAnFhRP8eQHxfNpump", HOLD.FOREIGN_MINT);
  held(`${MINT} and ${OTHER}`, HOLD.FOREIGN_MINT, room);
  // The global room allows no address at all.
  held(`ca ${MINT}`, HOLD.FOREIGN_MINT, { roomMint: null });
});

test("address matching is not fooled by case or by a longer token", () => {
  assert.equal(isMintAddress(MINT), true);
  assert.equal(isMintAddress(MINT.toLowerCase()), true);
  assert.equal(isMintAddress("too-short"), false);
  assert.equal(isMintAddress(MINT + "extra"), false, "over the 44 char bound");
  assert.equal(isMintAddress(""), false);
  assert.equal(isMintAddress(null), false);
  // A 45-char string should not match the 32..44 window.
  held("z".repeat(45), HOLD.FOREIGN_MINT);
});

/* ---------- links ---------- */

test("no links at all, because there is no allowlist to maintain", () => {
  held("https://example.com", HOLD.LINK);
  held("http://example.com/x?y=1", HOLD.LINK);
  held("www.example.com", HOLD.LINK);
  held("example.com", HOLD.LINK);
  held("visit pump.fun", HOLD.LINK);
  held("t.me/+abcdef", HOLD.LINK);
  held("join us: t.me/+abcdef", HOLD.LINK);
  held("telegram.me/+abcdef", HOLD.LINK);
  held("bit.ly/3xYz", HOLD.LINK);
  held("tinyurl.com/abc", HOLD.LINK);
  held("t.co/abc", HOLD.LINK);
  held("is.gd/abc", HOLD.LINK);
  // A bare word that is not a domain is fine.
  ok("i think it will moon");
});

/* ---------- promo, ported from the live bot ---------- */

test("the promo patterns catch the spam seen in our own Telegram on 2026-10-10", () => {
  for (const line of [
    "owner of X, we promote your coin DM me",
    "DM for raid low cost",
    "shared in my private at 88k marketcap now at 1M",
    "promotion service, inbox for rates",
    "raid team setup available",
    "we do shilling, contact admin",
    "50x on $PEPE guaranteed, dm",
    "free promotion, no upfront payment",
    "KOL calls channel, DM to join",
  ]) held(line, HOLD.PROMO);
});

test("each promo pattern fires on at least one line", () => {
  // Guards against a pattern being quietly emptied by an edit.
  const samples = [
    "promote your coin dm me",
    "dm me about promotion",
    "owner of this channel",
    "low cost raid",
    "shared in my vip",
    "10x on $SOL",
    "no upfront payment",
  ];
  assert.ok(samples.length >= PROMO.length, "one sample per pattern at least");
  for (const s of samples) assert.ok(PROMO.some((re) => re.test(s)), `no pattern caught: ${s}`);
});

/* ---------- the refusals are explainable ---------- */

test("every refusal reason has a human message", () => {
  for (const reason of Object.values(HOLD)) {
    assert.ok(HOLD_MESSAGE[reason], `${reason} has no message`);
    assert.equal(typeof HOLD_MESSAGE[reason], "string");
  }
});

/* ---------- the token bucket ---------- */

test("the bucket allows 5 immediately, then one more every 2 seconds", () => {
  // The clock is a function, so a test can walk time without waiting for it.
  let clock = 0;
  const b = tokenBucket({ now: () => clock });
  assert.equal(b.available(), 5);
  for (let i = 0; i < 5; i++) assert.equal(b.take(), true, `message ${i + 1} should pass`);
  assert.equal(b.available(), 0);
  assert.equal(b.take(), false, "the sixth is refused immediately");
  assert.equal(b.waitMs(), 2000, "and the UI is told to wait 2s");

  clock = 1999; // just short of a token
  assert.equal(b.take(), false, "1.999s is not yet a whole message");
  clock = 2000;
  assert.equal(b.take(), true, "two seconds buys exactly one");
  assert.equal(b.take(), false);
});

test("refill is gradual and capped, so waiting forever cannot bank more than 5", () => {
  let clock = 0;
  const b = tokenBucket({ now: () => clock });
  for (let i = 0; i < 5; i++) b.take();
  clock = 1000; // half a token
  assert.equal(b.take(), false, "one second is not a whole message");
  assert.equal(b.waitMs(), 1000, "and it says how long to wait");
  clock = 1_000_000; // a very long wait
  assert.equal(b.available(), 5, "refill stops at the capacity");
});

test("waitMs is zero when tokens are free and positive when they are not", () => {
  let clock = 0;
  const b = tokenBucket({ now: () => clock });
  assert.equal(b.waitMs(), 0);
  for (let i = 0; i < 5; i++) b.take();
  assert.equal(b.waitMs(1), 2000);
  assert.equal(b.waitMs(2), 4000);
  clock = 2000;
  b.take(2);
  assert.equal(b.waitMs(), 0, "spent tokens are refilled first");
});

test("a cost above the bucket is refused even with a full bucket", () => {
  let clock = 0;
  const b = tokenBucket({ now: () => clock });
  assert.equal(b.take(5), true);
  assert.equal(b.take(6), false, "cannot borrow");
  // 6 tokens is more than the bucket can ever hold, so there is no honest wait to
  // report: telling the client "wait 2s" would be a promise the bucket cannot keep.
  assert.equal(b.waitMs(6), null, "an impossible cost reports no wait at all");
  clock = 1_000_000;
  assert.equal(b.take(6), false, "still impossible with a full bucket");
  assert.equal(b.waitMs(5), 0, "a cost the bucket can hold is fine");
});

/* ---------- rooms ---------- */

test("rooms are the global room or one per coin mint", () => {
  assert.equal(validRoom("global"), true);
  assert.equal(validRoom(roomForMint(MINT)), true);
  assert.equal(validRoom("coin:6u7rpMujMmWnpn4FDaXhsi3ru5oAnFhRP8eQHxfNpump"), true);
  for (const bad of ["", null, undefined, 42, "coin:", "coin:short", "COIN:" + MINT, "admin", "global ", "coin:" + "z".repeat(45)]) {
    assert.equal(validRoom(bad), false, `should refuse ${JSON.stringify(bad)}`);
  }
});

test("addresses are shortened the same way everywhere", () => {
  assert.equal(shortAddress(MINT), "87se…pump");
  assert.equal(shortAddress("short"), "short");
  assert.equal(shortAddress(""), "");
  assert.equal(shortAddress(null), "");
});