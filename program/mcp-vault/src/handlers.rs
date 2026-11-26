//! Instruction handlers. Account plumbing, PDA signing and the CPIs.
//!
//! The arithmetic and the invariants live in lib.rs and are unit tested there.

use pinocchio::account_info::AccountInfo;
use pinocchio::instruction::{AccountMeta, Instruction, Seed, Signer};
use pinocchio::program_error::ProgramError;
use pinocchio::sysvars::clock::Clock;
use pinocchio::sysvars::rent::Rent;
use pinocchio::sysvars::Sysvar;

use crate::layout::*;
use crate::{
    check_creator_fee, check_referrer, coin_address, config_address, is_token_program, owed_address,
    quote_mint_decimals, split_amounts, PayeeKind, PendingChange, ProgramResult, Split,
    CREATOR_FEE_BPS, CREATOR_FEE_MAX_BPS, CREATOR_FEE_MIN_BPS, COIN_FLAG_HAS_REFERRER,
    REG_FEE_BPS, REG_FLAGS, REG_KIND, REG_PAYEE, REG_REFERRER, REGISTER_V1_LEN, REGISTER_V2_LEN,
    SEED_OWED, TOKEN_ACCT_AMOUNT, TOKEN_ACCT_LEN, TOKEN_ACCT_MINT, TOKEN_ACCT_OWNER,
    VaultError, Wallets, BUCKETS, BUCKET_DEPLOYER, BUCKET_REFERRER, CHANGE_DELAY_SECONDS,
    PENDING_NONE, PUMP_COLLECT_V2, PUMP_PROGRAM_ID, SEED_COIN, SEED_CONFIG,
};

type Key = [u8; 32];

const SYSTEM_PROGRAM_ID: Key = [0u8; 32];
const SPL_TRANSFER_CHECKED: u8 = 12;
const SPL_INITIALIZE_ACCOUNT3: u8 = 18;

/* ------------------------------------------------------------- byte helpers */

fn rd16(d: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([d[at], d[at + 1]])
}
fn rd64(d: &[u8], at: usize) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&d[at..at + 8]);
    u64::from_le_bytes(b)
}
fn rdkey(d: &[u8], at: usize) -> Key {
    let mut k = [0u8; 32];
    k.copy_from_slice(&d[at..at + 32]);
    k
}
fn rd_split(d: &[u8], at: usize) -> Split {
    Split {
        deployer_bps: rd16(d, at),
        liquidity_bps: rd16(d, at + 2),
        buyback_bps: rd16(d, at + 4),
        platform_bps: rd16(d, at + 6),
    }
}
fn wr_split(d: &mut [u8], at: usize, s: &Split) {
    d[at..at + 2].copy_from_slice(&s.deployer_bps.to_le_bytes());
    d[at + 2..at + 4].copy_from_slice(&s.liquidity_bps.to_le_bytes());
    d[at + 4..at + 6].copy_from_slice(&s.buyback_bps.to_le_bytes());
    d[at + 6..at + 8].copy_from_slice(&s.platform_bps.to_le_bytes());
}
fn rd_wallets(d: &[u8], at: usize) -> Wallets {
    Wallets { liquidity: rdkey(d, at), buyback: rdkey(d, at + 32), platform: rdkey(d, at + 64) }
}
fn wr_wallets(d: &mut [u8], at: usize, w: &Wallets) {
    d[at..at + 32].copy_from_slice(&w.liquidity);
    d[at + 32..at + 64].copy_from_slice(&w.buyback);
    d[at + 64..at + 96].copy_from_slice(&w.platform);
}

fn acct(a: &[AccountInfo], i: usize) -> Result<&AccountInfo, ProgramError> {
    a.get(i).ok_or(VaultError::BadAccount.into())
}

/// The program that owns this account.
///
/// `AccountInfo::owner` is `unsafe` in pinocchio because it hands back a pointer
/// into the account's own memory. The runtime has already checked that an owner is
/// present and 32 bytes wide before the program runs, so the read cannot be out of
/// bounds; the call is wrapped once here rather than at each use site.
fn owner_of(info: &AccountInfo) -> Key {
    unsafe { *info.owner() }
}

fn now() -> Result<i64, ProgramError> {
    // Straight from the runtime, so a forged account cannot move the 48h window.
    Ok(Clock::get()?.unix_timestamp)
}

/* ---------------------------------------------------------------- config */

pub struct Config {
    pub admin: Key,
    pub split: Split,
    pub wallets: Wallets,
    pub bump: u8,
    pub pending: PendingChange,
}

