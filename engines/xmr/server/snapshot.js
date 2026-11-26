// Signed snapshots of the whole book, an encrypted off-box mirror, and restore.
//
// A snapshot is a byte-exact copy of the database taken with SQLite's online
// backup API (node:sqlite `backup`), so it is consistent even while the book
// keeps writing, plus a manifest that says what is in it: the ops log head it
// stops at, a digest of every table, the liability root of the notes in it,
// and the chain height and block hash it was taken at. The manifest is signed
// with the operator key receipts.js already uses, so a snapshot can be told
// apart from a file somebody made to look like one.
//
// Restore is the snapshot plus the log entries after it (from the live file
// if it is still readable, or from the exported log segments), replayed and
// then checked: the whole chain, the state against a replay of the log, and
// the liability root. A restored book starts with new money frozen until its
// first reconciliation passes (server/reconcile.js).
//
// The mirror is for the machine dying, not for the disk filling: every
// snapshot and every log segment is also written, encrypted (AES-256-GCM, key
// scrypt-derived from XMRPAD_SNAPSHOT_KEY), to XMRPAD_SNAPSHOT_MIRROR_DIR,
// which should be a mount that is not on this box. Without a key nothing is
// mirrored: a plaintext copy of the book on somebody else's disk is a leak of
// every holder's note identifiers, so a missing key is reported, never
// worked around.

import crypto from 'node:crypto'
import { DatabaseSync, backup } from 'node:sqlite'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  GENESIS_HASH,
  OpLog,
  entriesAfter,
  head,
  liabilityRootOf,
  memoryCopy,
  registerOplogFunctions,
  replay,
  stateDigests,
  trackableTables,
  verifyChain,
  verifyState,
} from './oplog.js'
import { publicKeyFromRaw } from './ops.js'
import { hex, unhex } from '../shared/ops-codec.js'

export const SNAPSHOT_DOMAIN = 'XPAD-SNAPSHOT-V1'
export const SEGMENT_DOMAIN = 'XPAD-OPLOG-SEGMENT-V1'
const SNAP_MAGIC = Buffer.from('XPADSNP1')
const SEG_MAGIC = Buffer.from('XPADSEG1')
/** Entries per exported log segment. */
const SEGMENT_MAX = 20_000

const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex')
const pad = (n) => String(n).padStart(12, '0')

