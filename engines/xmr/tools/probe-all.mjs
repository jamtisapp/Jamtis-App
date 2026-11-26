// Checks every listed site in the directory and records what came back.
//
// This is what keeps the directory from rotting. "Last updated 2026-02" is a
// claim somebody typed; "we fetched this URL and got a 200 forty minutes ago"
// is an observation with a timestamp, and the UI only ever shows the second
// kind as evidence.
//
// Gentle on purpose: one request per site, a short timeout, no retries, no
// crawling past the single URL, and a small number of parallel workers.
//
//   node tools/probe-all.mjs                 # everything not checked in 24h
//   node tools/probe-all.mjs --limit 100     # a sample
//   node tools/probe-all.mjs --all           # re-check everything, ignore age

import { openDirectory, Directory } from '../server/directory.js'
import { probeBatch } from '../server/probe.js'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(name)
  return i === -1 ? fallback : (args[i + 1] ?? true)
}

const directory = new Directory(openDirectory(flag('--db', 'data/directory.db')))
const limit = Number(flag('--limit', 5000))
const concurrency = Number(flag('--concurrency', 6))
const maxAgeMs = args.includes('--all') ? 0 : 24 * 60 * 60 * 1000

const before = directory.counts()
console.log(`${before.entries} entries, ${before.probed} checked at least once`)

const started = Date.now()
const tally = { up: 0, blocked: 0, down: 0 }

const results = await probeBatch(directory, {
  limit,
  concurrency,
  maxAgeMs,
  timeoutMs: 10_000,
  onResult: (r, done, total) => {
    tally[r.verdict] = (tally[r.verdict] ?? 0) + 1
    if (done % 25 === 0 || done === total) {
      const secs = Math.round((Date.now() - started) / 1000)
      process.stdout.write(
        `\r${done}/${total}  up ${tally.up}  blocked ${tally.blocked}  down ${tally.down}  ${secs}s   `,
      )
    }
  },
})

console.log('')
console.log(`checked ${results.length} sites in ${Math.round((Date.now() - started) / 1000)}s`)
console.log(`  up      ${tally.up}\tresponded`)
console.log(`  blocked ${tally.blocked}\trefused our request or is onion-only; this says nothing about the business`)
console.log(`  down    ${tally.down}\tdid not resolve or returned an error`)

const worst = results.filter((r) => r.verdict === 'down').slice(0, 15)
if (worst.length) {
  console.log('\nnot responding (first 15):')
  for (const r of worst) console.log(`  ${r.slug}\t${r.detail}`)
}