fn read_config(program_id: &Key, info: &AccountInfo) -> Result<Config, ProgramError> {
    if !info.is_owned_by(program_id) {
        return Err(VaultError::NotConfig.into());
    }
    let d = info.try_borrow_data()?;
    if d.len() < CONFIG_LEN {
        return Err(VaultError::NotConfig.into());
    }
    let cfg = Config {
        admin: rdkey(&d, ADMIN),
        split: rd_split(&d, SPLIT),
        wallets: rd_wallets(&d, WALLETS),
        bump: d[BUMP],
        pending: PendingChange {
            split: rd_split(&d, P_SPLIT),
            wallets: rd_wallets(&d, P_WALLETS),
            effective_at: rd64(&d, P_EFFECTIVE_AT) as i64,
            exists: d[P_EXISTS] == 1,
        },
    };
    // The config must be the program's one config PDA, not any program-owned account.
    let (expected, _) = config_address(program_id);
    if *info.key() != expected {
        return Err(VaultError::NotConfig.into());
    }
    if cfg.admin == [0u8; 32] {
        return Err(VaultError::NotInitialised.into());
    }
    Ok(cfg)
}

fn write_config(info: &AccountInfo, cfg: &Config) -> ProgramResult {
    let mut d = info.try_borrow_mut_data()?;
    d[ADMIN..ADMIN + 32].copy_from_slice(&cfg.admin);
    wr_split(&mut d, SPLIT, &cfg.split);
    wr_wallets(&mut d, WALLETS, &cfg.wallets);
    d[BUMP] = cfg.bump;
    wr_split(&mut d, P_SPLIT, &cfg.pending.split);
    wr_wallets(&mut d, P_WALLETS, &cfg.pending.wallets);
    d[P_EFFECTIVE_AT..P_EFFECTIVE_AT + 8].copy_from_slice(&(cfg.pending.effective_at as u64).to_le_bytes());
    d[P_EXISTS] = cfg.pending.exists as u8;
    Ok(())
}

fn require_admin(admin: &AccountInfo, cfg: &Config) -> ProgramResult {
    if !admin.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if *admin.key() != cfg.admin {
        return Err(VaultError::NotAdmin.into());
    }
    Ok(())
}

/* ------------------------------------------------------------------ coin */

/// A v1 coin record: mint, payee, kind, bump. Bytes 0..72 of every record.
pub const COIN_V1_LEN: usize = 72;

/// The coin's total creator fee, `u16` little-endian, or `CREATOR_FEE_BPS` when the
/// record predates the field. Length, not a version byte, is the discriminator: v1
/// records are exactly 72 bytes, v2 records are COIN_LEN_V2.
pub fn read_creator_fee_bps(d: &[u8]) -> u16 {
    if d.len() <= COIN_CREATOR_FEE_BPS {
        return CREATOR_FEE_BPS;
    }
    let bps = u16::from_le_bytes([d[COIN_CREATOR_FEE_BPS], d[COIN_CREATOR_FEE_BPS + 1]]);
    if (CREATOR_FEE_MIN_BPS..=CREATOR_FEE_MAX_BPS).contains(&bps) {
        bps
    } else {
        // A record that somehow holds a fee outside the launchable range must not
        // be able to redirect the split. Fall back to the deployed behaviour.
        CREATOR_FEE_BPS
    }
}

pub struct CoinRecord {
    pub mint: Key,
    pub payee: Key,
    pub payee_kind: PayeeKind,
    pub bump: u8,
    /// Total creator fee this coin launched with. v1 records (72 bytes) carry no
    /// such field and read as CREATOR_FEE_BPS, so coins already on mainnet keep
    /// splitting exactly as the deployed program does.
    pub creator_fee_bps: u16,
    /// The write-once referrer, or all zeros when the coin was not referred.
    pub referrer: Key,
}

impl CoinRecord {
    pub fn has_referrer(&self) -> bool {
        self.referrer != [0u8; 32]
    }
}

/// Read a v2 coin record's referrer field, or zeros for a v1 record.
///
/// Length is the discriminator, exactly as for the fee field: a v1 record is 72
/// bytes and never reaches byte 80. Returning zeros rather than the pad's mint
/// means "unreferred" is the single thing a v1 record can be, which is what keeps
/// it byte-for-byte identical to the deployed program.
fn read_referrer(d: &[u8]) -> Key {
    if d.len() <= COIN_REFERRER {
        return [0u8; 32];
    }
    rdkey(d, COIN_REFERRER)
}

