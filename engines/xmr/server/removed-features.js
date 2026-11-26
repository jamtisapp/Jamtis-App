// Features removed from this release whose state could still sit in an older
// database, snapshot or ops log. Their tables held money (pots, prize rights,
// fee allocations), so this release never drops, skips or ignores them: a
// book, a liability root, a replay or a rebuild that meets their rows refuses,
// and the operator recovers that state with the release that produced it.

export const REMOVED_FEATURES = Object.freeze([
  Object.freeze({ name: 'Gold Rush', tablePrefix: 'gold_' }),
])

const featureOf = (tbl) => REMOVED_FEATURES.find((f) => String(tbl ?? '').startsWith(f.tablePrefix)) ?? null

function refusal(where, feature, detail) {
  return new Error(
    `${where} refused: ${detail} belongs to ${feature.name}, which was removed from this release. ` +
      'Nothing was skipped or changed; recover this state with the release that produced it.',
  )
}

/** Throws if `db` holds any table of a removed feature. */
export function assertNoRemovedFeatureState(db, where) {
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()) {
    const feature = featureOf(name)
    if (feature) throw refusal(where, feature, `table ${name}`)
  }
}

/** Throws if any ops-log entry writes a table of a removed feature. */
export function assertNoRemovedFeatureEntries(entries, where) {
  for (const e of entries) {
    const feature = featureOf(e.tbl)
    if (feature) throw refusal(where, feature, `ops-log entry seq ${e.seq} (${e.op} on ${e.tbl})`)
  }
}
