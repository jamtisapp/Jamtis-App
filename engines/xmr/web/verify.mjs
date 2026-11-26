#!/usr/bin/env node
// xmrpad verifier: check what a book publishes WITHOUT trusting the book.
//
// STANDALONE COPY. This one file is everything you need: it imports nothing
// but Node's own built-in modules (crypto, fs, http, https, path, url), has no
// dependencies, and carries its own copy of the byte encodings it checks. It
// duplicates the book's verification code on purpose, so you can read all of
// it here and run it on any machine with Node 18 or newer.
//
// Download it from the book you want to check (<site>/verify.mjs), read it,
// then:
//
//   node verify.mjs <site-url>
//       everything below that needs no files: the rules history, the
//       published liability root, and the reserve proof (printed with the
//       exact command to check it in your own Monero wallet)
//
//   node verify.mjs rules <site-url | rules.json url | file> [--key <operator pubkey hex>]
//       the signed rules history: every signature, hash link, version number
//       and notice period. A file may hold the whole /rules.json document, a
//       bare array of versions, or one version (/rules.json?version=N).
//
//   node verify.mjs receipt <receipt.json> [--proof proof.json] [--root <hex>] [--against <site-url>]
//   node verify.mjs receipt <site-url> --owner <pubkey hex> --rho <hex>
//       a receipt (versions 1 to 6): the operator signature, and optionally
//       that the note is inside a published liability root
//
//   node verify.mjs reserves <site-url> [--wallet-rpc <url>] [--key <operator pubkey hex>]
//       the reserve proof. Checking it needs a Monero wallet: pass the URL of
//       a monero-wallet-rpc YOU run (any throwaway wallet, on the same
//       network, started with --disable-rpc-login) and this calls
//       check_reserve_proof for you. Without one it prints how to do it.
//
// Exits 0 when everything checked is valid, 1 when anything is not, 2 when
// the input could not be read.

import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// ---------------------------------------------------------------- encodings

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const RULES_DOMAIN = 'XPAD-RULES-V1'
const RECEIPT_DOMAIN = 'XPAD-RECEIPT-V1'
const LEAF_DOMAIN = 'XPAD-LEAF-V1'
const LEAF_DOMAIN_V2 = 'XPAD-LEAF-V2'
const NODE_DOMAIN = 'XPAD-NODE-V1'
const ROOT_DOMAIN = 'XPAD-LIABILITY-ROOT-V1'
const ROOT_DOMAIN_V2 = 'XPAD-LIABILITY-ROOT-V2'
const RESERVE_MESSAGE_PREFIX = 'XPAD-RESERVE-PROOF-V1'
const MAINNET_MIN_NOTICE_HOURS = 48
const HOUR_MS = 3_600_000

const utf8 = (s) => Buffer.from(String(s ?? ''), 'utf8')
const unhex = (s) => Buffer.from(String(s), 'hex')
const sha256 = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest()

/** A 4-byte big-endian length, then the UTF-8 bytes. */
const lp = (v) => {
  const b = utf8(v)
  const len = Buffer.alloc(4)
  len.writeUInt32BE(b.length)
  return Buffer.concat([len, b])
}

const keyFromHex = (pkHex) =>
  crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, unhex(pkHex)]), format: 'der', type: 'spki' })

