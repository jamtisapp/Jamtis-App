/* Launcher leaderboard: who launched the wXMR-quoted coins that trade today.
 *
 * Sources, both stated in the response:
 *   - DexScreener: the wXMR-quoted coins currently listed, with 24h volume and market cap.
 *   - Solana RPC: each coin's pump.fun bonding curve, which names its creator.
 *
 * A curve creator is one of three things, and the board treats them differently:
 *   - a wallet (system-owned, or an empty account): that wallet launched the coin.
 *   - the mcp-vault coin PDA for that mint: a pad launch. The PDA is not a person, so
 *     the launcher is read from the transaction that created the PDA, which the pad
 *     launch flow signs with the launcher's wallet as fee payer.
 *   - any other program account: not attributable to a person. Counted, not ranked.
 *
 * Nothing is guessed. A coin whose launcher cannot be proven is listed under
 * `unattributed` with the reason, rather than credited to someone. */
import { PublicKey } from '@solana/web3.js';
import { PUMP_PROGRAM_ID, bondingCurvePda } from '@pump-fun/pump-sdk';
import { WXMR_MINT } from '../shared/chain.js';
import { VAULT } from '../shared/fees.js';
import { coinAuthority } from '../shared/vault.js';
import { HIDDEN_MINTS } from '../js/data.js';
import { DEX_LIST_URL, fetchJson as defaultFetchJson, bestPairs, decodeCurve, createCache } from './api-v1/sources.mjs';

const PUMP = PUMP_PROGRAM_ID.toBase58();
const SYSTEM = '11111111111111111111111111111111';
const TTL_MS = 5 * 60_000;
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/**
 * @param {object} deps
 * @param {() => import('@solana/web3.js').Connection} deps.rpc
 * @param {typeof defaultFetchJson} [deps.fetchJson]
 */
