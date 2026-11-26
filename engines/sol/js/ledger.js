/* Chain reads for the Ledger page. Every value here comes from a live Solana RPC
 * read through /api/rpc. Nothing is hard-coded from a previous run except the
 * two Pump program account addresses, which are constants in Pump's own program.
 *
 * Layout offsets come from Pump's published IDL (@pump-fun/pump-sdk 2.0.0).
 * Anchor serialises a struct as an 8-byte discriminator followed by fields in
 * declaration order, with no padding, so offsets are computed by walking fields.
 */

export const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
export const WXMR_MINT = "WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp";
export const PUMP_GLOBAL = "4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf";
export const QUOTE_CONTROL = "6z6GDdfb2AjR9ZhJmAUQ5cipJCVxQvLJhB2H8mCwTFBP";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

export const solscan = (addr, opts = {}) =>
  "https://solscan.io/account/" + addr + (opts.tx ? "/transactions" : "");

async function rpc(method, params) {
  const res = await fetch("/api/rpc", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: 1, method, params }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error("RPC returned " + res.status);
  const json = await res.json();
  if (json.error) throw new Error(method + ": " + (json.error.message || "rejected"));
  return json.result;
}

const b58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** base58 encode of a 32-byte slice. Only used to name accounts we just read. */
export function b58encode(bytes) {
  const digits = [0];
  for (const byte of bytes) {
    let carry = byte;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let out = "";
  for (const byte of bytes) { if (byte !== 0) break; out += "1"; }
  for (let i = digits.length - 1; i >= 0; i--) out += b58[digits[i]];
  return out;
}

const u64 = (b, at) => { let v = 0n; for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[at + i]); return v; };
const u32 = (b, at) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
const pk = (b, at) => b58encode(b.slice(at, at + 32));
const ZERO = "11111111111111111111111111111111";

async function account(address) {
  const r = await rpc("getAccountInfo", [address, { encoding: "base64" }]);
  if (!r.value) throw new Error("Account " + address + " not found on chain");
  return {
    address,
    slot: r.context.slot,
    owner: r.value.owner,
    lamports: r.value.lamports,
    space: r.value.space,
    bytes: Uint8Array.from(atob(r.value.data[0]), (c) => c.charCodeAt(0)),
  };
}

/* ---------- wXMR mint: the SPL mint account, read with jsonParsed ---------- */

export async function readWXMR() {
  const r = await rpc("getAccountInfo", [WXMR_MINT, { encoding: "jsonParsed" }]);
  if (!r.value) throw new Error("wXMR mint not found");
  const info = r.value.data.parsed.info;
  const supply = await rpc("getTokenSupply", [WXMR_MINT]);
  return {
    mint: WXMR_MINT,
    slot: r.context.slot,
    owner: r.value.owner,
    program: r.value.data.program,
    decimals: info.decimals,
    supplyRaw: BigInt(info.supply),
    supplyUi: Number(info.supply) / Math.pow(10, info.decimals),
    supplyFromGetTokenSupply: supply.value
      ? { amount: supply.value.amount, ui: supply.value.uiAmountString, decimals: supply.value.decimals }
      : null,
    mintAuthority: info.mintAuthority,
    freezeAuthority: info.freezeAuthority,
    isInitialized: info.isInitialized,
  };
}

/* ---------- Pump Global: key parameters, decoded field by field ---------- */

/* Declared in Pump's IDL in this order. Fee basis-point fields are deliberately
 * omitted: this project publishes no fee figures. */
