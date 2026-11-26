//! Monerochanpad vault program.
//!
//! Takes the creator fee pump.fun pays on every trade of a coin launched on the
//! pad and splits it on chain. The pad's own buckets are fixed in absolute basis
//! points of TRADE VALUE, and each coin chooses its own total creator fee:
//!
//!   liquidity  50 bps  (0.50% of the trade)        to the LP treasury wallet;
//!                                                     pairs are added by hand, so
//!                                                     the community can vote on them
//!   buyback    50 bps  (0.50%)                     to the buyback wallet, which
//!                                                     buys $MONEROCHAN and burns it
//!   platform   20 bps  (0.20%)                     the pad's own revenue, MINUS
//!                                                     the referrer's cut when the
//!                                                     coin was launched through a link
//!   referrer   30% of platform (6 bps, 0.06%)      write-once, absent means 0
//!   deployer   fee - 120 bps                       the rest, floor is enforced
//!
//! So a coin at the 2.00% floor gives its deployer 0.80% and one at the 3.00%
//! ceiling gives it 1.80%, while the pad's buckets never move with that choice.
//! That is the property that lets the pad's share and the referrer's share be
//! published as one table (see tasks/splitter-upgrade.md).
//!
//! The referrer is NOT paid during `distribute`. Its slice lands in a per-coin,
//! per-currency owed account whose balance IS the ledger, and the referrer claims
//! it whenever it likes. This keeps `distribute` permissionless and unfailable on
//! a referrer that has never created a token account.
//!
//! The pad's own token, $MONEROCHAN, does NOT go through this program. Its creator
//! is the treasury wallet directly, so 100% of its creator fee is treasury revenue
//! and none of it is burned. Same as sapling.cash does with $SAPLING.
//!
//! Guarantees, enforced here rather than by an admin key:
//!   1. The deployer's share can never be configured below DEPLOYER_FLOOR_BPS.
//!      sapling.cash allows zero here.
//!   2. Any change, to the split OR to a payout wallet, waits CHANGE_DELAY_SECONDS.
//!      sapling.cash applies both instantly.
//!   3. Fees are moved only by this program's PDA, so no wallet can redirect a
//!      coin's fees, and the deployer slice always goes to the recorded payee.
//!   4. The referrer is written once, at launch, by an instruction the new mint
//!      must sign, and can never be the payee or the coin PDA.

use pinocchio::program_error::ProgramError;

pub mod handlers;

pub use handlers::*;

