//! Monerochanpad vault program.
//!
//! Takes the creator fee pump.fun pays on every trade of a coin launched on the
//! pad and splits it four ways on chain. Mirrors sapling.cash's split exactly:
//!
//!   deployer   80 bps of 200  (0.80% of the trade)  floor is enforced
//!   liquidity  50 bps of 200  (0.50%)               to the LP treasury wallet;
//!                                                    pairs are added by hand, so
//!                                                    the community can vote on them
//!   buyback    50 bps of 200  (0.50%)               to the buyback wallet, which
//!                                                    buys $MONEROCHAN and burns it
//!   platform   20 bps of 200  (0.20%)               the pad's own revenue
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

/* ------------------------------------------------------------- parameters */

/// Total creator fee, in basis points of trade value. pump.fun's ceiling is 300.
pub const CREATOR_FEE_BPS: u16 = 200;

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

/// SPL Token program, TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA.
pub const TOKEN_PROGRAM_ID: [u8; 32] = [
    0x06, 0xdd, 0xf6, 0xe1, 0xd7, 0x65, 0xa1, 0x93, 0xd9, 0xcb, 0xe1, 0x46, 0xce, 0xeb, 0x79, 0xac,
    0x1c, 0xb4, 0x85, 0xed, 0x5f, 0x5b, 0x37, 0x91, 0x3a, 0x8c, 0xf5, 0x85, 0x7e, 0xff, 0x00, 0xa9,
];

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

pub const BUCKETS: usize = 4;
pub const BUCKET_DEPLOYER: usize = 0;
pub const BUCKET_LIQUIDITY: usize = 1;
pub const BUCKET_BUYBACK: usize = 2;
pub const BUCKET_PLATFORM: usize = 3;
pub const BUCKET_NAMES: [&str; BUCKETS] = ["deployer", "liquidity", "buyback", "platform"];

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
/// The remainder from rounding always falls to liquidity, so the deployer,
/// buyback and platform are never rounded up, and the parts sum to `fee_amount`.
pub fn split_amounts(fee_amount: u64, split: &Split) -> Result<[u64; BUCKETS], VaultError> {
    let mut out = [0u64; BUCKETS];
    let mut assigned: u64 = 0;
    for bucket in 0..BUCKETS {
        if bucket == BUCKET_LIQUIDITY {
            continue;
        }
        let part = (fee_amount as u128 * split.bps(bucket) as u128 / CREATOR_FEE_BPS as u128) as u64;
        out[bucket] = part;
        assigned = assigned.checked_add(part).ok_or(VaultError::Overflow)?;
    }
    out[BUCKET_LIQUIDITY] = fee_amount.checked_sub(assigned).ok_or(VaultError::Overflow)?;
    Ok(out)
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
    pub const COIN_LEN: usize = 72;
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
        assert_eq!(split_amounts(1_000, &Split::default()).unwrap(), [400, 250, 250, 100]);
    }

    #[test]
    fn the_parts_always_sum_to_the_fee() {
        for fee in [0u64, 1, 2, 3, 7, 99, 101, 999, 65_537, 1_000_000_003, u64::MAX / 4] {
            assert_eq!(split_amounts(fee, &Split::default()).unwrap().iter().sum::<u64>(), fee);
        }
    }

    #[test]
    fn nobody_but_liquidity_is_ever_rounded_up() {
        for fee in 1u64..3_000 {
            let p = split_amounts(fee, &Split::default()).unwrap();
            assert!(p[BUCKET_DEPLOYER] as u128 <= fee as u128 * 80 / 200);
            assert!(p[BUCKET_BUYBACK] as u128 <= fee as u128 * 50 / 200);
            assert!(p[BUCKET_PLATFORM] as u128 <= fee as u128 * 20 / 200);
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
    }

    #[test]
    fn program_ids_decode_to_the_known_addresses() {
        // Spot-check the hand-written byte arrays against their base58 forms.
        assert_eq!(bs58(&TOKEN_PROGRAM_ID), "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
        assert_eq!(bs58(&PUMP_PROGRAM_ID), "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
        assert_eq!(bs58(&UPGRADEABLE_LOADER_ID), "BPFLoaderUpgradeab1e11111111111111111111111");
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