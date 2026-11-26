/* The fee schedule. One file, imported by the browser and the server, and kept
 * identical to programs/mcp-vault (Split::default), so the page can never show a
 * number the on-chain program would not enforce.
 *
 * Decided 2026-10-08 by the owner: copy sapling.cash's split for coins other
 * people launch. 2.00% of trade value:
 *
 *   bucket       bps of trade   where it goes
 *   your choice       80        the deployer's payee (wallet, holders, Monero fund)
 *   liquidity         50        the LP treasury wallet. Pairs are added by hand,
 *                               so the community can vote on which ecosystem
 *   buyback           50        the buyback wallet. Buyback + burn of $MOONERO is planned; no executor exists yet
 *   platform          20        the pad's revenue
 *
 * $MONEROCHAN itself does not use this split. Its pump.fun creator is the launch wallet
 * 2cJ4ZMr8xVqB2Z2w6PAozKTceP27MunAEuPaBmJDnzzK (it paid the create transaction and is the
 * coin_creator on the curve and on the PumpSwap pool), and no pump.fun fee-sharing config
 * exists for the mint (checked 2026-10-13). So its creator fee goes to that launch wallet,
 * not to the treasury, and none of it is burned.
 *
 * Enforced by the program, not by a key: the deployer can never get less than
 * 0.80%, and any change to the split or the payout wallets waits 48 hours.
 */

/** Pump Global, read from mainnet 2026-11-25. Rechecked before each launch. */
export const MAX_CREATOR_FEE_BPS = 100;
export const DEFAULT_CREATOR_FEE_BPS = 100;

/** Legacy v1 splitter denominator, NOT the fee for new launches. Keep at 200:
 * deployed records and payout arithmetic use these 80/50/50/20 proportions. */
export const CREATOR_FEE_BPS = 200;

/** Shown in the UI. Percent of the 2.00% fee, and the equivalent percent of a trade. */
export const SPLIT = [
  {
    k: "Your choice",
    bps: 80,
    note: "You pick where it goes: your wallet, another wallet, this coin's holders, or a Monero fund. Set once, at launch.",
  },
  {
    k: "Liquidity",
    bps: 50,
    note: "Goes to the liquidity wallet. Liquidity is added by hand; none has been added from fees yet.",
  },
  {
    k: "Buyback wallet",
    bps: 50,
    note: "Goes to the buyback wallet. Buyback + burn of $MOONERO is coming: it is not running yet, and no buyback burn has happened.",
  },
  {
    k: "The pad",
    bps: 20,
    note: "The pad's revenue: the keeper bot, the indexer, hosting.",
  },
];

/** Guarantees the program enforces, so no key can quietly break them. */
export const SPLIT_RULES = {
  /** The deployer's slice can never be cut below this, in bps of the fee (= 0.80%). sapling.cash allows zero. */
  deployerFloorBps: 4000,
  /** 48h before a changed split or payout wallet applies. sapling.cash has no delay. */
  changeDelaySeconds: 172800,
  /** Hard floors and ceilings on the pad-controlled buckets, in bps of the fee. */
  lpFloorBps: 2500,
  operationsCeilingBps: 2000,
  /** Liquidity is never pooled automatically. A person adds it, pairs chosen by vote. */
  manualLiquidity: true,
  /** Burns apply to coins other people launch. $MONEROCHAN's own fee is never burned. */
  padTokenBurned: false,
};

/** Flat fee to create a coin, in lamports. Mirrors sapling.cash's 0.01 SOL. */
export const LAUNCH_FEE_LAMPORTS = 10_000_000;

/** The pad's own token. Ticker is exactly 10 characters, pump.fun's maximum. */
// Official community links. The Telegram link is a named invite link made by the
// group bot for the website, so it can be revoked without touching other links.
export const COMMUNITY = {
  x: "https://x.com/MonerochanPad",
  xHandle: "@MonerochanPad",
  telegram: "https://t.me/monerochanpad",
};

export const PAD_TOKEN = {
  name: "Monerochan",
  symbol: "MONEROCHAN",
  // Relaunched 2026-10-09. The first launch (6u7rpMuj…pump) was withdrawn because
  // of a typo in its name. Verified on chain: quote wXMR, creator fee 2.00%.
  mint: "87sezD3dkRJfmVtJfFivMKTjd4afSDahTjq664Yapump",
  creatorFeeBps: 200,
  // Same logo as the token metadata, served locally: DexScreener has no image for
  // this mint yet and public IPFS gateways are slow or blocked.
  image: "assets/pad-token.jpg",
  previousMint: "6u7rpMujMmWnpn4FDaXhsi3ru5oAnFhRP8eQHxfNpump",
  // Burned by pump.fun right after the curve graduated to PumpSwap on 2026-10-10:
  // 29 BoostBuyAndBurn transactions, 18:21-18:27 UTC, signed by the PumpSwap pool.
  // Sum of their receipts (server/burns.mjs, data/burns-seed.json). Not a pad buyback;
  // kept apart so "burned" is never presented as pad buyback burns.
  graduationBurn: 46871233.58576,
  // pump.fun's creator for this mint: the wallet that launched it. No fee-sharing config.
  creator: "2cJ4ZMr8xVqB2Z2w6PAozKTceP27MunAEuPaBmJDnzzK",
  note: "The pad's own token. Its creator fee goes to the launch wallet: no pump.fun fee sharing is set up for it, so none of it reaches the treasury. The pad buyback (coming, not running yet) targets $MOONERO, not this token.",
};

