// A crawled listing cannot put a javascript: link on the directory (red team M11).
//
// The correction path always ran isSafeUrl. The crawl path did not: the
// Website cell's href went from Monerica's HTML straight into the database and
// out to an <a href>. The listing's author, not the market creator, is the
// attacker here.

import test from 'node:test'
import assert from 'node:assert/strict'
import { parseEntry } from '../server/monerica.js'
import { Directory, openDirectory } from '../server/directory.js'

const page = (website, onion = 'http://abcdefghijklmnop.onion') => `
<html><body><h1>Evil Shop</h1>
<table>
<tr><th scope="row">Name</th><td>Evil Shop</td></tr>
<tr><th scope="row">Website</th><td><a href="${website}">Website</a></td></tr>
<tr><th scope="row">Onion</th><td><a href="${onion}">onion</a></td></tr>
</table></body></html>`

const HOSTILE = [
  'javascript:alert(document.cookie)',
  'JavaScript:alert(1)',
  ' javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'vbscript:msgbox(1)',
  '//evil.test/no-scheme',
]

test('the crawl parser drops any website href that is not http, https or onion', () => {
  for (const href of HOSTILE) {
    const e = parseEntry(page(href), 'https://monerica.com/site/evil-shop')
    assert.equal(e.website, '', href)
    assert.equal(e.name, 'Evil Shop', 'the rest of the listing still parses')
  }
})

test('a hostile onion href is dropped too', () => {
  const e = parseEntry(page('https://ok.test/', 'javascript:alert(1)//.onion'), 'https://monerica.com/site/x')
  assert.equal(e.onion, '')
  assert.equal(e.website, 'https://ok.test/')
})

test('ordinary links survive, with &amp; decoded', () => {
  const e = parseEntry(page('https://shop.test/?a=1&amp;b=2'), 'https://monerica.com/site/x')
  assert.equal(e.website, 'https://shop.test/?a=1&b=2')
  assert.equal(e.onion, 'http://abcdefghijklmnop.onion')
})

test('upsertEntry never stores an unsafe link, whatever the ingest path', () => {
  const dir = new Directory(openDirectory(':memory:'))
  dir.upsertEntry({
    slug: 'evil',
    name: 'Evil',
    website: 'javascript:alert(1)',
    onion: 'javascript:alert(2)',
    sourceUrl: 'javascript:alert(3)',
  })
  const row = dir.db.prepare("SELECT website, onion, source_url FROM entries WHERE slug = 'evil'").get()
  assert.deepEqual({ ...row }, { website: '', onion: '', source_url: '' })
})

test('a row a pre-fix crawl already stored is not served as a link', () => {
  const dir = new Directory(openDirectory(':memory:'))
  dir.upsertEntry({ slug: 'legacy', name: 'Legacy', website: 'https://legacy.test' })
  dir.db.prepare("UPDATE entries SET website = 'javascript:alert(1)' WHERE slug = 'legacy'").run()
  assert.equal(dir.entry('legacy').website, '')
  assert.equal(dir.list({ q: 'Legacy' })[0].website, '')
})
