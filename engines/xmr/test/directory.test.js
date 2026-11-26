// Directory: parsing, the correction workflow, and staleness.
//
// The parser is tested against a saved fixture rather than the live site, so a
// change on monerica.com shows up as a crawl failure, not as a silently wrong
// test.

import test from 'node:test'
import assert from 'node:assert/strict'
import { parseEntry, parseSitemap, isEntryUrl } from '../server/monerica.js'
import { Directory, openDirectory, staleness, isSafeUrl } from '../server/directory.js'

const FIXTURE = `
<html><head>
<meta http-equiv="onion-location" content="http://67w4f46nfrfigohl4ypgpo7cjnftl57rorha3zmn4xkll5jvmi6mi4qd.onion/site/example-shop">
</head><body>
<h1 class="mb-3 multi-line-text">Example Shop</h1>
<nav aria-label="breadcrumb"><ol class="breadcrumb">
<li class="breadcrumb-item"><a href="/">Home</a></li>
<li class="breadcrumb-item"><a href="/businesses">Businesses</a></li>
<li class="breadcrumb-item"><a href="/businesses/digital">Digital Goods/ Services</a></li>
<li class="breadcrumb-item" aria-current="page">Example Shop</li>
</ol></nav>
<table class="entry-meta-table"><tbody>
<tr><th scope="row">Name</th><td><span class="">Example Shop</span></td></tr>
<tr><th scope="row">Status</th><td> &#9989; Verified</td></tr>
<tr><th scope="row">Website</th><td><a class="multi-line-text" href="https://example-shop.test/" target="_blank">https://example-shop.test/</a></td></tr>
<tr><th scope="row">Onion</th><td><a href="http://abcdefghijklmnop.onion">abcdefghijklmnop.onion</a></td></tr>
<tr><th scope="row">Founded</th><td>2017-06-28</td></tr>
<tr><th scope="row">Added On</th><td>2026-03-07</td></tr>
<tr><th scope="row">Last Updated</th><td>2026-07-30</td></tr>
</tbody></table>
<div class="entry-section"><h3>Description</h3><p class="mb-0">Sells things for XMR &amp; nothing else</p></div>
<div class="entry-section entry-kyc-policy"><strong>KYC Policy:</strong> Guaranteed No KYC </div>
<input type="hidden" name="directoryEntryId" value="1809">
</body></html>`

test('an entry page parses into every field the directory stores', () => {
  const e = parseEntry(FIXTURE, 'https://monerica.com/site/example-shop')
  assert.equal(e.slug, 'example-shop')
  assert.equal(e.name, 'Example Shop')
  assert.equal(e.website, 'https://example-shop.test/')
  assert.equal(e.category, 'Businesses')
  assert.equal(e.subcategory, 'Digital Goods/ Services')
  assert.equal(e.description, 'Sells things for XMR & nothing else')
  assert.equal(e.kycPolicy, 'Guaranteed No KYC')
  assert.equal(e.founded, '2017-06-28')
  assert.equal(e.sourceAdded, '2026-03-07')
  assert.equal(e.sourceUpdated, '2026-07-30')
  assert.equal(e.sourceId, '1809')
})

test('status emoji survive as characters, not as raw entities', () => {
  const e = parseEntry(FIXTURE, 'https://monerica.com/site/example-shop')
  assert.equal(e.status, '✅ Verified')
  assert.ok(!e.status.includes('&#'))
})

test("the source's own onion mirror is never stored as the listing's onion", () => {
  const e = parseEntry(FIXTURE, 'https://monerica.com/site/example-shop')
  assert.equal(e.onion, 'http://abcdefghijklmnop.onion')
  assert.ok(
    !e.onion.includes('67w4f46nfrfigohl4ypgpo7cjnftl57rorha3zmn4xkll5jvmi6mi4qd'),
    'that address is the directory\'s own onion mirror and belongs to nobody on this listing',
  )

  const noOnionRow = FIXTURE.replace(/<tr><th scope="row">Onion<\/th>[\s\S]*?<\/tr>/, '')
  assert.equal(parseEntry(noOnionRow, 'https://monerica.com/site/x').onion, '')
})

test('a page that cannot be parsed yields no name, which the crawler refuses', () => {
  assert.equal(parseEntry('<html><body>nothing here</body></html>', '/site/x').name, '')
})

test('sitemap parsing picks out entry pages only', () => {
  const xml = `<urlset>
    <url><loc>https://monerica.com/</loc></url>
    <url><loc>https://monerica.com/utilities/faucets</loc></url>
    <url><loc>https://monerica.com/site/example-shop</loc></url>
  </urlset>`
  const urls = parseSitemap(xml)
  assert.equal(urls.length, 3)
  assert.deepEqual(urls.filter(isEntryUrl), ['https://monerica.com/site/example-shop'])
})

// ---------- the correction workflow ----------

function fixture() {
  const dir = new Directory(openDirectory(':memory:'))
  dir.upsertEntry(parseEntry(FIXTURE, 'https://monerica.com/site/example-shop'))
  return dir
}

test('a submitted correction is pending, and changes nothing until reviewed', () => {
  const dir = fixture()
  const before = dir.entry('example-shop')
  const s = dir.submit({
    slug: 'example-shop',
    field: 'website',
    newValue: 'https://moved-here.test',
    evidenceUrl: 'https://example-shop.test/announcement',
    submitter: 'someone',
  })
  assert.equal(s.status, 'pending')
  const after = dir.entry('example-shop')
  assert.equal(after.website, before.website, 'a pending correction must not be applied')
  assert.equal(after.pendingCorrections, 1)
})