fn read_coin(program_id: &Key, info: &AccountInfo) -> Result<CoinRecord, ProgramError> {
    if !info.is_owned_by(program_id) {
        return Err(VaultError::NotThisCoin.into());
    }
    let d = info.try_borrow_data()?;
    if d.len() < COIN_V1_LEN {
        return Err(VaultError::NotThisCoin.into());
    }
    let rec = CoinRecord {
        mint: rdkey(&d, COIN_MINT),
        payee: rdkey(&d, COIN_PAYEE),
        payee_kind: PayeeKind::from_u8(d[COIN_PAYEE_KIND])?,
        bump: d[COIN_BUMP],
        creator_fee_bps: read_creator_fee_bps(&d),
        referrer: read_referrer(&d),
    };
    let (expected, _) = coin_address(program_id, &rec.mint);
    if *info.key() != expected {
        return Err(VaultError::NotThisCoin.into());
    }
    Ok(rec)
}

/* --------------------------------------------------------- token accounts */

/// An SPL token or Token-2022 account: mint, owner, amount.
///
/// The two programs share this layout exactly, so one reader serves both; the
/// owner program is checked against whichever the caller declares, never assumed.
struct TokenAcct {
    mint: Key,
    owner: Key,
    amount: u64,
}

fn read_token(info: &AccountInfo, token_program: &Key) -> Result<TokenAcct, ProgramError> {
    if !info.is_owned_by(token_program) {
        return Err(VaultError::BadAccount.into());
    }
    let d = info.try_borrow_data()?;
    if d.len() < TOKEN_ACCT_LEN {
        return Err(VaultError::BadAccount.into());
    }
    Ok(TokenAcct {
        mint: rdkey(&d, TOKEN_ACCT_MINT),
        owner: rdkey(&d, TOKEN_ACCT_OWNER),
        amount: rd64(&d, TOKEN_ACCT_AMOUNT),
    })
}

/* ---------------------------------------------------------------- CPIs */

/// Create a program-owned PDA account, paid by `payer`, signed by the PDA seeds.
fn create_pda(
    program_id: &Key,
    payer: &AccountInfo,
    new: &AccountInfo,
    system: &AccountInfo,
    space: usize,
    seeds: &[Seed],
) -> ProgramResult {
    if !new.data_is_empty() || new.lamports() != 0 {
        return Err(VaultError::AlreadyInitialised.into());
    }
    let lamports = Rent::get()?.minimum_balance(space);
    let mut data = [0u8; 52];
    // SystemInstruction::CreateAccount = 0
    data[4..12].copy_from_slice(&lamports.to_le_bytes());
    data[12..20].copy_from_slice(&(space as u64).to_le_bytes());
    data[20..52].copy_from_slice(program_id);
    let metas = [
        AccountMeta { pubkey: payer.key(), is_writable: true, is_signer: true },
        AccountMeta { pubkey: new.key(), is_writable: true, is_signer: true },
    ];
    let ix = Instruction { program_id: &SYSTEM_PROGRAM_ID, data: &data, accounts: &metas };
    let _ = system;
    pinocchio::cpi::slice_invoke_signed(&ix, &[payer, new], &[Signer::from(seeds)])
}

/// transfer_checked out of a token account whose authority is the coin PDA.
///
/// `token_program` is a parameter rather than a constant because the quote mint
/// picks it. The instruction bytes are identical under both programs: `TransferChecked`
/// is tag 12 in classic SPL Token and in Token-2022, which appends its own
/// instructions after index 24.
fn transfer_from_coin(
    from: &AccountInfo,
    mint: &AccountInfo,
    to: &AccountInfo,
    coin_pda: &AccountInfo,
    amount: u64,
    decimals: u8,
    token_program: &Key,
    seeds: &[Seed],
) -> ProgramResult {
    if amount == 0 {
        return Ok(());
    }
    let mut data = [0u8; 10];
    data[0] = SPL_TRANSFER_CHECKED;
    data[1..9].copy_from_slice(&amount.to_le_bytes());
    data[9] = decimals;
    let metas = [
        AccountMeta { pubkey: from.key(), is_writable: true, is_signer: false },
        AccountMeta { pubkey: mint.key(), is_writable: false, is_signer: false },
        AccountMeta { pubkey: to.key(), is_writable: true, is_signer: false },
        AccountMeta { pubkey: coin_pda.key(), is_writable: false, is_signer: true },
    ];
    let ix = Instruction { program_id: token_program, data: &data, accounts: &metas };
    pinocchio::cpi::slice_invoke_signed(&ix, &[from, mint, to, coin_pda], &[Signer::from(seeds)])
}