/** One serialisation for anything that is signed: keys sorted, all the way down. */
export function stableJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(typeof v === 'bigint' ? String(v) : v)
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`
  return `{${Object.keys(v)
    .filter((k) => v[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`)
    .join(',')}}`
}

const signedBytes = (domain, body) => {
  const { signature, ...rest } = body
  void signature
  return Buffer.from(`${domain}\n${stableJson(rest)}`, 'utf8')
}

export function signManifest(domain, body, operatorKey) {
  const out = { ...body, operatorPk: hex(operatorKey.publicKey) }
  out.signature = crypto.sign(null, signedBytes(domain, out), operatorKey.privateKey).toString('hex')
  return out
}

/** Checks the signature, and that it is the key we expect when one is given. */
export function verifyManifest(domain, body, expectedPk = null) {
  if (!body?.signature || !body?.operatorPk) return { ok: false, reason: 'unsigned' }
  if (expectedPk && body.operatorPk !== expectedPk) {
    return { ok: false, reason: `signed by ${body.operatorPk.slice(0, 16)}..., not the expected operator key` }
  }
  try {
    const ok = crypto.verify(null, signedBytes(domain, body), publicKeyFromRaw(unhex(body.operatorPk)), Buffer.from(body.signature, 'hex'))
    return ok ? { ok: true } : { ok: false, reason: 'the signature does not match the manifest' }
  } catch (err) {
    return { ok: false, reason: `the signature cannot be checked: ${err.message}` }
  }
}

// ------------------------------------------------------------ sealing

/** scrypt with explicit parameters, so a file sealed today opens in five years. */
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
const deriveKey = (secret, salt) => crypto.scryptSync(String(secret), salt, 32, SCRYPT)

/**
 * [magic 8][salt 16][iv 12][tag 16][AES-256-GCM ciphertext]; the plaintext is
 * [u32 header length][header JSON][body]. The magic is authenticated too, so
 * a snapshot cannot be passed off as a log segment or the reverse.
 */
export function seal(magic, header, body, secret) {
  if (!secret) throw new Error('refusing to seal without a key (XMRPAD_SNAPSHOT_KEY)')
  const salt = crypto.randomBytes(16)
  const iv = crypto.randomBytes(12)
  const h = Buffer.from(JSON.stringify(header), 'utf8')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(h.length)
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(secret, salt), iv)
  cipher.setAAD(magic)
  const ct = Buffer.concat([cipher.update(Buffer.concat([len, h, body])), cipher.final()])
  return Buffer.concat([magic, salt, iv, cipher.getAuthTag(), ct])
}

export function unseal(magic, buf, secret) {
  if (!secret) throw new Error('cannot open a sealed file without XMRPAD_SNAPSHOT_KEY')
  if (buf.length < 52 || !buf.subarray(0, 8).equals(magic)) throw new Error('not a sealed file of this kind')
  const salt = buf.subarray(8, 24)
  const iv = buf.subarray(24, 36)
  const tag = buf.subarray(36, 52)
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(secret, salt), iv)
  decipher.setAAD(magic)
  decipher.setAuthTag(tag)
  let plain
  try {
    plain = Buffer.concat([decipher.update(buf.subarray(52)), decipher.final()])
  } catch {
    throw new Error('the sealed file does not open: wrong key, or it was altered')
  }
  const n = plain.readUInt32BE(0)
  return { header: JSON.parse(plain.subarray(4, 4 + n).toString('utf8')), body: plain.subarray(4 + n) }
}

/** Write via a temporary name and rename, so a reader never sees half a file. */
function writeAtomic(path, bytes) {
  const tmp = `${path}.tmp-${crypto.randomBytes(4).toString('hex')}`
  writeFileSync(tmp, bytes, { mode: 0o600 })
  renameSync(tmp, path)
}

// ------------------------------------------------------------ describing a database

const latestPublishedRoot = (db) => {
  try {
    const r = db.prepare('SELECT root, height, signature, operator_pk, created_at FROM liability_roots ORDER BY id DESC LIMIT 1').get()
    return r ? { root: r.root, height: r.height, signature: r.signature, operatorPk: r.operator_pk, publishedAt: r.created_at } : null
  } catch {
    return null
  }
}

/** What a snapshot claims about the database it holds. */
export function describe(db) {
  const { digests, rows, stateDigest } = stateDigests(db, trackableTables(db))
  return {
    oplog: head(db),
    stateDigest,
    digests,
    rows,
    liabilityRoot: liabilityRootOf(db),
    publishedRoot: latestPublishedRoot(db),
  }
}

/**
 * Open snapshot bytes and check they are what the manifest says: the file
 * hash, the signature, and then every claim recomputed from the bytes
 * themselves (log head, each table digest, liability root).
 */
export function checkSnapshot({ manifest, bytes }, { operatorPk = null } = {}) {
  const sig = verifyManifest(SNAPSHOT_DOMAIN, manifest, operatorPk)
  if (!sig.ok) return { ok: false, reason: `snapshot manifest: ${sig.reason}` }
  if (sha256hex(bytes) !== manifest.file?.sha256) return { ok: false, reason: 'the snapshot file does not match its manifest hash' }
  const db = memoryCopy(bytes)
  try {
    const d = describe(db)
    if (d.oplog.seq !== manifest.oplog.seq || d.oplog.hash !== manifest.oplog.hash) return { ok: false, reason: 'the snapshot log head is not the one signed' }
    if (d.stateDigest !== manifest.stateDigest) return { ok: false, reason: 'the snapshot tables do not match the signed digests' }
    if (d.liabilityRoot.root !== manifest.liabilityRoot.root) return { ok: false, reason: 'the snapshot liability root is not the one signed' }
    const chain = verifyChain(entriesAfter(db, 0))
    if (!chain.ok) return { ok: false, reason: `the snapshot's own log is broken at seq ${chain.break.seq}` }
    return { ok: true }
  } finally {
    db.close()
  }
}

/**
 * A signed snapshot of `db` built in memory (db.serialize()), for databases
 * that are not the live book: a replayed prefix in the restore drill, a test
 * fixture. The live book uses Snapshots.take(), which goes through backup().
 */
export function makeSnapshot(db, { height = 0, blockHash = '', operatorKey }) {
  const bytes = Buffer.from(db.serialize())
  const copy = memoryCopy(bytes)
  let d
  try {
    d = describe(copy)
  } finally {
    copy.close()
  }
  const name = `snap-${pad(d.oplog.seq)}-${height}`
  const manifest = signManifest(
    SNAPSHOT_DOMAIN,
    { v: 1, kind: 'xmrpad-snapshot', height, blockHash, takenAt: Date.now(), ...d, file: { name: `${name}.db`, bytes: bytes.length, sha256: sha256hex(bytes) } },
    operatorKey,
  )
  return { manifest, bytes }
}

// ------------------------------------------------------------ the snapshot store

export class Snapshots {
  /**
   * @param db           the live book
   * @param dir          local snapshot directory (log segments go in dir/oplog)
   * @param mirrorDir    off-box directory for sealed copies, or null
   * @param secret       XMRPAD_SNAPSHOT_KEY
   * @param operatorKey  { privateKey, publicKey } from receipts.js
   * @param keep         local snapshots kept (the mirror is never pruned here)
   */
  constructor(db, { dir, mirrorDir = null, secret = null, operatorKey, keep = 24, oplog = null }) {
    this.db = db
    this.dir = dir
    this.segDir = join(dir, 'oplog')
    this.mirrorDir = mirrorDir || null
    this.secret = secret || null
    this.key = operatorKey
    this.keep = keep
    this.oplog = oplog
    this.last = null
    this.lastError = null
    this.mirrorProblem = this.mirrorDir && !this.secret ? 'XMRPAD_SNAPSHOT_MIRROR_DIR is set but XMRPAD_SNAPSHOT_KEY is not: nothing is mirrored off-box' : null
  }

  get operatorPk() {
    return hex(this.key.publicKey)
  }

  /**
   * Take a snapshot now. `height` and `blockHash` say where the chain was;
   * the caller reads them (the book from its daemon, a test from SimWallet).
   */
  async take({ height = 0, blockHash = '' } = {}) {
    mkdirSync(this.dir, { recursive: true })
    const tmp = join(this.dir, `.taking-${crypto.randomBytes(4).toString('hex')}.db`)
    try {
      await backup(this.db, tmp)
      // The copy carries the live file's WAL flag; make it one self-contained
      // file before it is hashed, and read every claim from the copy itself.
      const copy = new DatabaseSync(tmp)
      let d
      try {
        copy.exec('PRAGMA journal_mode = DELETE')
        d = describe(copy)
      } finally {
        copy.close()
      }
      const bytes = readFileSync(tmp)
      const name = `snap-${pad(d.oplog.seq)}-${height}`
      const manifest = signManifest(
        SNAPSHOT_DOMAIN,
        {
          v: 1,
          kind: 'xmrpad-snapshot',
          height,
          blockHash: blockHash ?? '',
          takenAt: Date.now(),
          ...d,
          file: { name: `${name}.db`, bytes: bytes.length, sha256: sha256hex(bytes) },
        },
        this.key,
      )
      renameSync(tmp, join(this.dir, `${name}.db`))
      writeAtomic(join(this.dir, `${name}.json`), JSON.stringify(manifest, null, 2))
      let mirrored = null
      if (this.mirrorDir && this.secret) {
        mkdirSync(this.mirrorDir, { recursive: true })
        mirrored = join(this.mirrorDir, `${name}.xpsnap`)
        writeAtomic(mirrored, seal(SNAP_MAGIC, manifest, bytes, this.secret))
      }
      this.#prune()
      // The log segments up to this snapshot go out with it, so the mirror
      // always holds a snapshot and the log that carries it forward.
      const segment = this.exportLog()
      this.oplog?.event('snapshot.taken', {
        seq: d.oplog.seq,
        hash: d.oplog.hash,
        height,
        blockHash: blockHash ?? '',
        stateDigest: d.stateDigest,
        liabilityRoot: d.liabilityRoot.root,
        sha256: manifest.file.sha256,
        mirrored: Boolean(mirrored),
      })
      this.last = { name, seq: d.oplog.seq, height, blockHash, takenAt: manifest.takenAt, mirrored: Boolean(mirrored), segment }
      this.lastError = null
      return { manifest, path: join(this.dir, `${name}.db`), mirrored, segment }
    } catch (err) {
      rmSync(tmp, { force: true })
      this.lastError = { at: Date.now(), message: String(err.message ?? err) }
      throw err
    }
  }

  #prune() {
    const snaps = this.list()
    for (const s of snaps.slice(0, Math.max(0, snaps.length - this.keep))) {
      rmSync(join(this.dir, `${s.name}.db`), { force: true })
      rmSync(join(this.dir, `${s.name}.json`), { force: true })
    }
  }

  /** Local snapshots, oldest first: { name, seq, height }. */
  list() {
    if (!existsSync(this.dir)) return []
    return readdirSync(this.dir)
      .map((f) => /^(snap-(\d+)-(\d+))\.json$/.exec(f))
      .filter(Boolean)
      .map((m) => ({ name: m[1], seq: Number(m[2]), height: Number(m[3]) }))
      .sort((a, b) => a.seq - b.seq || a.height - b.height)
  }

  /** The newest local snapshot that verifies, as { manifest, bytes }, or null. */
  latest() {
    return latestSnapshot({ dir: this.dir, operatorPk: this.operatorPk })
  }

  // ---------------------------------------------------------- log segments

  /**
   * Write the log entries not yet exported as signed segments: locally as
   * NDJSON (one header line, then one entry per line) and, with a key, sealed
   * into the mirror. These are what restore replays when the live file is
   * gone with the machine.
   */
  exportLog() {
    let last = lastSegmentSeq(this.segDir)
    const written = []
    for (;;) {
      const entries = this.db.prepare('SELECT * FROM oplog WHERE seq > ? ORDER BY seq ASC LIMIT ?').all(last, SEGMENT_MAX)
      if (entries.length === 0) break
      const anchorHash = last === 0 ? GENESIS_HASH : this.db.prepare('SELECT hash FROM oplog WHERE seq = ?').get(last)?.hash
      const chain = verifyChain(entries, { seq: last, hash: anchorHash })
      if (!chain.ok) throw new Error(`log export refused: the chain is broken at seq ${chain.break.seq}: ${chain.break.reason}`)
      const body = Buffer.from(entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
      const from = entries[0].seq
      const to = entries.at(-1).seq
      const header = signManifest(
        SEGMENT_DOMAIN,
        { v: 1, kind: 'xmrpad-oplog-segment', from, to, prevHash: entries[0].prev_hash, headHash: entries.at(-1).hash, count: entries.length, sha256: sha256hex(body), writtenAt: Date.now() },
        this.key,
      )
      mkdirSync(this.segDir, { recursive: true })
      const name = `seg-${pad(from)}-${pad(to)}`
      writeAtomic(join(this.segDir, `${name}.ndjson`), Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), body]))
      if (this.mirrorDir && this.secret) {
        mkdirSync(join(this.mirrorDir, 'oplog'), { recursive: true })
        writeAtomic(join(this.mirrorDir, 'oplog', `${name}.xpseg`), seal(SEG_MAGIC, header, body, this.secret))
      }
      written.push({ from, to })
      last = to
      if (entries.length < SEGMENT_MAX) break
    }
    return written
  }

  status() {
    return {
      dir: this.dir,
      count: this.list().length,
      last: this.last,
      lastError: this.lastError,
      exportedTo: lastSegmentSeq(this.segDir),
      mirror: this.mirrorDir ? { dir: this.mirrorDir, sealed: Boolean(this.secret), problem: this.mirrorProblem } : null,
    }
  }
}

