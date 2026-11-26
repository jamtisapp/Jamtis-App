// Recovery manifests.
//
// Written from the position of a guardian who has just been handed a file by
// someone claiming to be the operator, and who has no database, no server and
// no reason to trust anybody. Every test asks: would this catch a lie?

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  buildManifest,
  describeGuardians,
  proRataShares,
  signManifest,
  verifyManifest,
} from '../server/guardians.js'
import { privateKeyFromSeed, rawPublicKey } from '../server/ops.js'
import { hex } from '../shared/ops-codec.js'

const key = () => {
  const privateKey = privateKeyFromSeed(crypto.randomBytes(32))
  return { privateKey, publicKey: rawPublicKey(crypto.createPublicKey(privateKey)) }
}

const note = (owner, units, asset = 'aa'.repeat(32)) => ({
  assetId: asset,
  ownerPk: owner.padStart(64, '0'),
  rho: `${owner}f`.padStart(64, 'f'),
  units: String(units),
})

const market = (over = {}) => ({
  assetId: 'aa'.repeat(32),
  symbol: 'TEST',
  name: 'Test Market',
  reserveAtomic: 1_000_000_000_000n,
  escrowAtomic: 0n,
  ...over,
})

// ---------------------------------------------------------------- pro rata

test('the reserve is split by units held, and nothing is invented', () => {
  const { shares, distributed, remainder, totalUnits } = proRataShares({
    reserveAtomic: 1_000n,
    holders: [note('1', 100), note('2', 300), note('3', 600)],
  })
  assert.equal(totalUnits, 1_000n)
  assert.deepEqual(shares.map((s) => s.shareAtomic), [100n, 300n, 600n])
  assert.equal(distributed + remainder, 1_000n, 'every piconero is accounted for')
})

test('an integer remainder is recorded, never dropped or gifted', () => {
  const { distributed, remainder } = proRataShares({
    reserveAtomic: 1_000n,
    holders: [note('1', 1), note('2', 1), note('3', 1)],
  })
  assert.equal(distributed, 999n)
  assert.equal(remainder, 1n, 'the leftover is visible rather than quietly assigned')
  assert.equal(distributed + remainder, 1_000n)
})

test('equal holders receive equal shares regardless of order', () => {
  const a = proRataShares({ reserveAtomic: 900n, holders: [note('1', 5), note('2', 5)] })
  const b = proRataShares({ reserveAtomic: 900n, holders: [note('2', 5), note('1', 5)] })
  assert.deepEqual(
    a.shares.map((s) => s.shareAtomic),
    b.shares.map((s) => s.shareAtomic),
  )
})

test('a market with no holders leaves the whole reserve as remainder', () => {
  const r = proRataShares({ reserveAtomic: 500n, holders: [] })
  assert.equal(r.shares.length, 0)
  assert.equal(r.remainder, 500n, 'nothing is paid out, and the money is still accounted for')
})

test('payouts can never exceed the reserve', () => {
  // Property check across awkward splits, because this is the failure that
  // would leave the last holders in a recovery with nothing.
  for (const reserve of [1n, 7n, 999n, 10n ** 12n, 123_456_789n]) {
    for (const counts of [[1], [1, 1], [1, 2, 3], [7, 11, 13, 17], [1, 999_999]]) {
      const { distributed, remainder } = proRataShares({
        reserveAtomic: reserve,
        holders: counts.map((c, i) => note(String(i + 1), c)),
      })
      assert.ok(distributed <= reserve, `${counts} over ${reserve} overpays`)
      assert.equal(distributed + remainder, reserve)
      assert.ok(remainder >= 0n)
    }
  }
})

// ---------------------------------------------------------------- manifest

function fixture(over = {}) {
  const operator = key()
  const notes = [note('1', 100), note('2', 300), note('3', 600)]
  const addresses = new Map(notes.map((n) => [`${n.ownerPk}:${n.rho}`, `4addr${n.ownerPk.slice(0, 8)}`]))
  const manifest = signManifest(
    buildManifest({
      network: 'regtest',
      operatorPk: hex(operator.publicKey),
      markets: [market(over)],
      notes,
      addresses,
      height: 12_345,
      reason: 'drill',
    }),
    operator,
  )
  return { operator, manifest, notes }
}

test('a manifest is self-contained: every payout carries its own proof', () => {
  const { manifest } = fixture()
  const result = verifyManifest(manifest)
  assert.equal(result.ok, true, result.problems.join('; '))
  assert.equal(result.signatureValid, true)
  assert.equal(result.holders, 3)

  for (const p of manifest.assets[0].payouts) {
    assert.ok(p.leaf, 'every payout has a leaf')
    assert.ok(Array.isArray(p.proof), 'every payout has a proof path')
    assert.ok(p.payoutAddress, 'every payout has somewhere to go')
  }
})