/// Create a token account at a PDA address, with `authority` as its owner and no
/// signature required from the owner.
///
/// `CreateAccount` then `InitializeAccount3` (tag 18). Account3 rather than
/// `InitializeAccount` (tag 1) precisely because it needs no owner signature: the
/// authority is the coin PDA, which is being created right here. Note its shape,
/// which is easy to get wrong: the owner travels in the INSTRUCTION DATA as 32
/// bytes after the tag, and only two accounts are passed (the account, then the
/// mint). Sending the owner as a third account with a bare tag fails with
/// spl-token's `InvalidInstruction`, which is what the localnet run caught.
fn create_token_pda(
    payer: &AccountInfo,
    new: &AccountInfo,
    authority: &AccountInfo,
    mint: &AccountInfo,
    system: &AccountInfo,
    token_program: &Key,
    seeds: &[Seed],
) -> ProgramResult {
    if !new.data_is_empty() || new.lamports() != 0 {
        return Err(VaultError::AlreadyInitialised.into());
    }
    let lamports = Rent::get()?.minimum_balance(TOKEN_ACCT_LEN);
    let mut data = [0u8; 52];
    // SystemInstruction::CreateAccount = 0
    data[4..12].copy_from_slice(&lamports.to_le_bytes());
    data[12..20].copy_from_slice(&(TOKEN_ACCT_LEN as u64).to_le_bytes());
    data[20..52].copy_from_slice(token_program);
    let metas = [
        AccountMeta { pubkey: payer.key(), is_writable: true, is_signer: true },
        AccountMeta { pubkey: new.key(), is_writable: true, is_signer: true },
    ];
    let sys_ix = Instruction { program_id: &SYSTEM_PROGRAM_ID, data: &data, accounts: &metas };
    let _ = system;
    pinocchio::cpi::slice_invoke_signed(&sys_ix, &[payer, new], &[Signer::from(seeds)])?;

    let mut init_data = [0u8; 33];
    init_data[0] = SPL_INITIALIZE_ACCOUNT3;
    init_data[1..33].copy_from_slice(authority.key());
    let init_metas = [
        AccountMeta { pubkey: new.key(), is_writable: true, is_signer: false },
        AccountMeta { pubkey: mint.key(), is_writable: false, is_signer: false },
    ];
    let init_ix = Instruction { program_id: token_program, data: &init_data, accounts: &init_metas };
    pinocchio::cpi::slice_invoke_signed(&init_ix, &[new, mint], &[])
}

/* ---------------------------------------------------------------- handlers */

/// Create the program's single config, with the payout wallets.
///
/// Only the program's upgrade authority may call it, read from the loader's own
/// ProgramData account, so nobody can watch for the deploy and set up the
/// config first with their own wallets.
///
/// Accounts: 0 config PDA (w), 1 admin = upgrade authority (s,w, pays),
///   2 system program, 3 this program's ProgramData account.
/// Data: liquidity wallet 32, buyback wallet 32, platform wallet 32.
pub fn init(program_id: &Key, a: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() < 96 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let cfg_acct = acct(a, 0)?;
    let admin = acct(a, 1)?;
    let system = acct(a, 2)?;
    let program_data = acct(a, 3)?;
    if !admin.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }

    // ProgramData: u32 tag (3), u64 slot, u8 has-authority, 32-byte authority.
    let (expected_pd, _) = crate::program_data_address(program_id);
    if *program_data.key() != expected_pd || !program_data.is_owned_by(&crate::UPGRADEABLE_LOADER_ID) {
        return Err(VaultError::BadAccount.into());
    }
    {
        let d = program_data.try_borrow_data()?;
        if d.len() < 45 || d[0..4] != [3, 0, 0, 0] || d[12] != 1 || rdkey(&d, 13) != *admin.key() {
            return Err(VaultError::NotAdmin.into());
        }
    }

    let wallets = rd_wallets(data, 0);
    wallets.validate()?;

    let (expected, bump) = config_address(program_id);
    if *cfg_acct.key() != expected {
        return Err(ProgramError::InvalidSeeds);
    }
    let bump_b = [bump];
    let seeds = [Seed::from(SEED_CONFIG), Seed::from(&bump_b[..])];
    create_pda(program_id, admin, cfg_acct, system, CONFIG_LEN, &seeds)?;

    write_config(
        cfg_acct,
        &Config { admin: *admin.key(), split: Split::default(), wallets, bump, pending: PENDING_NONE },
    )
}