function lastSegmentSeq(segDir) {
  if (!existsSync(segDir)) return 0
  let max = 0
  for (const f of readdirSync(segDir)) {
    const m = /^seg-(\d+)-(\d+)\.(ndjson|xpseg)$/.exec(f)
    if (m) max = Math.max(max, Number(m[2]))
  }
  return max
}

// ------------------------------------------------------------ loading

/** A snapshot from a local `.db` (+ `.json` beside it) or a sealed `.xpsnap`. */
export function loadSnapshot(path, { secret = null } = {}) {
  if (path.endsWith('.xpsnap')) {
    const { header, body } = unseal(SNAP_MAGIC, readFileSync(path), secret)
    return { manifest: header, bytes: body }
  }
  const base = path.replace(/\.(db|json)$/, '')
  return { manifest: JSON.parse(readFileSync(`${base}.json`, 'utf8')), bytes: readFileSync(`${base}.db`) }
}

/**
 * The newest snapshot that verifies, from the local directory and/or the
 * mirror. A snapshot that fails any check is skipped and named in `rejected`.
 */
export function latestSnapshot({ dir = null, mirrorDir = null, secret = null, operatorPk = null, maxSeq = Infinity } = {}) {
  const candidates = []
  if (dir && existsSync(dir)) {
    for (const f of readdirSync(dir)) {
      const m = /^snap-(\d+)-(\d+)\.json$/.exec(f)
      if (m) candidates.push({ seq: Number(m[1]), path: join(dir, f) })
    }
  }
  if (mirrorDir && existsSync(mirrorDir)) {
    for (const f of readdirSync(mirrorDir)) {
      const m = /^snap-(\d+)-(\d+)\.xpsnap$/.exec(f)
      if (m) candidates.push({ seq: Number(m[1]), path: join(mirrorDir, f) })
    }
  }
  candidates.sort((a, b) => b.seq - a.seq)
  const rejected = []
  for (const c of candidates) {
    if (c.seq > maxSeq) continue
    try {
      const snap = loadSnapshot(c.path, { secret })
      const check = checkSnapshot(snap, { operatorPk })
      if (check.ok) return { ...snap, path: c.path, rejected }
      rejected.push({ path: c.path, reason: check.reason })
    } catch (err) {
      rejected.push({ path: c.path, reason: String(err.message ?? err) })
    }
  }
  return rejected.length ? { manifest: null, bytes: null, rejected } : null
}

