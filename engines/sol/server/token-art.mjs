// Lazy artwork resolution: indexed image first, then the mint's own metadata.
// Shared by every quote market. Never infer identity from a ticker or invent art.
import { PublicKey } from '@solana/web3.js';
import { BLANK_GIF, iconProxy, iconSource } from './census.mjs';
import { coinMeta } from './trenches.mjs';

const cache = new Map(), pending = new Map(), queue = [];
let active = 0;
const blank = () => ({ status: 200, type: 'image/gif', body: BLANK_GIF, maxAge: 60 });
const rpcBatches = new WeakMap();
// Group simultaneous mint reads into one RPC request, including Metaplex fallbacks.
export function artworkRpc(rpc) {
  if (!rpc?.getMultipleAccountsInfo) return rpc;
  if (rpcBatches.has(rpc)) return rpcBatches.get(rpc);
  const groups = new Map();
  const wrapper = { getAccountInfo(key, commitment) {
    const id = JSON.stringify(commitment ?? null);
    let batch = groups.get(id);
    if (!batch) {
      batch = []; groups.set(id, batch);
      setTimeout(async () => {
        groups.delete(id);
        try {
          const accounts = await rpc.getMultipleAccountsInfo(batch.map(r => r.key), commitment);
          batch.forEach((r, i) => r.resolve(accounts[i]));
        } catch (e) { batch.forEach(r => r.reject(e)); }
      }, 20);
    }
    return new Promise((resolve, reject) => batch.push({ key, resolve, reject }));
  } };
  rpcBatches.set(rpc, wrapper);
  return wrapper;
}
async function limited(work) {
  if (active >= 4) await new Promise(resolve => queue.push(resolve));
  else active++;
  try { return await work(); }
  finally { const next = queue.shift(); if (next) next(); else active--; }
}

export async function tokenArt(mint, { url, rpc, getTokenMetadata, fetchImpl = fetch, metadata = coinMeta, now = Date.now } = {}) {
  let key;
  try { key = new PublicKey(mint).toBase58(); }
  catch { return blank(); }
  // Existing census URLs are already proxied. Unwrap only this exact local route.
  if (typeof url === 'string' && url.startsWith('/api/icon?u=')) url = new URL(url, 'http://localhost').searchParams.get('u');
  const source = iconSource(url), id = key + '|' + (source || '');
  const hit = cache.get(id);
  if (hit && hit.until > now()) return hit.value;
  if (pending.has(id)) return pending.get(id);
  if (pending.size >= 128) return blank();
  const task = limited(async () => {
    let out = blank();
    try {
      if (source) out = await iconProxy(source, { fetchImpl, now });
      if (out.body.equals(BLANK_GIF)) {
        const meta = await metadata({ mint: key, rpc: artworkRpc(rpc), getTokenMetadata, fetchImpl });
        if (iconSource(meta.image) && iconSource(meta.image) !== source) out = await iconProxy(meta.image, { fetchImpl, now });
      }
    } catch { /* A dead metadata host must not break the markets list. */ }
    if (out.body.length <= 200_000) {
      cache.set(id, { value: out, until: now() + out.maxAge * 1000 });
      if (cache.size > 400) cache.delete(cache.keys().next().value);
    }
    return out;
  });
  pending.set(id, task);
  try { return await task; } finally { pending.delete(id); }
}
