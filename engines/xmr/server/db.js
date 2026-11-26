// The book. node:sqlite ships with Node, so this costs zero dependencies.
//
// Every monetary column is TEXT holding a base-10 integer string. SQLite's
// INTEGER is 64-bit and would fit, but the JS driver hands back Numbers, and a
// silent float rounding inside a balance is the one bug that can never be
// allowed to happen here.

import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { skeleton } from './symbols.js'
import { registerOplogFunctions } from './oplog.js'

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  // Before migrating: a book that already carries the ops log's triggers fires
  // them on the first write, and they need this connection's hash function.
  registerOplogFunctions(db)
  migrate(db)
  return db
}

/**
 * The accounts database (server/accounts.js, docs/accounts.md), behind
 * XMRPAD_ACCOUNTS. A separate file from the book on purpose: every table in
 * the book is copied into the append-only ops log, which would keep revoked
 * sessions, used tokens and old email ciphertexts for ever. Logins are not
 * money; they are kept small and deletable here instead.
 */
export function openAccountsDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  migrateAccounts(db)
  return db
}

function migrateAccounts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      account_pk            TEXT PRIMARY KEY,
      user_handle           TEXT NOT NULL UNIQUE,
      created_at            INTEGER NOT NULL,
      email_hmac            TEXT UNIQUE,
      email_enc             TEXT,
      email_verified_at     INTEGER,
      pending_email_hmac    TEXT,
      pending_email_enc     TEXT,
      pending_verified_at   INTEGER,
      pending_effective_at  INTEGER,
      pw_salt               TEXT,
      pw_kdf                TEXT,
      pw_verifier_hash      TEXT,
      pw_wrapped            TEXT,
      pw_updated_at         INTEGER,
      totp_secret_enc       TEXT,
      totp_pending_enc      TEXT,
      totp_last_step        INTEGER NOT NULL DEFAULT 0,
      totp_enabled_at       INTEGER,
      anti_phishing_enc     TEXT
    );
    CREATE TABLE IF NOT EXISTS account_passkeys (
      credential_id      TEXT PRIMARY KEY,
      account_pk         TEXT NOT NULL REFERENCES accounts(account_pk) ON DELETE CASCADE,
      public_key         TEXT NOT NULL,
      alg                INTEGER NOT NULL,
      sign_count         INTEGER NOT NULL DEFAULT 0,
      prf                INTEGER NOT NULL,
      wrapped            TEXT NOT NULL,
      pin_salt           TEXT,
      pin_kdf            TEXT,
      pin_verifier_hash  TEXT,
      pin_share_enc      TEXT,
      pin_failures       INTEGER NOT NULL DEFAULT 0,
      label              TEXT NOT NULL DEFAULT '',
      created_at         INTEGER NOT NULL,
      last_used_at       INTEGER
    );
    CREATE INDEX IF NOT EXISTS account_passkeys_owner ON account_passkeys(account_pk);
    CREATE TABLE IF NOT EXISTS account_recovery_codes (
      code_hash   TEXT PRIMARY KEY,
      account_pk  TEXT NOT NULL REFERENCES accounts(account_pk) ON DELETE CASCADE,
      created_at  INTEGER NOT NULL,
      used_at     INTEGER
    );
    CREATE INDEX IF NOT EXISTS account_recovery_owner ON account_recovery_codes(account_pk);
    CREATE TABLE IF NOT EXISTS account_sessions (
      token_hash    TEXT PRIMARY KEY,
      public_id     TEXT NOT NULL UNIQUE,
      account_pk    TEXT NOT NULL REFERENCES accounts(account_pk) ON DELETE CASCADE,
      method        TEXT NOT NULL,
      created_at    INTEGER NOT NULL,
      last_seen_at  INTEGER NOT NULL,
      expires_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS account_sessions_owner ON account_sessions(account_pk);
    CREATE TABLE IF NOT EXISTS account_tokens (
      token_hash  TEXT PRIMARY KEY,
      account_pk  TEXT NOT NULL REFERENCES accounts(account_pk) ON DELETE CASCADE,
      kind        TEXT NOT NULL,
      ref         TEXT NOT NULL DEFAULT '',
      expires_at  INTEGER NOT NULL,
      used_at     INTEGER
    );
    CREATE TABLE IF NOT EXISTS account_alerts (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      account_pk  TEXT NOT NULL REFERENCES accounts(account_pk) ON DELETE CASCADE,
      kind        TEXT NOT NULL,
      details     TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      read_at     INTEGER
    );
    CREATE INDEX IF NOT EXISTS account_alerts_owner ON account_alerts(account_pk, id);
  `)
  // Sign-in name: only an HMAC of the normalised (lowercased) name is stored.
  ensureColumns(db, 'accounts', { login_name_hmac: 'TEXT', login_name_enc: 'TEXT' })
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS accounts_login_name ON accounts(login_name_hmac)')
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS markets (
      asset_id        TEXT PRIMARY KEY,
      name            TEXT NOT NULL,
      symbol          TEXT NOT NULL,
      network         INTEGER NOT NULL,
      supply          TEXT NOT NULL,
      graduate_at     TEXT NOT NULL,
      base_price      TEXT NOT NULL,
      slope           TEXT NOT NULL,
      sold            TEXT NOT NULL DEFAULT '0',
      reserve_atomic  TEXT NOT NULL DEFAULT '0',
      pool_units      TEXT NOT NULL DEFAULT '0',
      graduated       INTEGER NOT NULL DEFAULT 0,
      fees_atomic     TEXT NOT NULL DEFAULT '0',
      venue_mode      TEXT NOT NULL DEFAULT 'curve',
      settlement_mode TEXT NOT NULL DEFAULT 'instant',
      fill_mode       TEXT NOT NULL DEFAULT 'continuous',
      seed_atomic     TEXT NOT NULL DEFAULT '0',
      seed_paid       TEXT NOT NULL DEFAULT '0',
      escrow_atomic   TEXT NOT NULL DEFAULT '0',
      goal_units      TEXT NOT NULL DEFAULT '0',
      deadline_height INTEGER NOT NULL DEFAULT 0,
      window_blocks   INTEGER NOT NULL DEFAULT 0,
      window_closes   INTEGER NOT NULL DEFAULT 0,
      deadline_blocks INTEGER NOT NULL DEFAULT 0,
      outcome         TEXT NOT NULL DEFAULT '',
      status          TEXT NOT NULL DEFAULT 'awaiting_fee',
      fee_required    TEXT NOT NULL DEFAULT '0',
      fee_paid        TEXT NOT NULL DEFAULT '0',
      fee_address     TEXT NOT NULL DEFAULT '',
      fee_addr_index  INTEGER NOT NULL DEFAULT 0,
      fee_txid        TEXT NOT NULL DEFAULT '',
      residue_atomic  TEXT NOT NULL DEFAULT '0',
      created_at      INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS orders (
      id              TEXT PRIMARY KEY,
      asset_id        TEXT NOT NULL REFERENCES markets(asset_id),
      buyer_pk        TEXT NOT NULL,
      rho             TEXT NOT NULL,
      max_price       TEXT NOT NULL,
      refund_to       TEXT NOT NULL DEFAULT '',
      account_index   INTEGER NOT NULL,
      address_index   INTEGER NOT NULL,
      subaddress      TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'awaiting_payment',
      reason          TEXT NOT NULL DEFAULT '',
      created_height  INTEGER NOT NULL,
      expires_height  INTEGER NOT NULL,
      received_atomic TEXT NOT NULL DEFAULT '0',
      confirmations   INTEGER NOT NULL DEFAULT 0,
      txid            TEXT NOT NULL DEFAULT '',
      units_filled    TEXT NOT NULL DEFAULT '0',
      spent_atomic    TEXT NOT NULL DEFAULT '0',
      refund_atomic   TEXT NOT NULL DEFAULT '0',
      op_hex          TEXT NOT NULL,
      created_at      INTEGER NOT NULL,
      filled_at       INTEGER
    );
    CREATE INDEX IF NOT EXISTS orders_open
      ON orders(status) WHERE status = 'awaiting_payment';

    -- The on-ramp. One row per swap a buyer asked a third party to perform on
    -- their behalf, from some other coin into the XMR that pays an order.
    --
    -- Nothing in this table is money we hold. The buyer's other coin goes to
    -- the provider, never to us, and the only thing we ever see is the XMR that
    -- lands on payout_address, which is the order's own subaddress. That is
    -- why the column exists explicitly rather than being looked up: it records
    -- what we told the provider to pay, so a buyer can check we pointed the
    -- swap at their order and not at somewhere else.
    CREATE TABLE IF NOT EXISTS onramp_swaps (
      id                   TEXT PRIMARY KEY,
      order_id             TEXT NOT NULL REFERENCES orders(id),
      asset_id             TEXT NOT NULL,
      provider             TEXT NOT NULL,
      provider_ref         TEXT NOT NULL,
      from_asset           TEXT NOT NULL,
      from_amount          TEXT NOT NULL,
      from_scaled          TEXT NOT NULL,
      received_from_scaled TEXT NOT NULL DEFAULT '0',
      deposit_address      TEXT NOT NULL,
      deposit_memo         TEXT NOT NULL DEFAULT '',
      refund_address       TEXT NOT NULL DEFAULT '',
      payout_address       TEXT NOT NULL,
      quoted_xmr_atomic    TEXT NOT NULL,
      delivered_xmr_atomic TEXT NOT NULL DEFAULT '0',
      payout_txid          TEXT NOT NULL DEFAULT '',
      track_url            TEXT NOT NULL DEFAULT '',
      status               TEXT NOT NULL DEFAULT 'awaiting_deposit',
      reason               TEXT NOT NULL DEFAULT '',
      expires_at           INTEGER NOT NULL DEFAULT 0,
      created_at           INTEGER NOT NULL,
      updated_at           INTEGER NOT NULL,
      delivered_at         INTEGER
    );
    CREATE INDEX IF NOT EXISTS onramp_order ON onramp_swaps(order_id);
    CREATE INDEX IF NOT EXISTS onramp_status ON onramp_swaps(status);

    CREATE TABLE IF NOT EXISTS notes (
      id           TEXT PRIMARY KEY,
      asset_id     TEXT NOT NULL REFERENCES markets(asset_id),
      owner_pk     TEXT NOT NULL,
      rho          TEXT NOT NULL,
      units        TEXT NOT NULL,
      order_id     TEXT,
      spent        INTEGER NOT NULL DEFAULT 0,
      created_at   INTEGER NOT NULL,
      UNIQUE(owner_pk, rho)
    );
    CREATE INDEX IF NOT EXISTS notes_owner ON notes(owner_pk);

    -- Private, project-scoped keys for stable public holder aliases. These are
    -- never returned by an API; separate random keys prevent aliases for the
    -- same owner from being correlated between markets.
    CREATE TABLE IF NOT EXISTS holder_alias_scopes (
      asset_id  TEXT PRIMARY KEY REFERENCES markets(asset_id),
      scope_key TEXT NOT NULL UNIQUE
    );

    CREATE TABLE IF NOT EXISTS spend_markers (
      marker     TEXT PRIMARY KEY,
      asset_id   TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS exits (
      id             TEXT PRIMARY KEY,
      asset_id       TEXT NOT NULL REFERENCES markets(asset_id),
      owner_pk       TEXT NOT NULL,
      units          TEXT NOT NULL,
      gross_atomic   TEXT NOT NULL,
      fee_atomic     TEXT NOT NULL,
      payout_atomic  TEXT NOT NULL,
      payout_to      TEXT NOT NULL,
      status         TEXT NOT NULL DEFAULT 'pending',
      reason         TEXT NOT NULL DEFAULT '',
      txid           TEXT NOT NULL DEFAULT '',
      op_hex         TEXT NOT NULL,
      created_at     INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fills (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id        TEXT NOT NULL REFERENCES markets(asset_id),
      kind            TEXT NOT NULL,
      venue           TEXT NOT NULL,
      units           TEXT NOT NULL,
      atomic          TEXT NOT NULL,
      price_per_unit  TEXT NOT NULL,
      height          INTEGER NOT NULL,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS fills_asset ON fills(asset_id, id DESC);
  `)

  // `CREATE TABLE IF NOT EXISTS` does nothing to a table that already exists, so
  // a database created before the launch modes existed would be missing their
  // columns and every query against it would fail. Add whatever is absent.
  ensureColumns(db, 'markets', {
    venue_mode: "TEXT NOT NULL DEFAULT 'curve'",
    settlement_mode: "TEXT NOT NULL DEFAULT 'instant'",
    fill_mode: "TEXT NOT NULL DEFAULT 'continuous'",
    seed_atomic: "TEXT NOT NULL DEFAULT '0'",
    seed_paid: "TEXT NOT NULL DEFAULT '0'",
    escrow_atomic: "TEXT NOT NULL DEFAULT '0'",
    goal_units: "TEXT NOT NULL DEFAULT '0'",
    deadline_height: 'INTEGER NOT NULL DEFAULT 0',
    deadline_blocks: 'INTEGER NOT NULL DEFAULT 0',
    window_blocks: 'INTEGER NOT NULL DEFAULT 0',
    window_closes: 'INTEGER NOT NULL DEFAULT 0',
    outcome: "TEXT NOT NULL DEFAULT ''",
    // Token identity, the fee schedule and the hook declaration, plus the hash
    // that commits to all three. The hash goes into every receipt, so a buyer
    // can prove what a token claimed to be at the moment they bought it.
    identity_json: "TEXT NOT NULL DEFAULT ''",
    fee_schedule_json: "TEXT NOT NULL DEFAULT ''",
    hooks_json: "TEXT NOT NULL DEFAULT ''",
    metadata_hash: "TEXT NOT NULL DEFAULT ''",
  })
  // The clash-detection bucket for the symbol (see server/symbols.js). Stored
  // and indexed so "who else uses this ticker" is one lookup, and backfilled
  // immediately because the markets that motivated this already exist.
  ensureColumns(db, 'markets', {
    symbol_skeleton: "TEXT NOT NULL DEFAULT ''",
    // Set when a reorg voided (or may have voided) deposits behind this
    // market's fills. A frozen market accepts no fills and pays no exits:
    // notes cannot be clawed back, so the only safe move after the chain
    // rewrites history is to stop money moving until a human has looked.
    frozen: 'INTEGER NOT NULL DEFAULT 0',
    frozen_reason: "TEXT NOT NULL DEFAULT ''",
  })
  {
    // Recompute every skeleton that does not match the current fold, not only
    // empty ones: when the fold widens (red team M4) a stored skeleton from the
    // old fold would hide a lookalike from the exclusivity check.
    const rows = db.prepare('SELECT asset_id, symbol, symbol_skeleton FROM markets').all()
    const fill = db.prepare('UPDATE markets SET symbol_skeleton = ? WHERE asset_id = ?')
    for (const m of rows) {
      const want = skeleton(m.symbol)
      if (m.symbol_skeleton !== want) fill.run(want, m.asset_id)
    }
  }
  db.exec('CREATE INDEX IF NOT EXISTS markets_symbol_skeleton ON markets(symbol_skeleton)')

  // How many times an exit's payout has been attempted. A failed payout is a
  // debt, and the retry loop that settles it keeps count so health can show
  // a payout that keeps failing rather than one that failed once.
  ensureColumns(db, 'exits', {
    payout_attempts: 'INTEGER NOT NULL DEFAULT 1',
  })

  ensureColumns(db, 'orders', {
    clearing_price: "TEXT NOT NULL DEFAULT '0'",
    // The minimum quoted to this buyer when the order was created. Enforcement
    // uses this stored figure, never the current quote, because the derived
    // minimum moves with the chain and a buyer who honoured the number they
    // were given must not be refunded for it. '0' means an order from before
    // this column existed; those fall back to the static floor.
    min_atomic: "TEXT NOT NULL DEFAULT '0'",
    // The chain height at which a refund was queued, so refunds can be capped
    // per market per height (red team H2). 0 for anything older.
    refund_height: 'INTEGER NOT NULL DEFAULT 0',
  })

  // Liquidity positions (server/amm.js). An LP deposit is an order of kind
  // 'lp_add': same subaddress, same watcher, same refund and reorg paths. The
  // note it spends and the slippage floor ride on the order row.
  ensureColumns(db, 'orders', {
    kind: "TEXT NOT NULL DEFAULT 'buy'",
    lp_note_rho: "TEXT NOT NULL DEFAULT ''",
    lp_note_units: "TEXT NOT NULL DEFAULT '0'",
    lp_min_shares: "TEXT NOT NULL DEFAULT '0'",
    lp_shares: "TEXT NOT NULL DEFAULT '0'",
  })
  // What the wallet shows on an order's or a create fee's subaddress, mempool
  // included, so a payer sees it at once. Display only: nothing that credits,
  // fills, caps or pays reads these. received_atomic / fee_paid stay the
  // settled (DEPOSIT_CONFIRMATIONS-deep) figures.
  ensureColumns(db, 'orders', {
    seen_atomic: "TEXT NOT NULL DEFAULT '0'",
    seen_at: 'INTEGER NOT NULL DEFAULT 0',
    seen_mempool: 'INTEGER NOT NULL DEFAULT 0',
    seen_dropped_at: 'INTEGER NOT NULL DEFAULT 0',
  })
  ensureColumns(db, 'markets', {
    fee_seen_atomic: "TEXT NOT NULL DEFAULT '0'",
    fee_seen_at: 'INTEGER NOT NULL DEFAULT 0',
    fee_seen_mempool: 'INTEGER NOT NULL DEFAULT 0',
    fee_seen_dropped_at: 'INTEGER NOT NULL DEFAULT 0',
    fee_confirmations: 'INTEGER NOT NULL DEFAULT 0',
  })
  ensureColumns(db, 'markets', {
    // Total pool shares. '0' until the pool first gets a share ledger, at
    // which point its opening depth is minted to the locked owner.
    lp_shares: "TEXT NOT NULL DEFAULT '0'",
  })
  ensureColumns(db, 'markets', {
    // The market's platform fee in basis points, locked at creation and never
    // updated (curve.js platformBpsFor). '' only for a market from before this
    // column, until the book's one-time migration stores the fee in force.
    platform_bps: "TEXT NOT NULL DEFAULT ''",
  })
  ensureColumns(db, 'markets', {
    // The referrer's share of this market's platform fee and of its create
    // fee, in bps of the fee (server/referral.js), locked at creation beside
    // platform_bps. '' only for a market from before these columns, until
    // the book's one-time migration stores the shares in force.
    referral_bps: "TEXT NOT NULL DEFAULT ''",
    referral_create_bps: "TEXT NOT NULL DEFAULT ''",
  })
  ensureColumns(db, 'markets', {
    // The LP cut on this market's pool trades, in bps, locked at creation and
    // never updated (curve.js lpBpsFor). '0' on every market created now (the
    // cut was removed 2026-10-16) and on markets from before the column; '25'
    // only on stagenet markets created on the 2026-10-15 build, kept so they
    // keep paying the terms they locked.
    lp_bps: "TEXT NOT NULL DEFAULT '0'",
  })
  ensureColumns(db, 'markets', {
    // The dynamic LP fee terms of this market's pool trades (JSON, all
    // strings), locked at creation and never updated (curve.js
    // poolLpFeeTermsFor, server/poollp.js). '' on every market created
    // before them or while the active rules do not carry poolLpFee: those
    // keep lp_bps (0, or the legacy 25) for ever.
    lp_fee_json: "TEXT NOT NULL DEFAULT ''",
  })
  // An exit row also carries LP withdrawals, so every payout path (outbox,
  // retries, liabilities, solvency) settles them without a second copy.
  ensureColumns(db, 'exits', {
    kind: "TEXT NOT NULL DEFAULT 'sell'",
  })
  db.exec(`
    CREATE TABLE IF NOT EXISTS lp_positions (
      asset_id    TEXT NOT NULL REFERENCES markets(asset_id),
      owner_pk    TEXT NOT NULL,
      lp_rho      TEXT NOT NULL,
      shares      TEXT NOT NULL,
      order_id    TEXT,
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL,
      PRIMARY KEY (asset_id, owner_pk, lp_rho)
    );
    CREATE INDEX IF NOT EXISTS lp_positions_owner ON lp_positions(owner_pk);

    -- One row per withdrawal. new_rho is single-use, which is what makes a
    -- replayed withdrawal op worthless even after the position is topped up.
    CREATE TABLE IF NOT EXISTS lp_removals (
      id          TEXT PRIMARY KEY,
      asset_id    TEXT NOT NULL,
      owner_pk    TEXT NOT NULL,
      lp_rho      TEXT NOT NULL,
      new_rho     TEXT NOT NULL,
      shares      TEXT NOT NULL,
      atomic_out  TEXT NOT NULL,
      units_out   TEXT NOT NULL,
      zap_out     INTEGER NOT NULL,
      exit_id     TEXT NOT NULL DEFAULT '',
      height      INTEGER NOT NULL,
      created_at  INTEGER NOT NULL,
      UNIQUE (owner_pk, new_rho)
    );

    -- Height of every share-changing event, so a reorg check can find the
    -- markets whose pool moved without a trade.
    CREATE TABLE IF NOT EXISTS lp_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id    TEXT NOT NULL,
      kind        TEXT NOT NULL,
      owner_pk    TEXT NOT NULL,
      shares      TEXT NOT NULL,
      atomic      TEXT NOT NULL,
      units       TEXT NOT NULL,
      height      INTEGER NOT NULL,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS lp_events_asset ON lp_events(asset_id, height);
  `)

  // One live order per note identifier, enforced by the database.
  //
  // The application checked this with a SELECT and then did a wallet call
  // before the INSERT, so five identical orders fired at once all passed the
  // check and all five were written. An index cannot be raced: whoever inserts
  // second gets an error, and the handler turns that into a 409.
  //
  // Expired orders are excluded so a note identifier abandoned without payment
  // is not burned forever.
  try {
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS orders_live_note ON orders(buyer_pk, rho) WHERE status != 'expired'",
    )
  } catch (err) {
    // An existing database may already contain the duplicates this prevents.
    // Refusing to start would be worse than starting without the index, so the
    // problem is reported loudly and left visible.
    console.error(
      '[xmrpad] could not add the unique index on (buyer_pk, rho): there are already duplicate live orders.',
      String(err.message ?? err),
    )
  }
}