const ed25519Valid = (bytes, pkHex, sigHex) => {
  try {
    return crypto.verify(null, bytes, keyFromHex(pkHex), unhex(sigHex))
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- rules

// How each rule changes what users pay or risk. A change classed 'risk' must
// wait out the notice the rules in force promised.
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
  // Backed characters: fee fields as the server classes them.
  'characters.platformBps': 'higher-costs',
  'characters.maxTotalBps': 'higher-costs',
  'characters.maxRoyaltyBps': 'higher-costs',
  'characters.maxCollectorBps': 'higher-costs',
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

export const rulesPayload = (r) =>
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

export function activeAt(records, t) {
  let best = null
  for (const r of records) {
    if (r.effectiveAt > t || superseded(records, r)) continue
    if (!best || r.version > best.version) best = r
  }
  return best
}

/** One version on its own: domain, signer, hash, signature, dates. */
export function checkRulesVersion(r, pk) {
  const problems = []
  const where = `version ${r.version}`
  if (r.domain !== RULES_DOMAIN) problems.push(`${where}: not a rules document`)
  if (pk && r.operatorPk !== pk) problems.push(`${where}: signed by ${r.operatorPk}, not ${pk}`)
  const bytes = rulesPayload(r)
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== r.hash) problems.push(`${where}: hash does not match its contents`)
  if (!ed25519Valid(bytes, r.operatorPk, r.signature)) problems.push(`${where}: signature does not verify`)
  if (r.effectiveAt < r.publishedAt) problems.push(`${where}: effective before it was published`)
  return problems
}

/** The whole history: each version, the chain, and every notice period. */
export function verifyHistory(records, { operatorPk = null } = {}) {
  const problems = []
  const pk = operatorPk ?? records[0]?.operatorPk
  let prevHash = ''
  let prevPublished = -Infinity
  records.forEach((r, i) => {
    const where = `version ${r.version}`
    problems.push(...checkRulesVersion(r, pk))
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

// ---------------------------------------------------------------- receipts

/** The bytes a receipt is signed over, versions 1 to 6. */
export function receiptBytes(r) {
  const fields = [
    RECEIPT_DOMAIN,
    r.assetId,
    r.symbol,
    r.ownerPk,
    r.rho,
    String(r.units),
    String(r.pricePerUnitAtomic),
    String(r.paidAtomic),
    r.paidTxid,
    String(r.height),
    String(r.issuedAt),
    r.venue,
    r.settlementMode,
    r.metadataHash ?? '',
  ]
  // Version 2 also signs the fees the trade paid, part by part.
  if (Number(r.receiptVersion ?? 1) >= 2) {
    const splits = Object.entries(r.splits ?? {})
      .map(([k, v]) => [String(k), String(v)])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join(',')
    // Version 3 drops poolShareAtomic; version 4 adds the referral share.
    const v3 = Number(r.receiptVersion) >= 3
    const v4 = Number(r.receiptVersion) >= 4
    // Version 5 adds the LP cut: the locked LP rate and the amount left in the pool.
    const v5 = Number(r.receiptVersion) >= 5
    // Version 6 adds the terminal fee: where the trade was placed, the rate and amount, the referrer's share of it.
    const v6 = Number(r.receiptVersion) >= 6
    // Version 7 adds the dynamic LP fee's two parts: the base and the variable bps.
    const v7 = Number(r.receiptVersion) >= 7
    const v8 = Number(r.receiptVersion) >= 8
    fields.push(
      v8 ? 'fees-v8' : v7 ? 'fees-v7' : v6 ? 'fees-v6' : v5 ? 'fees-v5' : v4 ? 'fees-v4' : v3 ? 'fees-v3' : 'fees-v2',
      String(r.receiptVersion),
      String(r.platformBps),
      String(r.creatorBps),
      splits,
      String(r.platformFeeAtomic),
      String(r.creatorFeeAtomic),
      String(r.creatorShareAtomic),
      String(r.holderRewardsAtomic),
      ...(v3 ? [] : [String(r.poolShareAtomic)]),
      ...(v4 ? [String(r.referralBps), String(r.referrerPk ?? ''), String(r.referrerAtomic)] : []),
      ...(v5 ? [String(r.lpBps), String(r.lpFeeAtomic)] : []),
      ...(v6 ? [String(r.orderVenue), String(r.terminalBps), String(r.terminalFeeAtomic), String(r.terminalReferrerAtomic)] : []),
      ...(v7 ? [String(r.baseFeeBps), String(r.variableFeeBps)] : []),
      ...(v8 ? [String(r.referralVersion), ...[1,2,3].flatMap(i => [String(r[`referralTier${i}Atomic`]), String(r[`terminalReferralTier${i}Atomic`])])] : []),
    )
  }
  // The rules version the trade executed under, when the receipt names one.
  if (r.rulesVersion !== undefined && r.rulesVersion !== null) fields.push('rules-v1', String(r.rulesVersion))
  return Buffer.concat(fields.map((f) => lp(f)))
}

/** { valid, error }: error is set when the signature could not be checked at all. */
export function checkReceiptSignature(receipt) {
  try {
    return { valid: crypto.verify(null, receiptBytes(receipt), keyFromHex(receipt.operatorPk), unhex(receipt.signature)), error: null }
  } catch (err) {
    return { valid: false, error: err.message }
  }
}

/**
 * Backed-character receipts (kind "character-..."): every field except
 * signature and operatorPk, sorted by name, each name and value
 * length-prefixed, under their own domain.
 */
const CHAR_RECEIPT_DOMAIN = 'XPAD-CHAR-RECEIPT-V1'
export function characterReceiptBytes(r) {
  const parts = [lp(CHAR_RECEIPT_DOMAIN)]
  for (const k of Object.keys(r).filter((k) => k !== 'signature' && k !== 'operatorPk').sort()) {
    parts.push(lp(k), lp(r[k] === undefined || r[k] === null ? '' : String(r[k])))
  }
  return Buffer.concat(parts)
}

export function checkCharacterReceiptSignature(receipt) {
  try {
    return { valid: crypto.verify(null, characterReceiptBytes(receipt), keyFromHex(receipt.operatorPk), unhex(receipt.signature)), error: null }
  } catch (err) {
    return { valid: false, error: err.message }
  }
}

/** Walk a Merkle path and check the leaf is this receipt's note. */
export function checkInclusion(receipt, proof, rootHex = null) {
  let current = unhex(proof.leaf)
  for (const step of proof.path) {
    const sibling = unhex(step.hash)
    current = step.side === 'right' ? sha256(utf8(NODE_DOMAIN), current, sibling) : sha256(utf8(NODE_DOMAIN), sibling, current)
  }
  const recomputed = current.toString('hex')
  const target = rootHex ?? proof.root
  // V2 leaves length-prefix every field; a proof with no version is V1.
  const leafVersion = Number(proof.leafVersion ?? 1)
  const fields = [receipt.assetId, receipt.ownerPk, receipt.rho, String(receipt.units)]
  const expectedLeaf = (
    leafVersion >= 2 ? sha256(lp(LEAF_DOMAIN_V2), ...fields.map(lp)) : sha256(utf8(LEAF_DOMAIN), ...fields.map(utf8))
  ).toString('hex')
  const leafMatches = expectedLeaf === proof.leaf
  return { leafVersion, leafMatches, recomputed, target, proven: recomputed === target && leafMatches }
}

// ---------------------------------------------------------------- liability root and reserves

/** The bytes a liability root is signed over: V1 plain, V2 length-prefixed with prevRoot. */
export function rootPayload(record) {
  if (Number(record.version ?? 1) >= 2) {
    return Buffer.concat(
      [ROOT_DOMAIN_V2, '2', record.root, String(record.leafCount), String(record.totalUnits), String(record.height), record.prevRoot ?? ''].map(lp),
    )
  }
  return Buffer.concat([utf8(ROOT_DOMAIN), utf8(record.root), utf8(String(record.leafCount)), utf8(String(record.totalUnits)), utf8(String(record.height))])
}

export const rootSignatureValid = (record) => ed25519Valid(rootPayload(record), record.operatorPk, record.signature)

/** The reserve message's fields, as a map. */
export function parseReserveMessage(message) {
  const parts = String(message ?? '').split(';')
  if (parts[0] !== RESERVE_MESSAGE_PREFIX) return null
  const out = {}
  for (const p of parts.slice(1)) {
    const i = p.indexOf('=')
    if (i > 0) out[p.slice(0, i)] = p.slice(i + 1)
  }
  return out
}

// ---------------------------------------------------------------- network

/** GET or POST over node:http(s). Resolves { status, text }. */
export function request(url, { method = 'GET', body = null, timeoutMs = 30_000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const u = new URL(url)
    const lib = u.protocol === 'https:' ? https : u.protocol === 'http:' ? http : null
    if (!lib) return reject(new Error(`only http and https URLs are supported, not ${u.protocol}`))
    const data = body === null ? null : Buffer.from(JSON.stringify(body))
    const req = lib.request(
      u,
      {
        method,
        headers: { accept: 'application/json', ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolvePromise({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`${url} did not answer in ${timeoutMs / 1000}s`)))
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

async function getJson(url) {
  const res = await request(url)
  if (res.status < 200 || res.status >= 300) {
    let reason = ''
    try {
      reason = JSON.parse(res.text)?.error ?? ''
    } catch {
      /* not JSON */
    }
    throw new Error(`${url} answered ${res.status}${reason ? `: ${reason}` : ''}`)
  }
  return JSON.parse(res.text)
}

/** The data of a { success, data } API answer. */
const apiData = (body) => (body && body.success === true && 'data' in body ? body.data : body)

const isUrl = (s) => /^https?:\/\//.test(String(s ?? ''))
const siteOf = (s) => String(s).replace(/\/+$/, '')

// ---------------------------------------------------------------- commands

async function loadRules(source) {
  if (isUrl(source)) {
    const url = /\.json(\?|$)/.test(source) ? source : `${siteOf(source)}/rules.json`
    return getJson(url)
  }
  return JSON.parse(readFileSync(source, 'utf8'))
}

/** Prints the rules verdict. Returns the exit code and the operator key it checked against. */
async function runRules(source, pinned) {
  let doc
  try {
    doc = await loadRules(source)
  } catch (err) {
    console.error(`could not read ${source}: ${err.message}`)
    return { code: 2, operator: null }
  }
  if (doc && doc.success === true && doc.data) doc = doc.data // /api/rules
  const history = Array.isArray(doc) ? doc : Array.isArray(doc?.history) ? doc.history : null

  if (!history) {
    // One version alone: its own signature and hash, nothing about the chain.
    const problems = doc?.domain === RULES_DOMAIN ? checkRulesVersion(doc, pinned) : ['this is not a rules document']
    console.log(`rules version ${doc?.version}: ${problems.length ? 'INVALID' : 'signature and hash VALID'}`)
    for (const p of problems) console.log('  -', p)
    console.log('  (a single version cannot show where it sits in the history; verify the full /rules.json for that)')
    return { code: problems.length ? 1 : 0, operator: pinned ?? doc?.operatorPk ?? null }
  }

  const result = verifyHistory(history, { operatorPk: pinned })
  const operator = pinned ?? history[0]?.operatorPk ?? '(none)'
  console.log(`rules history: ${history.length} version(s), operator key ${operator}`)
  for (const r of history) {
    const when = new Date(r.effectiveAt).toISOString()
    console.log(`  v${r.version} ${String(r.kind).padEnd(14)} effective ${when}  ${String(r.hash).slice(0, 16)}`)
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
    return { code: 1, operator }
  }
  console.log('\nVALID: every signature, hash link, version number and notice period checks out.')
  return { code: 0, operator }
}

async function runReceipt(source, flag) {
  let receipt
  let against = flag('--against')
  try {
    if (isUrl(source)) {
      const owner = flag('--owner')
      const rho = flag('--rho')
      if (!owner || !rho) throw new Error('to fetch a receipt from a site, give --owner <pubkey hex> and --rho <hex>')
      receipt = apiData(await getJson(`${siteOf(source)}/api/receipt?owner=${encodeURIComponent(owner)}&rho=${encodeURIComponent(rho)}`))
      against ??= siteOf(source)
    } else {
      receipt = JSON.parse(readFileSync(source, 'utf8'))
    }
  } catch (err) {
    console.error(`could not read the receipt: ${err.message}`)
    return 2
  }

  if (String(receipt?.kind ?? '').startsWith('character-')) {
    console.log(`character receipt: ${receipt.kind}`)
    for (const k of ['collectionId', 'characterId', 'ownerPk', 'role', 'priceAtomic', 'platformAtomic', 'backingAtomic', 'creatorAtomic', 'royaltyAtomic', 'collectorAtomic', 'sellerAtomic', 'amountAtomic', 'paidTxid', 'height', 'termsHash']) {
      if (receipt[k] !== undefined) console.log(`  ${k.padEnd(16)}:`, receipt[k])
    }
    const sig = checkCharacterReceiptSignature(receipt)
    console.log('\nSIGNATURE  :', sig.error ? `could not be checked: ${sig.error}` : sig.valid ? 'VALID' : 'INVALID')
    return sig.valid ? 0 : 1
  }

  console.log('receipt')
  console.log('  asset      :', receipt.assetId, `(${receipt.symbol})`)
  console.log('  owner key  :', receipt.ownerPk)
  console.log('  units      :', receipt.units)
  console.log('  paid       :', receipt.paidAtomic, 'atomic')
  console.log('  monero tx  :', receipt.paidTxid || '(none recorded)')
  console.log('  height     :', receipt.height)
  console.log('  operator   :', receipt.operatorPk)
  if (Number(receipt.receiptVersion ?? 1) >= 2) {
    const pct = (bps) => `${Number(bps) / 100}%`
    console.log('  fees       :', `platform ${pct(receipt.platformBps)}, creator ${pct(receipt.creatorBps)} (split fixed at launch)`)
    console.log('  split      :', Object.entries(receipt.splits ?? {}).map(([k, v]) => `${k === 'rewards' ? 'holder rewards' : k} ${pct(v)} of the creator part`).join(', ') || 'none')
    console.log('  fee parts  :', `platform ${receipt.platformFeeAtomic}, creator ${receipt.creatorShareAtomic}, holder rewards ${receipt.holderRewardsAtomic}${receipt.poolShareAtomic !== undefined ? `, pool ${receipt.poolShareAtomic}` : ''} atomic`)
  }
  if (Number(receipt.receiptVersion ?? 1) >= 4) {
    console.log(
      '  referral   :',
      receipt.referrerPk
        ? `${receipt.referrerAtomic} atomic of the platform part to referrer ${receipt.referrerPk} (${Number(receipt.referralBps) / 100}% of the platform fee, from the platform's cut; the buyer paid the same)`
        : `none (this market's referral share: ${Number(receipt.referralBps) / 100}% of the platform fee)`,
    )
  }
  if (Number(receipt.receiptVersion ?? 1) >= 5) {
    console.log(
      '  LP cut     :',
      `${receipt.lpFeeAtomic} atomic left in the pool (${Number(receipt.lpBps) / 100}% of a pool trade, locked at creation; 0 on the curve and on every market created since the LP cut was removed)`,
    )
  }
  if (Number(receipt.receiptVersion ?? 1) >= 6) {
    console.log(
      '  placed on  :',
      receipt.orderVenue === 'terminal'
        ? `the terminal: terminal fee ${receipt.terminalFeeAtomic} atomic (${Number(receipt.terminalBps) / 100}%, on top of the pad fee; ${receipt.terminalReferrerAtomic} of it to the referrer)`
        : 'the pad (no terminal fee)',
    )
  }
  if (receipt.rulesVersion !== undefined) {
    console.log('  rules      :', `version ${receipt.rulesVersion} (check it with: node verify.mjs rules <site>/rules.json?version=${receipt.rulesVersion})`)
  }

  const sig = checkReceiptSignature(receipt)
  if (sig.error) {
    console.log('\nSIGNATURE  : could not be checked:', sig.error)
    return 1
  }
  console.log('\nSIGNATURE  :', sig.valid ? 'VALID' : 'INVALID')
  if (!sig.valid) {
    console.log('This receipt was not signed by the key it names. Do not rely on it.')
    return 1
  }

  // Optional: the note is inside a published liability root.
  const proofFile = flag('--proof')
  let rootHex = flag('--root')
  let proof = null
  try {
    proof = proofFile ? JSON.parse(readFileSync(proofFile, 'utf8')) : null
  } catch (err) {
    console.error(`could not read the proof: ${err.message}`)
    return 2
  }
  if (against && !proof) {
    const site = siteOf(against)
    try {
      const body = JSON.parse((await request(`${site}/api/liability-proof?owner=${receipt.ownerPk}&rho=${receipt.rho}`)).text)
      if (body?.success !== false) proof = body.data
    } catch (err) {
      console.log('\nliability proof could not be fetched:', err.message)
    }
    if (!rootHex) {
      try {
        rootHex = JSON.parse((await request(`${site}/api/liability-root`)).text)?.data?.root
      } catch {
        /* the signature check above already stands on its own */
      }
    }
  }

  if (proof) {
    const inc = checkInclusion(receipt, proof, rootHex)
    console.log('\nliability proof')
    console.log('  leaf version              :', inc.leafVersion)
    console.log('  leaf matches this receipt :', inc.leafMatches ? 'YES' : 'NO')
    console.log('  recomputed root           :', inc.recomputed)
    console.log('  published root            :', inc.target)
    console.log('  INCLUSION                 :', inc.proven ? 'PROVEN' : 'FAILED')
    return inc.proven ? 0 : 1
  }
  console.log('\nNo liability proof supplied, so only the signature was checked.')
  console.log('Pass --proof or --against to also prove the note is in the published set.')
  return 0
}

async function runReserves(siteArg, { walletRpc = null, operatorPk = null } = {}) {
  const site = siteOf(siteArg)
  const problems = []
  console.log('liability root')
  let root = null
  try {
    root = apiData(await getJson(`${site}/api/liability-root`))
  } catch (err) {
    console.log(`  none available (${err.message})`)
  }
  if (root) {
    const sigOk = rootSignatureValid(root)
    console.log('  root       :', root.root)
    console.log('  notes      :', root.leafCount, `at height ${root.height}, version ${root.version ?? 1}`)
    console.log('  SIGNATURE  :', sigOk ? 'VALID' : 'INVALID')
    if (!sigOk) problems.push('the liability root signature does not verify')
    if (operatorPk && root.operatorPk !== operatorPk) problems.push(`the liability root is signed by ${root.operatorPk}, not the rules key ${operatorPk}`)
  }

  console.log('\nreserve proof')
  let r
  try {
    r = apiData(await getJson(`${site}/api/reserves`))
  } catch (err) {
    console.log(`  NOT AVAILABLE: ${err.message}`)
    problems.push('the book published no reserve proof')
    return finish(problems)
  }
  const fields = parseReserveMessage(r.message)
  console.log('  network    :', r.network)
  console.log('  address    :', r.address)
  console.log('  message    :', r.message)
  console.log('  owes       :', String(r.liabilitiesAtomic), 'atomic (the book\'s own sum)')
  if (!fields) problems.push(`the reserve message does not start with ${RESERVE_MESSAGE_PREFIX}`)
  else {
    if (String(fields.liabilities_atomic) !== String(r.liabilitiesAtomic)) problems.push('the signed message names different liabilities than the page shows')
    if (root && fields.liability_root !== root.root) {
      console.log(`  note: the proof names root ${fields.liability_root}; the newest published root is ${root.root} (a fresh proof follows within minutes)`)
    }
  }
  if (r.simulated) {
    console.log('  SIMULATED  : this book runs a simulated wallet. There is no real reserve proof to check.')
    return finish(problems)
  }

  const flag = r.network === 'mainnet' ? '' : ` --${r.network}`
  if (!walletRpc) {
    console.log('\nThis script cannot check a Monero reserve proof by itself: that needs a Monero wallet.')
    console.log('Either run it again with --wallet-rpc http://127.0.0.1:<port> (a monero-wallet-rpc you run, any')
    console.log(`throwaway wallet, ${r.network}, --disable-rpc-login), or, in monero-wallet-cli${flag}:`)
    console.log('  1. save the signature below into a file, for example reserve.sig')
    console.log(`  2. check_reserve_proof ${r.address} reserve.sig ${r.message}`)
    console.log('\n  signature  :', r.signature)
    console.log('\ngood=true means the signature is valid. What is still held is total minus spent; compare it with what is owed.')
    console.log('RESERVE PROOF: NOT CHECKED (no wallet given)')
    return finish(problems)
  }

  let answer
  try {
    const res = await request(`${siteOf(walletRpc)}/json_rpc`, {
      method: 'POST',
      body: { jsonrpc: '2.0', id: '0', method: 'check_reserve_proof', params: { address: r.address, message: r.message, signature: r.signature } },
    })
    answer = JSON.parse(res.text)
  } catch (err) {
    console.log(`  your wallet-rpc could not be asked: ${err.message}`)
    problems.push('the reserve proof could not be checked')
    return finish(problems)
  }
  if (answer?.error || !answer?.result) {
    console.log(`  your wallet-rpc refused it: ${answer?.error?.message ?? 'no result'}`)
    problems.push('the reserve proof did not check out')
    return finish(problems)
  }
  const { good, total, spent } = answer.result
  const held = BigInt(total ?? 0) - BigInt(spent ?? 0)
  console.log('  good       :', good)
  console.log('  total      :', String(total), 'atomic')
  console.log('  spent      :', String(spent), 'atomic')
  console.log('  still held :', String(held), 'atomic')
  if (!good) problems.push('check_reserve_proof says the proof is not good')
  else if (held < BigInt(r.liabilitiesAtomic ?? 0)) problems.push(`the proof shows ${held} still held, less than the ${r.liabilitiesAtomic} owed`)
  console.log(`RESERVE PROOF: ${good && held >= BigInt(r.liabilitiesAtomic ?? 0) ? 'VALID, covers what is owed' : 'FAILED'}`)
  return finish(problems)
}

function finish(problems) {
  if (problems.length) {
    console.log('\nFAILED')
    for (const p of problems) console.log('  -', p)
    return 1
  }
  return 0
}

const USAGE = `usage:
  node verify.mjs <site-url> [--wallet-rpc <url>]
  node verify.mjs rules <site-url | rules.json url | file> [--key <operator pubkey hex>]
  node verify.mjs receipt <receipt.json> [--proof proof.json] [--root <hex>] [--against <site-url>]
  node verify.mjs receipt <site-url> --owner <pubkey hex> --rho <hex>
  node verify.mjs reserves <site-url> [--wallet-rpc <url>] [--key <operator pubkey hex>]`

export async function main(argv) {
  const VALUED = new Set(['--key', '--proof', '--root', '--against', '--owner', '--rho', '--wallet-rpc'])
  const positional = argv.filter((a, i) => !a.startsWith('--') && !VALUED.has(argv[i - 1]))
  const flag = (name) => {
    const i = argv.indexOf(name)
    return i === -1 ? null : (argv[i + 1] ?? null)
  }
  const pinned = flag('--key') ? String(flag('--key')).toLowerCase() : null
  const [first, second] = positional
  if (first === 'rules' && second) return (await runRules(second, pinned)).code
  if (first === 'receipt' && second) return runReceipt(second, flag)
  if (first === 'reserves' && second) return runReserves(second, { walletRpc: flag('--wallet-rpc'), operatorPk: pinned })
  if (first && isUrl(first) && !second) {
    const rules = await runRules(first, pinned)
    console.log('\n----------------------------------------------------------------\n')
    const reserves = await runReserves(first, { walletRpc: flag('--wallet-rpc'), operatorPk: rules.operator && rules.operator !== '(none)' ? rules.operator : null })
    const code = Math.max(rules.code, reserves)
    console.log(`\n${code === 0 ? 'ALL CHECKS PASSED' : 'SOMETHING DID NOT CHECK OUT (see above)'}`)
    return code
  }
  console.error(USAGE)
  return 2
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) process.exitCode = await main(process.argv.slice(2))
