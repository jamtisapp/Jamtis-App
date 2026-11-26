// Art metadata stripping (server/media.js stripMetadata), from the position
// of a creator who uploads a phone photo with GPS in it, and of one who
// uploads a polyglot (an image that is also a ZIP or an HTML page), a file
// that lies about its type, or a header built to blow up a decoder.

import test from 'node:test'
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MEDIA_KINDS, Media, sha256, stripMetadata } from '../server/media.js'
import {
  ADOBE, ALPH, DHT, DQT, GIF_FRAME, GIF_GCE, GPS, NETSCAPE, PNG_SIG, SECRET, SOS_HEAD, XMP,
  animatedWebp, gifApp, gifComment, gifHeader, gifWithMetadata, idatFor, ihdr, jfifApp0, jpegScans,
  jpegWithMetadata, plainPng, pngChunk, pngChunks, pngWithMetadata, riff, scanBytes, seg, sof0, vp8l, vp8x,
  webpFile, webpWithMetadata,
} from './media-fixtures.mjs'

const LOGO = MEDIA_KINDS.logo
const ASSET = 'ab'.repeat(32)
const dir = () => mkdtempSync(join(tmpdir(), 'xmrpad-strip-'))
const noLeak = (bytes, what) => {
  for (const s of [SECRET, GPS, 'Exif\0\0', 'xmpmeta', 'GPSLatitude', 'Photoshop', 'ICC_PROFILE']) {
    assert.ok(!bytes.includes(Buffer.from(s, 'latin1')), `${what} still carries ${JSON.stringify(s)}`)
  }
}
const refuse = (bytes, type, re, limits = LOGO) => assert.throws(() => stripMetadata(bytes, type, limits), re)

// ---------------------------------------------------------------- PNG

test('V-ART1 PNG: text, XMP, EXIF/GPS, time, ICC and unknown chunks are dropped; IDAT is byte-identical', () => {
  const input = pngWithMetadata()
  const out = stripMetadata(input, 'image/png', LOGO)
  assert.deepEqual(pngChunks(out.bytes).map(([t]) => t), ['IHDR', 'gAMA', 'sRGB', 'IDAT', 'IDAT', 'IEND'])
  assert.deepEqual(out.removed.sort(), ['eXIf', 'iCCP', 'iTXt', 'prVt', 'tEXt', 'tEXt', 'tIME', 'zTXt'].sort())
  noLeak(out.bytes, 'stripped PNG')
  const idat = (b) => Buffer.concat(pngChunks(b).filter(([t]) => t === 'IDAT').map(([, d]) => d))
  assert.ok(idat(out.bytes).equals(idat(input)), 'pixel data must be byte-identical')
  assert.ok(out.pixelData.equals(idat(input)))
  assert.equal(zlib.inflateSync(idat(out.bytes)).length, 3 * (1 + 3 * 4), 'the kept image data still inflates to every row')
  assert.equal(out.width, 4)
  assert.equal(out.height, 3)
  // Stripping is idempotent: a clean file comes back unchanged.
  assert.ok(stripMetadata(out.bytes, 'image/png', LOGO).bytes.equals(out.bytes))
  assert.ok(stripMetadata(plainPng(), 'image/png', LOGO).bytes.equals(plainPng()))
})

test('V-ART2 PNG polyglots and malformed files are refused, not repaired', () => {
  const good = plainPng()
  refuse(Buffer.concat([good, Buffer.from('<html><script>steal()</script></html>')]), 'image/png', /after IEND/)
  refuse(Buffer.concat([good, Buffer.from([0])]), 'image/png', /after IEND/)
  refuse(good.subarray(0, good.length - 5), 'image/png', /truncated|past the end|before IEND/)
  const flipped = Buffer.from(good)
  flipped[40] ^= 1
  refuse(flipped, 'image/png', /CRC/)
  const [i1, i2] = idatFor(4, 3)
  refuse(Buffer.concat([PNG_SIG, i1, ihdr(4, 3), i2, pngChunk('IEND')]), 'image/png', /first chunk must be IHDR/)
  refuse(Buffer.concat([PNG_SIG, ihdr(4, 3), i1, pngChunk('tEXt', Buffer.from('a\0b')), i2, pngChunk('IEND')]), 'image/png', /consecutive/)
  refuse(Buffer.concat([PNG_SIG, ihdr(4, 3), pngChunk('ABCD', Buffer.from('x')), i1, i2, pngChunk('IEND')]), 'image/png', /unknown critical chunk/)
  refuse(Buffer.concat([PNG_SIG, ihdr(4, 3), ihdr(4, 3), i1, i2, pngChunk('IEND')]), 'image/png', /more than one IHDR/)
  refuse(Buffer.concat([PNG_SIG, ihdr(4, 3, 8, 3), i1, i2, pngChunk('IEND')]), 'image/png', /palette image needs PLTE/)
  refuse(Buffer.concat([PNG_SIG, ihdr(4, 3, 3, 2), i1, i2, pngChunk('IEND')]), 'image/png', /colour type or bit depth/)
  refuse(Buffer.concat([PNG_SIG, ihdr(4, 3), pngChunk('IEND')]), 'image/png', /no IDAT/)
  // A chunk whose length runs off the end of the file.
  const lie = Buffer.from(good)
  lie.writeUInt32BE(0x7ffffff0, 8 + 25)
  refuse(lie, 'image/png', /past the end/)
})