/// Propose a new split and wallet set. Validated now, applied after 48 hours.
/// Accounts: 0 config (w), 1 admin (s). Data: split 8, wallets 96.
pub fn propose(program_id: &Key, a: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() < 104 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let cfg_acct = acct(a, 0)?;
    let mut cfg = read_config(program_id, cfg_acct)?;
    require_admin(acct(a, 1)?, &cfg)?;

    let split = rd_split(data, 0);
    let wallets = rd_wallets(data, 8);
    split.validate()?;
    wallets.validate()?;

    let t = now()?;
    // A change already waiting cannot be swapped out before it lands.
    if cfg.pending.exists && t < cfg.pending.effective_at {
        return Err(VaultError::ChangeNotYetEffective.into());
    }
    cfg.pending = PendingChange { split, wallets, effective_at: t.saturating_add(CHANGE_DELAY_SECONDS), exists: true };
    write_config(cfg_acct, &cfg)
}

/// After the delay, anyone may push the pending change through.
/// Accounts: 0 config (w).
pub fn apply_pending(program_id: &Key, a: &[AccountInfo]) -> ProgramResult {
    let cfg_acct = acct(a, 0)?;
    let mut cfg = read_config(program_id, cfg_acct)?;
    if !cfg.pending.is_ready_at(now()?) {
        return Err(VaultError::ChangeNotYetEffective.into());
    }
    // Re-check at apply time: the floors must hold when it lands.
    cfg.pending.split.validate()?;
    cfg.pending.wallets.validate()?;
    cfg.split = cfg.pending.split;
    cfg.wallets = cfg.pending.wallets;
    cfg.pending = PENDING_NONE;
    write_config(cfg_acct, &cfg)
}

/// Record a coin, who its deployer share belongs to, what fee it launched with and
/// who referred it. The mint must sign, so only the transaction that creates the
/// coin can register it, and only once.
///
/// A v2 record is ALWAYS written, even when the client sends the old 33-byte
/// payload, so the record is never grown twice. An old client therefore still
/// launches correctly; it just gets the 2.00% floor and no referrer.
///
/// Accounts: 0 coin PDA (w), 1 mint (s), 2 payer (s,w), 3 system program.
/// Data v1: payee 32, payee kind 1.
/// Data v2: payee 32, payee kind 1, creator fee bps 2 le, flags 1, referrer 32.
pub fn register_coin(program_id: &Key, a: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() < REGISTER_V1_LEN {
        return Err(ProgramError::InvalidInstructionData);
    }
    let coin = acct(a, 0)?;
    let mint = acct(a, 1)?;
    let payer = acct(a, 2)?;
    let system = acct(a, 3)?;
    if !mint.is_signer() || !payer.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let payee = rdkey(data, REG_PAYEE);
    if payee == [0u8; 32] {
        return Err(VaultError::WrongPayee.into());
    }
    let kind = PayeeKind::from_u8(data[REG_KIND])?;

    // A payload that stops after the payee kind is the v1 shape: 2.00%, no referrer.
    // Anything claiming to be v2 must be v2 all the way, or the tail is ignored and
    // a referrer could be half-applied.
    let v2 = if data.len() < REGISTER_V2_LEN {
        if data.len() != REGISTER_V1_LEN {
            return Err(ProgramError::InvalidInstructionData);
        }
        (CREATOR_FEE_BPS, 0u8, [0u8; 32])
    } else {
        let bps = u16::from_le_bytes([data[REG_FEE_BPS], data[REG_FEE_BPS + 1]]);
        let flags = data[REG_FLAGS];
        let referrer = rdkey(data, REG_REFERRER);
        if flags & !COIN_FLAG_HAS_REFERRER != 0 {
            return Err(ProgramError::InvalidInstructionData);
        }
        (bps, flags, referrer)
    };
    let (creator_fee_bps, mut flags, referrer) = v2;
    check_creator_fee(creator_fee_bps)?;

    let (expected, bump) = coin_address(program_id, mint.key());
    if *coin.key() != expected {
        return Err(ProgramError::InvalidSeeds);
    }
    // The referrer is checked against the coin PDA we just derived, so a launch can
    // never name a referrer that could not sign a claim.
    if flags & COIN_FLAG_HAS_REFERRER != 0 {
        check_referrer(referrer, payee, expected)?;
        flags |= COIN_FLAG_HAS_REFERRER;
    } else if referrer != [0u8; 32] {
        // A key with no flag is a client that does not know about the flag; treating
        // it as absent would silently drop a real referrer's whole commission.
        return Err(VaultError::BadReferrer.into());
    }

    let bump_b = [bump];
    let seeds = [Seed::from(SEED_COIN), Seed::from(&mint.key()[..]), Seed::from(&bump_b[..])];
    create_pda(program_id, payer, coin, system, COIN_LEN_V2, &seeds)?;

    let mut d = coin.try_borrow_mut_data()?;
    d[COIN_MINT..COIN_MINT + 32].copy_from_slice(mint.key());
    d[COIN_PAYEE..COIN_PAYEE + 32].copy_from_slice(&payee);
    d[COIN_PAYEE_KIND] = kind as u8;
    d[COIN_BUMP] = bump;
    d[COIN_CREATOR_FEE_BPS..COIN_CREATOR_FEE_BPS + 2].copy_from_slice(&creator_fee_bps.to_le_bytes());
    d[COIN_FLAGS] = flags;
    d[COIN_REFERRER..COIN_REFERRER + 32].copy_from_slice(&referrer);
    Ok(())
}