test('an accepted correction becomes an override that keeps the original visible', () => {
  const dir = fixture()
  const s = dir.submit({
    slug: 'example-shop',
    field: 'website',
    newValue: 'https://moved-here.test',
    submitter: 'someone',
  })
  dir.review({ id: s.id, decision: 'accepted', reviewer: 'op' })
  const entry = dir.entry('example-shop')
  assert.equal(entry.website, 'https://moved-here.test')
  assert.equal(entry.correctedFields.length, 1)
  assert.equal(entry.correctedFields[0].was, 'https://example-shop.test/')
  // Who sent it is the reviewer's to know, never the public's.
  assert.equal('submitter' in entry.correctedFields[0], false)
  assert.ok(!JSON.stringify(entry).includes('someone'))
})

test('a rejected correction changes nothing', () => {
  const dir = fixture()
  const s = dir.submit({ slug: 'example-shop', field: 'name', newValue: 'Nonsense' })
  dir.review({ id: s.id, decision: 'rejected', reviewer: 'op', reviewNote: 'no evidence' })
  assert.equal(dir.entry('example-shop').name, 'Example Shop')
  assert.equal(dir.entry('example-shop').correctedFields.length, 0)
})

test('a correction cannot be reviewed twice', () => {
  const dir = fixture()
  const s = dir.submit({ slug: 'example-shop', field: 'name', newValue: 'Another Name' })
  dir.review({ id: s.id, decision: 'accepted' })
  assert.throws(() => dir.review({ id: s.id, decision: 'rejected' }), /already accepted/)
})

test('the newest accepted correction wins', () => {
  const dir = fixture()
  const a = dir.submit({ slug: 'example-shop', field: 'name', newValue: 'First' })
  dir.review({ id: a.id, decision: 'accepted' })
  const b = dir.submit({ slug: 'example-shop', field: 'name', newValue: 'Second' })
  dir.review({ id: b.id, decision: 'accepted' })
  assert.equal(dir.entry('example-shop').name, 'Second')
})

test('corrections are refused for unknown entries, unknown fields and empty values', () => {
  const dir = fixture()
  assert.throws(() => dir.submit({ slug: 'nope', field: 'name', newValue: 'x' }), /no such directory entry/)
  assert.throws(
    () => dir.submit({ slug: 'example-shop', field: 'crawled_at', newValue: 'x' }),
    /not a field this directory accepts/,
  )
  assert.throws(() => dir.submit({ slug: 'example-shop', field: 'name', newValue: '   ' }), /needs a new value/)
})

test('a website correction must be a real http or onion address', () => {
  const dir = fixture()
  assert.throws(
    () => dir.submit({ slug: 'example-shop', field: 'website', newValue: 'javascript:alert(1)' }),
    /must be an http, https or onion address/,
  )
  assert.throws(
    () => dir.submit({ slug: 'example-shop', field: 'name', newValue: 'Fine', evidenceUrl: 'javascript:alert(1)' }),
    /evidence link must be/,
  )
  assert.ok(isSafeUrl('https://ok.test/page'))
  assert.ok(isSafeUrl('abcdefghijklmnop.onion'))
  assert.ok(!isSafeUrl('data:text/html,<script>'))
})

// ---------- liveness and staleness ----------

test('a probe result is recorded and surfaces on the entry', () => {
  const dir = fixture()
  assert.equal(dir.entry('example-shop').liveness, null)
  dir.recordProbe({
    slug: 'example-shop',
    url: 'https://example-shop.test/',
    ok: true,
    httpStatus: 200,
    ms: 120,
  })
  const l = dir.entry('example-shop').liveness
  assert.equal(l.ok, true)
  assert.equal(l.httpStatus, 200)
})

test('an unchecked entry is never reported as fine', () => {
  const s = staleness({ sourceUpdated: new Date().toISOString().slice(0, 10), liveness: null })
  assert.equal(s.stale, true)
  assert.match(s.reasons.join(' '), /never been checked/)
})

test('a failing check and an old source date are both called out', () => {
  const now = Date.now()
  const s = staleness(
    {
      sourceUpdated: '2019-01-01',
      liveness: { ok: false, detail: 'ENOTFOUND', checkedAt: now },
    },
    now,
  )
  assert.equal(s.stale, true)
  assert.equal(s.reasons.length, 2)
  assert.match(s.reasons.join(' '), /last updated this \d+ days ago/)
  assert.match(s.reasons.join(' '), /last check failed/)
})

test('a recently updated, currently responding entry is not stale', () => {
  const now = Date.now()
  const recent = new Date(now - 10 * 86400_000).toISOString().slice(0, 10)
  const s = staleness(
    { sourceUpdated: recent, liveness: { ok: true, httpStatus: 200, checkedAt: now - 3600_000 } },
    now,
  )
  assert.equal(s.stale, false)
  assert.deepEqual(s.reasons, [])
})

test('entries needing a probe come back oldest first', () => {
  const dir = fixture()
  dir.upsertEntry({ slug: 'b', name: 'B', website: 'https://b.test' })
  const due = dir.needProbing(10)
  assert.equal(due.length, 2, 'neither has ever been probed')
  dir.recordProbe({ slug: 'b', url: 'https://b.test', ok: true, httpStatus: 200 })
  const after = dir.needProbing(10)
  assert.deepEqual(
    after.map((r) => r.slug),
    ['example-shop'],
    'a just-checked entry is not due again immediately',
  )
})
