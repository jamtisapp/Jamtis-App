// Checks the published rules history WITHOUT trusting the server that
// published it.
//
// Imports nothing from the book: copy this file anywhere with Node 22+ and it
// still works. It checks, for every version:
//   - the operator signature over the canonical length-prefixed bytes
//   - the hash, and that prevHash names the version before it
//   - versions run 1, 2, 3 with no gap, and publication times never go back
//   - every change that raised what users pay or risk was published with at
//     least the notice the rules in force promised (and 48h on mainnet)
// and exits non-zero on any failure.
//
//   node tools/verify-rules.mjs http://127.0.0.1:5190            (fetches /rules.json)
//   node tools/verify-rules.mjs https://example/rules.json
//   node tools/verify-rules.mjs saved-rules.json [--key <operator pubkey hex>]
//
// A file may hold the whole /rules.json document, a bare array of versions, or
// one version (from /rules.json?version=N), which can only be checked alone.

import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const RULES_DOMAIN = 'XPAD-RULES-V1'
const MAINNET_MIN_NOTICE_HOURS = 48
const HOUR_MS = 3_600_000
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

const RULE_CLASSES = {
  network: 'any',
  'fees.platformBps': 'higher-costs',
  'fees.maxTotalBps': 'higher-costs',
  'fees.creatorMaxBps': 'higher-costs',
  'fees.defaultCreatorBps': 'higher-costs',
  'fees.createFeeAtomic': 'higher-costs',
  'fees.createFeeWaivers': 'any',
  'fees.referralPlatformShareBps': 'any',
  'fees.referralCreateShareBps': 'any',
  'fees.poolLpBps': 'higher-costs',
  'fees.poolCreatorMaxBps': 'higher-costs',
  'fees.terminalBps': 'higher-costs',
  'graduation.reserveAtomic': 'any',
  'exitFee.method': 'any',
  'exitFee.fallbackAtomic': 'higher-costs',
  'exitFee.floorAtomic': 'higher-costs',
  'exitFee.ceilingAtomic': 'higher-costs',
  'exitFee.marginBps': 'higher-costs',
  'exitFee.payoutTxBytes': 'higher-costs',
  'confirmations.fill': 'lower-risks',
  'confirmations.sell': 'lower-risks',
  'caps.maxOrderAtomic': 'cap',
  'caps.maxMarketLiabilitiesAtomic': 'cap',
  'caps.maxBookLiabilitiesAtomic': 'cap',
  'allowlist.mode': 'on-protects',
  'trading.priceLimitRequired': 'on-protects',
  'notice.hours': 'lower-risks',
  // custody.* and anything unknown: every change raises risk
}

const flatten = (rules, prefix = '') => {
  const out = []
  for (const [k, v] of Object.entries(rules ?? {})) {
    const path = prefix ? `${prefix}.${k}` : k
    if (Array.isArray(v)) out.push([path, v.map(String).join(',')])
    else if (v && typeof v === 'object') out.push(...flatten(v, path))
    else out.push([path, String(v)])
  }
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
}

const lp = (v) => {
  const b = Buffer.from(String(v ?? ''), 'utf8')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(b.length)
  return Buffer.concat([len, b])
}

const payload = (r) =>
  Buffer.concat(
    [
      RULES_DOMAIN,
      `schema=${r.schema}`,
      `network=${r.network}`,
      `version=${r.version}`,
      `kind=${r.kind}`,
      `publishedAt=${r.publishedAt}`,
      `effectiveAt=${r.effectiveAt}`,
      `prevHash=${r.prevHash ?? ''}`,
      `supersedes=${r.supersedes ?? 0}`,
      ...flatten(r.rules).map(([k, v]) => `rule:${k}=${v}`),
    ].map(lp),
  )

const cmp = (a, b) => {
  const x = Number(a)
  const y = Number(b)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  try {
    const bx = BigInt(a)
    const by = BigInt(b)
    return bx < by ? -1 : bx > by ? 1 : 0
  } catch {
    return x < y ? -1 : x > y ? 1 : 0
  }
}

function classify(path, from, to) {
  if (from === to) return null
  if (from === undefined || to === undefined) return 'risk'
  const c = cmp(to, from)
  switch (RULE_CLASSES[path] ?? 'any') {
    case 'higher-costs':
      return c === null || c > 0 ? 'risk' : 'protect'
    case 'lower-risks':
      return c === null || c < 0 ? 'risk' : 'protect'
    case 'cap':
      if (to === '0') return 'risk'
      if (from === '0') return 'protect'
      return c === null || c > 0 ? 'risk' : 'protect'
    case 'on-protects':
      return to === 'on' ? 'protect' : 'risk'
    default:
      return 'risk'
  }
}

function diff(a, b) {
  const x = new Map(flatten(a))
  const y = new Map(flatten(b))
  return [...new Set([...x.keys(), ...y.keys()])]
    .sort()
    .map((field) => ({ field, from: x.get(field), to: y.get(field), cls: classify(field, x.get(field), y.get(field)) }))
    .filter((c) => c.cls)
}

const superseded = (records, r) => records.some((o) => o.version > r.version && o.publishedAt < r.effectiveAt)
function activeAt(records, t) {
  let best = null
  for (const r of records) {
    if (r.effectiveAt > t || superseded(records, r)) continue
    if (!best || r.version > best.version) best = r
  }
  return best
}

const keyFromRaw = (hex) =>
  crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(hex, 'hex')]), format: 'der', type: 'spki' })

