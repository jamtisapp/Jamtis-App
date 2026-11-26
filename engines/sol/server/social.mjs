/* Social layer: wallet sessions, linked identities, coin chats (global and one room
 * per coin), and the launcher leaderboard.
 *
 * Ported from monerochanpad-v2. Everything here sits behind V2_SOCIAL_ENABLED and is
 * off unless that variable is exactly "1": with the switch off every route below
 * answers 404, exactly as if it did not exist, and nothing touches the database.
 *
 * One rule runs through all of it: the CLIENT never decides who you are, what day it
 * is, or whether you may post. A wallet is proved by a signature over a server-issued
 * nonce; the day comes from the server clock; the chat gate is a per-wallet bucket held
 * server-side. Without SESSION_SECRET the session and chat routes answer 503
 * rather than running an unauthenticated version.
 *
 * Persistence: one SQLite file (server/store.mjs, SOCIAL_DB). On a host that path
 * must be on a mounted volume, or every deploy starts accounts and chat from empty. */
import { Connection } from '@solana/web3.js';
import { open as openStore } from './store.mjs';
import { validRoom } from '../shared/chat.js';
import { issueChallenge, consumeChallenge, challengeStore, sessionSecret, verifyChallengeSignature, sessionFor, bearer, requireBearer } from '../shared/session.js';
import { makeRooms, post as postChat, snapshot as chatSnapshot, markMine, softDelete, report, resolveRoom, isModeratorOf } from './chat.mjs';
import { ensureChatSchema, saveMessage, loadMessages, saveHold, saveReport, moderationQueue, trimRoom } from './chat-store.mjs';
import { createLeaders } from './leaders.mjs';
import { signIn, link, unlink, identitiesOf, displayName, issueXCode, liveXCode, spendXCode, isAccountId, SOURCES } from './social/identity.mjs';
import { verifyTelegramLogin } from './social/sources/telegram.mjs';
import { verifySolana, verifyXmrpadKey, xmrpadKeysEnabled } from './social/sources/keys.mjs';
import { verifyXProof } from './social/sources/x.mjs';

/** Read at call time, so a test (or an operator) can flip it without a restart. */
export const socialEnabled = () => process.env.V2_SOCIAL_ENABLED === '1';

const PREFIX = /^\/api\/(social|session|chat|leaders|account)(\/|$)/;
/** Telegram Login Widget needs the bot's username (BotFather /setdomain must list this site). */
const telegramLogin = () => (process.env.TELEGRAM_BOT_TOKEN && /^[A-Za-z0-9_]{5,32}$/.test(process.env.TELEGRAM_LOGIN_BOT || '') ? process.env.TELEGRAM_LOGIN_BOT : null);

const challenges = challengeStore();
const chatRooms = makeRooms();
const xpDb = () => openStore();
let chatDbReady = null;
const chatDb = () => { const d = xpDb(); if (chatDbReady !== d) { ensureChatSchema(d); chatDbReady = d; } return d; };

