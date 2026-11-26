/* Launch form helpers for pump.fun creator fee sharing: the rows the creator types
   (Solana address + percent) checked live, then turned into the `feeShares` input of
   prepareLaunch. Pure and dependency-free so the browser can import it from /shared/.
   The engine validates again with validateFeeShares (shared/fee-sharing.js) before
   anything is built; this module only gives early, per-row feedback. */

export const MAX_RECIPIENTS = 10;
export const TOTAL_BPS = 10_000;

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const INDEX = new Map([...ALPHABET].map((c, i) => [c, BigInt(i)]));

// Fees sent to these are lost: the zero key, system and token programs, pump's programs, the incinerator.
const NOT_A_RECIPIENT = new Set([
  '11111111111111111111111111111111', 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', 'pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ', '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
  'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA', 'ComputeBudget111111111111111111111111111111', '1nc1nerator11111111111111111111111111111111',
]);

/** True when `s` is base58 that decodes to exactly 32 bytes (a Solana public key). */
export function isSolanaAddress(s) {
  s = String(s ?? '').trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return false;
  let n = 0n;
  for (const c of s) n = n * 58n + INDEX.get(c);
  let bytes = 0;
  while (n > 0n) { n >>= 8n; bytes++; }
  let zeros = 0;
  while (s[zeros] === '1') zeros++;
  return zeros + bytes === 32;
}

/** "12.5" -> 1250. Whole basis points only (at most 2 decimals), above 0 and at most 100%. Otherwise null. */
export function percentToBps(text) {
  const s = String(text ?? '').trim().replace(',', '.');
  if (!/^\d{1,3}(\.\d{0,2})?$/.test(s)) return null;
  const bps = Math.round(Number(s) * 100);
  return bps > 0 && bps <= TOTAL_BPS ? bps : null;
}

/** 1250 -> "12.5", 10000 -> "100". */
export const bpsToPercent = (bps) => String(Number((bps / 100).toFixed(2)));

/** The default: the launching wallet keeps 100%. */
export const defaultRows = () => [{ self: true, address: '', percent: '100' }];

/**
 * Checks the rows the creator typed.
 * @param {Array<{self?:boolean,address?:string,percent?:string}>} rows
 * @param {{wallet?:string|null}} [ctx] the connected wallet, if any (a typed copy of it is a duplicate of "me")
 * @returns {{ok:boolean,totalBps:number,errors:Array<{row:number|null,field:'address'|'percent'|null,code:string}>}}
 *   codes: none, max, address, refused, duplicate, percent, total
 */
export function checkSplit(rows, { wallet = null } = {}) {
  const errors = [];
  if (!Array.isArray(rows) || rows.length === 0) return { ok: false, totalBps: 0, errors: [{ row: null, field: null, code: 'none' }] };
  if (rows.length > MAX_RECIPIENTS) errors.push({ row: null, field: null, code: 'max' });
  const seen = new Map();
  let total = 0;
  rows.forEach((r, i) => {
    const key = r.self ? (wallet || '@self') : String(r.address ?? '').trim();
    if (!r.self) {
      if (!isSolanaAddress(key)) errors.push({ row: i, field: 'address', code: 'address' });
      else if (NOT_A_RECIPIENT.has(key)) errors.push({ row: i, field: 'address', code: 'refused' });
    }
    if (key && seen.has(key)) errors.push({ row: i, field: 'address', code: 'duplicate' });
    else if (key) seen.set(key, i);
    const bps = percentToBps(r.percent);
    if (bps == null) errors.push({ row: i, field: 'percent', code: 'percent' });
    else total += bps;
  });
  if (!errors.some((e) => e.field === 'percent') && total !== TOTAL_BPS) errors.push({ row: null, field: null, code: 'total' });
  return { ok: errors.length === 0, totalBps: total, errors };
}

/** Rows -> prepareLaunch({feeShares}). Throws when the rows do not pass checkSplit. */
export function toFeeShares(rows, ctx) {
  const c = checkSplit(rows, ctx);
  if (!c.ok) throw new Error('The fee split is not valid: ' + c.errors.map((e) => e.code).join(', ') + '.');
  return rows.map((r) => r.self ? { role: 'self', shareBps: percentToBps(r.percent) } : { role: 'wallet', address: String(r.address).trim(), shareBps: percentToBps(r.percent) });
}