test('V-ART3 a decompression-bomb-shaped PNG header is refused from the header alone', () => {
  const [i1, i2] = idatFor(4, 3)
  for (const [w, h] of [[100_000, 100_000], [65_535, 1], [1, 513], [0x7fffffff, 0x7fffffff]]) {
    refuse(Buffer.concat([PNG_SIG, ihdr(w, h), i1, i2, pngChunk('IEND')]), 'image/png', /at most 512x512|out of range/)
  }
  refuse(Buffer.concat([PNG_SIG, ihdr(0, 3), i1, i2, pngChunk('IEND')]), 'image/png', /zero width/)
  // Banner limits are their own.
  assert.equal(stripMetadata(Buffer.concat([PNG_SIG, ihdr(1500, 500), i1, i2, pngChunk('IEND')]), 'image/png', MEDIA_KINDS.banner).width, 1500)
})

// ---------------------------------------------------------------- JPEG

test('V-ART4 JPEG: EXIF/GPS, XMP, ICC, IPTC, comments and the JFIF thumbnail are dropped; the scan is byte-identical', () => {
  const input = jpegWithMetadata()
  const out = stripMetadata(input, 'image/jpeg', LOGO)
  noLeak(out.bytes, 'stripped JPEG')
  assert.ok(jpegScans(out.bytes).equals(jpegScans(input)), 'entropy-coded data must be byte-identical')
  assert.ok(out.pixelData.equals(jpegScans(input)))
  assert.deepEqual(out.removed, ['APP0 thumbnail', 'APP1', 'APP1', 'APP2', 'APP13', 'COM'])
  // JFIF kept without its thumbnail, Adobe kept (decoding needs it).
  assert.ok(out.bytes.subarray(2, 20).equals(Buffer.concat([Buffer.from([0xff, 0xe0, 0, 16]), Buffer.from('JFIF\0', 'latin1'), Buffer.from([1, 2, 1, 0, 72, 0, 72, 0, 0])])))
  assert.ok(out.bytes.includes(ADOBE))
  assert.deepEqual([out.width, out.height], [64, 48])
  assert.ok(stripMetadata(out.bytes, 'image/jpeg', LOGO).bytes.equals(out.bytes), 'idempotent')
})

test('V-ART5 a JPEG+ZIP polyglot, a truncated JPEG and malformed segments are refused', () => {
  const good = jpegWithMetadata()
  const zip = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(26), Buffer.from('payload.html<script>')])
  refuse(Buffer.concat([good, zip]), 'image/jpeg', /after EOI/)
  refuse(good.subarray(0, good.length - 2), 'image/jpeg', /past the end|ends before EOI/)
  refuse(good.subarray(0, 30), 'image/jpeg', /past the end|truncated|ends/)
  const pre = Buffer.from([0xff, 0xd8])
  refuse(Buffer.concat([pre, Buffer.from([0xff, 0xe1, 0xff, 0xff]), Buffer.alloc(10)]), 'image/jpeg', /past the end/)
  refuse(Buffer.concat([pre, Buffer.from([0xff, 0xe1, 0x00, 0x01])]), 'image/jpeg', /past the end/)
  refuse(Buffer.concat([pre, DQT, SOS_HEAD, scanBytes(), Buffer.from([0xff, 0xd9])]), 'image/jpeg', /before the frame header/)
  refuse(Buffer.concat([pre, DQT, sof0(8, 8), sof0(8, 8), DHT, SOS_HEAD, scanBytes(), Buffer.from([0xff, 0xd9])]), 'image/jpeg', /more than one frame/)
  refuse(Buffer.concat([pre, DQT, sof0(4000, 3000), DHT, SOS_HEAD, scanBytes(), Buffer.from([0xff, 0xd9])]), 'image/jpeg', /at most 512x512/)
  refuse(Buffer.concat([pre, DQT, sof0(8, 0), DHT, SOS_HEAD, scanBytes(), Buffer.from([0xff, 0xd9])]), 'image/jpeg', /zero/)
  refuse(Buffer.concat([pre, DQT, sof0(8, 8), DHT, Buffer.from([0xff, 0xd9])]), 'image/jpeg', /no scan/)
  refuse(Buffer.concat([pre, seg(0xdc, Buffer.from([0, 8])), Buffer.from([0xff, 0xd9])]), 'image/jpeg', /unsupported marker/)
  refuse(Buffer.concat([pre, jfifApp0(), Buffer.from([0x12])]), 'image/jpeg', /expected a marker/)
})

