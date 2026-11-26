// Rebuild from the chain: what to do when the database is gone.
//
// Two independent records survive the loss of the book file: the signed ops
// log (exported segments and snapshots, server/snapshot.js) and the wallet's
// own transfer history, which the chain keeps whether we do or not. This
// file replays the first and holds it against the second.
//
// What it produces is a rebuilt book plus a list of every place the two
// disagree, graded:
//
//   critical  money moved and the rebuilt book does not know it, or the book
//             claims money moved that the chain never saw. Resuming payouts
//             on a book with a critical difference can pay someone twice.
//   warn      the book and the chain disagree in a way that does not by itself
//             risk a double payment (more arrived than was credited).
//   info      expected gaps: a deposit that arrived for an order still waiting
//             for confirmations.
//
// It never decides for the operator. A rebuilt book with critical differences
// is written only if asked, and the restore path keeps new money frozen until
// reconciliation passes regardless.

import { DatabaseSync, backup } from 'node:sqlite'
import { entriesAfter, memoryCopy, replay, stateDigests, trackableTables } from './oplog.js'
import { checkSnapshot, describe } from './snapshot.js'
import { assertNoRemovedFeatureState } from './removed-features.js'

const big = (v) => BigInt(v ?? 0)

/**
 * @param wallet    anything with incomingTransfers() and outgoingTransfers()
 * @param snapshot  { manifest, bytes } to start from, or null for genesis
 * @param entries   log entries (exported segments); those at or before the
 *                  snapshot head are ignored, the rest must chain from it
 * @param compareTo another snapshot to diff the rebuilt state against
 *                  (defaults to `snapshot`)
 */
export async function rebuildFromChain({ wallet, snapshot = null, entries = [], operatorPk = null, compareTo = null }) {
  let state
  let from = 0
  if (snapshot) {
    const check = checkSnapshot(snapshot, { operatorPk })
    if (!check.ok) throw new Error(`rebuild refused: ${check.reason}`)
    state = memoryCopy(snapshot.bytes)
    from = snapshot.manifest.oplog.seq
    try {
      assertNoRemovedFeatureState(state, 'rebuild')
    } catch (err) {
      state.close()
      throw err
    }
  } else {
    state = new DatabaseSync(':memory:')
  }
  try {
    replay(state, entries.filter((e) => Number(e.seq) > from))
  } catch (err) {
    state.close()
    throw err
  }
  const summary = describe(state)

  const [incoming, outgoing] = await Promise.all([wallet.incomingTransfers(), wallet.outgoingTransfers()])
  const differences = [...compareDeposits(state, incoming), ...comparePayouts(state, outgoing)]

  const base = compareTo ?? snapshot
  let snapshotDiff = null
  if (base?.manifest) {
    const theirs = base.manifest.digests ?? {}
    const ours = stateDigests(state, trackableTables(state)).digests
    const names = [...new Set([...Object.keys(theirs), ...Object.keys(ours)])].sort()
    snapshotDiff = {
      snapshotSeq: base.manifest.oplog.seq,
      rebuiltSeq: summary.oplog.seq,
      changedTables: names.filter((t) => theirs[t] !== ours[t]),
      liabilityRoot: { snapshot: base.manifest.liabilityRoot.root, rebuilt: summary.liabilityRoot.root },
      totalUnits: { snapshot: base.manifest.liabilityRoot.totalUnits, rebuilt: summary.liabilityRoot.totalUnits },
    }
    if (base.manifest.oplog.seq > summary.oplog.seq) {
      differences.push({
        severity: 'critical',
        kind: 'log.behind-snapshot',
        detail: `the log reaches seq ${summary.oplog.seq} but a snapshot exists at seq ${base.manifest.oplog.seq}: entries are missing`,
      })
    }
  }

  const critical = differences.filter((d) => d.severity === 'critical').length
  return {
    ok: critical === 0,
    critical,
    state,
    summary: { oplog: summary.oplog, stateDigest: summary.stateDigest, liabilityRoot: summary.liabilityRoot, rows: summary.rows },
    coverage: { snapshotSeq: from, logHead: summary.oplog.seq, replayed: entriesAfter(state, from).length },
    differences,
    snapshotDiff,
  }
}

