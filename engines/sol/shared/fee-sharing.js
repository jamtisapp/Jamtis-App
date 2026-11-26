/* pump.fun's built-in creator fee sharing (pump-fees program), as an opt-in
   alternative to the wXMR splitter (mcp-vault v1 stays the default route).

   How pump does it (pump-sdk 4.0.0 README "Fee Sharing" and the doc comments on
   createFeeSharingConfig / updateFeeSharesV2, read from node_modules):
     1. create_fee_sharing_config   signed by the coin's creator; the curve's creator
                                    (and pool.coin_creator once graduated) becomes the
                                    sharing-config PDA.
     2. update_fee_shares(_v2)      sets 1..10 shareholders, each > 0 bps, summing to
                                    exactly 10,000, no duplicates. Callable ONCE: after
                                    it the admin is revoked and the split is locked.
     3. distribute_creator_fees_v2  permissionless; pays each shareholder's quote ATA.
   Un-swept creator fees block 1 and 2 (6095 / 6081 / 6033), so the builder sweeps first.

   Recipients the pad offers:
     self        the launching wallet
     wallet      any other Solana address the creator types
     holders     the pad's holder-rewards wallet (VAULT.wallets.holderRewards). pump has
                 no fractional "holders" share: its holder-reward mode is a whole-coin
                 flag at create_v2 (holderReward:true, 100% of the fee, permanent), so a
                 holders SHARE has to be a wallet that pays holders out.
     moneroFund  the pad's donation wallet (VAULT.wallets.donation) that bridges to the
                 Monero General Fund. The fund itself takes XMR on Monero, not wXMR on
                 Solana, so no fund address is used directly.
   pump's GitHub "social" recipients are deliberately not offered (claimable only in
   pump.fun's own apps; a wrong value can lose the fees).

   Pure and browser-safe: no pump SDK import. The server builder is server/fee-sharing.mjs. */
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { VAULT } from "./fees.js";

export const MAX_SHAREHOLDERS = 10;
export const TOTAL_SHARE_BPS = 10_000;
export const SHARE_ROLES = Object.freeze(["self", "wallet", "holders", "moneroFund"]);
export const PUMP_FEE_PROGRAM_ID = new PublicKey("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ");

/** Program and system ids that must never be a shareholder: fees sent there are lost. */
const NOT_A_RECIPIENT = new Set([
  PublicKey.default.toBase58(), SystemProgram.programId.toBase58(), TOKEN_PROGRAM_ID.toBase58(),
  TOKEN_2022_PROGRAM_ID.toBase58(), ASSOCIATED_TOKEN_PROGRAM_ID.toBase58(), PUMP_FEE_PROGRAM_ID.toBase58(),
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
  "ComputeBudget111111111111111111111111111111", "1nc1nerator11111111111111111111111111111111",
]);

export class FeeShareError extends Error {
  constructor(message) { super(message); this.name = "FeeShareError"; }
}
const bad = (m) => { throw new FeeShareError(m); };

function parseAddress(value, label) {
  const s = String(value ?? "").trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) bad(`${label}: enter a valid Solana address.`);
  let key;
  try { key = new PublicKey(s); } catch { bad(`${label}: enter a valid Solana address.`); }
  if (key.toBase58() !== s) bad(`${label}: enter a valid Solana address.`);
  return key.toBase58();
}

/**
 * Validates the creator's split and resolves each role to an address.
 * @param {Array<{role:string,address?:string,shareBps:number}>} shares
 * @param {object} ctx
 * @param {string} ctx.creator   the launching wallet ("self")
 * @param {string} [ctx.mint]    the coin; refused as a recipient
 * @param {string[]} [ctx.forbidden]  more addresses to refuse (e.g. the sharing-config PDA)
 * @param {object} [ctx.wallets] pad wallets (VAULT.wallets)
 * @returns {Array<{role:string,address:string,shareBps:number}>}
 */
export function validateFeeShares(shares, { creator, mint = null, forbidden = [], wallets = VAULT.wallets } = {}) {
  if (!Array.isArray(shares) || shares.length === 0) bad("Add at least one fee recipient.");
  if (shares.length > MAX_SHAREHOLDERS) bad(`pump.fun allows at most ${MAX_SHAREHOLDERS} fee recipients.`);
  const self = parseAddress(creator, "Your wallet");
  const refuse = new Set([...NOT_A_RECIPIENT, ...(mint ? [parseAddress(mint, "Coin")] : []), ...forbidden.map(String)]);
  const out = [];
  let total = 0;
  shares.forEach((s, i) => {
    const n = i + 1;
    if (!s || typeof s !== "object") bad(`Recipient ${n}: missing.`);
    const role = String(s.role ?? "");
    if (!SHARE_ROLES.includes(role)) bad(`Recipient ${n}: unknown recipient type.`);
    const bps = s.shareBps;
    if (!Number.isInteger(bps) || bps <= 0 || bps > TOTAL_SHARE_BPS) bad(`Recipient ${n}: the share must be a whole number of basis points above 0 and at most ${TOTAL_SHARE_BPS}.`);
    let address;
    if (role === "self") address = self;
    else if (role === "wallet") address = parseAddress(s.address, `Recipient ${n}`);
    else if (role === "holders") address = wallets?.holderRewards ? parseAddress(wallets.holderRewards, "Holder rewards wallet") : bad("Holder rewards are not switched on yet. Choose your wallet or another wallet for now.");
    else address = wallets?.donation ? parseAddress(wallets.donation, "Monero fund wallet") : bad("The Monero General Fund payout is not set up yet. Choose your wallet or another wallet for now.");
    if (refuse.has(address)) bad(`Recipient ${n}: ${address} cannot receive fees (a program, the coin itself, or a burn address).`);
    if (out.some((o) => o.address === address)) bad(`Recipient ${n}: ${address} is listed twice. Merge the shares into one.`);
    total += bps;
    out.push({ role, address, shareBps: bps });
  });
  if (total !== TOTAL_SHARE_BPS) bad(`Shares add up to ${(total / 100).toFixed(2)}%, they must add up to exactly 100.00%.`);
  return out;
}

/**
 * Whether a decoded pump SharingConfig can still take update_fee_shares. Mirrors
 * pump-sdk 4.0.0 isSharingConfigEditable: version 1 is final, version 2 is final
 * once adminRevoked. `null` (no config yet) is editable: it will be created first.
 */
export function sharingEditable(config) {
  if (!config) return true;
  if (config.version === 1) return false;
  return !(config.version === 2 && config.adminRevoked);
}

/** Display text, e.g. "50.00% your wallet, 30.00% holders, 20.00% Monero fund". */
export function sharesSummary(shares, { creator } = {}) {
  const label = { self: "your wallet", holders: "holder rewards", moneroFund: "the Monero General Fund wallet" };
  return shares.map((s) => `${(s.shareBps / 100).toFixed(2)}% ${s.role === "wallet" ? (s.address === creator ? "your wallet" : s.address) : label[s.role]}`).join(", ");
}
