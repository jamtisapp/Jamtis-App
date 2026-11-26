// Seeds the directory from Monerica.
//
// Polite by construction: Monerica's robots.txt allows everything outside its
// admin routes, and this crawler still identifies itself, fetches serially with
// a delay, caches every page on disk so a re-run costs the site nothing, and
// stops on the first sign it is being rate limited.
//
//   node tools/monerica-crawl.mjs            # full crawl (about 1,800 pages)
//   node tools/monerica-crawl.mjs --limit 40 # a sample
//   node tools/monerica-crawl.mjs --refresh  # ignore the disk cache

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { openDirectory, Directory } from '../server/directory.js'
import { parseEntry, parseSitemap, isEntryUrl } from '../server/monerica.js'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(name)
  return i === -1 ? fallback : args[i + 1] ?? true
}

const LIMIT = Number(flag('--limit', Infinity))
const REFRESH = args.includes('--refresh')
const DELAY_MS = Number(flag('--delay', 400))
const CACHE = 'data/monerica-cache'
const UA = 'xmrpad-directory/0.1 (mirrors monerica.com with community corrections; contact via the site)'

mkdirSync(CACHE, { recursive: true })
const db = openDirectory(flag('--db', 'data/directory.db'))
const dir = new Directory(db)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function get(url, cacheKey) {
  const file = join(CACHE, `${cacheKey}.html`)
  if (!REFRESH && existsSync(file)) return { html: readFileSync(file, 'utf8'), cached: true }
  const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html,application/xml' } })
  if (res.status === 429 || res.status === 503) {
    throw new Error(`the site asked us to slow down (HTTP ${res.status}); stopping rather than hammering it`)
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const html = await res.text()
  writeFileSync(file, html)
  await sleep(DELAY_MS)
  return { html, cached: false }
}

console.log('fetching sitemap…')
const { html: sitemap } = await get('https://monerica.com/sitemap.xml', 'sitemap')
const urls = parseSitemap(sitemap).filter(isEntryUrl)
console.log(`${urls.length} entry pages in the sitemap`)

let stored = 0
let skipped = 0
let failed = 0
const take = urls.slice(0, LIMIT === Infinity ? urls.length : LIMIT)

for (const [i, url] of take.entries()) {
  const slug = (/\/site\/([a-z0-9-]+)/i.exec(url) ?? [])[1]
  if (!slug) {
    skipped++
    continue
  }
  try {
    const { html, cached } = await get(url, slug)
    const entry = parseEntry(html, url)
    if (!entry.name) {
      skipped++
      console.warn(`skipped ${slug}: no name parsed, refusing to store a half-read row`)
      continue
    }
    dir.upsertEntry(entry)
    stored++
    if (i % 50 === 0 || !cached) {
      process.stdout.write(`\r${i + 1}/${take.length} stored=${stored} skipped=${skipped} failed=${failed}   `)
    }
  } catch (err) {
    failed++
    console.warn(`\n${slug}: ${err.message}`)
    if (/slow down/.test(err.message)) break
  }
}

console.log('')
console.log(`done. stored=${stored} skipped=${skipped} failed=${failed}`)
console.log(dir.counts())