/** Every subaddress the rebuilt book expects money on, against what landed. */
function compareDeposits(db, incoming) {
  const out = []
  const expected = new Map()
  for (const o of db.prepare('SELECT id, address_index, status, received_atomic, refund_atomic FROM orders').all()) {
    expected.set(o.address_index, { ref: `order:${o.id}`, status: o.status, recorded: big(o.received_atomic) })
  }
  for (const m of db.prepare('SELECT asset_id, fee_addr_index, fee_paid, status FROM markets').all()) {
    if (m.fee_addr_index) expected.set(m.fee_addr_index, { ref: `fee:${m.asset_id}`, status: m.status, recorded: big(m.fee_paid) })
  }
  // The hot-float subaddress receives the book's own split outputs
  // (server/hotfloat.js): self-transfers, not deposits.
  let own = null
  try {
    own = JSON.parse(db.prepare("SELECT value FROM hot_float_state WHERE key = 'subaddress'").get()?.value ?? 'null')?.addressIndex ?? null
  } catch {
    own = null
  }
  const landed = new Map()
  for (const t of incoming) {
    if (t.pending) continue
    if (own !== null && t.addressIndex === own) continue
    const l = landed.get(t.addressIndex) ?? { amount: 0n, txids: [] }
    l.amount += big(t.amount)
    l.txids.push(t.txid)
    landed.set(t.addressIndex, l)
  }
  for (const [idx, l] of landed) {
    const e = expected.get(idx)
    if (!e) {
      out.push({
        severity: 'warn',
        kind: 'deposit.unknown',
        addressIndex: idx,
        amountAtomic: String(l.amount),
        txids: l.txids,
        detail: 'money arrived on a subaddress the rebuilt book has no order or market for (an order placed after the last exported log entry, or a stray payment)',
      })
      continue
    }
    if (l.amount < e.recorded) {
      out.push({ severity: 'critical', kind: 'deposit.missing', ref: e.ref, addressIndex: idx, recordedAtomic: String(e.recorded), onChainAtomic: String(l.amount), detail: 'the book credited more than the chain shows arrived' })
    } else if (l.amount > e.recorded) {
      const waiting = e.recorded === 0n && ['awaiting_payment', 'awaiting_fee', 'confirming'].includes(e.status)
      out.push({
        severity: waiting ? 'info' : 'warn',
        kind: waiting ? 'deposit.unsettled' : 'deposit.unrecorded',
        ref: e.ref,
        addressIndex: idx,
        recordedAtomic: String(e.recorded),
        onChainAtomic: String(l.amount),
        detail: waiting ? 'arrived and not yet credited; the next tick settles it' : 'more arrived than the book credited',
      })
    }
  }
  for (const [idx, e] of expected) {
    if (e.recorded > 0n && !landed.has(idx)) {
      out.push({ severity: 'critical', kind: 'deposit.missing', ref: e.ref, addressIndex: idx, recordedAtomic: String(e.recorded), onChainAtomic: '0', detail: 'the book credited a deposit the wallet never received' })
    }
  }
  return out
}

/** Every payment the wallet made, against every payment the book recorded. */
function comparePayouts(db, outgoing) {
  const out = []
  let intents = []
  try {
    intents = db.prepare('SELECT kind, ref, address, amount_atomic, status, txid FROM payout_intents').all()
  } catch {
    intents = []
  }
  let sweeps = []
  try {
    sweeps = db.prepare("SELECT txid, atomic FROM custody_sweeps WHERE txid != ''").all()
  } catch {
    sweeps = []
  }
  // A batch transaction settles several intents, one destination each.
  const byTxid = new Map()
  for (const i of intents) if (i.txid) byTxid.set(i.txid, [...(byTxid.get(i.txid) ?? []), i])
  const sweepTx = new Set(sweeps.map((s) => s.txid))
  const chainTx = new Map(outgoing.map((t) => [t.txid, t]))
  const unsettled = intents.filter((i) => !i.txid && ['queued', 'sending', 'uncertain', 'refused'].includes(i.status))

  for (const t of outgoing) {
    const mine = byTxid.get(t.txid)
    if (mine) {
      for (const i of mine) {
        const to = t.destinations.filter((d) => d.address === i.address)
        if (to.length && !to.some((d) => big(d.amount) === big(i.amount_atomic))) {
          out.push({ severity: 'critical', kind: 'payout.amount-mismatch', ref: `${i.kind}:${i.ref}`, txid: t.txid, recordedAtomic: i.amount_atomic, onChainAtomic: String(to[0].amount) })
        }
      }
      continue
    }
    if (sweepTx.has(t.txid)) continue
    const match = unsettled.find((u) => t.destinations.some((d) => d.address === u.address && big(d.amount) === big(u.amount_atomic)))
    out.push(
      match
        ? {
            severity: 'critical',
            kind: 'payout.sent-unrecorded',
            ref: `${match.kind}:${match.ref}`,
            txid: t.txid,
            amountAtomic: match.amount_atomic,
            detail: `the wallet paid this but the rebuilt book has it as '${match.status}': resuming payouts without marking it sent would pay it twice`,
          }
        : {
            severity: 'critical',
            kind: 'payout.unknown',
            txid: t.txid,
            amountAtomic: String(t.amount),
            detail: 'money left the wallet for a payment the rebuilt book has no record of',
          },
    )
  }
  for (const i of intents) {
    if (i.status === 'sent' && i.txid && !chainTx.has(i.txid)) {
      out.push({ severity: 'critical', kind: 'payout.missing', ref: `${i.kind}:${i.ref}`, txid: i.txid, amountAtomic: i.amount_atomic, detail: 'the book says this was paid; the wallet has no such transfer' })
    }
  }
  return out
}

/** Write a rebuilt state to a file with the online backup API. */
export async function writeRebuilt(state, path) {
  await backup(state, path)
  return path
}