const GLOBAL_FIELDS = [
  ["initialized", "bool"], ["authority", "pubkey"], ["fee_recipient", "pubkey"],
  ["initial_virtual_token_reserves", "u64"], ["initial_virtual_sol_reserves", "u64"],
  ["initial_real_token_reserves", "u64"], ["token_total_supply", "u64"],
  ["fee_basis_points", "u64"], ["withdraw_authority", "pubkey"],
  ["enable_migrate", "bool"], ["pool_migration_fee", "u64"], ["creator_fee_basis_points", "u64"],
  ["fee_recipients", ["pubkey", 7]],
  ["set_creator_authority", "pubkey"], ["admin_set_creator_authority", "pubkey"],
  ["create_v2_enabled", "bool"], ["whitelist_pda", "pubkey"], ["reserved_fee_recipient", "pubkey"],
  ["mayhem_mode_enabled", "bool"], ["reserved_fee_recipients", ["pubkey", 7]],
  ["is_cashback_enabled", "bool"], ["buyback_fee_recipients", ["pubkey", 8]],
  ["buyback_basis_points", "u64"], ["initial_virtual_quote_reserves", "u64"],
  ["whitelisted_quote_mints", ["pubkey", 1]], ["creator_fee_configurable", "bool"],
  ["max_configurable_creator_fee_bps", "u64"], ["holder_reward_claim_authority", "pubkey"],
  ["is_holder_reward_enabled", "bool"],
];

const HIDDEN_GLOBAL = new Set(["fee_basis_points", "creator_fee_basis_points", "buyback_basis_points", "pool_migration_fee", "max_configurable_creator_fee_bps"]);

const SIZE = { bool: 1, pubkey: 32, u64: 8, i64: 8 };

function readField(bytes, at, type) {
  if (type === "bool") return bytes[at] === 1;
  if (type === "pubkey") return pk(bytes, at);
  if (type === "u64") return u64(bytes, at);
  const [inner, n] = type;
  const out = [];
  for (let i = 0; i < n; i++) out.push(readField(bytes, at + i * SIZE[inner], inner));
  return out;
}

export async function readPumpGlobal() {
  const acct = await account(PUMP_GLOBAL);
  let at = 8; // Anchor discriminator
  const out = { address: PUMP_GLOBAL, slot: acct.slot, owner: acct.owner, space: acct.space, fields: {}, offsets: {} };
  for (const [name, type] of GLOBAL_FIELDS) {
    out.offsets[name] = at;
    if (!HIDDEN_GLOBAL.has(name)) {
      const value = readField(acct.bytes, at, type);
      out.fields[name] = value;
    }
    at += Array.isArray(type) ? SIZE[type[0]] * type[1] : SIZE[type];
  }
  out.decodedLength = at;
  out.fullyDecoded = at === acct.bytes.length;
  return out;
}

/* ---------- Pump QuoteControl: the list of mints admitted as quote asset ---------- */

export async function readQuoteControl() {
  const acct = await account(QUOTE_CONTROL);
  const bytes = acct.bytes;
  const admin = pk(bytes, 8);
  const reservedZero = bytes.slice(40, 104).every((b) => b === 0);
  const count = u32(bytes, 104);
  const fits = 108 + count * 40 === bytes.length;
  const entries = [];
  for (let i = 0; i < count; i++) {
    const at = 108 + i * 40;
    entries.push({ index: i, offset: at, mint: pk(bytes, at), initialVirtualQuoteReserves: u64(bytes, at + 32) });
  }
  const hit = entries.find((e) => e.mint === WXMR_MINT);
  return {
    address: QUOTE_CONTROL,
    slot: acct.slot,
    owner: acct.owner,
    space: acct.space,
    admin,
    reservedAllZero: reservedZero,
    count,
    layoutVerified: fits,
    wXMR: hit,
    entries,
  };
}

/* ---------- Everything the page needs, in one honest pass ---------- */

export async function readLedger() {
  const settled = await Promise.allSettled([readWXMR(), readPumpGlobal(), readQuoteControl()]);
  const [mint, global, quote] = settled;
  return {
    mint: mint.status === "fulfilled" ? mint.value : { error: mint.reason?.message || String(mint.reason) },
    global: global.status === "fulfilled" ? global.value : { error: global.reason?.message || String(global.reason) },
    quote: quote.status === "fulfilled" ? quote.value : { error: quote.reason?.message || String(quote.reason) },
    readAt: new Date(),
  };
}