const rpc = () => new Connection(process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com', { commitment: 'confirmed', disableRetryOnRateLimit: true });
const leaders = createLeaders({ rpc });

const fail = (message, status) => Object.assign(new Error(message), { status });
/* The session token's subject claim is named `wallet` for historical reasons; it holds an
   ACCOUNT id (server/social/identity.mjs), never a wallet address. */
const requireAccount = (req, secret) => {
  const who = requireBearer(req, secret);
  if (!isAccountId(who.wallet)) throw fail('Your session is from an older version. Sign in again.', 401);
  return who.wallet;
};
const sessionReply = (account, secret, now, extra = {}) => {
  const s = sessionFor(account, secret, { now });
  return { ...s, account, display: displayName(xpDb(), account), ...extra };
};
const sessionOn = () => {
  const secret = sessionSecret();
  if (!secret) throw fail('Sessions are not switched on. The operator has to set SESSION_SECRET.', 503);
  return secret;
};

/* Moderators are listed by wallet address (CHAT_ADMINS, a coin's creator) or account id.
   A session is an account, so its linked Solana wallet is checked too. */
function isMod(room, account) {
  if (!account) return false;
  if (isModeratorOf(room, account)) return true;
  const sol = identitiesOf(xpDb(), account).solana?.address;
  return !!sol && isModeratorOf(room, sol);
}

/* Pad admins moderate every room. Wallet addresses or account ids, comma separated. */
const chatAdmins = () => new Set(String(process.env.CHAT_ADMINS || '').split(',').map((s) => s.trim()).filter(Boolean));

/** A room, loaded from SQLite the first time it is touched after a restart. */
function openRoom(name, { read = false } = {}) {
  // A read of a room nobody has posted in must not create it, or a script asking for
  // random mints would grow server memory without limit.
  if (read && !chatRooms.get(name) && validRoom(name) && !loadMessages(chatDb(), name, 1).length) {
    const temp = resolveRoom(makeRooms(), name); temp.hydrated = true;
    for (const w of chatAdmins()) temp.moderators.add(w);
    return temp;
  }
  const room = resolveRoom(chatRooms, name);
  if (!room) throw fail('That is not a room on this site.', 404);
  if (!room.hydrated) {
    room.hydrated = true;
    room.messages = loadMessages(chatDb(), room.name);
    for (const w of chatAdmins()) room.moderators.add(w);
  }
  return room;
}

/* Live updates: Server-Sent Events. Only the fact that a room changed is pushed; the
   client refetches the snapshot, so there is one code path for what it renders. */
const listeners = new Map(); let listenerCount = 0; const MAX_LISTENERS = 1000;
function notify(roomName) {
  const set = listeners.get(roomName); if (!set) return;
  const line = `event: update\ndata: ${JSON.stringify({ room: roomName, at: Date.now() })}\n\n`;
  for (const res of set) { try { res.write(line); } catch {} }
}
function stream(req, res, roomName) {
  if (listenerCount >= MAX_LISTENERS) throw fail('Too many live listeners. The page will poll instead.', 503);
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
  res.write('retry: 5000\nevent: ready\ndata: {}\n\n');
  let set = listeners.get(roomName); if (!set) { set = new Set(); listeners.set(roomName, set); }
  set.add(res); listenerCount++;
  const beat = setInterval(() => { try { res.write(': keep-alive\n\n'); } catch {} }, 25000);
  beat.unref?.();
  req.on('close', () => { clearInterval(beat); if (set.delete(res)) listenerCount--; if (!set.size) listeners.delete(roomName); });
}

/**
 * Handles a social route, or returns false. `helpers` are the host server's own body
 * reader, rate limiter and JSON responder, so limits and error shapes stay identical.
 * Errors are thrown with a `status`; the host turns them into its usual JSON error.
 */
export async function handleSocial(req, res, url, { body, limit, respond }) {
  if (!PREFIX.test(url.pathname)) return false;
  // Off: fall through to the host's own routing, so the answer is byte-for-byte what a
  // route that never existed gets.
  if (!socialEnabled()) return false;
  const now = Date.now();

  // Public: lets a page decide whether to show its social parts at all.
  if (req.method === 'GET' && url.pathname === '/api/social/status') {
    respond(res, 200, { enabled: true, sessions: !!sessionSecret(), telegramBot: telegramLogin() });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/leaders/launchers') {
    limit(req, 'leaders', 30);
    let out;
    try { out = await leaders.launchers(); } catch (e) { throw fail(e?.message || 'The launcher board could not be read.', 502); }
    respond(res, 200, out);
    return true;
  }

  const secret = sessionOn();

  /* ---------- session ---------- */
  if (req.method === 'GET' && url.pathname === '/api/session/challenge') {
    limit(req, 'session-challenge', 30);
    challenges.prune();
    const c = issueChallenge(secret, { now });
    challenges.put(c.commit, c);
    // `commit` is an HMAC of the nonce: it identifies WHICH challenge is answered and
    // lets nobody skip the signature.
    respond(res, 200, { commit: c.commit, nonce: c.nonce, message: c.message, issuedAt: c.issuedAt, expiresAt: c.expiresAt });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/session/verify') {
    limit(req, 'session-verify', 20);
    const input = await body(req, 4000);
    if (!input || typeof input !== 'object') throw fail('A signature is required.', 400);
    const entry = consumeChallenge(challenges, input.commit);
    const v = { source: 'solana', ...verifySolana({ message: input.message, signature: input.signature, wallet: input.wallet, expectedMessage: entry.message, commit: input.commit }) };
    const { account, created } = signIn(xpDb(), v, { now });
    respond(res, 200, sessionReply(account, secret, now, { identity: 'solana', created }));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/session/xmrpad') {
    limit(req, 'session-verify', 20);
    if (!xmrpadKeysEnabled()) throw fail('xmrpad keys are not switched on here.', 503);
    const input = await body(req, 4000);
    const entry = consumeChallenge(challenges, input?.commit);
    const v = { source: 'xmrpad', ...verifyXmrpadKey({ message: input.message, signature: input.signature, key: input.key, expectedMessage: entry.message, commit: input.commit }) };
    const { account, created } = signIn(xpDb(), v, { now });
    respond(res, 200, sessionReply(account, secret, now, { identity: 'xmrpad', created }));
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/session/telegram') {
    limit(req, 'session-verify', 20);
    if (!telegramLogin()) throw fail('Telegram sign-in is not set up on this server.', 503);
    const input = await body(req, 4000);
    const v = { source: 'telegram', ...verifyTelegramLogin(input?.login, { now }) };
    const { account, created } = signIn(xpDb(), v, { now });
    respond(res, 200, sessionReply(account, secret, now, { identity: 'telegram', created, handle: v.handle }));
    return true;
  }

  /* ---------- the account and its identities (server/social/identity.mjs) ---------- */
  if (url.pathname.startsWith('/api/account/')) {
    const account = requireAccount(req, secret);
    const d = xpDb();
    if (req.method === 'GET' && url.pathname === '/api/account/me') {
      respond(res, 200, { account, display: displayName(d, account), identities: identitiesOf(d, account), telegramBot: telegramLogin(), xmrpad: xmrpadKeysEnabled() });
      return true;
    }
    if (req.method !== 'POST') throw fail('Method not allowed', 405);
    limit(req, 'account-link', 20);
    const input = await body(req, 4000);
    let v = null;
    if (url.pathname === '/api/account/link/telegram') {
      if (!telegramLogin()) throw fail('Telegram linking is not set up on this server.', 503);
      v = { source: 'telegram', ...verifyTelegramLogin(input?.login, { now }) };
    } else if (url.pathname === '/api/account/link/solana') {
      const entry = consumeChallenge(challenges, input?.commit);
      v = { source: 'solana', ...verifySolana({ message: input.message, signature: input.signature, wallet: input.wallet, expectedMessage: entry.message, commit: input.commit }) };
    } else if (url.pathname === '/api/account/link/xmrpad') {
      const entry = consumeChallenge(challenges, input?.commit);
      v = { source: 'xmrpad', ...verifyXmrpadKey({ message: input.message, signature: input.signature, key: input.key, expectedMessage: entry.message, commit: input.commit }) };
    } else if (url.pathname === '/api/account/link/x/code') {
      respond(res, 200, issueXCode(d, account, { now }));
      return true;
    } else if (url.pathname === '/api/account/link/x') {
      v = { source: 'x', ...(await verifyXProof(input?.url, liveXCode(d, account, { now }), { now })) };
    } else if (url.pathname === '/api/account/unlink') {
      if (!SOURCES.includes(input?.source)) throw fail('Unknown identity source.', 400);
      respond(res, 200, { ...unlink(d, account, input.source), identities: identitiesOf(d, account) });
      return true;
    } else throw fail('API route not found', 404);
    const r = link(d, account, v, { now });
    if (v.source === 'x') spendXCode(d, account);
    respond(res, 200, { ...r, source: v.source, handle: v.handle ?? null, display: displayName(d, account), identities: identitiesOf(d, account) });
    return true;
  }

  /* ---------- chat ---------- */
  // The GET paths carry a bare mint or the literal `global`, turned into the canonical
  // room name before resolving.
  const roomFromPath = (prefix) => { const n = url.pathname.slice(prefix.length); return n === 'global' ? 'global' : `coin:${n}`; };
  if (req.method === 'GET' && url.pathname.startsWith('/api/chat/room/')) {
    const room = openRoom(roomFromPath('/api/chat/room/'), { read: true });
    // Reading needs no session. Only `mine` and `canModerate` differ, decided here
    // from the verified token.
    const who = bearer(req, secret);
    // Up to the room's whole history (500); 100 unless asked, so a poll stays small.
    const want = Number(url.searchParams.get('limit'));
    const lim = Number.isInteger(want) && want >= 1 && want <= 500 ? want : 100;
    const snap = markMine(chatSnapshot(room, { now, limit: lim }), who?.wallet || null);
    snap.canModerate = !!who && isMod(room, who.wallet);
    respond(res, 200, snap);
    return true;
  }
  if (req.method === 'GET' && url.pathname.startsWith('/api/chat/stream/')) {
    const room = openRoom(roomFromPath('/api/chat/stream/'), { read: true });
    stream(req, res, room.name);
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/chat/queue') {
    const who = requireBearer(req, secret);
    const room = openRoom(url.searchParams.get('room') || '');
    if (!isMod(room, who.wallet)) throw fail('Only this room\'s moderators can see its queue.', 403);
    respond(res, 200, moderationQueue(chatDb(), room.name));
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/chat/post') {
    limit(req, 'chat-post', 30);
    const who = requireBearer(req, secret);
    const input = await body(req, 4000);
    const room = openRoom(String(input?.room || ''));
    const result = postChat(chatRooms, { room: room.name, wallet: who.wallet, text: String(input?.text || ''), now, name: displayName(xpDb(), who.wallet) });
    if (result.held) saveHold(chatDb(), room.held[room.held.length - 1]);
    if (!result.ok) { respond(res, result.held ? 202 : 400, { error: result.message, held: !!result.held, reason: result.reason, retryMs: result.retryMs || null }); return true; }
    saveMessage(chatDb(), result.message);
    trimRoom(chatDb(), room.name);
    notify(room.name);
    respond(res, 200, { message: result.message });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/chat/delete') {
    limit(req, 'chat-delete', 30);
    const who = requireBearer(req, secret);
    const input = await body(req, 2000);
    const room = openRoom(String(input?.room || ''));
    const m = softDelete(room, String(input?.id || ''), who.wallet);
    saveMessage(chatDb(), m);
    notify(room.name);
    // deletedBody is kept server-side for undo, and never sent back.
    const { deletedBody, ...visible } = m; void deletedBody;
    respond(res, 200, { message: visible });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/api/chat/report') {
    limit(req, 'chat-report', 20);
    const who = requireBearer(req, secret);
    const input = await body(req, 2000);
    const room = openRoom(String(input?.room || ''));
    const id = String(input?.id || ''), reason = String(input?.reason || '').slice(0, 200);
    const r = report(room, id, who.wallet, reason);
    if (!r.ok) throw fail('You already reported that message.', 400);
    saveReport(chatDb(), { message: id, room: room.name, wallet: who.wallet, reason, at: new Date(now).toISOString() });
    respond(res, 200, r);
    return true;
  }
  throw fail('API route not found', 404);
}