function checkOne(r, pk) {
  const problems = []
  const where = `version ${r.version}`
  if (r.domain !== RULES_DOMAIN) problems.push(`${where}: not a rules document`)
  if (pk && r.operatorPk !== pk) problems.push(`${where}: signed by ${r.operatorPk}, not ${pk}`)
  const bytes = payload(r)
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== r.hash) problems.push(`${where}: hash does not match its contents`)
  let ok = false
  try {
    ok = crypto.verify(null, bytes, keyFromRaw(r.operatorPk), Buffer.from(r.signature, 'hex'))
  } catch {
    ok = false
  }
  if (!ok) problems.push(`${where}: signature does not verify`)
  if (r.effectiveAt < r.publishedAt) problems.push(`${where}: effective before it was published`)
  return problems
}

export function verifyHistory(records, { operatorPk = null } = {}) {
  const problems = []
  const pk = operatorPk ?? records[0]?.operatorPk
  let prevHash = ''
  let prevPublished = -Infinity
  records.forEach((r, i) => {
    const where = `version ${r.version}`
    problems.push(...checkOne(r, pk))
    if (r.version !== i + 1) problems.push(`${where}: expected version ${i + 1}; versions must run 1, 2, 3 without gaps`)
    if ((r.prevHash ?? '') !== prevHash) problems.push(`${where}: prevHash does not name the version before it`)
    if (r.publishedAt < prevPublished) problems.push(`${where}: published before the version ahead of it`)
    if (i > 0) {
      const base = activeAt(records.slice(0, i), r.publishedAt)
      const risky = base ? diff(base.rules, r.rules).filter((c) => c.cls === 'risk') : []
      // Team-only (allowlist on) or a declared public test phase: changes need no notice.
      if (risky.length && base.rules?.allowlist?.mode !== 'on' && base.rules?.phase?.mode !== 'test') {
        const promised = Number(base.rules?.notice?.hours ?? 0)
        const floor = r.network === 'mainnet' ? Math.max(promised, MAINNET_MIN_NOTICE_HOURS) : promised
        if (r.effectiveAt - r.publishedAt < floor * HOUR_MS) {
          problems.push(`${where}: raises cost or risk (${risky.map((c) => c.field).join(', ')}) with less than ${floor}h notice`)
        }
      }
    }
    prevHash = r.hash
    prevPublished = r.publishedAt
  })
  return { ok: problems.length === 0, problems }
}

async function load(source) {
  if (/^https?:\/\//.test(source)) {
    const url = /\.json(\?|$)/.test(source) ? source : `${source.replace(/\/+$/, '')}/rules.json`
    const res = await fetch(url)
    if (!res.ok) throw new Error(`${url} answered ${res.status}`)
    return res.json()
  }
  return JSON.parse(readFileSync(source, 'utf8'))
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const args = process.argv.slice(2)
  const source = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--key')
  const ki = args.indexOf('--key')
  const pinned = ki === -1 ? null : String(args[ki + 1] ?? '').toLowerCase()
  if (!source) {
    console.error('usage: node tools/verify-rules.mjs <book url | rules.json url | file> [--key <operator pubkey hex>]')
    process.exit(2)
  }
  let doc
  try {
    doc = await load(source)
  } catch (err) {
    console.error(`could not read ${source}: ${err.message}`)
    process.exit(2)
  }
  if (doc && doc.success === true && doc.data) doc = doc.data // /api/rules
  const history = Array.isArray(doc) ? doc : Array.isArray(doc?.history) ? doc.history : null

  if (!history) {
    // One version alone: its own signature and hash, nothing about the chain.
    const problems = doc?.domain === RULES_DOMAIN ? checkOne(doc, pinned) : ['this is not a rules document']
    console.log(`rules version ${doc?.version}: ${problems.length ? 'INVALID' : 'signature and hash VALID'}`)
    for (const p of problems) console.log('  -', p)
    console.log('  (a single version cannot show where it sits in the history; verify the full /rules.json for that)')
    process.exit(problems.length ? 1 : 0)
  }

  const result = verifyHistory(history, { operatorPk: pinned })
  const operator = pinned ?? history[0]?.operatorPk ?? '(none)'
  console.log(`rules history: ${history.length} version(s), operator key ${operator}`)
  for (const r of history) {
    const when = new Date(r.effectiveAt).toISOString()
    console.log(`  v${r.version} ${r.kind.padEnd(14)} effective ${when}  ${r.hash.slice(0, 16)}`)
  }
  if (doc?.operatorPk && doc.operatorPk !== operator) result.problems.push(`the document names operator ${doc.operatorPk}, the history is signed by ${operator}`)
  const now = Date.now()
  const active = activeAt(history, now)
  if (doc?.active && active && doc.active.hash !== active.hash) {
    // Clock skew near an effectiveAt can cause this; it is reported, not fatal.
    console.log(`  note: the document says v${doc.active.version} is active; by this machine's clock it is v${active.version}`)
  }
  if (active) console.log(`active now: v${active.version}`)
  const pending = history.filter((r) => r.effectiveAt > now && !superseded(history, r)).at(-1)
  if (pending) console.log(`PENDING: v${pending.version} takes effect ${new Date(pending.effectiveAt).toISOString()}`)
  if (result.problems.length) {
    console.log('\nFAILED')
    for (const p of result.problems) console.log('  -', p)
    process.exit(1)
  }
  console.log('\nVALID: every signature, hash link, version number and notice period checks out.')
}
