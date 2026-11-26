import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { encodeAddress } from '../server/moneroaddr.js'
import { REQUIRED_GATES, ROLES, assessReadiness, validateRoleDocument } from '../ops/mainnet-transition/lib.mjs'

function roles() {
  return Object.fromEntries(ROLES.map((role, index) => {
    const byte = (index + 1).toString(16).padStart(2, '0')
    return [role, {
      publicKey: byte.repeat(32),
      mainnetAddress: encodeAddress({ network: 'mainnet', spendPublicKey: byte.repeat(32), viewPublicKey: (index + 11).toString(16).padStart(2, '0').repeat(32) }),
    }]
  }))
}

function readyState(roleFile) {
  return {
    productionStopped: true,
    zeroFunded: true,
    witness: { synced: true, restrictedRpc: true, quorumAgree: true, independentProvider: true },
    rehearsal: {
      seedAtomic: '100000000000', maxOrderAtomic: '5000000000',
      maxMarketLiabilitiesAtomic: '130000000000', maxBookLiabilitiesAtomic: '140000000000', authorized: true,
    },
    allowlistRolesFile: roleFile,
    gates: Object.fromEntries(REQUIRED_GATES.map(gate => [gate, { pass: true, evidence: `evidence/${gate}.json` }])),
  }
}

test('six-role allowlist requires exact distinct keys and checksum-valid mainnet addresses', () => {
  const valid = roles()
  assert.deepEqual(validateRoleDocument(valid).runtime.keys.length, 6)
  const duplicate = structuredClone(valid)
  duplicate.t2.publicKey = duplicate.t1.publicKey
  assert.match(validateRoleDocument(duplicate).problems.join('\n'), /distinct/)
  const missing = structuredClone(valid)
  delete missing.lp
  assert.match(validateRoleDocument(missing).problems.join('\n'), /exactly|missing/)
  const wrongNetwork = structuredClone(valid)
  wrongNetwork.t3.mainnetAddress = encodeAddress({ network: 'stagenet', spendPublicKey: 'aa'.repeat(32), viewPublicKey: 'bb'.repeat(32) })
  assert.match(validateRoleDocument(wrongNetwork).problems.join('\n'), /stagenet/)
})

test('readiness is closed: every gate and exact 0.1 seed are mandatory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xmrpad-mainnet-gate-'))
  writeFileSync(join(dir, 'roles.json'), JSON.stringify(roles()))
  const state = readyState('roles.json')
  assert.equal(assessReadiness(state, { baseDir: dir }).decision, 'GO')
  state.gates.freshHostRestore = { pass: false, evidence: '' }
  assert.equal(assessReadiness(state, { baseDir: dir }).decision, 'NO-GO')
  state.gates.freshHostRestore = { pass: true, evidence: 'evidence/restore.json' }
  state.rehearsal.seedAtomic = '100000000001'
  assert.match(assessReadiness(state, { baseDir: dir }).blockers.join('\n'), /seedAtomic/)
})
