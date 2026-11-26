// The environment table in docs/deploy.md must list exactly the variables
// server/ reads, and tools/deploy-preflight.mjs must know the same list, so
// the runbook and the preflight cannot drift from the code.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { KNOWN_ENV } from '../tools/deploy-preflight.mjs'

const root = path.resolve(import.meta.dirname, '..')

/** Every environment variable name the server code can read. */
export function serverEnvNames(dir = path.join(root, 'server')) {
  const names = new Set()
  const patterns = [
    /\bXMRPAD_[A-Z0-9_]*[A-Z0-9]\b/g, // every XMRPAD_* name, however it is read (env('…'), env.X, envMs('…'), testOverride('…'))
    /process\.env\.([A-Z_][A-Z0-9_]*)/g,
    /process\.env\[\s*['"`]([A-Z_][A-Z0-9_]*)['"`]\s*\]/g,
    /\benv(?:Ms)?\(\s*['"`]([A-Z_][A-Z0-9_]*)['"`]/g, // config.js env('PORT', …), reconcile.js envMs(…)
    /\benv\.([A-Z_][A-Z0-9_]*)/g, // accountsFromEnv(env), socialFromEnv(env)
  ]
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(m?js)$/.test(e.name)) {
        const src = fs.readFileSync(p, 'utf8')
        for (const re of patterns) for (const m of src.matchAll(re)) names.add(m[1] ?? m[0])
      }
    }
  }
  walk(dir)
  return names
}

function documentedNames() {
  const doc = fs.readFileSync(path.join(root, 'docs', 'deploy.md'), 'utf8')
  const start = doc.indexOf('<!-- env-table:start -->')
  const end = doc.indexOf('<!-- env-table:end -->')
  assert.ok(start >= 0 && end > start, 'docs/deploy.md has lost its env-table markers')
  const names = []
  for (const line of doc.slice(start, end).split('\n')) {
    const m = /^\|\s*`([A-Z_][A-Z0-9_]*)`\s*\|/.exec(line)
    if (m) names.push(m[1])
  }
  return names
}

test('every environment variable the server reads is documented in docs/deploy.md', () => {
  const read = serverEnvNames()
  const documented = new Set(documentedNames())
  const missing = [...read].filter((n) => !documented.has(n)).sort()
  assert.deepEqual(missing, [], `server/ reads these but docs/deploy.md section 18 does not list them: ${missing.join(', ')}`)
})

test('docs/deploy.md lists no variable the server does not read, and none twice', () => {
  const read = serverEnvNames()
  const names = documentedNames()
  const stale = names.filter((n) => !read.has(n)).sort()
  assert.deepEqual(stale, [], `docs/deploy.md lists variables server/ no longer reads: ${stale.join(', ')}`)
  assert.equal(new Set(names).size, names.length, 'a variable is listed twice')
})

test('tools/deploy-preflight.mjs knows exactly the documented variables', () => {
  assert.deepEqual([...KNOWN_ENV].sort(), [...new Set(documentedNames())].sort())
})

test('the scan sees every way the server reads the environment', () => {
  const read = serverEnvNames()
  // one name per reading style, so a scan regression cannot pass silently
  for (const n of ['PORT', 'XMRPAD_NETWORK', 'XMRPAD_SNAPSHOT_EVERY_MS', 'XMRPAD_ACCOUNT_SECRET', 'XMRPAD_SOCIAL_TOKEN', 'XMRPAD_OPERATOR_TOKEN', 'XMRPAD_TEST_MIN_BUY_ATOMIC']) {
    assert.ok(read.has(n), n)
  }
  assert.ok(![...read].some((n) => n.endsWith('_')), 'a prefix such as XMRPAD_TEST_ is not a variable')
})