/// The current admin hands admin to someone else, typically a multisig vault.
/// Immediate, because admin itself can only *propose* changes, and every change
/// it proposes still waits 48 hours in public.
/// Accounts: 0 config (w), 1 current admin (s). Data: new admin 32.
pub fn set_admin(program_id: &Key, a: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() < 32 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let cfg_acct = acct(a, 0)?;
    let mut cfg = read_config(program_id, cfg_acct)?;
    require_admin(acct(a, 1)?, &cfg)?;
    let new_admin = rdkey(data, 0);
    if new_admin == [0u8; 32] {
        return Err(VaultError::NotAdmin.into());
    }
    cfg.admin = new_admin;
    write_config(cfg_acct, &cfg)
}

/// The current payee hands the share to someone else. Refused once permanent.
/// Accounts: 0 coin PDA (w), 1 current payee (s). Data: new payee 32, new kind 1.
pub fn set_payee(program_id: &Key, a: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.len() < 33 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let coin = acct(a, 0)?;
    let signer = acct(a, 1)?;
    let rec = read_coin(program_id, coin)?;
    if !signer.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if *signer.key() != rec.payee {
        return Err(VaultError::WrongPayee.into());
    }
    if rec.payee_kind.is_permanent() {
        return Err(VaultError::PayeeIsPermanent.into());
    }
    let new_payee = rdkey(data, 0);
    if new_payee == [0u8; 32] {
        return Err(VaultError::WrongPayee.into());
    }
    let kind = PayeeKind::from_u8(data[32])?;
    let mut d = coin.try_borrow_mut_data()?;
    d[COIN_PAYEE..COIN_PAYEE + 32].copy_from_slice(&new_payee);
    d[COIN_PAYEE_KIND] = kind as u8;
    Ok(())
}

/// Pull the coin's accrued creator fee out of pump.fun into the coin PDA's own
/// token account. Permissionless: the PDA signs, so nobody can divert it.
///
/// Accounts, in pump's `collect_creator_fee_v2` order, then ours:
///   0 coin PDA = pump "creator" (w), 1 creator token account (w),
///   2 creator vault (w), 3 creator vault token account (w), 4 quote mint,
///   5 quote token program, 6 associated token program, 7 system program,
///   8 pump event authority, 9 pump program.
pub fn collect(program_id: &Key, a: &[AccountInfo], _data: &[u8]) -> ProgramResult {
    if a.len() < 10 {
        return Err(VaultError::BadAccount.into());
    }
    let coin = &a[0];
    let rec = read_coin(program_id, coin)?;
    if *a[9].key() != PUMP_PROGRAM_ID {
        return Err(VaultError::BadAccount.into());
    }
    // Account 5 is the quote token program pump is told to use, and it is the one
    // account in this list the caller could otherwise choose freely. It has to be a
    // token program this program can actually read and split in.
    if !is_token_program(a[5].key()) {
        return Err(VaultError::UnsupportedQuoteMint.into());
    }
    let metas = [
        AccountMeta { pubkey: a[0].key(), is_writable: true, is_signer: true },
        AccountMeta { pubkey: a[1].key(), is_writable: true, is_signer: false },
        AccountMeta { pubkey: a[2].key(), is_writable: true, is_signer: false },
        AccountMeta { pubkey: a[3].key(), is_writable: true, is_signer: false },
        AccountMeta { pubkey: a[4].key(), is_writable: false, is_signer: false },
        AccountMeta { pubkey: a[5].key(), is_writable: false, is_signer: false },
        AccountMeta { pubkey: a[6].key(), is_writable: false, is_signer: false },
        AccountMeta { pubkey: a[7].key(), is_writable: false, is_signer: false },
        AccountMeta { pubkey: a[8].key(), is_writable: false, is_signer: false },
        AccountMeta { pubkey: a[9].key(), is_writable: false, is_signer: false },
    ];
    let ix = Instruction { program_id: &PUMP_PROGRAM_ID, data: &PUMP_COLLECT_V2, accounts: &metas };
    let bump_b = [rec.bump];
    let seeds = [Seed::from(SEED_COIN), Seed::from(&rec.mint[..]), Seed::from(&bump_b[..])];
    let infos: [&AccountInfo; 10] = [&a[0], &a[1], &a[2], &a[3], &a[4], &a[5], &a[6], &a[7], &a[8], &a[9]];
    pinocchio::cpi::slice_invoke_signed(&ix, &infos, &[Signer::from(&seeds[..])])
}

