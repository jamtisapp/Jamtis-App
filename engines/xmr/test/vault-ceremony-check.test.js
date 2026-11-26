// tools/vault-ceremony-check.mjs: the offline check the three vault key
// holders run after the 2-of-3 ceremony (docs/vault-ceremony.md). It takes
// only public material (the final addresses, and optionally the prefix and
// length of each kex message) and must refuse anything that looks like a
// seed or a private key without ever printing it back.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { keccak256, decodeAddress, encodeAddress } from '../server/moneroaddr.js'
import { checkCeremony, secretReason } from '../tools/vault-ceremony-check.mjs'

const TOOL = fileURLToPath(new URL('../tools/vault-ceremony-check.mjs', import.meta.url))
const run = (args) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' })

// Fixture addresses: checksum-valid encodings of hashes, nobody's keys.
const fake = (label, network = 'stagenet', kind = 'standard') =>
  encodeAddress({
    network,
    kind,
    spendPublicKey: crypto.createHash('sha256').update(`${label}-spend`).digest('hex'),
    viewPublicKey: crypto.createHash('sha256').update(`${label}-view`).digest('hex'),
  })
const VAULT = fake('vault')
const OTHER = fake('other')

// A published mainnet address (the Monero general fund), used only to pin the
// decoder to real wallet output.
const GENERAL_FUND = '44AFFq5kSiGBoZ4NMDwYtN18obc8AemS33DBLWs3H7otXft3XjrpDtQGv7SqSsaBYBb98uNbr2VBBEt7f2wfn3RVGQBEP3A'

// 25 words from the English list's shape. Not a valid seed; it only has to
// look like one, which is the point of the refusal.
const SEEDISH = 'abbey abducts ability ablaze abnormal abort abrasive absorb abyss academy aces aching acidic acoustic acquire across actress acumen adapt addicted adept adhesive adjust adopt adrenalin'.split(' ')

test('keccak256 is original Keccak, not SHA3 (empty-input vector)', () => {
  assert.equal(Buffer.from(keccak256([])).toString('hex'), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470')
  assert.equal(Buffer.from(keccak256(Buffer.from('abc'))).toString('hex'), '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45')
})

test('decodes a real mainnet address and verifies its checksum', () => {
  const d = decodeAddress(GENERAL_FUND)
  assert.equal(d.ok, true)
  assert.equal(d.network, 'mainnet')
  assert.equal(d.kind, 'standard')
  assert.equal(d.prefix, 18)
})

test('one wrong character fails the checksum', () => {
  const i = 50
  const swapped = GENERAL_FUND.slice(0, i) + (GENERAL_FUND[i] === 'a' ? 'b' : 'a') + GENERAL_FUND.slice(i + 1)
  const d = decodeAddress(swapped)
  assert.equal(d.ok, false)
  assert.match(d.reason, /checksum|overflow/)
})

test('encodeAddress round-trips through decodeAddress', () => {
  const d = decodeAddress(VAULT)
  assert.equal(d.ok, true)
  assert.equal(d.network, 'stagenet')
  assert.equal(VAULT[0], '5')
})

test('three identical valid addresses on the right network pass', () => {
  const r = checkCeremony({ network: 'stagenet', threshold: 2, signers: 3, addresses: [VAULT, VAULT, VAULT] })
  assert.equal(r.ok, true, r.errors.join('; '))
  assert.equal(r.address, VAULT)
  assert.equal(r.expected.exchangeMultisigKeysRounds, 2)
})

test('addresses that differ fail and say which participant', () => {
  const r = checkCeremony({ network: 'stagenet', threshold: 2, signers: 3, addresses: [VAULT, VAULT, OTHER] })
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => /participant 3/.test(e) && /differ/.test(e)), r.errors.join('; '))
})

test('a network mismatch fails', () => {
  const r = checkCeremony({ network: 'mainnet', threshold: 2, signers: 3, addresses: [VAULT, VAULT, VAULT] })
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => /stagenet/.test(e) && /mainnet/.test(e)))
})

test('regtest uses mainnet address formatting', () => {
  const r = checkCeremony({ network: 'regtest', threshold: 2, signers: 3, addresses: [GENERAL_FUND, GENERAL_FUND, GENERAL_FUND] })
  assert.equal(r.ok, true, r.errors.join('; '))
})

test('a subaddress is not a multisig wallet address', () => {
  const sub = fake('vault', 'stagenet', 'subaddress')
  const r = checkCeremony({ network: 'stagenet', threshold: 2, signers: 3, addresses: [sub, sub, sub] })
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => /subaddress/.test(e)))
})

