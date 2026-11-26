// Checks a receipt WITHOUT trusting the server that issued it.
//
// This file imports nothing from the book. It reads a receipt JSON file, and
// optionally a liability proof, and verifies both using Node's own crypto. Copy
// it somewhere else and it still works; that is the point. A receipt you can
// only verify by asking the operator is not a receipt.
//
//   node tools/verify-receipt.mjs receipt.json
//   node tools/verify-receipt.mjs receipt.json --proof proof.json --root <hex>
//   node tools/verify-receipt.mjs receipt.json --against http://127.0.0.1:5190

import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const file = args[0]
const flag = (name) => {
  const i = args.indexOf(name)
  return i === -1 ? null : args[i + 1]
}

if (!file) {
  console.error('usage: node tools/verify-receipt.mjs <receipt.json> [--proof proof.json] [--root <hex>] [--against <book url>]')
  process.exit(2)
}

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const RECEIPT_DOMAIN = 'XPAD-RECEIPT-V1'
const LEAF_DOMAIN = 'XPAD-LEAF-V1'
const LEAF_DOMAIN_V2 = 'XPAD-LEAF-V2'
const NODE_DOMAIN = 'XPAD-NODE-V1'

const unhex = (s) => Buffer.from(String(s), 'hex')
const sha256 = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts)).digest()
const utf8 = (s) => Buffer.from(String(s), 'utf8')

const keyFromRaw = (raw) =>
  crypto.createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  })

