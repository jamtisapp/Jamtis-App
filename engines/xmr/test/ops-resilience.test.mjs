import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { assessWitness } from '../deploy/witness-node/probe.mjs'
import { appendEvidence, verifyEvidence } from '../ops/resilience/lib.mjs'
import { assessHealth } from '../ops/resilience/monitor.mjs'
import { createManifest, verifyManifest } from '../ops/resilience/release.mjs'

test('health monitor fails closed on halt, insolvency, quorum disagreement, or wrong network', () => {
  const healthy = {
    ok: true, network: 'stagenet', simulated: true, solvency: { solvent: true }, wallet: { synced: true },
    safety: { halt: { halted: false }, newMoneyIn: 'open', moneyOut: 'open', nodeQuorum: { configured: true, agree: true }, nettypeOk: true },
  }
  assert.equal(assessHealth(healthy, { network: 'stagenet', simulated: true }).ok, true)
  for (const mutate of [
    h => { h.safety.halt.halted = true },
    h => { h.solvency.solvent = false },
    h => { h.safety.nodeQuorum.agree = false },
    h => { h.network = 'mainnet' },
  ]) {
    const bad = structuredClone(healthy)
    mutate(bad)
    assert.equal(assessHealth(bad, { network: 'stagenet', simulated: true }).ok, false)
  }
})

test('release manifest is reproducible and detects changed, missing, and unexpected files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'xmrpad-release-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'a.txt'), 'alpha\n')
  writeFileSync(join(dir, 'b.txt'), 'beta\n')
  const manifestPath = join(dir, 'release-manifest.json')
  const first = createManifest(dir, manifestPath)
  const second = createManifest(dir, manifestPath)
  assert.equal(first.treeHash, second.treeHash)
  assert.equal(verifyManifest(dir, manifestPath).ok, true)
  writeFileSync(join(dir, 'a.txt'), 'changed\n')
  assert.match(verifyManifest(dir, manifestPath).problems.join('\n'), /changed: a.txt/)
  writeFileSync(join(dir, 'a.txt'), 'alpha\n')
  writeFileSync(join(dir, 'extra.txt'), 'extra\n')
  assert.match(verifyManifest(dir, manifestPath).problems.join('\n'), /unexpected: extra.txt/)
  rmSync(join(dir, 'b.txt'))
  assert.match(verifyManifest(dir, manifestPath).problems.join('\n'), /missing: b.txt/)
})

test('evidence chain verifies and exposes tampering', t => {
  const dir = mkdtempSync(join(tmpdir(), 'xmrpad-evidence-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'evidence.jsonl')
  appendEvidence(path, { kind: 'test', ok: true })
  appendEvidence(path, { kind: 'test', ok: false })
  assert.deepEqual(verifyEvidence(path).ok, true)
  writeFileSync(path, readFileSync(path, 'utf8').replace('"ok":true', '"ok":false'))
  assert.equal(verifyEvidence(path).ok, false)
})

test('witness probe requires mainnet, restricted RPC, and bounded lag', () => {
  const good = { mainnet: true, testnet: false, stagenet: false, restricted: true, height: 100, target_height: 102, synchronized: true, offline: false }
  assert.equal(assessWitness(good).ok, true)
  assert.equal(assessWitness({ ...good, restricted: false }).ok, false)
  assert.equal(assessWitness({ ...good, height: 90 }).ok, false)
  assert.equal(assessWitness({ ...good, stagenet: true }).ok, false)
})