test('the vault must be 2-of-3 with three addresses', () => {
  assert.equal(checkCeremony({ network: 'stagenet', threshold: 3, signers: 3, addresses: [VAULT, VAULT, VAULT] }).ok, false)
  assert.equal(checkCeremony({ network: 'stagenet', threshold: 1, signers: 3, addresses: [VAULT, VAULT, VAULT] }).ok, false)
  assert.equal(checkCeremony({ network: 'stagenet', threshold: 2, signers: 3, addresses: [VAULT, VAULT] }).ok, false)
})

test('kex metadata: right prefixes per round, one per signer, no stray rounds', () => {
  const good = [1, 2, 3].flatMap((round) =>
    [0, 1, 2].map(() => ({ round, prefix: round === 1 ? 'MultisigxV2R1' : 'MultisigxV2Rn', length: 300 })),
  )
  assert.equal(checkCeremony({ network: 'stagenet', threshold: 2, signers: 3, addresses: [VAULT, VAULT, VAULT], kex: good }).ok, true)

  const v1 = good.map((k) => (k.round === 1 ? { ...k, prefix: 'MultisigV1' } : k))
  const r1 = checkCeremony({ network: 'stagenet', threshold: 2, signers: 3, addresses: [VAULT, VAULT, VAULT], kex: v1 })
  assert.equal(r1.ok, false)
  assert.ok(r1.errors.some((e) => /MultisigV1/.test(e) && /older/.test(e)))

  const extra = [...good, { round: 4, prefix: 'MultisigxV2Rn', length: 300 }]
  assert.equal(checkCeremony({ network: 'stagenet', threshold: 2, signers: 3, addresses: [VAULT, VAULT, VAULT], kex: extra }).ok, false)

  const short = good.slice(1)
  assert.equal(checkCeremony({ network: 'stagenet', threshold: 2, signers: 3, addresses: [VAULT, VAULT, VAULT], kex: short }).ok, false)
})

test('secretReason spots seeds, keys and full kex strings', () => {
  assert.match(secretReason(SEEDISH.join(' ')), /seed/)
  assert.match(secretReason(SEEDISH.slice(0, 16).join(' ')), /seed/, 'Polyseed is 16 words')
  assert.match(secretReason('a'.repeat(64)), /private key|hex/)
  assert.match(secretReason(`spendkey=${'b'.repeat(10)}`), /key|seed/)
  assert.match(secretReason('viewkey'), /key|seed/)
  assert.match(secretReason(`MultisigxV2R1${'C'.repeat(200)}`), /kex|view key/)
  assert.equal(secretReason(VAULT), null)
  assert.equal(secretReason('MultisigxV2R1:300'), null)
  assert.equal(secretReason('stagenet'), null)
})

test('CLI: matching addresses exit 0 and print the address', () => {
  const r = run(['--network', 'stagenet', '--threshold', '2', '--signers', '3', '--address', VAULT, '--address', VAULT, '--address', VAULT])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, new RegExp(VAULT))
})

test('CLI: a mismatch exits 1', () => {
  const r = run(['--network', 'stagenet', '--address', VAULT, '--address', OTHER, '--address', VAULT])
  assert.equal(r.status, 1)
  assert.match(r.stdout + r.stderr, /DO NOT FUND/)
})

test('CLI: an unquoted 25-word seed is refused and never echoed', () => {
  const r = run(['--network', 'stagenet', '--address', VAULT, ...SEEDISH])
  assert.equal(r.status, 3)
  const out = r.stdout + r.stderr
  assert.match(out, /refused/i)
  for (const w of SEEDISH) assert.ok(!out.includes(w), `echoed a seed word: ${w}`)
})

test('CLI: a quoted seed, a hex key, a spendkey field and a full kex string are refused without echo', () => {
  const hexKey = crypto.createHash('sha256').update('not-a-real-key').digest('hex')
  const kex = `MultisigxV2R1${'D'.repeat(220)}`
  for (const bad of [SEEDISH.join(' '), hexKey, `spendkey:${hexKey.slice(0, 20)}`, kex]) {
    const r = run(['--network', 'stagenet', '--address', VAULT, '--address', bad, '--address', VAULT])
    assert.equal(r.status, 3, `not refused: ${bad.slice(0, 12)}`)
    const out = r.stdout + r.stderr
    assert.ok(!out.includes(bad), 'echoed the secret')
    assert.ok(!out.includes(bad.slice(0, 24)), 'echoed part of the secret')
  }
})

test('CLI: --kex takes round:prefix:length only', () => {
  const kexArgs = [1, 2, 3].flatMap((round) =>
    [0, 1, 2].flatMap(() => ['--kex', `${round}:${round === 1 ? 'MultisigxV2R1' : 'MultisigxV2Rn'}:300`]),
  )
  const r = run(['--network', 'stagenet', '--address', VAULT, '--address', VAULT, '--address', VAULT, ...kexArgs])
  assert.equal(r.status, 0, r.stdout + r.stderr)
})