/** Other tokens using the pad token's name or ticker. Shown as "Not the pad token" in the
 *  lobby, as a banner on their coin page, and in the bot's /ca reply. Each mint was read on
 *  chain (Token-2022 mint, name/symbol from its metadata) on 2026-10-13. Not an accusation:
 *  only that they are a different token from $MONEROCHAN. */
export const LOOKALIKES = [
  { mint: "Db6fwWFB6BAhkSiRW1txGzvEnCVWokRQ1Pn95UqV9XMR", name: "Monero Chan", symbol: "MONEROCHAN", where: "XMR20 launchpad", x: "https://x.com/MoneroChanSOL" },
  { mint: "39HqgQ18g9R33sUfKq1TjX4sbKrgTb4YntnBCFhURJvy", name: "Monero-Chan", symbol: "MONEROCHAN", where: "Raydium and Meteora" },
];
/** True for a mint on the lookalike list (the withdrawn first launch has its own handling). */
export const isLookalike = (mint) => LOOKALIKES.some((l) => l.mint === mint);

/** Where a deployer can send their 0.80%. The only one that can change later is `redirect`. */
export const PAYEE_KINDS = [
  {
    id: "holders",
    label: "This coin's holders",
    blurb: "Split between everyone holding the coin when a reward run happens. Permanent.",
    permanent: true,
  },
  {
    id: "self",
    label: "My wallet",
    blurb: "Straight to the wallet that launches. The default.",
    permanent: false,
  },
  {
    id: "holders-signed",
    label: "Holders (you sign)",
    blurb: "Your share comes to your wallet, and the site prepares payouts to holders for you to sign. A public promise, not enforced on chain.",
    permanent: false,
    needsPct: true,
  },
  {
    id: "wallet",
    label: "Another wallet",
    blurb: "You name the address. They control it from that moment; you keep none.",
    permanent: false,
    needsAddress: true,
  },
  {
    id: "monero-fund",
    label: "A Monero fund",
    blurb: "To the Monero General Development Fund or MAGIC. Permanent, and on chain.",
    permanent: true,
    needsChoice: true,
  },
];

/* Both funds take XMR on Monero, not tokens on Solana, so paying them needs a
   donation wallet that bridges and forwards. Until VAULT.wallets.donation is set,
   the option is shown but refused at launch. No fund address is stored here
   because a wrong or truncated one would send money nowhere. */
export const MONERO_FUNDS = [
  { id: "mgf", label: "Monero General Development Fund" },
  { id: "magic", label: "MAGIC Monero Fund" },
];

/** Quote asset for a new coin. The vault splits SPL tokens, so only wXMR is live. */
export const PAIRS = [
  { id: "wxmr", label: "wXMR", mint: "WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp", decimals: 12, note: "Monero on Solana. Trades are public.", available: true },
  { id: "wsol", label: "SOL", mint: "So11111111111111111111111111111111111111112", decimals: 9, note: "Coming later. A SOL coin pays its fee in SOL, which the splitter does not handle yet.", available: false },
];

/**
 * The on-chain splitter and the pad's receiving wallets.
 *
 * Launching is refused until every value the launch needs is set AND the program
 * is found deployed on chain. A coin whose creator points at a program that does
 * not exist would have no way to collect its fees, so this gate is not optional.
 *
 * Fill these in, in this file, once the wallets exist:
 *   treasury       receives the 0.01 SOL launch fee
 *   holderRewards  receives the 0.80% for coins that chose "holders"
 *   donation       receives the 0.80% for coins that chose a Monero fund
 * The liquidity, buyback and platform wallets live in the program's own config
 * account, set by `init`, so they cannot be changed from the website.
 */
export const VAULT = {
  programId: "3zRgReVhKv6VwUjZi45ubHQ68YtnUREWpohvKDumNWR4",
  creatorFeeBps: DEFAULT_CREATOR_FEE_BPS,
  wallets: {
    treasury: "Euo2zD9hAbKcPZPDzLkeLYpo9oWbj5A9tTxDmZS8gK17", // Squads multisig vault
    holderRewards: null,
    donation: null,
  },
};

const SUM = SPLIT.reduce((n, s) => n + s.bps, 0);
if (SUM !== CREATOR_FEE_BPS) {
  throw new Error(`Split is ${SUM} bps but the creator fee is ${CREATOR_FEE_BPS} bps.`);
}

/** Fee in basis points for one bucket. Throws on an unknown name so a typo cannot slip through. */
export function bucketBps(name) {
  const hit = SPLIT.find((s) => s.k === name);
  if (!hit) throw new Error(`Unknown fee bucket: ${name}`);
  return hit.bps;
}

/** Every split as integer bps of the trade value, which is what the program takes. */
export function splitOfTradeBps() {
  return SPLIT.map((s) => ({ k: s.k, bps: s.bps }));
}

export function validatePayee(input) {
  const kind = String(input.kind || "").trim();
  const known = PAYEE_KINDS.find((k) => k.id === kind);
  if (!known) throw new Error("Choose where your share goes.");
  if (known.needsAddress && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(input.address || "").trim())) {
    throw new Error("Enter a valid Solana address.");
  }
  if (known.needsChoice && !MONERO_FUNDS.some((f) => f.id === input.fund)) {
    throw new Error("Choose a fund.");
  }
  return { kind, address: known.needsAddress ? String(input.address).trim() : null, fund: known.needsChoice ? input.fund : null };
}
