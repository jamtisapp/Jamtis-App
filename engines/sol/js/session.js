/* Wallet sign-in for the browser: one signature per session, then a bearer token.

   The point of this module is that no page ever asks for a signature to do
   something ordinary. One signMessage buys a session; check-ins, chat posts and
   profile reads then ride on that token until it expires.

   Deliberately not done here:
     - no transaction signing, no spending authority, ever
     - no signature per action (that is the hoodstonk defect: expensive enough
       that people stop using the product)
     - no token in localStorage. It lives in sessionStorage, so it follows the tab
       across page loads (the chat window stays signed in while browsing) and
       closing the tab ends the session. A script running in the page could use an
       in-memory token just as well, so sessionStorage gives up nothing real.

   Every message thrown from here is already translated and fit to show. The
   server's own error text is English, so it is kept on `error.serverMessage`
   for debugging and never shown as-is. */

import { t } from "./i18n.js";

const KEY = "monerochan-session";

/** In-memory so a closed tab drops the session. `localStorage` mirrors the
 *  wallet address only, never the token, so the UI can greet a returning visitor
 *  without being able to act as them. */
const TAB_KEY = "monerochan-session-token";
let session = (() => {
  try {
    const s = JSON.parse(sessionStorage.getItem(TAB_KEY) || "null");
    return s && s.token && s.wallet && Number(s.expiresAt) > Date.now() ? s : null;
  } catch { return null; }
})();
function keep(s) {
  session = s;
  try { if (s) sessionStorage.setItem(TAB_KEY, JSON.stringify(s)); else sessionStorage.removeItem(TAB_KEY); } catch { /* private mode: memory only */ }
  try { window.dispatchEvent(new CustomEvent("monerochan:session", { detail: s ? { wallet: s.wallet, telegram: !!s.telegram } : null })); } catch { /* not a browser */ }
}

/** Sign in with a Telegram Login Widget payload. Same token as a wallet sign-in. */
export async function signInTelegram(login) {
  let res;
  try {
    res = await fetch("/api/session/telegram", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ login }) });
  } catch { throw new Error(t("sess.err.request")); }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.token) throw httpError(res.status, data, "sess.err.verify");
  keep({ wallet: data.account || data.wallet, token: data.token, expiresAt: data.expiresAt, telegram: true, display: data.display || null });
  return data.wallet;
}

export function current() {
  return session;
}

export function currentWallet() {
  return session?.wallet || null;
}

export function isSignedIn() {
  return !!session;
}

function provider() {
  return window.phantom?.solana || window.solana || null;
}

/** True when the browser has something that can sign. */
export function canSign() {
  return typeof provider()?.signMessage === "function";
}

/** A translated error for an HTTP status, with the server's English kept aside. */
function httpError(status, data, fallbackKey) {
  const key = status === 401 ? "sess.err.expired"
    : status === 429 ? "sess.err.busy"
    : status === 503 ? "sess.err.unavailable"
    : fallbackKey;
  const error = new Error(t(key, { status }));
  error.status = status;
  error.serverMessage = data?.error || null;
  return error;
}

/** Wallets reject with their own English text; a refusal gets its own message. */
function walletError(e) {
  const declined = e?.code === 4001 || /reject|declin|cancel|denied/i.test(String(e?.message || ""));
  const error = new Error(t(declined ? "sess.err.declined" : "sess.err.wallet"));
  error.cause = e;
  return error;
}

/* ---------- the handshake ---------- */

async function challenge() {
  const res = await fetch("/api/session/challenge", { headers: { accept: "application/json" } });
  if (!res.ok) throw httpError(res.status, await res.json().catch(() => null), "sess.err.challenge");
  return res.json();
}

async function verify(challengeText, signature, wallet) {
  const res = await fetch("/api/session/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ commit: challengeText.commit, message: challengeText.message, signature, wallet }),
  });
  if (!res.ok) throw httpError(res.status, await res.json().catch(() => null), "sess.err.verify");
  return res.json();
}

/**
 * Signs in. Resolves to the wallet, or throws with a message fit to show.
 *
 * `connect()` is called first because a wallet that has never approved this site
 * cannot sign, and the approval prompt is the confusing part for a first-time
 * visitor. Asking for a signature first gets refused with an opaque error.
 */
/** Signs a fresh server challenge with the browser wallet. Used to sign in, and to
 *  link a wallet to an account that is already signed in (e.g. through Telegram). */
export async function signChallenge({ connect = true } = {}) {
  const p = provider();
  if (!p) throw new Error(t("sess.err.noWallet"));

  if (connect && typeof p.connect === "function" && !p.publicKey) {
    let result;
    try { result = await p.connect(); } catch (e) { throw walletError(e); }
    const address = result?.publicKey || p.publicKey;
    if (!address) throw new Error(t("sess.err.noAddress"));
  }
  const wallet = p.publicKey?.toString();
  if (!wallet) throw new Error(t("sess.err.notConnected"));

  if (typeof p.signMessage !== "function") throw new Error(t("sess.err.cannotSign"));

  const c = await challenge();
  // The Solana wallet standard (Phantom, Solflare, Backpack) takes the message as
  // bytes and returns { signature: Uint8Array }. The server wants base64.
  let signed;
  try { signed = await p.signMessage(new TextEncoder().encode(c.message), "utf8"); } catch (e) { throw walletError(e); }
  const signature = toBase64(signed?.signature ?? signed);
  if (!signature) throw new Error(t("sess.err.noSignature"));
  return { c, signature, wallet };
}

/**
 * Signs in with the browser wallet. Resolves to the ACCOUNT id, or throws with a
 * message fit to show.
 *
 * `connect()` is called first because a wallet that has never approved this site
 * cannot sign, and the approval prompt is the confusing part for a first-time
 * visitor. Asking for a signature first gets refused with an opaque error.
 */
export async function signIn({ connect = true } = {}) {
  const { c, signature, wallet } = await signChallenge({ connect });
  const result = await verify(c, signature, wallet);
  // `wallet` in the session is the ACCOUNT id the server signed in (see server/social/identity.mjs).
  keep({ wallet: result.account || result.wallet, token: result.token, expiresAt: result.expiresAt, display: result.display || null });
  try {
    localStorage.setItem(KEY, JSON.stringify({ wallet: result.wallet }));
  } catch { /* private browsing: the greeting is a nicety, not a requirement */ }
  return result.wallet;
}

/** 64 signature bytes to base64. Returns null for anything that is not 64 bytes. */
export function toBase64(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 64) return null;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function signOut() {
  keep(null);
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
}

/** The wallet this browser used last time, for a greeting. Never a session. */
export function lastWallet() {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? JSON.parse(raw)?.wallet || null : null;
  } catch {
    return null;
  }
}

/* ---------- authenticated calls ---------- */

export function authHeaders() {
  return session ? { authorization: `Bearer ${session.token}` } : {};
}

/**
 * fetch with the session attached, and a clear error when the session has died.
 * A 401 means the token expired or the server restarted, so the next thing to do
 * is sign in again rather than to keep retrying.
 */
export async function api(path, { method = "GET", json = null } = {}) {
  const res = await fetch(path, {
    method,
    headers: { accept: "application/json", ...(json ? { "content-type": "application/json" } : {}), ...authHeaders() },
    body: json ? JSON.stringify(json) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw httpError(res.status, data, "sess.err.request");
  return data;
}
