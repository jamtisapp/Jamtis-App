// The recovery manifest in two signed copies (server/guardians.js): the
// PUBLIC copy publishes each payout address only as a row-bound hash; the
// GUARDIAN copy, operator-only, carries the real addresses and is the one
// recovery pays from. Owner decision 3 in audit/leak-audit.md.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const keyDir = mkdtempSync(join(tmpdir(), 'xmrpad-manifest-'))
process.env.XMRPAD_OPERATOR_KEY = join(keyDir, 'operator.key')
test.after(() => rmSync(keyDir, { recursive: true, force: true }))

const {
  ADDRESS_COMMITMENT_DOMAIN,
  addressCommitment,
  addressRows,
  buildManifest,
  guardianPayouts,
  manifestBytes,
  matchesPublic,
  publicManifest,
  rowsForAddress,
  signManifest,
  verifyManifest,
} = await import('../server/guardians.js')
const { rawPublicKey } = await import('../server/ops.js')
const { openDb } = await import('../server/db.js')
const { Book } = await import('../server/book.js')
const { SimWallet } = await import('../server/wallet.js')
const { createServer } = await import('../server/index.js')

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
/** A string shaped like a Monero address: right prefix, length and alphabet. */
const fakeAddress = (prefix, length = 95) => prefix + Array.from(crypto.randomBytes(length - 1), (b) => B58[b % 58]).join('')
/** Standard, subaddress and integrated addresses on every network. */
const MONERO_ADDRESS = /[4578][1-9A-HJ-NP-Za-km-z]{94}(?:[1-9A-HJ-NP-Za-km-z]{11})?/g
const pk = () => crypto.randomBytes(32).toString('hex')

const KEY = (() => {
  const privateKey = crypto.generateKeyPairSync('ed25519').privateKey
  return { privateKey, publicKey: rawPublicKey(crypto.createPublicKey(privateKey)) }
})()

function sample() {
  const a = pk()
  const b = pk()
  const holders = [
    { assetId: a, ownerPk: pk(), rho: pk(), units: 100n },
    { assetId: a, ownerPk: pk(), rho: pk(), units: 300n },
    { assetId: a, ownerPk: pk(), rho: pk(), units: 50n },
  ]
  const lpOwner = pk()
  const lpRho = pk()
  const notes = [...holders, { assetId: b, ownerPk: lpOwner, rho: `lp:${lpRho}`, units: 50n }]
  const shared = fakeAddress('5') // one person, two pseudonymous keys
  const addresses = new Map([
    [`${holders[0].ownerPk}:${holders[0].rho}`, shared],
    [`${holders[1].ownerPk}:${holders[1].rho}`, shared],
    [`${holders[2].ownerPk}:${holders[2].rho}`, fakeAddress('7')],
    [`${lpOwner}:${lpRho}`, fakeAddress('5', 106)],
  ])
  const creators = new Map([
    [a, [
      { ownerPk: pk(), owedAtomic: 900n, payoutAddress: fakeAddress('4') },
      { ownerPk: pk(), owedAtomic: 100n, payoutAddress: fakeAddress('8') },
    ]],
  ])
  const referrers = [{ referrerPk: pk(), owedAtomic: 77n, payoutAddress: fakeAddress('7') }]
  const markets = [
    { assetId: a, symbol: 'AAA', name: 'A', reserveAtomic: 1_000_000n, escrowAtomic: 0n, poolUnits: 0n },
    { assetId: b, symbol: 'BBB', name: 'B', reserveAtomic: 1_000_000n, escrowAtomic: 0n, poolUnits: 1000n },
  ]
  const built = buildManifest({ network: 'stagenet', operatorPk: Buffer.from(KEY.publicKey).toString('hex'), markets, notes, addresses, creators, referrers, height: 3_100_000, reason: 'test' })
  const realAddresses = [...addresses.values(), ...creators.get(a).map((r) => r.payoutAddress), referrers[0].payoutAddress]
  return { built, realAddresses, shared, holders, lpOwner, lpRho, a, b }
}