export function createLeaders({ rpc, fetchJson = defaultFetchJson, now = () => Date.now() } = {}) {
  const cached = createCache({ now });
  // A pad coin's launcher never changes once its PDA exists, so it is remembered for
  // the life of the process rather than re-read on every refresh.
  const padLauncher = new Map();

  async function accounts(keys) {
    const out = [];
    for (let i = 0; i < keys.length; i += 100) {
      out.push(...(await rpc().getMultipleAccountsInfo(keys.slice(i, i + 100).map((k) => new PublicKey(k)), 'confirmed')));
    }
    return out;
  }

  /** Fee payer of the oldest transaction touching the coin PDA, if that transaction names the mint. */
  async function launcherOfPadCoin(mint, coinPda) {
    if (padLauncher.has(mint)) return padLauncher.get(mint);
    const conn = rpc();
    let before;
    let oldest = null;
    // A coin PDA sees a launch, then collects and distributes. Ten pages is far more
    // than any coin has today; the cap stops a runaway loop on a busy one.
    for (let page = 0; page < 10; page++) {
      const sigs = await conn.getSignaturesForAddress(new PublicKey(coinPda), { before, limit: 1000 }, 'confirmed');
      if (!sigs.length) break;
      oldest = sigs[sigs.length - 1];
      if (sigs.length < 1000) break;
      before = oldest.signature;
    }
    if (!oldest) return { launcher: null, reason: 'The coin PDA has no transaction history.' };
    if (oldest.err) return { launcher: null, reason: 'The first transaction on the coin PDA failed.' };
    const tx = await conn.getTransaction(oldest.signature, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' });
    const keys = tx?.transaction?.message?.staticAccountKeys ?? tx?.transaction?.message?.accountKeys ?? [];
    const list = keys.map((k) => (typeof k === 'string' ? k : k.toBase58()));
    if (!list.length) return { launcher: null, reason: 'The launch transaction could not be read.' };
    if (!list.includes(mint)) return { launcher: null, reason: 'The first transaction on the coin PDA does not name this mint.' };
    const found = { launcher: list[0], signature: oldest.signature, reason: null };
    padLauncher.set(mint, found);
    return found;
  }

  async function launchers() {
    const { value, at, stale } = await cached('launchers', TTL_MS, async () => {
      const json = await fetchJson(DEX_LIST_URL(WXMR_MINT));
      const pairs = (Array.isArray(json?.pairs) ? json.pairs : []).filter(
        (p) => p.quoteToken?.address === WXMR_MINT && p.baseToken?.address && p.baseToken.address !== WXMR_MINT && !HIDDEN_MINTS.has(p.baseToken.address),
      );
      const best = [...bestPairs(pairs).values()];
      const curves = await accounts(best.map((p) => bondingCurvePda(p.baseToken.address).toBase58()));

      const coins = best.map((p, i) => ({
        mint: p.baseToken.address,
        symbol: p.baseToken.symbol ?? null,
        volume24hUsd: num(p.volume?.h24),
        marketCapUsd: num(p.marketCap) || num(p.fdv),
        curve: decodeCurve(curves[i], PUMP),
      }));

      const creators = [...new Set(coins.filter((c) => c.curve).map((c) => c.curve.creator))];
      const creatorInfo = new Map();
      const infos = await accounts(creators);
      creators.forEach((k, i) => creatorInfo.set(k, infos[i]));

      const byWallet = new Map();
      const unattributed = [];
      for (const c of coins) {
        if (!c.curve) { unattributed.push({ mint: c.mint, symbol: c.symbol, reason: 'No pump.fun bonding curve exists for this mint.' }); continue; }
        const creator = c.curve.creator;
        const pda = coinAuthority(VAULT.programId, c.mint).toBase58();
        let wallet = null;
        let pad = false;
        let proof = null;
        if (creator === pda) {
          pad = true;
          let found;
          try { found = await launcherOfPadCoin(c.mint, pda); } catch { found = { launcher: null, reason: 'Solana RPC did not return the launch transaction.' }; }
          if (!found.launcher) { unattributed.push({ mint: c.mint, symbol: c.symbol, reason: found.reason }); continue; }
          wallet = found.launcher;
          proof = found.signature;
        } else {
          const info = creatorInfo.get(creator);
          const owner = info?.owner?.toBase58?.() ?? null;
          if (info && owner !== SYSTEM) {
            unattributed.push({ mint: c.mint, symbol: c.symbol, reason: 'The curve creator is a program account, not a wallet.' });
            continue;
          }
          // An empty account is a wallet only if the address is on the ed25519 curve. An
          // off-curve address is a PDA (pump fee sharing, for one), which no person signs for.
          if (!info && !PublicKey.isOnCurve(new PublicKey(creator).toBytes())) {
            unattributed.push({ mint: c.mint, symbol: c.symbol, reason: 'The curve creator is a program address, not a wallet.' });
            continue;
          }
          wallet = creator;
        }
        const row = byWallet.get(wallet) ?? { wallet, coins: 0, padCoins: 0, volume24hUsd: 0, marketCapUsd: 0, top: null, launches: [] };
        row.coins += 1;
        if (pad) row.padCoins += 1;
        row.volume24hUsd += c.volume24hUsd;
        row.marketCapUsd += c.marketCapUsd;
        if (!row.top || c.marketCapUsd > row.top.marketCapUsd) row.top = { mint: c.mint, symbol: c.symbol, marketCapUsd: c.marketCapUsd };
        row.launches.push({ mint: c.mint, symbol: c.symbol, pad, proof });
        byWallet.set(wallet, row);
      }

      const rows = [...byWallet.values()]
        .sort((a, b) => b.coins - a.coins || b.volume24hUsd - a.volume24hUsd || b.marketCapUsd - a.marketCapUsd)
        .map((r, i) => ({ rank: i + 1, ...r }));
      return { rows, coinsRead: coins.length, unattributed };
    });
    return {
      rows: value.rows,
      coinsRead: value.coinsRead,
      unattributed: value.unattributed,
      fetchedAt: new Date(at).toISOString(),
      stale,
      window: 'wXMR-quoted coins DexScreener lists right now. A coin that has been delisted is not counted.',
      sources: ['dexscreener', 'solana-rpc'],
    };
  }

  return { launchers, launcherOfPadCoin };
}