function receiptBytes(r) {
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
  // Version 2 receipts also sign the fees the trade paid, part by part.
  if (Number(r.receiptVersion ?? 1) >= 2) {
    const splits = Object.entries(r.splits ?? {})
      .map(([k, v]) => [String(k), String(v)])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join(',')
    // Version 3 drops poolShareAtomic: there is no pool split any more.
    const v3 = Number(r.receiptVersion) >= 3
    // Version 4 adds the referral share: bps, referrer key, amount.
    const v4 = Number(r.receiptVersion) >= 4
    // Version 5 adds the LP cut: the market's locked LP rate and the amount
    // this trade left in the pool.
    const v5 = Number(r.receiptVersion) >= 5
    // Version 6 adds the terminal fee: where the trade was placed ('pad' or
    // 'terminal'), the terminal rate and amount, and the referrer's share of it.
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
  // The signed rules version the trade executed under, when the receipt has
  // one. Receipts from before carry none and verify exactly as they did.
  if (r.rulesVersion !== undefined && r.rulesVersion !== null) fields.push('rules-v1', String(r.rulesVersion))
  const parts = []
  for (const f of fields) {
    const b = utf8(f)
    const len = Buffer.alloc(4)
    len.writeUInt32BE(b.length)
    parts.push(len, b)
  }
  return Buffer.concat(parts)
}

// Backed-character receipts (mint, list, delist, sale, claims): every field
// but signature and operatorPk, sorted by name, each name and value
// length-prefixed, under their own domain (server/receipts.js).
const CHAR_RECEIPT_DOMAIN = 'XPAD-CHAR-RECEIPT-V1'
function characterReceiptBytes(r) {
  const lp = (s) => {
    const b = utf8(s)
    const len = Buffer.alloc(4)
    len.writeUInt32BE(b.length)
    return Buffer.concat([len, b])
  }
  const parts = [lp(CHAR_RECEIPT_DOMAIN)]
  for (const k of Object.keys(r).filter((k) => k !== 'signature' && k !== 'operatorPk').sort()) {
    parts.push(lp(k), lp(r[k] === undefined || r[k] === null ? '' : String(r[k])))
  }
  return Buffer.concat(parts)
}

const receipt = JSON.parse(readFileSync(file, 'utf8'))

if (String(receipt.kind ?? '').startsWith('character-')) {
  console.log('character receipt:', receipt.kind)
  for (const k of ['collectionId', 'characterId', 'ownerPk', 'role', 'priceAtomic', 'platformAtomic', 'backingAtomic', 'creatorAtomic', 'royaltyAtomic', 'collectorAtomic', 'sellerAtomic', 'amountAtomic', 'paidTxid', 'height', 'termsHash']) {
    if (receipt[k] !== undefined) console.log(`  ${k.padEnd(16)}:`, receipt[k])
  }
  let ok = false
  try {
    ok = crypto.verify(null, characterReceiptBytes(receipt), keyFromRaw(unhex(receipt.operatorPk)), unhex(receipt.signature))
  } catch (err) {
    console.log('\nSIGNATURE  : could not be checked:', err.message)
    process.exit(1)
  }
  console.log('\nSIGNATURE  :', ok ? 'VALID' : 'INVALID')
  if (!ok) process.exit(1)
  // A character the receipt names is a leaf `char:<characterId>` owed to its
  // CURRENT holder with its backing as the amount; check that with the book's
  // /api/character/<id>/proof (it moves to a new holder on every sale).
  const against = flag('--against')
  if (against && receipt.characterId) {
    const body = await (await fetch(`${against}/api/character/${receipt.characterId}/proof`)).json().catch(() => null)
    const proof = body?.data
    if (proof) {
      let current = unhex(proof.leaf)
      for (const step of proof.path) {
        const sibling = unhex(step.hash)
        current = step.side === 'right' ? sha256(utf8(NODE_DOMAIN), current, sibling) : sha256(utf8(NODE_DOMAIN), sibling, current)
      }
      const lp = (s) => {
        const b = utf8(s)
        const len = Buffer.alloc(4)
        len.writeUInt32BE(b.length)
        return Buffer.concat([len, b])
      }
      const leaf = sha256(lp(LEAF_DOMAIN_V2), lp(receipt.collectionId), lp(proof.note.ownerPk), lp(`char:${receipt.characterId}`), lp(String(proof.note.units))).toString('hex')
      const proven = current.toString('hex') === proof.root && leaf === proof.leaf
      console.log('\ncharacter in the liability root :', proven ? 'PROVEN' : 'FAILED', `(holder ${proof.note.ownerPk}, backing ${proof.note.units} atomic)`)
      if (!proven) process.exit(1)
    }
  }
  process.exit(0)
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
  console.log('  rules      :', `version ${receipt.rulesVersion} (check it with: node tools/verify-rules.mjs <book>/rules.json?version=${receipt.rulesVersion})`)
}

let ok = false
try {
  ok = crypto.verify(
    null,
    receiptBytes(receipt),
    keyFromRaw(unhex(receipt.operatorPk)),
    unhex(receipt.signature),
  )
} catch (err) {
  console.log('\nSIGNATURE  : could not be checked:', err.message)
  process.exit(1)
}

console.log('\nSIGNATURE  :', ok ? 'VALID' : 'INVALID')
if (!ok) {
  console.log('This receipt was not signed by the key it names. Do not rely on it.')
  process.exit(1)
}

// Optional: check the note is inside a published liability root.
const proofFile = flag('--proof')
let rootHex = flag('--root')
let proof = proofFile ? JSON.parse(readFileSync(proofFile, 'utf8')) : null

const against = flag('--against')
if (against && !proof) {
  const url = `${against}/api/liability-proof?owner=${receipt.ownerPk}&rho=${receipt.rho}`
  try {
    const res = await fetch(url)
    const body = await res.json()
    if (body?.success !== false) proof = body.data
  } catch (err) {
    console.log('\nliability proof could not be fetched:', err.message)
  }
  if (!rootHex) {
    try {
      const res = await fetch(`${against}/api/liability-root`)
      const body = await res.json()
      rootHex = body?.data?.root
    } catch {
      /* the signature check above already stands on its own */
    }
  }
}

if (proof) {
  let current = unhex(proof.leaf)
  for (const step of proof.path) {
    const sibling = unhex(step.hash)
    current =
      step.side === 'right'
        ? sha256(utf8(NODE_DOMAIN), current, sibling)
        : sha256(utf8(NODE_DOMAIN), sibling, current)
  }
  const recomputed = current.toString('hex')
  const target = rootHex ?? proof.root

  // The leaf must actually be this note, or the proof proves somebody else's.
  // V2 (proof.leafVersion === 2) length-prefixes every field; a proof with no
  // version is a V1 proof, from before that change.
  const leafVersion = Number(proof.leafVersion ?? 1)
  const lp = (s) => {
    const b = utf8(s)
    const len = Buffer.alloc(4)
    len.writeUInt32BE(b.length)
    return Buffer.concat([len, b])
  }
  const fields = [receipt.assetId, receipt.ownerPk, receipt.rho, String(receipt.units)]
  const expectedLeaf = (
    leafVersion >= 2
      ? sha256(lp(LEAF_DOMAIN_V2), ...fields.map(lp))
      : sha256(utf8(LEAF_DOMAIN), ...fields.map(utf8))
  ).toString('hex')

  console.log('\nliability proof')
  console.log('  leaf version              :', leafVersion)
  console.log('  leaf matches this receipt :', expectedLeaf === proof.leaf ? 'YES' : 'NO')
  console.log('  recomputed root           :', recomputed)
  console.log('  published root            :', target)
  console.log('  INCLUSION                 :', recomputed === target && expectedLeaf === proof.leaf ? 'PROVEN' : 'FAILED')
  if (recomputed !== target || expectedLeaf !== proof.leaf) process.exit(1)
} else {
  console.log('\nNo liability proof supplied, so only the signature was checked.')
  console.log('Pass --proof or --against to also prove the note is in the published set.')
}