test('inflating one holder is caught, even with a valid signature', () => {
  const { operator, manifest } = fixture()
  const tampered = structuredClone(manifest)
  tampered.assets[0].payouts[0].shareAtomic = String(
    BigInt(tampered.assets[0].payouts[0].shareAtomic) * 10n,
  )
  // Re-sign it, so the only defence left is the arithmetic.
  const resigned = signManifest((({ signature, ...rest }) => rest)(tampered), operator)
  const result = verifyManifest(resigned)
  assert.equal(result.ok, false)
  assert.match(result.problems.join(' '), /run out of money|does not match/)
})

test('a payout that is not in the committed set is caught', () => {
  const { manifest } = fixture()
  const tampered = structuredClone(manifest)
  tampered.assets[0].payouts.push({
    ownerPk: 'de'.repeat(32),
    rho: 'ad'.repeat(32),
    units: '1',
    shareAtomic: '1',
    payoutAddress: '4attacker',
    leaf: 'ff'.repeat(32),
    proof: [],
  })
  const result = verifyManifest(tampered)
  assert.equal(result.ok, false)
  assert.match(result.problems.join(' '), /does not verify|is not this payout/)
})

test('swapping a payout address is caught by the signature', () => {
  const { manifest } = fixture()
  const tampered = structuredClone(manifest)
  tampered.assets[0].payouts[0].payoutAddress = '4attacker_address'
  const result = verifyManifest(tampered)
  assert.equal(result.signatureValid, false)
  assert.equal(result.ok, false)
})

test('an unsigned manifest is refused', () => {
  const { manifest } = fixture()
  const { signature, ...unsigned } = manifest
  const result = verifyManifest(unsigned)
  assert.equal(result.ok, false)
  assert.match(result.problems.join(' '), /unsigned/)
  assert.ok(signature)
})

test('a manifest whose root does not match what was published earlier is refused', () => {
  const { manifest } = fixture()
  const result = verifyManifest(manifest, { expectedRoot: 'ab'.repeat(32) })
  assert.equal(result.ok, false)
  assert.match(result.problems.join(' '), /published earlier/)
})

test('a holder with no payout address is listed, not silently dropped', () => {
  const operator = key()
  const notes = [note('1', 100), note('2', 300)]
  const addresses = new Map([[`${notes[0].ownerPk}:${notes[0].rho}`, '4only_one']])
  const manifest = signManifest(
    buildManifest({
      network: 'regtest',
      operatorPk: hex(operator.publicKey),
      markets: [market()],
      notes,
      addresses,
    }),
    operator,
  )
  assert.equal(manifest.totals.payoutsWithoutAddress, 1)
  assert.equal(manifest.assets[0].payouts.length, 2, 'both holders appear')
  assert.equal(verifyManifest(manifest).ok, true, 'a missing address is a flag, not a corruption')
})

test('the manifest says out loud that agreeing with itself proves nothing', () => {
  const { manifest } = fixture()
  assert.match(manifest.instructions, /published BEFORE this manifest/)
  assert.match(manifest.instructions, /only agrees with itself proves nothing/)
})

// ---------------------------------------------------------------- guardian sets

test('a guardian arrangement that is not actually a recovery plan is called out', () => {
  assert.match(
    describeGuardians({ threshold: 1, guardians: [{ label: 'us' }] }).problems.join(' '),
    /single guardian/,
  )
  assert.match(
    describeGuardians({ threshold: 1, guardians: [{ label: 'a' }, { label: 'b' }] }).problems.join(' '),
    /one party can move the reserve alone/,
  )
  assert.match(
    describeGuardians({ threshold: 5, guardians: [{ label: 'a' }, { label: 'b' }] }).problems.join(' '),
    /cannot exceed/,
  )
})

test('requiring unanimity is flagged, because one silent guardian freezes the money', () => {
  const r = describeGuardians({
    threshold: 3,
    guardians: [{ label: 'a' }, { label: 'b' }, { label: 'c' }],
  })
  assert.equal(r.sound, false)
  assert.match(r.problems.join(' '), /freezes the reserve permanently/)
})

test('a sound arrangement passes and reports its scheme plainly', () => {
  const r = describeGuardians({
    threshold: 2,
    guardians: [{ label: 'operator', isOperator: true }, { label: 'guardian one' }, { label: 'guardian two' }],
  })
  assert.equal(r.sound, true)
  assert.equal(r.scheme, '2-of-3')
  assert.equal(r.operatorIsGuardian, true)
  assert.deepEqual(r.problems, [])
})