/// Dispatch. Tag 0 is reserved so a zeroed instruction cannot land in a handler.
fn process_instruction(
    program_id: &[u8; 32],
    accounts: &[pinocchio::account_info::AccountInfo],
    data: &[u8],
) -> pinocchio::ProgramResult {
    let (tag, rest) = data.split_first().ok_or(VaultError::BadArgument)?;
    match *tag {
        TAG_INIT => handlers::init(program_id, accounts, rest),
        TAG_PROPOSE => handlers::propose(program_id, accounts, rest),
        TAG_APPLY_PENDING => handlers::apply_pending(program_id, accounts),
        TAG_REGISTER_COIN => handlers::register_coin(program_id, accounts, rest),
        TAG_SET_PAYEE => handlers::set_payee(program_id, accounts, rest),
        TAG_DISTRIBUTE => handlers::distribute(program_id, accounts, rest),
        TAG_COLLECT => handlers::collect(program_id, accounts, rest),
        TAG_SET_ADMIN => handlers::set_admin(program_id, accounts, rest),
        TAG_CLAIM_REFERRER => handlers::claim_referrer(program_id, accounts),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

// pinocchio 0.8.3 exports `entrypoint!` but only resolves it after a bare `use`.
use pinocchio::entrypoint;
entrypoint!(process_instruction);

/* ------------------------------------------------------------ instruction */

pub const TAG_INIT: u8 = 1;
pub const TAG_PROPOSE: u8 = 2;
pub const TAG_APPLY_PENDING: u8 = 3;
pub const TAG_REGISTER_COIN: u8 = 4;
pub const TAG_SET_PAYEE: u8 = 5;
pub const TAG_DISTRIBUTE: u8 = 6;
pub const TAG_COLLECT: u8 = 7;
pub const TAG_SET_ADMIN: u8 = 8;
pub const TAG_CLAIM_REFERRER: u8 = 9;

/* -------------------------------------------------------------- register data */

/// The v2 `register_coin` payload after the tag: payee 32, kind 1, fee 2, flags 1,
/// referrer 32. The 33-byte v1 payload is still accepted and means "200 bps, no
/// referrer", so an older client cannot brick a launch.
pub const REGISTER_V1_LEN: usize = 33;
pub const REGISTER_V2_LEN: usize = 68;

pub const REG_PAYEE: usize = 0;
pub const REG_KIND: usize = 32;
pub const REG_FEE_BPS: usize = 33;
pub const REG_FLAGS: usize = 35;
pub const REG_REFERRER: usize = 36;

/* ------------------------------------------------------------- parameters */

/// Total creator fee, in basis points of trade value. pump.fun's ceiling is 300.
pub const CREATOR_FEE_BPS: u16 = 200;

/// Lowest and highest total creator fee a coin may launch with. The SDK and the
/// program both gate on this range; pump.fun's own ceiling is
/// `Global.maxConfigurableCreatorFeeBps`, read as 300 on mainnet 2026-10-10.
pub const CREATOR_FEE_MIN_BPS: u16 = 200;
pub const CREATOR_FEE_MAX_BPS: u16 = 300;

/// The pad's own buckets, fixed in absolute bps. Their sum is what a deployer
/// never gets: deployer = fee - PAD_BUCKETS_TOTAL_BPS.
pub const PAD_BUCKETS_TOTAL_BPS: u16 = 120;

/// The deployer's share can never be configured below this, in bps of the fee.
pub const DEPLOYER_FLOOR_BPS: u16 = 80;

/// How long a signed change waits before it applies. 48 hours.
pub const CHANGE_DELAY_SECONDS: i64 = 172_800;

/// Liquidity can never be configured below this, in bps of the fee.
pub const LIQUIDITY_FLOOR_BPS: u16 = 50;

/// The pad's platform cut can never be configured above this, in bps of the fee.
pub const PLATFORM_CEILING_BPS: u16 = 40;

pub const SEED_CONFIG: &[u8] = b"config";
pub const SEED_COIN: &[u8] = b"coin-authority";

/// The per-coin, per-currency account a referrer's share accumulates in.
///
/// Its token balance IS the ledger. There is no separate counter to get out of
/// step with the money, and the token program itself refuses to let it go
/// negative, so a claim can never pay out more than was earned. The address is
/// keyed by both mints because a coin can be quoted in more than one currency
/// once it graduates, and each currency's earnings are owed separately.
pub const SEED_OWED: &[u8] = b"owed";

/// SPL Token program, TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA.
pub const TOKEN_PROGRAM_ID: [u8; 32] = [
    0x06, 0xdd, 0xf6, 0xe1, 0xd7, 0x65, 0xa1, 0x93, 0xd9, 0xcb, 0xe1, 0x46, 0xce, 0xeb, 0x79, 0xac,
    0x1c, 0xb4, 0x85, 0xed, 0x5f, 0x5b, 0x37, 0x91, 0x3a, 0x8c, 0xf5, 0x85, 0x7e, 0xff, 0x00, 0xa9,
];

/// Token-2022, TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb.
///
/// The quote mint decides which token program moves the money, because a pool can
/// be quoted in either. Both programs encode `TransferChecked` as tag 12 and both
/// lay out a token account as mint@0, owner@32, amount@64, and a mint with
/// decimals@44, so the same instruction bytes and the same offsets serve both.
/// What is NOT shared is the transfer fee: a Token-2022 mint carrying a
/// `TransferFeeConfig` withholds part of every transfer, which would silently
/// under-pay a bucket, so such a quote mint is refused. See `quote_program_ok`.
pub const TOKEN_2022_PROGRAM_ID: [u8; 32] = [
    0x06, 0xdd, 0xf6, 0xe1, 0xee, 0x75, 0x8f, 0xde, 0x18, 0x42, 0x5d, 0xbc, 0xe4, 0x6c, 0xcd, 0xda,
    0xb6, 0x1a, 0xfc, 0x4d, 0x83, 0xb9, 0x0d, 0x27, 0xfe, 0xbd, 0xf9, 0x28, 0xd8, 0xa1, 0x8b, 0xfc,
];

/// The only token programs whose mints may be the quote currency.
pub fn is_token_program(key: &[u8; 32]) -> bool {
    *key == TOKEN_PROGRAM_ID || *key == TOKEN_2022_PROGRAM_ID
}

/// pump.fun program, 6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P.
pub const PUMP_PROGRAM_ID: [u8; 32] = [
    0x01, 0x56, 0xe0, 0xf6, 0x93, 0x66, 0x5a, 0xcf, 0x44, 0xdb, 0x15, 0x68, 0xbf, 0x17, 0x5b, 0xaa,
    0x51, 0x89, 0xcb, 0x97, 0xf5, 0xd2, 0xff, 0x3b, 0x65, 0x5d, 0x2b, 0xb6, 0xfd, 0x6d, 0x18, 0xb0,
];

/// BPF upgradeable loader, BPFLoaderUpgradeab1e11111111111111111111111.
pub const UPGRADEABLE_LOADER_ID: [u8; 32] = [
    2, 168, 246, 145, 78, 136, 161, 176, 226, 16, 21, 62, 247, 99, 174, 43,
    0, 194, 185, 61, 22, 193, 36, 210, 192, 83, 122, 16, 4, 128, 0, 0,
];

/// pump.fun `collect_creator_fee_v2` discriminator, from the pump IDL.
pub const PUMP_COLLECT_V2: [u8; 8] = [207, 17, 138, 242, 4, 34, 19, 56];

/* ----------------------------------------------------------------- buckets */

pub const BUCKETS: usize = 5;
pub const BUCKET_DEPLOYER: usize = 0;
pub const BUCKET_LIQUIDITY: usize = 1;
pub const BUCKET_BUYBACK: usize = 2;
pub const BUCKET_PLATFORM: usize = 3;
pub const BUCKET_REFERRER: usize = 4;
pub const BUCKET_NAMES: [&str; BUCKETS] =
    ["deployer", "liquidity", "buyback", "platform", "referrer"];

/// What fraction of the pad's platform bucket a referrer takes, in percent.
/// 30% of 20 bps is 6 bps of trade value. It is taken out of the pad's bucket and
/// never out of the deployer's, which is why `deployer = fee - 120` holds whether
/// or not the coin was referred.
pub const REFERRER_SHARE_PCT: u16 = 30;

/// Flag bit 0 in a v2 coin record: this coin has a referrer.
pub const COIN_FLAG_HAS_REFERRER: u8 = 1;

/* ------------------------------------------------------------------ errors */

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum VaultError {
    NotAdmin = 0,
    AlreadyInitialised,
    NotConfig,
    NotInitialised,
    SplitDoesNotAddUp,
    DeployerFloorBreached,
    LiquidityFloorBreached,
    PlatformCeilingBreached,
    ChangeNotYetEffective,
    NotThisCoin,
    MintMismatch,
    WrongPayee,
    WrongWallet,
    PayeeIsPermanent,
    BadPayeeKind,
    BadAccount,
    BadArgument,
    NothingToDistribute,
    Overflow,
    /// register_coin was given a creator fee outside 200..=300.
    ///
    /// Codes 0..=19 are the deployed program's own and must never move: 19 was the
    /// first free slot, so the v2 errors start there rather than at 0.
    FeeOutOfRange = 19,
    /// A referrer of all zeros, of the coin's own creator, or otherwise unusable.
    BadReferrer,
    /// The payee was also offered as the referrer, i.e. self-referral.
    ReferrerIsPayee,
    /// The quote mint is owned by neither classic SPL Token nor Token-2022.
    UnsupportedQuoteMint,
    /// The quote mint is fine but uninitialised, so `decimals` is meaningless.
    QuoteMintNotInitialised,
    /// A Token-2022 quote mint with a transfer fee, which would under-pay a bucket.
    QuoteMintHasTransferFee,
    /// The quote mint is the coin's own base mint, which cannot happen on a pool.
    QuoteIsCoinMint,
    /// Nothing has accrued in the owed account.
    NothingToClaim,
}

impl From<VaultError> for ProgramError {
    fn from(e: VaultError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

pub type ProgramResult = Result<(), ProgramError>;

/* ------------------------------------------------------------------- payee */

/// Where a deployer's own share goes. Chosen once, when the coin is created.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum PayeeKind {
    Wallet,
    Holders,
    MoneroFund,
}

impl PayeeKind {
    pub fn from_u8(v: u8) -> Result<Self, VaultError> {
        match v {
            0 => Ok(PayeeKind::Wallet),
            1 => Ok(PayeeKind::Holders),
            2 => Ok(PayeeKind::MoneroFund),
            _ => Err(VaultError::BadPayeeKind),
        }
    }
    /// Holders and MoneroFund are one-way doors. Only Wallet can be redirected.
    pub fn is_permanent(self) -> bool {
        !matches!(self, PayeeKind::Wallet)
    }
}

/* -------------------------------------------------------------- split math */

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Split {
    pub deployer_bps: u16,
    pub liquidity_bps: u16,
    pub buyback_bps: u16,
    pub platform_bps: u16,
}

impl Default for Split {
    /// sapling.cash's split: 80 / 50 / 50 / 20 bps of a 2.00% fee.
    fn default() -> Self {
        Split { deployer_bps: 80, liquidity_bps: 50, buyback_bps: 50, platform_bps: 20 }
    }
}

impl Split {
    pub fn bps(&self, bucket: usize) -> u16 {
        match bucket {
            BUCKET_DEPLOYER => self.deployer_bps,
            BUCKET_LIQUIDITY => self.liquidity_bps,
            BUCKET_BUYBACK => self.buyback_bps,
            _ => self.platform_bps,
        }
    }

    pub fn total(&self) -> u32 {
        self.deployer_bps as u32 + self.liquidity_bps as u32 + self.buyback_bps as u32 + self.platform_bps as u32
    }

    /// Every invariant, in one place, so no code path can skip one.
    pub fn validate(&self) -> Result<(), VaultError> {
        if self.total() != CREATOR_FEE_BPS as u32 {
            return Err(VaultError::SplitDoesNotAddUp);
        }
        if self.deployer_bps < DEPLOYER_FLOOR_BPS {
            return Err(VaultError::DeployerFloorBreached);
        }
        if self.liquidity_bps < LIQUIDITY_FLOOR_BPS {
            return Err(VaultError::LiquidityFloorBreached);
        }
        if self.platform_bps > PLATFORM_CEILING_BPS {
            return Err(VaultError::PlatformCeilingBreached);
        }
        Ok(())
    }
}

/// How much of `fee_amount` goes to each bucket, in index order.
///
/// `fee_bps` is the coin's own total creator fee and is the denominator, not
/// `CREATOR_FEE_BPS`. The pad's buckets stay fixed in absolute bps of trade value,
/// and the deployer takes the rest: `deployer = fee_bps - 120`. So a coin at
/// 300 bps gives its deployer 180 and the pad still collects 50 + 50 + 20 (or
/// 50 + 50 + 14 + 6 when it has a referrer). The config's `deployer_bps` field is
/// therefore NOT used here; for a v1 coin (fee 200, no referrer) this reproduces
/// the deployed program's output exactly, which the golden test pins.
///
/// The remainder from rounding always falls to liquidity, so the deployer,
/// buyback, platform and referrer are never rounded up, and the parts sum to
/// `fee_amount`. Referrer is last in the rounding loop precisely so that adding it
/// cannot move any of the other four for an unreferred coin.
pub fn split_amounts(
    fee_amount: u64,
    split: &Split,
    fee_bps: u16,
    has_referrer: bool,
) -> Result<[u64; BUCKETS], VaultError> {
    let total = fee_bps as u128;
    if total == 0 {
        return Err(VaultError::BadArgument);
    }
    let referrer_bps = if has_referrer { referrer_bps(split) } else { 0 };
    // What the pad keeps in total, in absolute bps. The referrer's cut comes out of
    // the platform bucket and is counted here at the FULL platform figure, because
    // the pad and the referrer together still take 120 between them: that is what
    // makes the deployer exactly fee - 120 whether or not the coin was referred.
    let pad_bps = split.liquidity_bps as u128 + split.buyback_bps as u128 + split.platform_bps as u128;
    if pad_bps >= total {
        return Err(VaultError::DeployerFloorBreached);
    }
    let deployer_bps = total - pad_bps;

    let mut out = [0u64; BUCKETS];
    let mut assigned: u64 = 0;
    for bucket in [BUCKET_DEPLOYER, BUCKET_BUYBACK, BUCKET_PLATFORM, BUCKET_REFERRER] {
        let bps = match bucket {
            BUCKET_DEPLOYER => deployer_bps,
            BUCKET_PLATFORM => split.platform_bps as u128 - referrer_bps as u128,
            BUCKET_REFERRER => referrer_bps as u128,
            _ => split.buyback_bps as u128,
        };
        let part = (fee_amount as u128 * bps / total) as u64;
        out[bucket] = part;
        assigned = assigned.checked_add(part).ok_or(VaultError::Overflow)?;
    }
    out[BUCKET_LIQUIDITY] = fee_amount.checked_sub(assigned).ok_or(VaultError::Overflow)?;
    Ok(out)
}

/// The referrer's share of the pad's platform bucket, in absolute bps of trade.
///
/// Derived rather than stored, so a config that lowers the platform bucket lowers
/// the referral with it and the two can never drift apart. Integer division floors,
/// so the pad never ends up paying less than 30% of what it reduced itself to.
pub fn referrer_bps(split: &Split) -> u16 {
    (u32::from(split.platform_bps) * u32::from(REFERRER_SHARE_PCT) / 100) as u16
}

/* --------------------------------------------------------- launch checks */

/// The total creator fee a coin may launch with.
///
/// 200..=300, matching `CREATOR_FEE_MIN_BPS`/`MAX` and pump's own
/// `maxConfigurableCreatorFeeBps`. Checked here rather than trusted from the client,
/// because the number decides how the money is divided and a deployer picking their
/// own fee is exactly the party that would benefit from an unchecked one.
pub fn check_creator_fee(bps: u16) -> Result<(), VaultError> {
    if (CREATOR_FEE_MIN_BPS..=CREATOR_FEE_MAX_BPS).contains(&bps) {
        Ok(())
    } else {
        Err(VaultError::FeeOutOfRange)
    }
}

/// Every way a proposed referrer can be refused, in one place.
///
/// `creator` is the coin PDA. Two of these rules are not about fairness but about
/// the referral being claimable at all: a referrer that is the payee would be the
/// coin paying itself, and one that is the coin PDA is a program that cannot sign,
/// so the 6 bps would be locked forever. Both are caught at launch, where the mint
/// still signs and the launch can simply be re-issued.
pub fn check_referrer(referrer: [u8; 32], payee: [u8; 32], creator: [u8; 32]) -> Result<(), VaultError> {
    if referrer == [0u8; 32] || referrer == creator {
        return Err(VaultError::BadReferrer);
    }
    if referrer == payee {
        return Err(VaultError::ReferrerIsPayee);
    }
    Ok(())
}

/// The three wallets fees are paid to, besides the deployer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct Wallets {
    /// LP treasury: liquidity is added by hand from here, pairs chosen by vote.
    pub liquidity: [u8; 32],
    /// Buyback wallet: buys $MONEROCHAN and burns it.
    pub buyback: [u8; 32],
    /// Platform revenue.
    pub platform: [u8; 32],
}

impl Wallets {
    pub fn get(&self, bucket: usize) -> &[u8; 32] {
        match bucket {
            BUCKET_LIQUIDITY => &self.liquidity,
            BUCKET_BUYBACK => &self.buyback,
            _ => &self.platform,
        }
    }
    pub fn validate(&self) -> Result<(), VaultError> {
        for w in [&self.liquidity, &self.buyback, &self.platform] {
            if *w == [0u8; 32] {
                return Err(VaultError::WrongWallet);
            }
        }
        Ok(())
    }
}

/// A signed change to the split and wallets that has not taken effect yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PendingChange {
    pub split: Split,
    pub wallets: Wallets,
    pub effective_at: i64,
    pub exists: bool,
}

impl PendingChange {
    pub fn is_ready_at(&self, now: i64) -> bool {
        self.exists && now >= self.effective_at
    }
}

pub const PENDING_NONE: PendingChange = PendingChange {
    split: Split { deployer_bps: 0, liquidity_bps: 0, buyback_bps: 0, platform_bps: 0 },
    wallets: Wallets { liquidity: [0; 32], buyback: [0; 32], platform: [0; 32] },
    effective_at: 0,
    exists: false,
};

/* ------------------------------------------------------------ layout */

/// Config account layout. One fixed layout, offsets named, so a mistake shows.
pub mod layout {
    pub const ADMIN: usize = 0; // 32
    pub const SPLIT: usize = 32; // 4 x u16 = 8
    pub const WALLETS: usize = 40; // 3 x 32 = 96
    pub const BUMP: usize = 136; // 1
    pub const P_SPLIT: usize = 144; // 8
    pub const P_WALLETS: usize = 152; // 96
    pub const P_EFFECTIVE_AT: usize = 248; // 8
    pub const P_EXISTS: usize = 256; // 1
    pub const CONFIG_LEN: usize = 264;

    pub const COIN_MINT: usize = 0; // 32
    pub const COIN_PAYEE: usize = 32; // 32
    pub const COIN_PAYEE_KIND: usize = 64; // 1
    pub const COIN_BUMP: usize = 65; // 1
    /// v1 record length. Bytes 66..72 are padding in v1 and stay padding in v2,
    /// untouched, so a v1 record reads exactly as the deployed program reads it.
    pub const COIN_LEN: usize = 72;

    /* CoinRecord v2. Bytes 0..72 are unchanged, so a v1 record reads exactly as it
       does today; the new fields live past the v1 length. The record was grown ONCE
       rather than twice, which is why the referrer sits at 80 rather than 76. */
    pub const COIN_CREATOR_FEE_BPS: usize = 72; // 2, u16 le, 200..=300
    pub const COIN_FLAGS: usize = 74; // 1, bit0 = has referrer
    pub const COIN_REFERRER: usize = 80; // 32
    pub const COIN_LEN_V2: usize = 112;
}

/// The account a referrer's share accrues in, for one coin in one currency.
///
/// Its token balance is the ledger. It is a PDA only so that the coin PDA, which is
/// the only authority over it, is also the only party that can name it: a caller
/// cannot point `distribute` at an account it controls.
pub fn owed_address(program_id: &[u8; 32], coin_mint: &[u8; 32], quote_mint: &[u8; 32]) -> ([u8; 32], u8) {
    pinocchio::pubkey::find_program_address(&[SEED_OWED, coin_mint, quote_mint], program_id)
}

/* ------------------------------------------------------- quote mint rules */

/// SPL Token and Token-2022 deliberately share the base `Mint` layout, so one set
/// of offsets reads both. Verified against spl-token 4.0.3 and spl-token-2022 3.0.5.
pub const MINT_DECIMALS: usize = 44;
pub const MINT_IS_INITIALIZED: usize = 45;
pub const MINT_BASE_LEN: usize = 82;

/// Both programs put the token account at mint@0, owner@32, amount@64.
pub const TOKEN_ACCT_MINT: usize = 0;
pub const TOKEN_ACCT_OWNER: usize = 32;
pub const TOKEN_ACCT_AMOUNT: usize = 64;
pub const TOKEN_ACCT_LEN: usize = 165;

/// Token-2022 extension type id for `TransferFeeConfig` (spl-token-2022
/// `extension::transfer_fee::TransferFeeConfig`).
pub const EXT_TRANSFER_FEE_CONFIG: u16 = 1;

/// Decide whether `owner`/`data` is a quote mint this program will move fees in,
/// and return its decimals.
///
/// Three things are checked, in the order that produces the most useful error:
/// the owning program, then that the mint is actually initialised, then — only for
/// Token-2022 — that it has no transfer fee. The last one is the one that would
/// otherwise cost real money quietly: a fee mint withholds part of every transfer,
/// so a bucket asked for `x` receives `x - fee` and the four buckets stop summing
/// to the fee. Refusing the mint is the only way to keep the split exact.
pub fn quote_mint_decimals(owner: &[u8; 32], data: &[u8]) -> Result<u8, VaultError> {
    if !is_token_program(owner) {
        return Err(VaultError::UnsupportedQuoteMint);
    }
    if data.len() <= MINT_IS_INITIALIZED {
        return Err(VaultError::QuoteMintNotInitialised);
    }
    if data[MINT_IS_INITIALIZED] == 0 {
        return Err(VaultError::QuoteMintNotInitialised);
    }
    if *owner == TOKEN_2022_PROGRAM_ID && has_transfer_fee(data) {
        return Err(VaultError::QuoteMintHasTransferFee);
    }
    Ok(data[MINT_DECIMALS])
}

/// Walk the Token-2022 TLV extension list looking for a transfer fee config.
///
/// Layout past the base mint: one account-type byte, then repeated
/// `[u16 type, u16 length, length bytes]`. A classic mint is exactly 82 bytes and
/// has no extensions at all, which is why this only runs for Token-2022.
fn has_transfer_fee(data: &[u8]) -> bool {
    let mut at = MINT_BASE_LEN + 1;
    while at + 4 <= data.len() {
        let ty = u16::from_le_bytes([data[at], data[at + 1]]);
        let len = u16::from_le_bytes([data[at + 2], data[at + 3]]) as usize;
        if ty == EXT_TRANSFER_FEE_CONFIG {
            return true;
        }
        // `at + 4 <= data.len()` and `len` is a u16, so this cannot overflow.
        at += 4 + len;
    }
    false
}

/// One config per program. The admin is a field inside it, so it can be handed
/// over (to a multisig) without moving the config.
pub fn config_address(program_id: &[u8; 32]) -> ([u8; 32], u8) {
    pinocchio::pubkey::find_program_address(&[SEED_CONFIG], program_id)
}

/// The account that records this program's upgrade authority.
pub fn program_data_address(program_id: &[u8; 32]) -> ([u8; 32], u8) {
    pinocchio::pubkey::find_program_address(&[program_id], &UPGRADEABLE_LOADER_ID)
}

/// The PDA that pump.fun lists as the coin's creator, and that signs fee moves.
pub fn coin_address(program_id: &[u8; 32], mint: &[u8; 32]) -> ([u8; 32], u8) {
    pinocchio::pubkey::find_program_address(&[SEED_COIN, mint], program_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn split(d: u16, l: u16, b: u16, p: u16) -> Split {
        Split { deployer_bps: d, liquidity_bps: l, buyback_bps: b, platform_bps: p }
    }

    #[test]
    fn the_default_is_saplings_split() {
        assert_eq!(Split::default(), split(80, 50, 50, 20));
        assert!(Split::default().validate().is_ok());
        assert_eq!(Split::default().total(), 200);
    }

    #[test]
    fn it_must_add_up_to_the_whole_fee() {
        assert_eq!(split(80, 50, 50, 10).validate(), Err(VaultError::SplitDoesNotAddUp));
        assert_eq!(split(80, 50, 50, 30).validate(), Err(VaultError::SplitDoesNotAddUp));
    }

    #[test]
    fn the_deployer_floor_cannot_be_lowered() {
        assert_eq!(split(0, 100, 60, 40).validate(), Err(VaultError::DeployerFloorBreached));
        assert_eq!(split(79, 51, 50, 20).validate(), Err(VaultError::DeployerFloorBreached));
        assert!(split(80, 100, 0, 20).validate().is_ok());
    }

    #[test]
    fn the_liquidity_floor_cannot_be_lowered() {
        assert_eq!(split(80, 49, 51, 20).validate(), Err(VaultError::LiquidityFloorBreached));
    }

    #[test]
    fn the_platform_ceiling_cannot_be_raised() {
        assert_eq!(split(80, 50, 29, 41).validate(), Err(VaultError::PlatformCeilingBreached));
        assert!(split(80, 50, 30, 40).validate().is_ok());
    }

    #[test]
    fn a_big_fee_splits_exactly() {
        assert_eq!(split_amounts(1_000, &Split::default(), 200, false).unwrap(), [400, 250, 250, 100, 0]);
    }

    /// INVARIANT 1, and the one that matters most: a v1 record (fee 200, no
    /// referrer) must keep splitting byte-for-byte as the DEPLOYED program does, or
    /// real money moves on coins that are already live.
    ///
    /// The expected values are read out of `test/fixtures/v1-split-golden.json`,
    /// which was captured from the deployed binary by `tools/golden-v1.sh`. They are
    /// deliberately NOT re-derived from the formula in this file: a test that agreed
    /// with its own arithmetic would pass even if the arithmetic drifted twice.
    #[test]
    fn a_v1_record_still_splits_exactly_as_the_deployed_program() {
        let fixture = include_str!("../../../test/fixtures/v1-split-golden.json");
        let mut checked = 0usize;
        for line in fixture.lines() {
            let (Some(amount), Some(expected)) = (json_u64(line, "amount"), json_array(line, "expected"))
            else {
                continue;
            };
            let got = split_amounts(amount, &Split::default(), 200, false).unwrap();
            assert_eq!(
                &got[..4],
                &expected[..],
                "v1 split drifted at amount {}",
                amount
            );
            assert_eq!(got[BUCKET_REFERRER], 0, "an unreferred coin paid a referrer at {}", amount);
            checked += 1;
        }
        assert!(checked >= 13, "golden fixture parsed only {} cases; it changed shape", checked);
    }

    /// Value that follows `"<key>":` on one fixture line, skipping the space.
    fn after_key<'a>(line: &'a str, key: &str) -> Option<&'a str> {
        let at = line.find(&format!("\"{}\"", key))?;
        let rest = line[at..].find(':')? + at + 1;
        Some(line[rest..].trim_start())
    }

    /// Pull `"amount": <number>` out of one fixture line.
    fn json_u64(line: &str, key: &str) -> Option<u64> {
        let rest = after_key(line, key)?;
        let end = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
        rest[..end].parse().ok()
    }

    /// Pull `"expected": [a, b, c, d]` out of one fixture line.
    fn json_array(line: &str, key: &str) -> Option<[u64; 4]> {
        let rest = after_key(line, key)?;
        let inner = rest.split_once('[')?.1.split_once(']')?.0;
        let mut out = [0u64; 4];
        let parts: Vec<&str> = inner.split(',').collect();
        if parts.len() != 4 {
            return None;
        }
        for (slot, part) in out.iter_mut().zip(parts) {
            *slot = part.trim().parse().ok()?;
        }
        Some(out)
    }

    /// The property that lets both threads ship ONE program: the pad's buckets are
    /// fixed in absolute bps of TRADE VALUE, so they never move with the fee the
    /// deployer chose. Only the deployer's share grows, and it is exactly fee - 120.
    ///
    /// Asserted against trade value rather than against the fee, because the fee
    /// amount itself scales with the chosen fee: 50/200 of a 2.00% fee and 50/300 of
    /// a 3.00% fee are both 0.50% of trade. Tolerance is one base unit of trade.
    #[test]
    fn the_pad_buckets_never_move_with_the_deployers_fee() {
        const TRADE: u64 = 999_999_999;
        for fee_bps in CREATOR_FEE_MIN_BPS..=CREATOR_FEE_MAX_BPS {
            for referred in [false, true] {
                let p = split_amounts(TRADE, &Split::default(), fee_bps, referred).unwrap();
                let of_trade = |bucket: usize| (p[bucket] as u128 * fee_bps as u128).div_ceil(TRADE as u128);
                assert_eq!(of_trade(BUCKET_BUYBACK), 50, "buyback moved at {} bps", fee_bps);
                // Liquidity is the one bucket that absorbs rounding, so it can sit up
                // to one basis point of trade above its exact share. Below that it
                // must never be: rounding down is what the other four do.
                assert!(
                    (50..=51).contains(&of_trade(BUCKET_LIQUIDITY)),
                    "liquidity moved to {} bps of trade at {} bps",
                    of_trade(BUCKET_LIQUIDITY),
                    fee_bps
                );
                // The pad keeps 20 bps less whatever it handed the referrer, so the
                // pad plus the referrer is a constant 20 in both states.
                assert_eq!(
                    of_trade(BUCKET_PLATFORM) + of_trade(BUCKET_REFERRER),
                    20,
                    "pad + referrer is not 20 at {} bps",
                    fee_bps
                );
                // Deployer is the remainder of the buckets, i.e. fee - 120 bps, in
                // BOTH states. This is the property that makes the referral
                // unobservable to the launch guard unless it also checks the pad.
                assert_eq!(
                    of_trade(BUCKET_DEPLOYER),
                    u128::from(fee_bps - PAD_BUCKETS_TOTAL_BPS),
                    "deployer is not fee-120 at {} bps (referred={})",
                    fee_bps,
                    referred
                );
                assert_eq!(p.iter().sum::<u64>(), TRADE, "parts do not sum at {} bps", fee_bps);
            }
        }
    }

    /// The referral, at the numbers the owner was shown: 6 bps of trade, carved out
    /// of the pad's 20 and not out of the deployer's.
    #[test]
    fn a_referrer_takes_six_bps_out_of_the_pad_not_the_deployer() {
        let s = Split::default();
        assert_eq!(referrer_bps(&s), 6);
        let amount = 1_000_000u64; // a 2.00% fee on 50,000,000 of trade
        let unreferred = split_amounts(amount, &s, 200, false).unwrap();
        let referred = split_amounts(amount, &s, 200, true).unwrap();
        assert_eq!(unreferred, [400_000, 250_000, 250_000, 100_000, 0]);
        assert_eq!(referred, [400_000, 250_000, 250_000, 70_000, 30_000]);
        assert_eq!(referred[BUCKET_DEPLOYER], unreferred[BUCKET_DEPLOYER]);
        assert_eq!(referred[BUCKET_LIQUIDITY], unreferred[BUCKET_LIQUIDITY]);
        assert_eq!(referred[BUCKET_BUYBACK], unreferred[BUCKET_BUYBACK]);
        assert_eq!(referred[BUCKET_PLATFORM] + referred[BUCKET_REFERRER], 100_000);
    }

    /// The referral is a share OF the platform bucket, so it follows the bucket down
    /// and can never exceed it. A config change cannot make the pad pay out more than
    /// it collects.
    #[test]
    fn the_referral_never_exceeds_the_platform_bucket() {
        for platform in 0u16..=PLATFORM_CEILING_BPS {
            for liquidity in LIQUIDITY_FLOOR_BPS..=120 {
                for buyback in [0u16, 50] {
                    let s = Split { deployer_bps: 0, liquidity_bps: liquidity, buyback_bps: buyback, platform_bps: platform };
                    let r = referrer_bps(&s);
                    assert!(r <= platform, "referrer {} exceeds platform {}", r, platform);
                    // And the pad's own share stays non-negative in the real split.
                    if let Ok(p) = split_amounts(1_000_000, &s, 300, true) {
                        let pad = p[BUCKET_PLATFORM] + p[BUCKET_LIQUIDITY] + p[BUCKET_BUYBACK];
                        let paid = pad + p[BUCKET_REFERRER] + p[BUCKET_DEPLOYER];
                        assert_eq!(paid, 1_000_000);
                        assert!(pad > 0);
                    }
                }
            }
        }
    }

    /// An absent referrer means the flag is clear, and the pad keeps all 20.
    #[test]
    fn no_referrer_means_the_pad_keeps_all_twenty() {
        let p = split_amounts(123_456_789, &Split::default(), 250, false).unwrap();
        assert_eq!(p[BUCKET_REFERRER], 0);
        assert_eq!(p.iter().sum::<u64>(), 123_456_789);
    }

    #[test]
    fn the_parts_always_sum_to_the_fee() {
        for fee in [0u64, 1, 2, 3, 7, 99, 101, 999, 65_537, 1_000_000_003, u64::MAX / 4] {
            for referred in [false, true] {
                assert_eq!(
                    split_amounts(fee, &Split::default(), 200, referred).unwrap().iter().sum::<u64>(),
                    fee
                );
            }
        }
    }

    /// Every launchable fee, not just the 2.00% default, must sum exactly and must
    /// never round a bucket up.
    #[test]
    fn every_launchable_fee_sums_and_never_rounds_up() {
        for fee_bps in CREATOR_FEE_MIN_BPS..=CREATOR_FEE_MAX_BPS {
            let pad = PAD_BUCKETS_TOTAL_BPS;
            for referred in [false, true] {
                for amount in 0u64..4_000 {
                    let p = split_amounts(amount, &Split::default(), fee_bps, referred).unwrap();
                    assert_eq!(p.iter().sum::<u64>(), amount, "sum at {} bps amount {}", fee_bps, amount);
                    let of = |bucket: usize, bps: u16| (p[bucket] as u128 * fee_bps as u128) <= amount as u128 * bps as u128;
                    assert!(of(BUCKET_DEPLOYER, fee_bps - pad));
                    assert!(of(BUCKET_BUYBACK, 50));
                    assert!(of(BUCKET_PLATFORM, 20 - if referred { 6 } else { 0 }));
                    assert!(of(BUCKET_REFERRER, if referred { 6 } else { 0 }));
                    // Liquidity is the remainder, so it rounds UP by at most the four
                    // units the others lost. Anything more would be a real leak.
                    assert!(p[BUCKET_LIQUIDITY] as u128 <= amount as u128 * 50 / fee_bps as u128 + 4);
                }
            }
        }
    }

    #[test]
    fn a_change_waits_the_full_48_hours() {
        let p = PendingChange { split: Split::default(), wallets: Wallets::default(), effective_at: 1_000, exists: true };
        assert!(!p.is_ready_at(999));
        assert!(p.is_ready_at(1_000));
        assert!(!PENDING_NONE.is_ready_at(i64::MAX));
        assert_eq!(CHANGE_DELAY_SECONDS, 48 * 3600);
    }

    #[test]
    fn a_wallet_cannot_be_left_empty() {
        let mut w = Wallets { liquidity: [1; 32], buyback: [2; 32], platform: [3; 32] };
        assert!(w.validate().is_ok());
        w.buyback = [0; 32];
        assert_eq!(w.validate(), Err(VaultError::WrongWallet));
    }

    #[test]
    fn only_a_wallet_payee_can_be_redirected() {
        assert!(!PayeeKind::Wallet.is_permanent());
        assert!(PayeeKind::Holders.is_permanent());
        assert!(PayeeKind::MoneroFund.is_permanent());
        assert_eq!(PayeeKind::from_u8(3), Err(VaultError::BadPayeeKind));
    }

    #[test]
    fn layout_offsets_do_not_overlap() {
        use layout::*;
        assert!(SPLIT >= ADMIN + 32);
        assert!(WALLETS >= SPLIT + 8);
        assert!(BUMP >= WALLETS + 96);
        assert!(P_SPLIT > BUMP);
        assert!(P_WALLETS >= P_SPLIT + 8);
        assert!(P_EFFECTIVE_AT >= P_WALLETS + 96);
        assert!(P_EXISTS >= P_EFFECTIVE_AT + 8);
        assert!(CONFIG_LEN > P_EXISTS);
        assert!(COIN_LEN > COIN_BUMP);
        // v2 must be a strict superset laid out past v1, so a v1 record's bytes are
        // untouched by any field the upgrade added.
        assert!(COIN_CREATOR_FEE_BPS >= COIN_LEN);
        assert!(COIN_FLAGS >= COIN_CREATOR_FEE_BPS + 2);
        assert!(COIN_REFERRER >= COIN_FLAGS + 1);
        assert!(COIN_LEN_V2 >= COIN_REFERRER + 32);
    }

    #[test]
    fn program_ids_decode_to_the_known_addresses() {
        // Spot-check the hand-written byte arrays against their base58 forms.
        assert_eq!(bs58(&TOKEN_PROGRAM_ID), "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
        assert_eq!(bs58(&TOKEN_2022_PROGRAM_ID), "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
        assert_eq!(bs58(&PUMP_PROGRAM_ID), "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
        assert_eq!(bs58(&UPGRADEABLE_LOADER_ID), "BPFLoaderUpgradeab1e11111111111111111111111");
    }

    /* ----------------------------------------------------- quote mint tests */

    /// A classic 82-byte mint, as wSOL and USDC both are on mainnet today.
    fn classic_mint(decimals: u8) -> Vec<u8> {
        let mut d = vec![0u8; MINT_BASE_LEN];
        d[MINT_DECIMALS] = decimals;
        d[MINT_IS_INITIALIZED] = 1;
        d
    }

    /// A Token-2022 mint with `extension` as its first TLV entry.
    fn t22_mint(decimals: u8, extension_type: u16, ext_len: usize) -> Vec<u8> {
        let mut d = classic_mint(decimals);
        d.push(1); // account type: Mint
        d.extend_from_slice(&extension_type.to_le_bytes());
        d.extend_from_slice(&(ext_len as u16).to_le_bytes());
        d.extend(std::iter::repeat_n(0u8, ext_len));
        d
    }

    #[test]
    fn both_token_programs_are_accepted_and_junk_is_not() {
        assert_eq!(quote_mint_decimals(&TOKEN_PROGRAM_ID, &classic_mint(9)), Ok(9));
        assert_eq!(quote_mint_decimals(&TOKEN_PROGRAM_ID, &classic_mint(6)), Ok(6));
        // wSOL is 9, the pad's own wXMR is 12; both classic.
        assert_eq!(quote_mint_decimals(&TOKEN_2022_PROGRAM_ID, &t22_mint(6, 7, 32)), Ok(6));
        assert_eq!(quote_mint_decimals(&PUMP_PROGRAM_ID, &classic_mint(6)), Err(VaultError::UnsupportedQuoteMint));
        assert_eq!(quote_mint_decimals(&[0u8; 32], &classic_mint(6)), Err(VaultError::UnsupportedQuoteMint));
    }

    /// An uninitialised mint has no meaningful decimals. Refusing it beats reading
    /// a zero and minting amounts a hundred times too large.
    #[test]
    fn an_uninitialised_quote_mint_is_refused() {
        let mut d = classic_mint(6);
        d[MINT_IS_INITIALIZED] = 0;
        assert_eq!(quote_mint_decimals(&TOKEN_PROGRAM_ID, &d), Err(VaultError::QuoteMintNotInitialised));
        assert_eq!(quote_mint_decimals(&TOKEN_PROGRAM_ID, &[0u8; 44]), Err(VaultError::QuoteMintNotInitialised));
    }

    /// The one that would cost money quietly. A transfer-fee mint delivers less
    /// than the amount asked for, so the buckets stop summing to the fee.
    #[test]
    fn a_transfer_fee_quote_mint_is_refused() {
        assert_eq!(
            quote_mint_decimals(&TOKEN_2022_PROGRAM_ID, &t22_mint(6, EXT_TRANSFER_FEE_CONFIG, 108)),
            Err(VaultError::QuoteMintHasTransferFee)
        );
        // The scan must keep walking, not stop at the first entry it does not know.
        let mut d = classic_mint(6);
        d.push(1);
        for (ty, len) in [(7u16, 32usize), (8, 16), (EXT_TRANSFER_FEE_CONFIG, 108)] {
            d.extend_from_slice(&ty.to_le_bytes());
            d.extend_from_slice(&(len as u16).to_le_bytes());
            d.extend(std::iter::repeat_n(0u8, len));
        }
        assert_eq!(
            quote_mint_decimals(&TOKEN_2022_PROGRAM_ID, &d),
            Err(VaultError::QuoteMintHasTransferFee)
        );
        // A truncated trailing entry is ignored rather than read out of bounds.
        let mut short = classic_mint(6);
        short.push(1);
        short.extend_from_slice(&7u16.to_le_bytes());
        assert_eq!(quote_mint_decimals(&TOKEN_2022_PROGRAM_ID, &short), Ok(6));
    }

    /// A classic mint cannot carry extensions, so the check must not fire on one
    /// whose trailing bytes merely look like a TLV header.
    #[test]
    fn a_classic_mint_is_never_mistaken_for_a_fee_mint() {
        let mut d = classic_mint(6);
        d.extend_from_slice(&EXT_TRANSFER_FEE_CONFIG.to_le_bytes());
        d.extend_from_slice(&108u16.to_le_bytes());
        assert_eq!(quote_mint_decimals(&TOKEN_PROGRAM_ID, &d), Ok(6));
    }

    /// The owed account is keyed by both mints, so the same coin owes separate
    /// balances in separate currencies and two coins never share one.
    /// `find_program_address` in pinocchio 0.8.3 is a syscall and returns `None`
    /// for every input off-chain, so no PDA in this crate can be derived in a host
    /// unit test. That is why the tests above never call `coin_address`. The owed
    /// account is therefore covered on the local validator
    /// (`tools/vault-validator.sh` + `tools/vault-live.mjs`), and what IS testable
    /// here is the thing that would silently break it.
    ///
    /// pinocchio hashes seeds sequentially, so `["owed", mint, quote]` and
    /// `["owed", coin, mint]` produce the SAME address. The prefix is the only thing
    /// separating the three seed schemes in this program, so they must be distinct
    /// and none may be a prefix of another.
    #[test]
    fn the_seed_prefixes_cannot_collide() {
        let prefixes = [SEED_CONFIG, SEED_COIN, SEED_OWED];
        for (i, a) in prefixes.iter().enumerate() {
            for b in prefixes.iter().skip(i + 1) {
                assert!(!a.starts_with(b), "{:?} is a prefix of {:?}, so their PDAs can collide", a, b);
                assert!(!b.starts_with(a), "{:?} is a prefix of {:?}, so their PDAs can collide", a, b);
                assert_ne!(a, b);
            }
        }
        // The owed account is keyed by BOTH mints; a one-mint scheme would let a coin
        // and its quote mint land on the same address.
        assert_eq!(SEED_OWED.len(), 4);
    }

    #[test]
    fn a_launch_fee_outside_the_range_is_refused() {
        assert!(check_creator_fee(200).is_ok());
        assert!(check_creator_fee(250).is_ok());
        assert!(check_creator_fee(300).is_ok());
        assert_eq!(check_creator_fee(199), Err(VaultError::FeeOutOfRange));
        assert_eq!(check_creator_fee(301), Err(VaultError::FeeOutOfRange));
        assert_eq!(check_creator_fee(0), Err(VaultError::FeeOutOfRange));
        assert_eq!(check_creator_fee(u16::MAX), Err(VaultError::FeeOutOfRange));
    }

    /// The three ways a launch cannot name a referrer. The second and third are not
    /// about fairness: a payee-as-referrer is the coin paying itself, and a coin-PDA
    /// referrer is a program that cannot sign, so the 6 bps could never be claimed.
    #[test]
    fn an_unusable_referrer_is_refused_at_launch() {
        let payee = [1u8; 32];
        let creator = [2u8; 32];
        let real = [3u8; 32];
        assert!(check_referrer(real, payee, creator).is_ok());
        assert_eq!(check_referrer([0u8; 32], payee, creator), Err(VaultError::BadReferrer));
        assert_eq!(check_referrer(creator, payee, creator), Err(VaultError::BadReferrer));
        assert_eq!(check_referrer(payee, payee, creator), Err(VaultError::ReferrerIsPayee));
    }

    /// Minimal base58 encoder for the test above, so no extra crate is needed.
    fn bs58(bytes: &[u8]) -> String {
        const A: &[u8] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
        let mut digits: Vec<u8> = vec![0];
        for &b in bytes {
            let mut carry = b as u32;
            for d in digits.iter_mut() {
                carry += (*d as u32) << 8;
                *d = (carry % 58) as u8;
                carry /= 58;
            }
            while carry > 0 {
                digits.push((carry % 58) as u8);
                carry /= 58;
            }
        }
        let mut s: String = bytes.iter().take_while(|&&b| b == 0).map(|_| '1').collect();
        s.extend(digits.iter().rev().map(|&d| A[d as usize] as char));
        s
    }
}