// Account protections (server/protections.js). Created only on a book with
// XMRPAD_ACCOUNTS on, before the ops log is installed so it covers them.
export function ensureProtectionSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prot_accounts (
      account_pk     TEXT PRIMARY KEY,
      second_factor  INTEGER NOT NULL DEFAULT 0,
      allowlist_on   INTEGER NOT NULL DEFAULT 0,
      limit_atomic   TEXT NOT NULL DEFAULT '',
      frozen         INTEGER NOT NULL DEFAULT 0,
      frozen_at      INTEGER NOT NULL DEFAULT 0,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS prot_addresses (
      id          TEXT PRIMARY KEY,
      account_pk  TEXT NOT NULL,
      address     TEXT NOT NULL,
      kind        TEXT NOT NULL,
      status      TEXT NOT NULL,
      added_at    INTEGER NOT NULL,
      active_at   INTEGER NOT NULL,
      closed_at   INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS prot_addresses_live ON prot_addresses(account_pk, address) WHERE status = 'listed';
    CREATE TABLE IF NOT EXISTS prot_changes (
      id            TEXT PRIMARY KEY,
      account_pk    TEXT NOT NULL,
      action        TEXT NOT NULL,
      params        TEXT NOT NULL DEFAULT '{}',
      status        TEXT NOT NULL,
      requested_at  INTEGER NOT NULL,
      effective_at  INTEGER NOT NULL,
      closed_at     INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS prot_changes_pending ON prot_changes(account_pk, status);
    CREATE TABLE IF NOT EXISTS prot_payouts (
      kind          TEXT NOT NULL,
      ref           TEXT NOT NULL,
      account_pk    TEXT NOT NULL,
      op_digest     TEXT NOT NULL DEFAULT '',
      address       TEXT NOT NULL,
      amount_atomic TEXT NOT NULL,
      limited       INTEGER NOT NULL DEFAULT 1,
      created_at    INTEGER NOT NULL,
      PRIMARY KEY (kind, ref)
    );
    CREATE INDEX IF NOT EXISTS prot_payouts_account ON prot_payouts(account_pk, created_at);
    CREATE TABLE IF NOT EXISTS prot_nonces (
      account_pk  TEXT NOT NULL,
      nonce       TEXT NOT NULL,
      used_at     INTEGER NOT NULL,
      PRIMARY KEY (account_pk, nonce)
    );
    CREATE TABLE IF NOT EXISTS prot_proofs (
      proof_hash  TEXT PRIMARY KEY,
      account_pk  TEXT NOT NULL,
      digest      TEXT NOT NULL,
      used_at     INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS prot_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      account_pk  TEXT NOT NULL,
      kind        TEXT NOT NULL,
      details     TEXT NOT NULL DEFAULT '{}',
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS prot_events_account ON prot_events(account_pk, id);
    -- Signing keys (note, creator, referrer, NFT keys) put under an account by
    -- a statement both keys signed. One row per key; status 'linked' gates the
    -- key by the account, 'unlinked' once an unlink's delay has passed.
    CREATE TABLE IF NOT EXISTS prot_links (
      sub_pk      TEXT PRIMARY KEY,
      account_pk  TEXT NOT NULL,
      status      TEXT NOT NULL,
      linked_at   INTEGER NOT NULL,
      closed_at   INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS prot_links_account ON prot_links(account_pk, status);
  `)
}

function ensureColumns(db, table, columns) {
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name))
  for (const [name, definition] of Object.entries(columns)) {
    if (!have.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
  }
}

export const now = () => Date.now()

/** Stored JSON should never be able to crash a read. */
const parseJson = (raw) => {
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/** Rows come back with money as strings; callers want BigInt. */
export const toMarket = (row) =>
  row && {
    assetId: row.asset_id,
    name: row.name,
    symbol: row.symbol,
    frozen: row.frozen === 1,
    frozenReason: row.frozen_reason ?? '',
    network: row.network,
    supply: BigInt(row.supply),
    graduateAt: BigInt(row.graduate_at),
    basePrice: BigInt(row.base_price),
    slope: BigInt(row.slope),
    sold: BigInt(row.sold),
    reserveAtomic: BigInt(row.reserve_atomic),
    poolUnits: BigInt(row.pool_units),
    graduated: row.graduated === 1,
    feesAtomic: BigInt(row.fees_atomic),
    venueMode: row.venue_mode,
    settlementMode: row.settlement_mode,
    fillMode: row.fill_mode,
    seedAtomic: BigInt(row.seed_atomic),
    seedPaid: BigInt(row.seed_paid),
    escrowAtomic: BigInt(row.escrow_atomic),
    goalUnits: BigInt(row.goal_units),
    deadlineHeight: row.deadline_height,
    windowBlocks: row.window_blocks,
    windowCloses: row.window_closes,
    deadlineBlocks: row.deadline_blocks,
    outcome: row.outcome,
    identity: parseJson(row.identity_json),
    feeSchedule: parseJson(row.fee_schedule_json),
    platformBps: row.platform_bps === undefined || row.platform_bps === '' ? null : BigInt(row.platform_bps),
    referralBps: row.referral_bps === undefined || row.referral_bps === '' ? null : BigInt(row.referral_bps),
    referralCreateBps:
      row.referral_create_bps === undefined || row.referral_create_bps === '' ? null : BigInt(row.referral_create_bps),
    lpBps: row.lp_bps === undefined || row.lp_bps === '' ? 0n : BigInt(row.lp_bps),
    ...(row.lp_fee_json ? { lpFee: parseJson(row.lp_fee_json) } : {}),
    hooks: parseJson(row.hooks_json),
    metadataHash: row.metadata_hash ?? '',
    status: row.status,
    feeRequired: BigInt(row.fee_required),
    feePaid: BigInt(row.fee_paid),
    feeAddress: row.fee_address,
    feeAddrIndex: row.fee_addr_index,
    feeTxid: row.fee_txid,
    residueAtomic: BigInt(row.residue_atomic),
    lpShares: BigInt(row.lp_shares ?? '0'),
    createdAt: row.created_at,
  }

export const toOrder = (row) =>
  row && {
    id: row.id,
    assetId: row.asset_id,
    buyerPk: row.buyer_pk,
    rho: row.rho,
    maxPrice: BigInt(row.max_price),
    refundTo: row.refund_to,
    accountIndex: row.account_index,
    addressIndex: row.address_index,
    subaddress: row.subaddress,
    status: row.status,
    reason: row.reason,
    createdHeight: row.created_height,
    expiresHeight: row.expires_height,
    receivedAtomic: BigInt(row.received_atomic),
    confirmations: row.confirmations,
    txid: row.txid,
    unitsFilled: BigInt(row.units_filled),
    spentAtomic: BigInt(row.spent_atomic),
    clearingPrice: BigInt(row.clearing_price ?? '0'),
    minAtomic: BigInt(row.min_atomic ?? '0'),
    refundAtomic: BigInt(row.refund_atomic),
    kind: row.kind ?? 'buy',
    lpNoteRho: row.lp_note_rho ?? '',
    lpNoteUnits: BigInt(row.lp_note_units ?? '0'),
    lpMinShares: BigInt(row.lp_min_shares ?? '0'),
    lpShares: BigInt(row.lp_shares ?? '0'),
    seenAtomic: BigInt(row.seen_atomic ?? '0'),
    seenAt: row.seen_at ?? 0,
    mempool: row.seen_mempool === 1,
    seenDropped: (row.seen_dropped_at ?? 0) > 0,
    seenDroppedAt: row.seen_dropped_at ?? 0,
    createdAt: row.created_at,
    filledAt: row.filled_at,
  }

export const toSwap = (row) =>
  row && {
    id: row.id,
    orderId: row.order_id,
    assetId: row.asset_id,
    provider: row.provider,
    providerRef: row.provider_ref,
    fromAsset: row.from_asset,
    fromAmount: row.from_amount,
    fromScaled: BigInt(row.from_scaled),
    receivedFromScaled: BigInt(row.received_from_scaled),
    depositAddress: row.deposit_address,
    depositMemo: row.deposit_memo,
    refundAddress: row.refund_address,
    payoutAddress: row.payout_address,
    quotedXmrAtomic: BigInt(row.quoted_xmr_atomic),
    deliveredXmrAtomic: BigInt(row.delivered_xmr_atomic),
    payoutTxid: row.payout_txid,
    trackUrl: row.track_url,
    status: row.status,
    reason: row.reason,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deliveredAt: row.delivered_at,
  }

export const toNote = (row) =>
  row && {
    id: row.id,
    assetId: row.asset_id,
    ownerPk: row.owner_pk,
    rho: row.rho,
    units: BigInt(row.units),
    spent: row.spent === 1,
    createdAt: row.created_at,
  }