/// Split everything in the coin PDA's fee token account.
///
/// Permissionless: anyone can run it, the PDA signs, and every destination is
/// checked against the config and the coin record, so nobody can redirect fees.
///
/// The token program is the one that owns the quote mint, so a pool quoted in wSOL,
/// wXMR, USDC or a Token-2022 mint all work without this program changing. Account
/// 9 must be exactly that owner program: it is not trusted from the caller, it is
/// checked against the mint.
///
/// Accounts: 0 config, 1 coin PDA, 2 fee token account (w, owner = coin PDA),
///   3 quote mint, 4 payee token (w), 5 liquidity token (w), 6 buyback token (w),
///   7 platform token (w), 8 owed token account (w), 9 token program, 10 system,
///   11 rent payer (s,w).
///
/// Account 8 is the referrer's ledger for this coin in this currency, created on
/// first use. Accounts 8 and 11 are only read and written when the coin has a
/// referrer, but the list does not change shape between launches, so a client never
/// has to know which kind of coin it is holding to build the instruction.
pub fn distribute(program_id: &Key, a: &[AccountInfo], _data: &[u8]) -> ProgramResult {
    if a.len() < 11 {
        return Err(VaultError::BadAccount.into());
    }
    let cfg = read_config(program_id, acct(a, 0)?)?;
    let coin = acct(a, 1)?;
    let rec = read_coin(program_id, coin)?;
    let fee = acct(a, 2)?;
    let mint = acct(a, 3)?;
    let owed = acct(a, 8)?;
    let token_program = acct(a, 9)?.key();
    let system = acct(a, 10)?;

    if *mint.key() == rec.mint {
        return Err(VaultError::QuoteIsCoinMint.into());
    }
    let mint_program = owner_of(mint);
    if mint_program != *token_program {
        return Err(VaultError::BadAccount.into());
    }
    let decimals = {
        let d = mint.try_borrow_data()?;
        quote_mint_decimals(&mint_program, &d)?
    };

    let fee_t = read_token(fee, token_program)?;
    if fee_t.owner != *coin.key() {
        return Err(VaultError::BadAccount.into());
    }
    if fee_t.mint != *mint.key() {
        return Err(VaultError::MintMismatch.into());
    }
    if fee_t.amount == 0 {
        return Err(VaultError::NothingToDistribute.into());
    }

    // Every destination must be a token account of the right mint, owned by the
    // wallet the config or the coin record names. Nothing is taken on trust.
    let expected_owner = |bucket: usize| -> Key {
        if bucket == BUCKET_DEPLOYER { rec.payee } else { *cfg.wallets.get(bucket) }
    };
    for bucket in 0..BUCKETS - 1 {
        let t = read_token(acct(a, 4 + bucket)?, token_program)?;
        if t.mint != fee_t.mint {
            return Err(VaultError::MintMismatch.into());
        }
        if t.owner != expected_owner(bucket) {
            return Err(if bucket == BUCKET_DEPLOYER { VaultError::WrongPayee } else { VaultError::WrongWallet }.into());
        }
    }

    // The coin's own fee is the denominator, so a coin launched above 2.00% keeps
    // the pad's liquidity/buyback/platform buckets at their fixed bps and gives the
    // extra to the deployer. A v1 record has no fee field and reads as 200.
    let amounts = split_amounts(fee_t.amount, &cfg.split, rec.creator_fee_bps, rec.has_referrer())?;
    let bump_b = [rec.bump];
    let seeds = [Seed::from(SEED_COIN), Seed::from(&rec.mint[..]), Seed::from(&bump_b[..])];
    for bucket in 0..BUCKETS - 1 {
        transfer_from_coin(fee, mint, acct(a, 4 + bucket)?, coin, amounts[bucket], decimals, token_program, &seeds)?;
    }

    if rec.has_referrer() {
        let (owed_key, owed_bump) = owed_address(program_id, &rec.mint, &fee_t.mint);
        if *owed.key() != owed_key {
            return Err(ProgramError::InvalidSeeds);
        }
        if owed.data_is_empty() {
            // First time this coin has earned in this currency. The ledger account has
            // to be funded, and the only account here that can be is the caller, so
            // account 11 is the payer. It costs rent ONCE per coin per currency, and
            // there is nothing to steal by funding someone else's ledger.
            let payer = acct(a, 11)?;
            if !payer.is_signer() {
                return Err(ProgramError::MissingRequiredSignature);
            }
            let owed_b = [owed_bump];
            let owed_seeds =
                [Seed::from(SEED_OWED), Seed::from(&rec.mint[..]), Seed::from(&fee_t.mint[..]), Seed::from(&owed_b[..])];
            create_token_pda(payer, owed, coin, mint, system, token_program, &owed_seeds)?;
        }
        let owed_t = read_token(owed, token_program)?;
        if owed_t.mint != fee_t.mint {
            return Err(VaultError::MintMismatch.into());
        }
        if owed_t.owner != *coin.key() {
            return Err(VaultError::WrongWallet.into());
        }
        // The referrer's share lands here, not in its wallet: the referrer may never
        // have opened a token account, and a permissionless `distribute` must not be
        // able to fail on that.
        transfer_from_coin(fee, mint, owed, coin, amounts[BUCKET_REFERRER], decimals, token_program, &seeds)?;
    }
    Ok(())
}

