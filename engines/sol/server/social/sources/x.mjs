/* Identity source: X (link only, never a sign-in).
 *
 * The account holds a one-time code (identity.mjs issues it). The user posts it in a
 * tweet, or puts it in their bio, and pastes the link. The post is read through
 * api.fxtwitter.com: a fixed host, a path built only from validated parts, https, no
 * redirects followed, a time limit, a byte cap, and the resolved address checked
 * against private space. The author is taken from the API response, never from the
 * pasted URL. */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { IdentityError } from '../errors.mjs';

export const SOURCE = 'x';
export const X_TWEET_MAX_AGE_MS = 24 * 3600_000;
const FX_HOST = 'api.fxtwitter.com';
const FETCH_TIMEOUT_MS = 8000;
const MAX_BYTES = 256 * 1024;

/** Accepts x.com / twitter.com (www., mobile.) post and profile URLs, https only. */
export function parseXUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new IdentityError('Paste the full link to your post or profile.'); }
  if (u.protocol !== 'https:') throw new IdentityError('The link must start with https://');
  const host = u.hostname.toLowerCase().replace(/^(www|mobile)\./, '');
  if (host !== 'x.com' && host !== 'twitter.com') throw new IdentityError('That is not an x.com link.');
  if (u.username || u.password || (u.port && u.port !== '443')) throw new IdentityError('That is not an x.com link.');
  const parts = u.pathname.split('/').filter(Boolean);
  const handle = parts[0] || '';
  if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) throw new IdentityError('That link has no valid X handle.');
  if (parts.length === 1) return { kind: 'bio', handle };
  if ((parts[1] === 'status' || parts[1] === 'statuses') && /^\d{1,25}$/.test(parts[2] || '')) return { kind: 'tweet', handle, id: parts[2] };
  throw new IdentityError('Paste a link to a post (x.com/you/status/…) or to your profile.');
}

export function isPrivateAddress(ip) {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = String(ip).toLowerCase();
  if (v === '::1' || v === '::') return true;
  if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(v);
}

export async function fetchFx(path, { resolve = lookup, fetchImpl = fetch } = {}) {
  const records = await resolve(FX_HOST, { all: true }).catch(() => []);
  if (!records.length || records.some((r) => isPrivateAddress(r.address))) throw new IdentityError('The X reader could not be reached safely. Try again later.', 502);
  let res;
  try {
    res = await fetchImpl(`https://${FX_HOST}${path}`, { redirect: 'manual', headers: { accept: 'application/json', 'user-agent': 'monerochanpad-link/1' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch { throw new IdentityError('The X reader did not answer. Try again in a minute.', 502); }
  if (res.status >= 300 && res.status < 400) throw new IdentityError('The X reader redirected; refusing to follow.', 502);
  if (res.status === 404) throw new IdentityError('That post or profile was not found. Is it public?');
  if (!res.ok) throw new IdentityError(`The X reader answered ${res.status}. Try again later.`, 502);
  if (Number(res.headers.get('content-length') || 0) > MAX_BYTES) throw new IdentityError('The X reader sent too much data.', 502);
  const reader = res.body?.getReader?.();
  let text = '';
  if (reader) {
    const dec = new TextDecoder(); let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_BYTES) { reader.cancel().catch(() => {}); throw new IdentityError('The X reader sent too much data.', 502); }
      text += dec.decode(value, { stream: true });
    }
  } else text = await res.text();
  try { return JSON.parse(text); } catch { throw new IdentityError('The X reader sent something unreadable.', 502); }
}

const norm = (s) => String(s || '').toLowerCase();

/** Checks that `rawUrl` carries `code`. Returns { subject, handle, proof }. */
export async function verifyXProof(rawUrl, code, { now = Date.now(), fetch: read = fetchFx } = {}) {
  const target = parseXUrl(rawUrl);
  if (target.kind === 'tweet') {
    const j = await read(`/${target.handle}/status/${target.id}`);
    const t = j?.tweet;
    if (!t || String(t.id) !== target.id) throw new IdentityError('That post could not be read.');
    const author = t.author || {};
    if (!author.screen_name || !author.id) throw new IdentityError('That post has no readable author.');
    // The pasted handle must be the real author: a quote of someone else's post fails.
    if (norm(author.screen_name) !== norm(target.handle)) throw new IdentityError('That post was not written by the account in the link.');
    if (!String(t.text || t.raw_text?.text || '').toUpperCase().includes(code)) throw new IdentityError('Your code is not in that post.');
    const created = Number(t.created_timestamp) * 1000 || Date.parse(t.created_at || '');
    if (!Number.isFinite(created)) throw new IdentityError('That post has no readable date.');
    if (now - created > X_TWEET_MAX_AGE_MS) throw new IdentityError('That post is older than 24 hours. Post a new one.');
    if (created - now > 5 * 60_000) throw new IdentityError('That post is dated in the future.');
    return { subject: String(author.id), handle: author.screen_name, proof: `tweet:${t.id}` };
  }
  const j = await read(`/${target.handle}`);
  const u = j?.user;
  if (!u || !u.screen_name || !u.id || norm(u.screen_name) !== norm(target.handle)) throw new IdentityError('That profile could not be read.');
  if (!String(u.description || '').toUpperCase().includes(code)) throw new IdentityError('Your code is not in that bio.');
  // A bio has no post date, so freshness comes from the code itself: one-time, 24 h.
  return { subject: String(u.id), handle: u.screen_name, proof: `bio:${u.id}:${code}` };
}