// ---------------------------------------------------------------- WebP

test('V-ART6 WebP: ICCP, EXIF, XMP and unknown chunks dropped, VP8X flags cleared, RIFF size rewritten; ALPH and VP8L byte-identical', () => {
  const input = webpWithMetadata()
  const out = stripMetadata(input, 'image/webp', LOGO)
  noLeak(out.bytes, 'stripped WebP')
  assert.deepEqual(out.removed, ['ICCP', 'EXIF', 'XMP', 'ZZZZ'])
  assert.equal(out.bytes.readUInt32LE(4), out.bytes.length - 8, 'RIFF size fixed')
  assert.equal(out.bytes.toString('latin1', 12, 16), 'VP8X')
  assert.equal(out.bytes[20], 0x10, 'only the alpha flag is left')
  assert.ok(out.bytes.includes(ALPH) && out.bytes.includes(vp8l(32, 16)))
  assert.deepEqual([out.width, out.height], [32, 16])
  assert.ok(stripMetadata(out.bytes, 'image/webp', LOGO).bytes.equals(out.bytes), 'idempotent')

  const anim = stripMetadata(animatedWebp(), 'image/webp', LOGO)
  noLeak(anim.bytes, 'stripped animated WebP')
  assert.deepEqual(anim.removed, ['ANMF/ZZZZ', 'EXIF'])
  assert.equal(anim.bytes[20], 0x02, 'animation flag kept, EXIF flag cleared')
  assert.ok(anim.bytes.includes(vp8l(16, 16)) && anim.bytes.includes(Buffer.concat([ALPH, vp8l(16, 16, 9)])))

  const simple = webpFile([vp8l(8, 8)])
  assert.ok(stripMetadata(simple, 'image/webp', LOGO).bytes.equals(simple))
})

test('V-ART7 WebP with appended data, a lying RIFF size, extra chunks or a huge canvas is refused', () => {
  const good = webpWithMetadata()
  refuse(Buffer.concat([good, Buffer.from('<html>')]), 'image/webp', /RIFF size does not match/)
  refuse(good.subarray(0, good.length - 4), 'image/webp', /RIFF size does not match/)
  const fixedSize = (b) => {
    b.writeUInt32LE(b.length - 8, 4)
    return b
  }
  refuse(fixedSize(Buffer.concat([webpFile([vp8l(8, 8)]), riff('EXIF', Buffer.from(SECRET))])), 'image/webp', /simple WebP holds exactly one/)
  refuse(webpFile([vp8x(20_000, 20_000, 0), vp8l(8, 8)]), 'image/webp', /at most 512x512/)
  refuse(webpFile([vp8x(8, 8, 0), vp8l(16, 16)]), 'image/webp', /does not match the canvas/)
  refuse(webpFile([vp8x(8, 8, 0)]), 'image/webp', /missing/)
  refuse(webpFile([vp8x(8, 8, 0), vp8l(8, 8), vp8l(8, 8)]), 'image/webp', /missing or repeated/)
  refuse(webpFile([riff('EXIF', Buffer.from('x')), vp8l(8, 8)]), 'image/webp', /unexpected first chunk/)
  const lie = webpFile([vp8x(8, 8, 0), vp8l(8, 8)])
  lie.writeUInt32LE(9999, 16)
  refuse(lie, 'image/webp', /runs past/)
})

// ---------------------------------------------------------------- GIF