/**
 * Every exported log entry after `afterSeq`, from local NDJSON segments and/or
 * sealed mirror segments, each segment's signature and hash checked and the
 * whole run checked as one chain. Duplicates (the same segment in both
 * places) are fine; a gap or a fork is an error.
 */
export function readSegments({ dir = null, mirrorDir = null, secret = null, operatorPk = null, afterSeq = 0 } = {}) {
  const segs = []
  const load = (path, isSealed) => {
    let header
    let body
    if (isSealed) ({ header, body } = unseal(SEG_MAGIC, readFileSync(path), secret))
    else {
      const raw = readFileSync(path)
      const nl = raw.indexOf(10)
      header = JSON.parse(raw.subarray(0, nl).toString('utf8'))
      body = raw.subarray(nl + 1)
    }
    const sig = verifyManifest(SEGMENT_DOMAIN, header, operatorPk)
    if (!sig.ok) throw new Error(`log segment ${path}: ${sig.reason}`)
    if (sha256hex(body) !== header.sha256) throw new Error(`log segment ${path}: its entries do not match its signed hash`)
    const entries = body.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    segs.push({ header, entries })
  }
  if (dir && existsSync(dir)) for (const f of readdirSync(dir)) if (/^seg-\d+-\d+\.ndjson$/.test(f)) load(join(dir, f), false)
  if (mirrorDir && existsSync(join(mirrorDir, 'oplog'))) {
    for (const f of readdirSync(join(mirrorDir, 'oplog'))) if (/^seg-\d+-\d+\.xpseg$/.test(f)) load(join(mirrorDir, 'oplog', f), true)
  }
  const bySeq = new Map()
  for (const s of segs) {
    for (const e of s.entries) {
      const have = bySeq.get(e.seq)
      if (have && have.hash !== e.hash) throw new Error(`log segments disagree at seq ${e.seq}: two different histories`)
      bySeq.set(e.seq, e)
    }
  }
  return [...bySeq.values()].filter((e) => e.seq > afterSeq).sort((a, b) => a.seq - b.seq)
}

