// Token art. Written from the position of a creator trying to use a logo
// upload as a weapon: a tracking beacon, a script injection, or a way to swap
// what people saw after they bought.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Media, generatedMark, sha256, sniffType } from '../server/media.js'
import { plainPng } from './media-fixtures.mjs'

const REAL_PNG = plainPng()

const dir = () => mkdtempSync(join(tmpdir(), 'xmrpad-media-'))
const ASSET = 'aa'.repeat(32)

// Minimal real headers, which is all the sniffer looks at.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)])
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)])
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(64)])
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(64)])
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
const HTML = Buffer.from('<html><body onload="steal()"></body></html>')

test('type is sniffed from magic bytes, not from a claim', () => {
  assert.equal(sniffType(PNG), 'image/png')
  assert.equal(sniffType(JPEG), 'image/jpeg')
  assert.equal(sniffType(GIF), 'image/gif')
  assert.equal(sniffType(WEBP), 'image/webp')
  assert.equal(sniffType(SVG), 'markup')
  assert.equal(sniffType(HTML), 'markup')
})

test('SVG is refused, because an SVG logo is script on every page it renders on', () => {
  const m = new Media({ dir: dir() })
  assert.throws(
    () => m.store({ assetId: ASSET, kind: 'logo', bytes: SVG }),
    /can execute script/,
  )
})

test('HTML wearing an image extension is refused', () => {
  const m = new Media({ dir: dir() })
  assert.throws(() => m.store({ assetId: ASSET, kind: 'logo', bytes: HTML }), /markup|not a PNG/)
})

test('a file lying about its own type is refused', () => {
  const m = new Media({ dir: dir() })
  assert.throws(
    () => m.store({ assetId: ASSET, kind: 'logo', bytes: PNG, declaredType: 'image/jpeg' }),
    /claims to be image\/jpeg but its contents are image\/png/,
  )
})

test('oversized art is refused rather than silently cropped', () => {
  const m = new Media({ dir: dir() })
  const huge = Buffer.concat([PNG, Buffer.alloc(300_000)])
  assert.throws(() => m.store({ assetId: ASSET, kind: 'logo', bytes: huge }), /must be under/)
})

test('an empty upload is refused', () => {
  const m = new Media({ dir: dir() })
  assert.throws(() => m.store({ assetId: ASSET, kind: 'logo', bytes: Buffer.alloc(0) }), /empty/)
})

test('an unknown media kind is refused', () => {
  const m = new Media({ dir: dir() })
  assert.throws(() => m.store({ assetId: ASSET, kind: 'hero', bytes: PNG }), /not a media kind/)
})

test('stored art hashes the bytes we hold, so the commitment covers the art', () => {
  const m = new Media({ dir: dir() })
  const stored = m.store({ assetId: ASSET, kind: 'logo', bytes: REAL_PNG })
  // A PNG with nothing to strip is stored exactly as uploaded.
  assert.equal(stored.sha256, sha256(REAL_PNG))

  const read = m.read(ASSET, 'logo')
  assert.equal(sha256(read.bytes), stored.sha256, 'what we serve must be what we hashed')
})

// The network is a stub: a resolver answering a public address, and a
// transport standing in for the https connection (media-ssrf.test.js covers
// the address rules).
const resolver = async () => [{ address: '93.184.216.34', family: 4 }]
const reply = (body, headers = {}) => ({
  statusCode: 200,
  headers,
  destroy() {},
  async *[Symbol.asyncIterator]() {
    yield body
  },
})

test('a creator URL is fetched once by the server and then served by us', async () => {
  let fetches = 0
  const m = new Media({
    dir: dir(),
    lookup: resolver,
    transport: async () => {
      fetches++
      return reply(REAL_PNG, { 'content-length': String(REAL_PNG.length) })
    },
  })

  const stored = await m.ingestUrl({ assetId: ASSET, kind: 'logo', url: 'https://creator.test/l.png' })
  assert.equal(fetches, 1)
  assert.equal(stored.sha256, sha256(REAL_PNG))

  // The point of the whole design: reading it again never touches their host.
  m.read(ASSET, 'logo')
  m.read(ASSET, 'logo')
  assert.equal(fetches, 1, 'a visitor must never cause a request to the creator server')
})

test('swapping the file behind the URL cannot change what we serve', async () => {
  let body = REAL_PNG
  const m = new Media({ dir: dir(), lookup: resolver, transport: async () => reply(body) })
  const first = await m.ingestUrl({ assetId: ASSET, kind: 'logo', url: 'https://creator.test/l.png' })

  // The creator replaces the file at that address after launch.
  body = Buffer.concat([JPEG, Buffer.from('something else entirely')])

  const served = m.read(ASSET, 'logo')
  assert.equal(sha256(served.bytes), first.sha256, 'a post-launch swap must not reach anyone')
})

test('a non-https address is refused', async () => {
  const m = new Media({ dir: dir(), lookup: resolver, transport: async () => reply(REAL_PNG) })
  for (const url of ['javascript:alert(1)', 'data:image/png;base64,AAAA', 'file:///etc/passwd', 'http://creator.test/l.png', '']) {
    await assert.rejects(
      () => m.ingestUrl({ assetId: ASSET, kind: 'logo', url }),
      /must be https/,
      `${url} must be refused`,
    )
  }
})

test('a fetch failure is reported, not swallowed', async () => {
  const m = new Media({
    dir: dir(),
    lookup: resolver,
    transport: async () => {
      throw new Error('ECONNRESET')
    },
  })
  await assert.rejects(
    () => m.ingestUrl({ assetId: ASSET, kind: 'logo', url: 'https://gone.test/l.png' }),
    /could not be fetched: ECONNRESET/,
  )
})

test('an oversized remote image is refused before the body is read', async () => {
  let read = false
  const m = new Media({
    dir: dir(),
    lookup: resolver,
    transport: async () => ({
      statusCode: 200,
      headers: { 'content-length': '9999999' },
      destroy() {},
      async *[Symbol.asyncIterator]() {
        read = true
        yield REAL_PNG
      },
    }),
  })
  await assert.rejects(
    () => m.ingestUrl({ assetId: ASSET, kind: 'logo', url: 'https://creator.test/big.png' }),
    /over the limit/,
  )
  assert.equal(read, false, 'the body should not be downloaded once the size is known to be too big')
})

// ---------------------------------------------------------------- generated

test('a creator with no art still gets a unique, deterministic mark', () => {
  const a = generatedMark(ASSET)
  const b = generatedMark(ASSET)
  const other = generatedMark('bb'.repeat(32))

  assert.equal(a, b, 'the same token always renders the same mark')
  assert.notEqual(a, other, 'different tokens look different')
  assert.match(a, /^<svg /)
  assert.ok(a.length < 4_000, 'a generated mark costs almost nothing to serve')
})

test('the generated mark is built from the asset id, so it cannot be swapped', () => {
  // It IS the identity rendered. There is no stored file to replace.
  const mark = generatedMark('cc'.repeat(32))
  assert.ok(mark.includes('<rect'), 'it draws something')
  assert.ok(!mark.includes('<script'), 'and never anything executable')
  assert.ok(!mark.includes('href'), 'and never anything that fetches')
})

test('generated marks differ across many ids', () => {
  const seen = new Set()
  for (let i = 0; i < 200; i++) {
    seen.add(generatedMark(crypto.randomBytes(32).toString('hex')))
  }
  assert.ok(seen.size > 190, `only ${seen.size} distinct marks from 200 ids`)
})
