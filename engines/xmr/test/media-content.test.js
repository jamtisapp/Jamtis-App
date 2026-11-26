// Art uploaded before its project exists: content-addressed, so the name is
// the commitment and the file behind a launched project can never change.

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Media, sha256 } from '../server/media.js'
import { normaliseIdentity } from '../server/identity.js'
import { plainPng } from './media-fixtures.mjs'

const dir = () => mkdtempSync(join(tmpdir(), 'xmrpad-media-content-'))

test('an upload is stored under the hash of its stripped bytes', () => {
  const m = new Media({ dir: dir() })
  const out = m.storeContent({ kind: 'logo', bytes: plainPng() })
  assert.equal(out.url, `/media/${out.sha256}.png`)
  const back = m.readContent(`${out.sha256}.png`)
  assert.equal(back.type, 'image/png')
  assert.equal(sha256(back.bytes), out.sha256)
})

test('readContent refuses any name that is not <sha256>.<ext>', () => {
  const m = new Media({ dir: dir() })
  for (const bad of ['../x.png', 'a.png', `${'a'.repeat(64)}.svg`, `${'a'.repeat(64)}.png/..`, '']) {
    assert.equal(m.readContent(bad), null)
  }
})

test('markup is refused by the content store too', () => {
  const m = new Media({ dir: dir() })
  assert.throws(() => m.storeContent({ kind: 'logo', bytes: Buffer.from('<svg><script>1</script></svg>') }), /can execute script/)
})

test('identity accepts a stored /media/ name and pins its hash to the name', () => {
  const h = 'ab'.repeat(32)
  assert.deepEqual(normaliseIdentity({ logo: { url: `/media/${h}.webp` } }).logo, { url: `/media/${h}.webp`, sha256: h })
  assert.throws(() => normaliseIdentity({ logo: { url: `/media/${h}.webp`, sha256: 'cd'.repeat(32) } }), /does not match/)
  assert.throws(() => normaliseIdentity({ logo: { url: '/media/../../etc/passwd' } }), /http, https or \.onion/)
})