test('V-ART8 GIF: comments and application extensions dropped, NETSCAPE loop kept, frames byte-identical; trailing data refused', () => {
  const input = gifWithMetadata()
  const out = stripMetadata(input, 'image/gif', LOGO)
  noLeak(out.bytes, 'stripped GIF')
  assert.deepEqual(out.removed, ['COMMENT', 'APPLICATION XMP DataXMP', 'COMMENT'])
  assert.ok(out.bytes.equals(Buffer.concat([gifHeader(), NETSCAPE, GIF_GCE, GIF_FRAME, GIF_GCE, GIF_FRAME, Buffer.from([0x3b])])))
  assert.ok(out.pixelData.equals(Buffer.concat([GIF_FRAME, GIF_FRAME])))
  assert.ok(stripMetadata(out.bytes, 'image/gif', LOGO).bytes.equals(out.bytes), 'idempotent')

  refuse(Buffer.concat([input, Buffer.from('PK\x03\x04', 'latin1')]), 'image/gif', /after the trailer/)
  refuse(input.subarray(0, input.length - 1), 'image/gif', /before the trailer/)
  refuse(Buffer.concat([gifHeader(), GIF_FRAME.subarray(0, 12)]), 'image/gif', /past the end|truncated/)
  refuse(Buffer.concat([gifHeader(60_000, 60_000), GIF_FRAME, Buffer.from([0x3b])]), 'image/gif', /at most 512x512/)
  refuse(Buffer.concat([gifHeader(), Buffer.from([0x2c, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0, 2, 2, 0x44, 1, 0]), Buffer.from([0x3b])]), 'image/gif', /at most 512x512/)
  refuse(Buffer.concat([gifHeader(), Buffer.from([0x3b])]), 'image/gif', /no frames/)
  refuse(Buffer.concat([gifHeader(), Buffer.from([0x21, 0x99, 0]), GIF_FRAME, Buffer.from([0x3b])]), 'image/gif', /unknown extension/)
  // An application block other than the loop count is dropped even when it is called NETSCAPE-ish.
  const odd = stripMetadata(Buffer.concat([gifHeader(), gifApp('NETSCAPE2.1', SECRET), gifComment(XMP), GIF_FRAME, Buffer.from([0x3b])]), 'image/gif', LOGO)
  noLeak(odd.bytes, 'GIF with odd app block')
})

// ---------------------------------------------------------------- store()

test('V-ART9 file-type spoofing: magic bytes decide, and a mismatched declared type or file name is refused', () => {
  const m = new Media({ dir: dir() })
  const png = pngWithMetadata()
  assert.throws(() => m.store({ assetId: ASSET, kind: 'logo', bytes: png, declaredType: 'image/jpeg' }), /claims to be image\/jpeg/)
  assert.throws(() => m.store({ assetId: ASSET, kind: 'logo', bytes: png, filename: 'logo.gif' }), /named \.gif but its contents are image\/png/)
  assert.throws(() => m.store({ assetId: ASSET, kind: 'logo', bytes: png, filename: 'logo.png.html' }), /named \.html/)
  assert.throws(() => m.store({ assetId: ASSET, kind: 'logo', bytes: png, filename: 'logo' }), /named \.\(none\)/)
  assert.throws(() => m.store({ assetId: ASSET, kind: 'logo', bytes: Buffer.from('<svg onload="x()"></svg>'), filename: 'logo.png' }), /can execute script/)
  assert.throws(() => m.store({ assetId: ASSET, kind: 'logo', bytes: Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), png]), filename: 'logo.png' }), /not a PNG, JPEG, WebP or GIF/)
  assert.throws(() => m.store({ assetId: ASSET, kind: 'logo', bytes: Buffer.concat([jpegWithMetadata(), Buffer.from('PK\x03\x04', 'latin1')]) }), /after EOI/)
  const ok = m.store({ assetId: ASSET, kind: 'logo', bytes: jpegWithMetadata(), filename: 'Photo.JPG' })
  assert.equal(ok.type, 'image/jpeg')
})

test('store() keeps only the stripped bytes, hashes them and serves exactly them', () => {
  const m = new Media({ dir: dir() })
  for (const [i, [bytes, type]] of [[pngWithMetadata(), 'image/png'], [jpegWithMetadata(), 'image/jpeg'], [webpWithMetadata(), 'image/webp'], [gifWithMetadata(), 'image/gif']].entries()) {
    const assetId = String(i).repeat(64)
    const stored = m.store({ assetId, kind: 'logo', bytes })
    assert.equal(stored.type, type)
    assert.ok(stored.bytes < stored.originalBytes, `${type} got smaller`)
    assert.ok(stored.removed.length > 0)
    const served = m.read(assetId, 'logo')
    assert.equal(sha256(served.bytes), stored.sha256, 'what we serve is what we hashed')
    noLeak(served.bytes, `served ${type}`)
    assert.ok(served.bytes.equals(stripMetadata(bytes, type, LOGO).bytes))
  }
})
