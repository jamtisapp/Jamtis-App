// Platform revenue by source (docs/fees.md, "Where platform revenue goes").
//
// One append-only row per platform fee actually charged, written inside the
// trade's (or launch's) own transaction by Book #routePlatformFee, the single
// choke point every platform fee already passes through:
//
//   pad         the pad platform fee of a trade (curve, pool, sealed, zap, pair hop)
//   terminal    the terminal fee of a trade the user signed with venue 'terminal'
//   create      a paid create fee
//   withdrawal  the withdrawal fee (tasks/multi-tier-referrals.md; not charged yet)
//
// Each row records the fee, the referral share carved out of it and what the
// platform kept, so kept + referral = fee exactly. This is the hook the
// multi-tier referral split and the Gold / Jackpot budget read
// (platformRevenueAtomic): the Jackpot is funded from TERMINAL fees only, so the
// split by source has to exist before those features do. It moves no money:
// markets.fees_atomic and the referral ledger stay the accounting of record.
// A failed escrow refunds its buyers their fees, so its trade rows are voided
// with the rest of that market's fee accruals.

export const REVENUE_SOURCES = Object.freeze(['pad', 'terminal', 'create', 'withdrawal'])

export function migrateRevenue(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS platform_revenue (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      source          TEXT NOT NULL CHECK (source IN ('pad', 'terminal', 'create', 'withdrawal')),
      asset_id        TEXT NOT NULL DEFAULT '',
      trade           TEXT NOT NULL DEFAULT '',
      trader_pk       TEXT NOT NULL DEFAULT '',
      height          INTEGER NOT NULL DEFAULT 0,
      fee_atomic      TEXT NOT NULL,
      referral_atomic TEXT NOT NULL,
      kept_atomic     TEXT NOT NULL,
      voided          INTEGER NOT NULL DEFAULT 0,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS platform_revenue_asset ON platform_revenue(asset_id, source);
    CREATE TRIGGER IF NOT EXISTS platform_revenue_no_delete BEFORE DELETE ON platform_revenue
      BEGIN SELECT RAISE(ABORT, 'platform revenue is append-only'); END;
  `)
}

export class Revenue {
  constructor(db) {
    this.db = db
    migrateRevenue(db)
  }

  /** Record one fee. Call inside the transaction that charged it. 0 is not recorded. */
  record({ source, assetId = '', trade = '', traderPk = '', height = 0, feeAtomic, referralAtomic = 0n }) {
    if (!REVENUE_SOURCES.includes(source)) throw new Error(`unknown platform revenue source ${source}`)
    const fee = BigInt(feeAtomic ?? 0n)
    const referral = BigInt(referralAtomic ?? 0n)
    if (fee <= 0n) return null
    if (referral < 0n || referral > fee) throw new Error('a referral share cannot exceed the fee it is carved from')
    const written = this.db
      .prepare(
        `INSERT INTO platform_revenue (source, asset_id, trade, trader_pk, height, fee_atomic, referral_atomic, kept_atomic, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(source, String(assetId ?? ''), String(trade ?? ''), String(traderPk ?? ''), Number(height ?? 0), String(fee), String(referral), String(fee - referral), Date.now())
    return { id: written.lastInsertRowid, source, feeAtomic: fee, referralAtomic: referral, keptAtomic: fee - referral }
  }

  /** A failed escrow gave its trade fees back: void them (create fees stand). */
  voidAsset(assetId) {
    return this.db
      .prepare("UPDATE platform_revenue SET voided = 1 WHERE asset_id = ? AND source IN ('pad', 'terminal') AND voided = 0")
      .run(String(assetId)).changes
  }

  /**
   * platformRevenueAtomic by source, live rows only: { pad, terminal, create,
   * withdrawal, total }, each { feeAtomic, referralAtomic, keptAtomic }.
   * `assetId` narrows to one market.
   */
  bySource(assetId = null) {
    const out = {}
    for (const s of [...REVENUE_SOURCES, 'total']) out[s] = { feeAtomic: 0n, referralAtomic: 0n, keptAtomic: 0n }
    const rows =
      assetId === null
        ? this.db.prepare('SELECT source, fee_atomic, referral_atomic, kept_atomic FROM platform_revenue WHERE voided = 0').all()
        : this.db.prepare('SELECT source, fee_atomic, referral_atomic, kept_atomic FROM platform_revenue WHERE voided = 0 AND asset_id = ?').all(String(assetId))
    for (const r of rows) {
      for (const key of [r.source, 'total']) {
        out[key].feeAtomic += BigInt(r.fee_atomic)
        out[key].referralAtomic += BigInt(r.referral_atomic)
        out[key].keptAtomic += BigInt(r.kept_atomic)
      }
    }
    return out
  }
}