test('the public copy has no raw address anywhere; every row carries a hash instead', () => {
  const { built, realAddresses } = sample()
  const guardian = signManifest(built, KEY)
  const pub = signManifest(publicManifest(built), KEY)
  // The fixture really does contain addresses the scanner finds.
  assert.equal(JSON.stringify(guardian).match(MONERO_ADDRESS)?.length, realAddresses.length)

  const text = JSON.stringify(pub)
  // Hex is a subset of base58 except '0', so a run of 95 hex digits from
  // concatenated hashes with no zero can match the address pattern by chance
  // (it did, once in a full run). A real address always carries base58
  // characters outside hex; only those count.
  const found = (text.match(MONERO_ADDRESS) ?? []).filter((m) => !/^[0-9a-f]+$/.test(m))
  assert.deepEqual(found, [], 'no Monero address in the public copy')
  for (const addr of realAddresses) assert.ok(!text.includes(addr))
  assert.ok(!text.includes('"payoutAddress"'), 'the field itself is gone')
  const rows = addressRows(pub)
  assert.equal(rows.length, 7, '3 holders, 1 provider, 2 creators, 1 referrer')
  for (const { entry } of rows) assert.match(entry.payoutAddressHash, /^[0-9a-f]{64}$/)
  assert.equal(pub.addressForm, 'hashed')
  assert.equal(pub.addressCommitment.domain, ADDRESS_COMMITMENT_DOMAIN)

  // Same structure otherwise: identical figures, proofs and totals.
  const strip = (m) => JSON.parse(JSON.stringify(m, (k, v) => (k === 'payoutAddress' || k === 'payoutAddressHash' || k === 'signature' || k === 'addressForm' || k === 'addressCommitment' ? undefined : v)))
  assert.deepEqual(strip(pub), strip(guardian))
})

test('both copies verify, and the public copy signs its form so it cannot pass as the other', () => {
  const { built } = sample()
  const guardian = signManifest(built, KEY)
  const pub = signManifest(publicManifest(built), KEY)
  assert.deepEqual(verifyManifest(guardian).problems, [])
  assert.deepEqual(verifyManifest(pub).problems, [])

  // Dropping the form marker turns hashes into "addresses": the bytes change.
  const { addressForm, ...unmarked } = pub
  assert.equal(verifyManifest(unmarked).ok, false)
  // A hash swapped for another row's breaks the signature.
  const swapped = structuredClone(pub)
  swapped.assets[0].payouts[2].payoutAddressHash = swapped.assets[0].payouts[0].payoutAddressHash
  assert.equal(verifyManifest(swapped).signatureValid, false)
  // A raw address slipped back into the public copy is a problem in itself.
  const leaky = structuredClone(pub)
  leaky.assets[0].payouts[0].payoutAddress = guardian.assets[0].payouts[0].payoutAddress
  assert.match(verifyManifest(leaky).problems.join('\n'), /raw payout address/)
  // A provider's address is inside the signature now, in both copies.
  const lpSwap = structuredClone(guardian)
  lpSwap.assets[1].providers[0].payoutAddress = fakeAddress('5')
  assert.equal(verifyManifest(lpSwap).signatureValid, false, 'a provider address cannot be swapped under the signature')
  const { signsProviders, ...unflagged } = guardian
  assert.equal(verifyManifest(unflagged).signatureValid, false, 'removing the flag breaks the signature')
})

test('a real address hashes to its public row; guardian copy and public copy are one plan', () => {
  const { built, holders, shared, lpOwner, lpRho, a, b } = sample()
  const guardian = signManifest(built, KEY)
  const pub = signManifest(publicManifest(built), KEY)

  // Anyone holding the address can find their row, and only their row.
  const row0 = `note:${a}:${holders[0].ownerPk}:${holders[0].rho}`
  const row1 = `note:${a}:${holders[1].ownerPk}:${holders[1].rho}`
  assert.deepEqual(rowsForAddress(pub, shared).sort(), [row0, row1].sort())
  assert.equal(pub.assets[0].payouts.find((p) => p.ownerPk === holders[0].ownerPk).payoutAddressHash, addressCommitment({ network: 'stagenet', row: row0, address: shared }))
  // One address behind two keys: two unrelated hashes, so the public copy does not link them.
  const h = pub.assets[0].payouts.filter((p) => p.ownerPk === holders[0].ownerPk || p.ownerPk === holders[1].ownerPk).map((p) => p.payoutAddressHash)
  assert.notEqual(h[0], h[1])
  assert.deepEqual(rowsForAddress(pub, fakeAddress('5')), [], 'an unrelated address matches nothing')
  const lpAddr = guardian.assets[1].providers[0].payoutAddress
  assert.deepEqual(rowsForAddress(pub, lpAddr), [`lp:${b}:${lpOwner}:${lpRho}`])
  // Bound to the network as well.
  assert.notEqual(addressCommitment({ network: 'mainnet', row: row0, address: shared }), addressCommitment({ network: 'stagenet', row: row0, address: shared }))
  assert.equal(addressCommitment({ network: 'stagenet', row: row0, address: '' }), '', 'no address stays visibly empty')

  // Every guardian row hashes to the public row in the same place.
  const pubRows = addressRows(pub)
  addressRows(guardian).forEach(({ row, entry }, i) => {
    assert.equal(pubRows[i].row, row)
    assert.equal(pubRows[i].entry.payoutAddressHash, addressCommitment({ network: guardian.network, row, address: entry.payoutAddress }))
  })
  assert.equal(matchesPublic(guardian, pub), true)
  const other = structuredClone(guardian)
  other.assets[0].creator.payoutAddress = fakeAddress('4')
  assert.equal(matchesPublic(other, pub), false, 'a guardian copy with a different address is a different plan')
  const otherProvider = structuredClone(guardian)
  otherProvider.assets[1].providers[0].payoutAddress = fakeAddress('5')
  assert.equal(matchesPublic(otherProvider, pub), false)
})

