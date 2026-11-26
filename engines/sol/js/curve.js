/* Bonding-curve progress, read straight from Pump's curve accounts.
 *
 * DexScreener's pair address for a "pumpfun" pair is the bonding-curve account
 * itself (owned by 6EF8…F6P). Layout after the 8-byte discriminator:
 *   u64 virtualTokenReserves, u64 virtualQuoteReserves, u64 realTokenReserves,
 *   u64 realQuoteReserves, u64 tokenTotalSupply, bool complete, …
 * Progress = tokens sold off the curve / tokens the curve started with.
 * The starting amount (793,100,000 tokens) is Pump's Global
 * initialRealTokenReserves, read on chain on 2026-10-08.
 */
const PUMP = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const INITIAL_REAL_TOKENS = 793_100_000_000_000n;

function u64(bytes, at) {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(bytes[at + i]);
  return v;
}

/** Map of curve address -> { progress 0..1, complete } for the addresses we could read. */
export async function curveProgress(addresses) {
  const out = new Map();
  const list = [...new Set(addresses.filter(Boolean))];
  for (let i = 0; i < list.length; i += 100) {
    const chunk = list.slice(i, i + 100);
    try {
      const res = await fetch('/api/rpc', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 1, method: 'getMultipleAccounts', params: [chunk, { encoding: 'base64' }] }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) continue;
      const json = await res.json();
      (json.result?.value || []).forEach((acct, j) => {
        if (!acct || acct.owner !== PUMP) return;
        const bytes = Uint8Array.from(atob(acct.data[0]), (ch) => ch.charCodeAt(0));
        if (bytes.length < 49) return;
        const realTokens = u64(bytes, 24);
        const complete = bytes[48] === 1;
        const sold = INITIAL_REAL_TOKENS - realTokens;
        const progress = complete ? 1 : Math.max(0, Math.min(1, Number(sold * 10000n / INITIAL_REAL_TOKENS) / 10000));
        out.set(chunk[j], { progress, complete });
      });
    } catch {
      // No progress for this chunk. The UI shows "curve progress unavailable", never a guess.
    }
  }
  return out;
}
