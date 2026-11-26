// Defaults that are fine for a development box but wrong on mainnet, found by
// the deploy preflight (docs/deploy.md). Each runs in a child process because
// the configuration is read from the environment once, at import.

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ROOT = new URL('..', import.meta.url)

function run(code, env) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('XMRPAD_') && k !== 'HOST'))
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, env: { ...clean, ...env }, encoding: 'utf8', timeout: 60_000 })
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() }
}

test('the simulated on-ramp is off by default on mainnet and refused there if asked for', () => {
  const show = "const { ONRAMP } = await import('./server/config.js'); console.log(ONRAMP.mode)"
  assert.equal(run(show, { XMRPAD_NETWORK: 'stagenet' }).out, 'sim', 'development default unchanged')
  assert.equal(run(show, { XMRPAD_NETWORK: 'mainnet' }).out, 'off')
  const asked = run(show, { XMRPAD_NETWORK: 'mainnet', XMRPAD_ONRAMP: 'sim' })
  assert.notEqual(asked.code, 0)
  assert.match(asked.err, /simulated on-ramp/)
})

test('on mainnet a missing operator key file is an error, never a new identity', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'xmrpad-opkey-'))
  const file = path.join(dir, 'operator.key')
  const load = `const { loadOperatorKey } = await import('./server/receipts.js'); loadOperatorKey(${JSON.stringify(file)}); console.log('loaded')`
  const r = run(load, { XMRPAD_NETWORK: 'mainnet' })
  assert.notEqual(r.code, 0)
  assert.match(r.err, /operator key/)
  assert.equal(existsSync(file), false, 'no key was created')
  // Development keeps creating one on first start.
  assert.equal(run(load, { XMRPAD_NETWORK: 'stagenet' }).out, 'loaded')
  assert.equal(existsSync(file), true)
})

test('the book listens on 127.0.0.1 unless HOST says otherwise', () => {
  const show = "const { LISTEN_HOST } = await import('./server/config.js'); console.log(LISTEN_HOST)"
  assert.equal(run(show, {}).out, '127.0.0.1')
  assert.equal(run(show, { HOST: '0.0.0.0' }).out, '0.0.0.0')
  const src = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')
  assert.match(src, /server\.listen\(PORT, LISTEN_HOST,/, 'the server binds the configured host')
})