// ------------------------------------------------------------ restore

/**
 * Rebuild a book file from a snapshot and the log after it.
 *
 *   snapshot   { manifest, bytes } (see latestSnapshot / loadSnapshot)
 *   tail       log entries; those at or before the snapshot head are ignored,
 *              the rest must chain from it with no gap
 *   targetPath where the restored book goes; refuses to overwrite unless told
 *   expect     optional { stateDigest, liabilityRoot, oplogHash } to prove
 *
 * Writes `<target>.restoring` first and renames only when every check passed,
 * so a failed restore leaves nothing a server could open by mistake. The
 * restored log ends with a `restore.performed` entry; the book reads it at
 * startup and keeps new money closed until reconciliation passes.
 */
export function restore({ snapshot, tail = [], targetPath, operatorPk = null, expect = null, overwrite = false }) {
  if (!snapshot?.manifest || !snapshot?.bytes) throw new Error('restore needs a snapshot')
  const check = checkSnapshot(snapshot, { operatorPk })
  if (!check.ok) throw new Error(`restore refused: ${check.reason}`)
  if (existsSync(targetPath) && !overwrite) throw new Error(`restore refused: ${targetPath} exists`)
  const anchor = snapshot.manifest.oplog
  const entries = tail.filter((e) => Number(e.seq) > anchor.seq)
  const work = `${targetPath}.restoring`
  for (const s of ['', '-wal', '-shm']) rmSync(work + s, { force: true })
  writeFileSync(work, snapshot.bytes, { mode: 0o600 })
  const db = new DatabaseSync(work)
  let report
  try {
    registerOplogFunctions(db)
    replay(db, entries) // verifies the tail chains from the snapshot head first
    const oplog = new OpLog(db, { enabled: true })
    oplog.install() // the row triggers replay took off; the registry already matches
    const chain = oplog.verifyAll()
    if (!chain.ok) throw new Error(`restore refused: the restored log is broken at seq ${chain.break.seq}`)
    const state = verifyState(db, { base: snapshot })
    if (!state.ok) throw new Error(`restore refused: ${state.reason}`)
    const d = describe(db)
    if (expect) {
      const bad = []
      if (expect.stateDigest && expect.stateDigest !== d.stateDigest) bad.push('table digests')
      if (expect.liabilityRoot && expect.liabilityRoot !== d.liabilityRoot.root) bad.push('liability root')
      if (expect.oplogHash && expect.oplogHash !== d.oplog.hash) bad.push('log head')
      if (bad.length) throw new Error(`restore refused: the restored book differs from what was expected in ${bad.join(', ')}`)
    }
    report = {
      snapshot: { seq: anchor.seq, height: snapshot.manifest.height, blockHash: snapshot.manifest.blockHash, sha256: snapshot.manifest.file.sha256 },
      replayed: entries.length,
      head: d.oplog,
      stateDigest: d.stateDigest,
      digests: d.digests,
      liabilityRoot: d.liabilityRoot,
    }
    oplog.event('restore.performed', {
      snapshotSeq: anchor.seq,
      snapshotSha256: snapshot.manifest.file.sha256,
      replayedTo: d.oplog.seq,
      stateDigest: d.stateDigest,
      liabilityRoot: d.liabilityRoot.root,
    })
    db.exec('PRAGMA journal_mode = WAL')
  } catch (err) {
    db.close()
    for (const s of ['', '-wal', '-shm']) rmSync(work + s, { force: true })
    throw err
  }
  db.close()
  for (const s of ['-wal', '-shm']) rmSync(targetPath + s, { force: true })
  rmSync(work + '-wal', { force: true })
  rmSync(work + '-shm', { force: true })
  renameSync(work, targetPath)
  return report
}