test('recovery pays only from a verified guardian copy, never from the public one', () => {
  const { built, realAddresses } = sample()
  const guardian = signManifest(built, KEY)
  const pub = signManifest(publicManifest(built), KEY)
  assert.throws(() => guardianPayouts(pub), /public copy/)
  const tampered = structuredClone(guardian)
  tampered.assets[0].payouts[0].payoutAddress = fakeAddress('5')
  assert.throws(() => guardianPayouts(tampered), /does not verify/)
  const pay = guardianPayouts(guardian)
  assert.equal(pay.length, 7)
  assert.deepEqual(new Set(pay.map((p) => p.address)), new Set(realAddresses))
  assert.equal(pay.find((p) => p.row.startsWith('referrer:')).atomic, '77')
})

test('old manifests and the old verifyManifest path still work for guardian copies', () => {
  const { built } = sample()
  // A manifest as signed before this change: no signsProviders, no form.
  const { signsProviders, ...old } = built
  const signedOld = signManifest(old, KEY)
  assert.deepEqual(verifyManifest(signedOld).problems, [])
  assert.equal(manifestBytes(old).includes(Buffer.from('addressForm')), false)
  // And the public copy can be derived from an old one too.
  const pub = signManifest(publicManifest(signedOld), KEY)
  assert.deepEqual(verifyManifest(pub).problems, [])
  assert.equal(matchesPublic(signedOld, pub), true)
  assert.throws(() => publicManifest(pub), /already the public copy/)
})

// ---------------------------------------------------------------- HTTP

const TOKEN = 'manifest-test-operator-token'

test('HTTP: /api/recovery-manifest is the hashed copy; the guardian copy needs the operator token', async (t) => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const server = createServer({ db, wallet, book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const before = process.env.XMRPAD_OPERATOR_TOKEN
  process.env.XMRPAD_OPERATOR_TOKEN = TOKEN
  t.after(() => {
    if (before === undefined) delete process.env.XMRPAD_OPERATOR_TOKEN
    else process.env.XMRPAD_OPERATOR_TOKEN = before
    return new Promise((r) => { server.closeAllConnections?.(); server.close(r) })
  })

  const pub = await (await fetch(`${base}/api/recovery-manifest`)).json()
  assert.equal(pub.success, true)
  assert.equal(pub.data.manifest.addressForm, 'hashed')
  assert.equal(pub.data.check.ok, true, JSON.stringify(pub.data.check.problems))

  for (const headers of [{}, { 'x-operator-token': 'wrong' }]) {
    const res = await fetch(`${base}/api/recovery-manifest/guardian`, { headers })
    assert.equal(res.status, 401, JSON.stringify(headers))
    assert.equal((await res.json()).data, undefined)
  }
  const g = await (await fetch(`${base}/api/recovery-manifest/guardian`, { headers: { 'x-operator-token': TOKEN } })).json()
  assert.equal(g.success, true)
  assert.equal(g.data.manifest.addressForm, undefined, 'the guardian copy carries real addresses')
  assert.equal(g.data.check.ok, true)
  assert.equal(g.data.publicManifest.addressForm, 'hashed')
  assert.equal(g.data.matchesPublic, true)
})