/// A referrer takes everything owed to it, in one currency, on one coin.
///
/// Permissionless to trigger, but only for the referrer the launch recorded, and
/// only out of the account this program derived. There is no amount argument: the
/// ledger IS the balance, so a claim cannot ask for more than was earned and cannot
/// leave a rounding crumb behind for a second transaction to argue about.
///
/// Accounts: 0 config, 1 coin PDA, 2 owed token account (w), 3 referrer (s),
///   4 referrer token account (w), 5 quote mint, 6 token program.
pub fn claim_referrer(program_id: &Key, a: &[AccountInfo]) -> ProgramResult {
    if a.len() < 7 {
        return Err(VaultError::BadAccount.into());
    }
    let _cfg = read_config(program_id, acct(a, 0)?)?;
    let coin = acct(a, 1)?;
    let rec = read_coin(program_id, coin)?;
    let signer = acct(a, 3)?;

    if !rec.has_referrer() {
        return Err(VaultError::BadReferrer.into());
    }
    if !signer.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if *signer.key() != rec.referrer {
        return Err(VaultError::WrongWallet.into());
    }

    let owed = acct(a, 2)?;
    let dest = acct(a, 4)?;
    let mint = acct(a, 5)?;
    let token_program = acct(a, 6)?.key();
    let mint_program = owner_of(mint);
    if mint_program != *token_program {
        return Err(VaultError::BadAccount.into());
    }
    let decimals = {
        let d = mint.try_borrow_data()?;
        quote_mint_decimals(&mint_program, &d)?
    };

    let owed_key = owed_address(program_id, &rec.mint, mint.key()).0;
    if *owed.key() != owed_key {
        return Err(ProgramError::InvalidSeeds);
    }
    let owed_t = read_token(owed, token_program)?;
    if owed_t.mint != *mint.key() {
        return Err(VaultError::MintMismatch.into());
    }
    if owed_t.owner != *coin.key() {
        return Err(VaultError::WrongWallet.into());
    }
    if owed_t.amount == 0 {
        return Err(VaultError::NothingToClaim.into());
    }
    let dest_t = read_token(dest, token_program)?;
    if dest_t.mint != *mint.key() {
        return Err(VaultError::MintMismatch.into());
    }
    if dest_t.owner != rec.referrer {
        return Err(VaultError::WrongWallet.into());
    }

    let bump_b = [rec.bump];
    let seeds = [Seed::from(SEED_COIN), Seed::from(&rec.mint[..]), Seed::from(&bump_b[..])];
    transfer_from_coin(owed, mint, dest, coin, owed_t.amount, decimals, token_program, &seeds)
}