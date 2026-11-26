// Token art: logos and banners.
//
// The naive version of this feature is a URL in a database that the browser
// loads directly. On a Monero product that is not laziness, it is an attack
// surface: a hostile creator launches a token whose banner points at a server
// they control, and every visitor to that token page hands over their IP.
// The banner becomes a deanonymisation beacon aimed precisely at people
// browsing private markets.
//
// So nothing is ever hotlinked. We fetch once, strip, hash what we produced,
// and serve it from our own origin. Four things follow:
//
//   - zero third-party requests, so the site-wide privacy rule holds
//   - the hash in `metadataHash` covers the ART, not just the text, because
//     we serve exactly the bytes we hashed
//   - swapping the image after launch becomes impossible: the file behind
//     somebody else's URL can change, a file we hold cannot
//   - metadata is stripped (stripMetadata below), so a creator uploading a
//     phone photo does not publish their GPS coordinates to everyone
//
// SVG is refused outright. SVG is executable, and an SVG logo is a script
// injection on every page that renders it.
//
// Fetching a creator's URL makes OUR server connect to an address a stranger
// chose, so ingestUrl is the server-side request forgery surface: it resolves
// the name itself, refuses if ANY answer is private or internal, connects to
// the checked address (no second lookup, so DNS rebinding cannot swap it),
// speaks https only, follows at most two redirects re-checking each, and caps
// size and time.

import crypto from 'node:crypto'
import dns from 'node:dns'
import https from 'node:https'
import zlib from 'node:zlib'
import { mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { canonicalLink } from '../shared/links.js'

/** `<sha256>.<ext>`: the only names the content store reads or serves. */
export const CONTENT_NAME = /^([0-9a-f]{64})\.(png|jpeg|webp|gif)$/
/** Upper bound on stored uploads (at most ~400 KB each), so uploads cannot fill the disk. */
const MAX_CONTENT_FILES = 5_000

export const MEDIA_KINDS = {
  logo: { maxW: 512, maxH: 512, maxBytes: 200_000 },
  banner: { maxW: 1500, maxH: 500, maxBytes: 400_000 },
}

/** What a browser is allowed to be handed. Deliberately short. */
export const ALLOWED_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** File extensions each type may arrive with, when a name is given. */
const EXTENSIONS = {
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg', 'jpe', 'jfif'],
  'image/webp': ['webp'],
  'image/gif': ['gif'],
}

export class MediaError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/**
 * Sniff the real type from magic bytes rather than trusting a header or an
 * extension. A file claiming to be a PNG while containing something else is
 * the oldest upload trick there is.
 */
export function sniffType(bytes) {
  const b = bytes
  if (b.length < 12) return null
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'image/gif'
  if (
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) {
    return 'image/webp'
  }
  // Anything starting with '<' is markup, which covers SVG and HTML smuggled
  // in with an image extension.
  if (b[0] === 0x3c) return 'markup'
  return null
}

export const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')

/**
 * A deterministic mark derived from the asset id, for creators with no art.
 *
 * Generated rather than stored: it costs no bytes, is unique per token, and can
 * never be swapped because it IS the asset id rendered. Returned as SVG for our
 * own rendering only; it is never accepted as an upload.
 */
export function generatedMark(assetId, { size = 512 } = {}) {
  const h = crypto.createHash('sha256').update(`XPAD-MARK:${assetId}`).digest()
  const hue = (h[0] / 255) * 360
  const hue2 = (hue + 40 + (h[1] / 255) * 120) % 360
  const cells = 5
  const cell = size / cells
  const rects = []

  // Mirrored down the vertical axis, which is what makes procedural marks read
  // as designed rather than as noise.
  for (let y = 0; y < cells; y++) {
    for (let x = 0; x < Math.ceil(cells / 2); x++) {
      const bit = h[2 + y * 3 + x] % 3
      if (bit === 0) continue
      const fill = bit === 1 ? `hsl(${hue} 85% 55%)` : `hsl(${hue2} 75% 45%)`
      const mirror = cells - 1 - x
      rects.push(
        `<rect x="${x * cell}" y="${y * cell}" width="${cell}" height="${cell}" fill="${fill}"/>`,
      )
      if (mirror !== x) {
        rects.push(
          `<rect x="${mirror * cell}" y="${y * cell}" width="${cell}" height="${cell}" fill="${fill}"/>`,
        )
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="Generated mark"><rect width="${size}" height="${size}" fill="#16161a"/>${rects.join('')}</svg>`
}

// ---------------------------------------------------------------- stripping
//
// A minimal metadata stripper that walks container structure only. It never
// decodes a pixel: image data segments (PNG IDAT/fdAT, the JPEG entropy-coded
// scans, WebP VP8/VP8L/ALPH, GIF image blocks) are copied byte for byte.
// Every length is checked against what is left of the file; a file that is
// truncated, has bytes after its end marker (a polyglot: JPEG+ZIP, PNG+HTML),
// breaks chunk order, fails a CRC, or declares dimensions over the limit is
// refused rather than repaired.
//
// What is kept, per format, and why:
//   PNG   IHDR PLTE tRNS gAMA cHRM sRGB IDAT IEND, and the APNG frames
//         (acTL fcTL fdAT). Fixed numeric chunks only: everything that can
//         carry text (tEXt zTXt iTXt eXIf tIME iCCP, which names a profile
//         and embeds vendor strings) and every unknown ancillary chunk is
//         dropped. An unknown critical chunk is refused: a decoder must
//         understand it, and we cannot vouch for it.
//   JPEG  SOF, DHT, DQT, DRI, DAC, SOS and the scans, EOI. APP0 is rebuilt as
//         a bare JFIF header with no thumbnail (a JFIF thumbnail can be the
//         uncropped photo). APP14 "Adobe" (12 bytes, colour transform flag) is
//         kept because CMYK/YCCK images decode wrongly without it. APP1
//         (EXIF, XMP), APP2 (ICC), APP13 (IPTC), every other APPn and COM are
//         dropped.
//   WebP  VP8X (ICC/EXIF/XMP flags cleared), ANIM, ANMF (rebuilt from its
//         ALPH/VP8/VP8L sub-chunks), ALPH, VP8, VP8L. ICCP, EXIF, XMP and
//         unknown chunks are dropped and the RIFF size rewritten.
//   GIF   header, screen descriptor, colour tables, graphic control blocks
//         and image blocks verbatim; the NETSCAPE2.0 loop count, rebuilt.
//         Comment, plain-text and every other application extension are
//         dropped.

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'IDAT', 'IEND', 'acTL', 'fcTL', 'fdAT'])
const PNG_ONCE = new Set(['IHDR', 'PLTE', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'IEND', 'acTL'])
const PNG_BEFORE_PLTE = new Set(['gAMA', 'cHRM', 'sRGB'])
const MAX_CHUNKS = 20_000

const bad = (msg) => new MediaError(400, msg)

function checkDims(w, h, limits, what) {
  if (!(w > 0 && h > 0)) throw bad(`${what}: the image declares a zero width or height`)
  if (limits && (w > limits.maxW || h > limits.maxH)) {
    throw bad(`${what}: the image is ${w}x${h}; this kind of art may be at most ${limits.maxW}x${limits.maxH}`)
  }
}

function stripPng(b, limits) {
  if (b.length < 8 || !b.subarray(0, 8).equals(PNG_SIG)) throw bad('PNG: bad signature')
  const out = [PNG_SIG]
  const removed = []
  let off = 8
  let n = 0
  let seenIhdr = false
  let seenPlte = false
  let seenIdat = false
  let idatClosed = false
  let ended = false
  let colorType = -1
  let width = 0
  let height = 0
  const seen = new Set()
  const idat = []
  while (off < b.length) {
    if (ended) throw bad('PNG: there are bytes after IEND (an appended file is refused)')
    if (++n > MAX_CHUNKS) throw bad('PNG: too many chunks')
    if (off + 12 > b.length) throw bad('PNG: a chunk header is truncated')
    const len = b.readUInt32BE(off)
    if (len > 0x7fffffff) throw bad('PNG: a chunk length is out of range')
    if (off + 12 + len > b.length) throw bad('PNG: a chunk runs past the end of the file')
    const typeBytes = b.subarray(off + 4, off + 8)
    if (!typeBytes.every((c) => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a))) throw bad('PNG: a chunk type is not four letters')
    const type = typeBytes.toString('latin1')
    const data = b.subarray(off + 8, off + 8 + len)
    const crc = b.readUInt32BE(off + 8 + len)
    if (zlib.crc32(data, zlib.crc32(typeBytes)) !== crc) throw bad(`PNG: the ${type} chunk fails its CRC`)
    const whole = b.subarray(off, off + 12 + len)
    off += 12 + len

    if (!seenIhdr && type !== 'IHDR') throw bad('PNG: the first chunk must be IHDR')
    if (PNG_ONCE.has(type) && seen.has(type)) throw bad(`PNG: more than one ${type} chunk`)
    seen.add(type)
    if (seenIdat && type !== 'IDAT') idatClosed = true
    if (type === 'IDAT' && idatClosed) throw bad('PNG: IDAT chunks must be consecutive')

    if (type === 'IHDR') {
      if (len !== 13) throw bad('PNG: IHDR must be 13 bytes')
      seenIhdr = true
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      const depth = data[8]
      colorType = data[9]
      const okDepth = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }[colorType]
      if (!okDepth || !okDepth.includes(depth)) throw bad('PNG: IHDR has an invalid colour type or bit depth')
      if (data[10] !== 0 || data[11] !== 0 || data[12] > 1) throw bad('PNG: IHDR has an invalid compression, filter or interlace method')
      if (width > 0x7fffffff || height > 0x7fffffff) throw bad('PNG: IHDR dimensions are out of range')
      checkDims(width, height, limits, 'PNG')
    } else if (type === 'PLTE') {
      if (seenIdat) throw bad('PNG: PLTE must come before IDAT')
      if (len === 0 || len % 3 !== 0 || len > 768) throw bad('PNG: PLTE has an invalid length')
      if (colorType === 0 || colorType === 4) throw bad('PNG: a greyscale image cannot have PLTE')
      seenPlte = true
    } else if (type === 'tRNS') {
      if (seenIdat) throw bad('PNG: tRNS must come before IDAT')
      if (colorType === 3 && !seenPlte) throw bad('PNG: tRNS must come after PLTE')
      if (colorType === 4 || colorType === 6) throw bad('PNG: an image with alpha cannot have tRNS')
    } else if (PNG_BEFORE_PLTE.has(type)) {
      if (seenPlte || seenIdat) throw bad(`PNG: ${type} must come before PLTE and IDAT`)
      if ({ gAMA: 4, cHRM: 32, sRGB: 1 }[type] !== len) throw bad(`PNG: ${type} has the wrong length`)
    } else if (type === 'acTL') {
      if (seenIdat) throw bad('PNG: acTL must come before IDAT')
    } else if (type === 'IDAT') {
      if (colorType === 3 && !seenPlte) throw bad('PNG: a palette image needs PLTE before IDAT')
      seenIdat = true
      idat.push(data)
    } else if (type === 'IEND') {
      if (len !== 0) throw bad('PNG: IEND must be empty')
      if (!seenIdat) throw bad('PNG: the image has no IDAT')
      ended = true
    } else if ((typeBytes[0] & 0x20) === 0) {
      throw bad(`PNG: unknown critical chunk ${type}`)
    }

    if (PNG_KEEP.has(type)) out.push(whole)
    else removed.push(type)
  }
  if (!ended) throw bad('PNG: the file ends before IEND')
  return { bytes: Buffer.concat(out), width, height, removed, pixelData: Buffer.concat(idat) }
}

const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])
const JPEG_KEEP_TABLES = new Set([0xc4, 0xdb, 0xdd, 0xcc])

function stripJpeg(b, limits) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) throw bad('JPEG: bad start of image')
  const out = [Buffer.from([0xff, 0xd8])]
  const removed = []
  const scans = []
  let off = 2
  let width = 0
  let height = 0
  let sof = false
  let sawScan = false
  let jfif = false
  let n = 0
  while (true) {
    if (++n > MAX_CHUNKS) throw bad('JPEG: too many segments')
    if (off >= b.length) throw bad('JPEG: the file ends before EOI')
    if (b[off] !== 0xff) throw bad('JPEG: expected a marker')
    while (off < b.length && b[off] === 0xff) off++ // fill bytes
    if (off >= b.length) throw bad('JPEG: the file ends inside a marker')
    const marker = b[off++]
    if (marker === 0xd9) {
      if (!sawScan) throw bad('JPEG: the image has no scan')
      if (off !== b.length) throw bad('JPEG: there are bytes after EOI (an appended file, such as a ZIP, is refused)')
      out.push(Buffer.from([0xff, 0xd9]))
      break
    }
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) throw bad(`JPEG: unexpected marker FF${marker.toString(16).toUpperCase()}`)
    if (off + 2 > b.length) throw bad('JPEG: a segment length is truncated')
    const len = b.readUInt16BE(off)
    if (len < 2 || off + len > b.length) throw bad('JPEG: a segment runs past the end of the file')
    const seg = b.subarray(off - 2, off + len)
    const data = b.subarray(off + 2, off + len)
    off += len

    if (SOF.has(marker)) {
      if (sof) throw bad('JPEG: more than one frame header')
      if (data.length < 6) throw bad('JPEG: frame header is truncated')
      height = data.readUInt16BE(1)
      width = data.readUInt16BE(3)
      const comps = data[5]
      if (data.length !== 6 + 3 * comps || comps < 1 || comps > 4) throw bad('JPEG: frame header has the wrong length')
      checkDims(width, height, limits, 'JPEG')
      sof = true
      out.push(seg)
    } else if (JPEG_KEEP_TABLES.has(marker)) {
      out.push(seg)
    } else if (marker === 0xda) {
      if (!sof) throw bad('JPEG: a scan comes before the frame header')
      out.push(seg)
      // Entropy-coded data runs to the next marker that is not a stuffed 00
      // or a restart marker. Copied verbatim.
      const start = off
      while (true) {
        if (off + 1 >= b.length) throw bad('JPEG: a scan runs past the end of the file')
        if (b[off] === 0xff) {
          const next = b[off + 1]
          if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
            off += 2
            continue
          }
          if (next === 0xff) {
            off += 1
            continue
          }
          break
        }
        off++
      }
      const scan = b.subarray(start, off)
      scans.push(scan)
      out.push(scan)
      sawScan = true
    } else if (marker === 0xe0) {
      if (data.length >= 14 && data.subarray(0, 5).equals(Buffer.from('JFIF\0', 'latin1')) && !jfif) {
        jfif = true
        // version(2) units(1) Xdensity(2) Ydensity(2), then Xthumb=Ythumb=0.
        const app0 = Buffer.alloc(18)
        app0.writeUInt16BE(0xffe0, 0)
        app0.writeUInt16BE(16, 2)
        data.copy(app0, 4, 0, 12)
        app0[16] = 0
        app0[17] = 0
        out.push(app0)
        if (data.length > 14) removed.push('APP0 thumbnail')
      } else {
        removed.push('APP0')
      }
    } else if (marker === 0xee) {
      if (data.length === 12 && data.subarray(0, 5).equals(Buffer.from('Adobe', 'latin1'))) out.push(seg)
      else removed.push('APP14')
    } else if (marker >= 0xe1 && marker <= 0xef) {
      removed.push(`APP${marker - 0xe0}`)
    } else if (marker === 0xfe) {
      removed.push('COM')
    } else {
      throw bad(`JPEG: unsupported marker FF${marker.toString(16).toUpperCase()}`)
    }
  }
  if (!sof) throw bad('JPEG: no frame header')
  return { bytes: Buffer.concat(out), width, height, removed, pixelData: Buffer.concat(scans) }
}

const WEBP_IMAGE = new Set(['VP8 ', 'VP8L'])

function riffChunks(b, start, end, what) {
  const chunks = []
  let off = start
  while (off < end) {
    if (chunks.length > MAX_CHUNKS) throw bad(`${what}: too many chunks`)
    if (off + 8 > end) throw bad(`${what}: a chunk header is truncated`)
    const fourcc = b.subarray(off, off + 4).toString('latin1')
    const len = b.readUInt32LE(off + 4)
    const padded = len + (len & 1)
    if (off + 8 + padded > end) throw bad(`${what}: the ${fourcc.trim()} chunk runs past its end`)
    chunks.push({ fourcc, data: b.subarray(off + 8, off + 8 + len), whole: b.subarray(off, off + 8 + padded) })
    off += 8 + padded
  }
  return chunks
}

function riffChunk(fourcc, data) {
  const head = Buffer.alloc(8)
  head.write(fourcc, 0, 'latin1')
  head.writeUInt32LE(data.length, 4)
  return Buffer.concat([head, data, data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)])
}

function webpBitstreamDims(c) {
  if (c.fourcc === 'VP8 ') {
    const d = c.data
    if (d.length < 10 || d[3] !== 0x9d || d[4] !== 0x01 || d[5] !== 0x2a) throw bad('WebP: VP8 frame header is invalid')
    return [d.readUInt16LE(6) & 0x3fff, d.readUInt16LE(8) & 0x3fff]
  }
  const d = c.data
  if (d.length < 5 || d[0] !== 0x2f) throw bad('WebP: VP8L header is invalid')
  const v = d.readUInt32LE(1)
  return [(v & 0x3fff) + 1, ((v >>> 14) & 0x3fff) + 1]
}

function stripWebp(b, limits) {
  if (b.length < 12 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') throw bad('WebP: bad RIFF header')
  const riffSize = b.readUInt32LE(4)
  if (riffSize + 8 !== b.length) throw bad('WebP: the RIFF size does not match the file (truncated, or bytes appended after it)')
  if (riffSize & 1) throw bad('WebP: the RIFF size is odd')
  const chunks = riffChunks(b, 12, b.length, 'WebP')
  if (!chunks.length) throw bad('WebP: no chunks')
  const removed = []
  const pixels = []
  const kept = []
  let width
  let height
  const first = chunks[0]
  if (WEBP_IMAGE.has(first.fourcc)) {
    if (chunks.length !== 1) throw bad('WebP: a simple WebP holds exactly one image chunk')
    ;[width, height] = webpBitstreamDims(first)
    checkDims(width, height, limits, 'WebP')
    kept.push(first.whole)
    pixels.push(first.data)
  } else if (first.fourcc === 'VP8X') {
    if (first.data.length !== 10) throw bad('WebP: VP8X must be 10 bytes')
    const flags = first.data[0]
    const animated = (flags & 0x02) !== 0
    width = first.data.readUIntLE(4, 3) + 1
    height = first.data.readUIntLE(7, 3) + 1
    checkDims(width, height, limits, 'WebP')
    let image = 0
    let anim = false
    let frames = 0
    const body = []
    for (const c of chunks.slice(1)) {
      if (c.fourcc === 'VP8X') throw bad('WebP: more than one VP8X chunk')
      if (c.fourcc === 'ANIM') {
        if (!animated || anim || c.data.length !== 6) throw bad('WebP: unexpected ANIM chunk')
        anim = true
        body.push(c.whole)
      } else if (c.fourcc === 'ANMF') {
        if (!animated || !anim) throw bad('WebP: ANMF before ANIM, or in a still image')
        if (c.data.length < 16) throw bad('WebP: ANMF is truncated')
        const fw = c.data.readUIntLE(6, 3) + 1
        const fh = c.data.readUIntLE(9, 3) + 1
        checkDims(fw, fh, limits, 'WebP frame')
        const subs = riffChunks(c.data, 16, c.data.length, 'WebP frame')
        const keep = []
        let img = 0
        for (const s of subs) {
          if (s.fourcc === 'ALPH' || WEBP_IMAGE.has(s.fourcc)) {
            keep.push(s.whole)
            pixels.push(s.data)
            if (WEBP_IMAGE.has(s.fourcc)) img++
          } else removed.push(`ANMF/${s.fourcc.trim()}`)
        }
        if (img !== 1) throw bad('WebP: an animation frame must hold exactly one image')
        body.push(riffChunk('ANMF', Buffer.concat([c.data.subarray(0, 16), ...keep])))
        frames++
      } else if (c.fourcc === 'ALPH' || WEBP_IMAGE.has(c.fourcc)) {
        if (animated) throw bad('WebP: an animated image keeps its pixels in frames')
        if (WEBP_IMAGE.has(c.fourcc)) {
          image++
          const [iw, ih] = webpBitstreamDims(c)
          if (iw !== width || ih !== height) throw bad('WebP: the image size does not match the canvas')
        } else if (image > 0) throw bad('WebP: ALPH must come before the image')
        body.push(c.whole)
        pixels.push(c.data)
      } else {
        removed.push(c.fourcc.trim())
      }
    }
    if (animated ? !anim || frames === 0 : image !== 1) throw bad('WebP: the image data is missing or repeated')
    const vp8x = Buffer.from(first.data)
    vp8x[0] = flags & ~(0x20 | 0x08 | 0x04) & 0x3e // drop ICC, EXIF, XMP; reserved bits zero
    kept.push(riffChunk('VP8X', vp8x), ...body)
  } else {
    throw bad(`WebP: unexpected first chunk ${first.fourcc.trim()}`)
  }
  const payload = Buffer.concat(kept)
  const head = Buffer.alloc(12)
  head.write('RIFF', 0, 'latin1')
  head.writeUInt32LE(payload.length + 4, 4)
  head.write('WEBP', 8, 'latin1')
  return { bytes: Buffer.concat([head, payload]), width, height, removed, pixelData: Buffer.concat(pixels) }
}

function gifSubBlocks(b, off) {
  const start = off
  while (true) {
    if (off >= b.length) throw bad('GIF: data sub-blocks run past the end of the file')
    const n = b[off]
    if (n === 0) return { end: off + 1, raw: b.subarray(start, off + 1) }
    if (off + 1 + n > b.length) throw bad('GIF: a sub-block runs past the end of the file')
    off += 1 + n
  }
}

function stripGif(b, limits) {
  if (b.length < 13) throw bad('GIF: truncated header')
  const sig = b.toString('latin1', 0, 6)
  if (sig !== 'GIF87a' && sig !== 'GIF89a') throw bad('GIF: bad signature')
  const width = b.readUInt16LE(6)
  const height = b.readUInt16LE(8)
  checkDims(width, height, limits, 'GIF')
  const packed = b[10]
  let off = 13
  if (packed & 0x80) off += 3 * (1 << ((packed & 7) + 1))
  if (off > b.length) throw bad('GIF: the global colour table is truncated')
  const out = [b.subarray(0, off)]
  const removed = []
  const pixels = []
  let pendingGce = null
  let frames = 0
  let loop = false
  let n = 0
  while (true) {
    if (++n > MAX_CHUNKS) throw bad('GIF: too many blocks')
    if (off >= b.length) throw bad('GIF: the file ends before the trailer')
    const intro = b[off]
    if (intro === 0x3b) {
      if (off + 1 !== b.length) throw bad('GIF: there are bytes after the trailer (an appended file is refused)')
      if (frames === 0) throw bad('GIF: the image has no frames')
      out.push(Buffer.from([0x3b]))
      break
    }
    if (intro === 0x2c) {
      if (off + 10 > b.length) throw bad('GIF: an image descriptor is truncated')
      const fw = b.readUInt16LE(off + 5)
      const fh = b.readUInt16LE(off + 7)
      checkDims(fw, fh, limits, 'GIF frame')
      const lp = b[off + 9]
      let end = off + 10
      if (lp & 0x80) end += 3 * (1 << ((lp & 7) + 1))
      if (end + 1 > b.length) throw bad('GIF: a local colour table is truncated')
      const min = b[end]
      if (min < 2 || min > 8) throw bad('GIF: invalid LZW code size')
      const data = gifSubBlocks(b, end + 1)
      if (pendingGce) out.push(pendingGce)
      pendingGce = null
      out.push(b.subarray(off, data.end))
      pixels.push(b.subarray(off, data.end))
      off = data.end
      frames++
      continue
    }
    if (intro !== 0x21) throw bad(`GIF: unknown block 0x${intro.toString(16)}`)
    if (off + 2 > b.length) throw bad('GIF: an extension is truncated')
    const label = b[off + 1]
    const blocks = gifSubBlocks(b, off + 2)
    const whole = b.subarray(off, blocks.end)
    if (label === 0xf9) {
      if (blocks.raw.length !== 6 || blocks.raw[0] !== 4) throw bad('GIF: a graphic control extension has the wrong size')
      if (pendingGce) throw bad('GIF: two graphic control extensions for one frame')
      pendingGce = whole
    } else if (label === 0xff) {
      const r = blocks.raw
      const app = r[0] === 11 ? r.toString('latin1', 1, 12) : ''
      if ((app === 'NETSCAPE2.0' || app === 'ANIMEXTS1.0') && r.length >= 17 && r[12] === 3 && r[13] === 1 && !loop) {
        loop = true
        out.push(Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('NETSCAPE2.0', 'latin1'), Buffer.from([3, 1, r[14], r[15], 0])]))
        if (r.length !== 17) removed.push('APPLICATION extra data')
      } else {
        removed.push(`APPLICATION ${app.replace(/[^\x20-\x7e]/g, '?')}`)
      }
    } else if (label === 0xfe) {
      removed.push('COMMENT')
    } else if (label === 0x01) {
      // A plain-text block is drawn as text; its graphic control goes with it.
      removed.push('PLAINTEXT')
      pendingGce = null
    } else {
      throw bad(`GIF: unknown extension 0x${label.toString(16)}`)
    }
    off = blocks.end
  }
  if (pendingGce) removed.push('GRAPHIC CONTROL without a frame')
  return { bytes: Buffer.concat(out), width, height, removed, pixelData: Buffer.concat(pixels) }
}

const STRIPPERS = { 'image/png': stripPng, 'image/jpeg': stripJpeg, 'image/webp': stripWebp, 'image/gif': stripGif }

/**
 * Walk the container and keep only what is needed to draw the image.
 * Returns { bytes, width, height, removed: [names dropped], pixelData }.
 * `pixelData` is the concatenated image-data segments, identical before and
 * after (tests compare them). Throws MediaError(400) on anything malformed.
 */
export function stripMetadata(bytes, type, limits = null) {
  const fn = STRIPPERS[type]
  if (!fn) throw bad(`${type} is not an image type this book stores`)
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  try {
    return fn(b, limits)
  } catch (err) {
    if (err instanceof MediaError) throw err
    // A read past a Buffer's end (RangeError) is a truncated file.
    throw bad(`${type.split('/')[1].toUpperCase()}: the file is truncated or malformed`)
  }
}

// ---------------------------------------------------------------- SSRF

/** IPv4 dotted quad to a 32-bit number, or null. */
function v4num(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return null
  const p = m.slice(1).map(Number)
  if (p.some((x) => x > 255)) return null
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]
}

const V4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([a, bits]) => [v4num(a), bits])

const v4Private = (n) => V4_BLOCKED.some(([base, bits]) => (bits === 0 ? true : (n >>> (32 - bits)) === (base >>> (32 - bits))))

/** IPv6 text to 16 bytes, or null. Zone ids are refused. */
function v6bytes(ip) {
  if (ip.includes('%')) return null
  let s = ip
  if (s.includes('.')) {
    // An embedded dotted IPv4 tail becomes its two hex groups.
    const at = s.lastIndexOf(':')
    const n = v4num(s.slice(at + 1))
    if (at < 0 || n === null) return null
    s = `${s.slice(0, at + 1)}${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`
  }
  const halves = s.split('::')
  if (halves.length > 2) return null
  const parse = (h) => (h === '' ? [] : h.split(':').map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN)))
  const head = parse(halves[0])
  const rest = halves.length === 2 ? parse(halves[1]) : []
  if ([...head, ...rest].some(Number.isNaN)) return null
  const groups = head.length + rest.length
  let words
  if (halves.length === 2) {
    if (groups > 7) return null
    words = [...head, ...new Array(8 - groups).fill(0), ...rest]
  } else {
    if (groups !== 8) return null
    words = head
  }
  const out = new Uint8Array(16)
  words.forEach((w, i) => {
    out[i * 2] = w >> 8
    out[i * 2 + 1] = w & 0xff
  })
  return out
}

const v4FromBytes = (b, at) => ((b[at] << 24) >>> 0) + (b[at + 1] << 16) + (b[at + 2] << 8) + b[at + 3]

/**
 * True when an address (as DNS returns it) must never be connected to:
 * private, loopback, link-local, carrier NAT, multicast, reserved,
 * documentation, and IPv6 forms that embed or translate to any of those.
 * Anything unparseable is treated as private.
 */
export function isPrivateAddress(ip) {
  const s = String(ip ?? '').trim().toLowerCase()
  const n = v4num(s)
  if (n !== null) return v4Private(n)
  const b = v6bytes(s)
  if (!b) return true
  const zero = (from, to) => b.subarray(from, to).every((x) => x === 0)
  if (zero(0, 16)) return true // ::
  if (zero(0, 15) && b[15] === 1) return true // ::1
  if ((b[0] & 0xfe) === 0xfc) return true // fc00::/7 unique local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true // fe80::/10 link-local
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return true // fec0::/10 site-local
  if (b[0] === 0xff) return true // multicast
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return v4Private(v4FromBytes(b, 12)) // ::ffff:a.b.c.d mapped
  if (zero(0, 12)) return true // ::a.b.c.d compatible (deprecated) and ::/96
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    if (zero(4, 12)) return v4Private(v4FromBytes(b, 12)) // 64:ff9b::/96 NAT64
    if (b[4] === 0x00 && b[5] === 0x01) return true // 64:ff9b:1::/48 local NAT64
  }
  if (b[0] === 0x01 && b[1] === 0x00 && zero(2, 8)) return true // 100::/64 discard
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return true // 2001:db8::/32 documentation
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return true // 2001::/32 Teredo
  if (b[0] === 0x20 && b[1] === 0x02) return v4Private(v4FromBytes(b, 2)) // 2002::/16 6to4
  return false
}

/** A lookup that always answers with one already-checked address: no second DNS query. */
export function pinnedLookup(address, family) {
  return (hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback
    const all = typeof options === 'object' && options?.all
    if (all) cb(null, [{ address, family }])
    else cb(null, address, family)
  }
}

/**
 * The default transport: one https request to a pinned address. The TLS name
 * and Host header are the hostname; the socket goes to `address` only. No
 * agent (no pooled sockets), no cookies, no redirects followed here.
 */
export function httpsTransport({ request = https.request } = {}) {
  return ({ address, family, hostname, path, headers, signal }) =>
    new Promise((resolve, reject) => {
      const req = request({
        protocol: 'https:',
        host: hostname,
        servername: hostname,
        port: 443,
        path,
        method: 'GET',
        headers,
        agent: false,
        lookup: pinnedLookup(address, family),
        signal,
      })
      req.on('response', resolve)
      req.on('error', reject)
      req.end()
    })
}

const MAX_REDIRECTS = 2
const MAX_URL = 2048

export class Media {
  constructor({
    dir = process.env.XMRPAD_MEDIA_DIR ?? 'data/media',
    lookup = (host) => dns.promises.lookup(host, { all: true, verbatim: true }),
    transport = httpsTransport(),
  } = {}) {
    this.dir = dir
    this.lookup = lookup
    this.transport = transport
    mkdirSync(dir, { recursive: true })
  }

  path(assetId, kind, ext = 'bin') {
    return join(this.dir, `${assetId}-${kind}.${ext}`)
  }

  /**
   * Validate bytes, strip their metadata, and store what is left.
   *
   * Re-encoding would need an image library or a browser; neither belongs in
   * the request path of a server with zero dependencies. So instead of
   * transcoding, this refuses anything it cannot vouch for (type sniffed from
   * magic bytes and matching any declared type or file name, size and
   * dimensions within the cap, markup rejected) and then walks the container
   * to drop everything but the pixels and what is needed to draw them
   * (stripMetadata). The pixel data is stored byte for byte.
   */
  store({ assetId, kind, bytes, declaredType = '', filename = '' }) {
    const out = this.#prepare({ kind, bytes, declaredType, filename })
    writeFileSync(this.path(assetId, kind, out.ext), out.stripped)
    delete out.stripped
    return { assetId, ...out }
  }

  /**
   * Art uploaded before its project exists: stored under the hash of the
   * stripped bytes, so the name IS the commitment. The project's identity
   * then names `/media/<sha256>.<ext>`, the identity hash covers it, and the
   * file can never be swapped: a different file has a different name.
   */
  storeContent({ kind, bytes, declaredType = '', filename = '' }) {
    const out = this.#prepare({ kind, bytes, declaredType, filename })
    const dir = join(this.dir, 'content')
    mkdirSync(dir, { recursive: true })
    const name = `${out.sha256}.${out.ext}`
    const file = join(dir, name)
    if (!existsSync(file)) {
      const files = readdirSync(dir)
      if (files.length >= MAX_CONTENT_FILES) throw new MediaError(507, 'the picture store is full; try again later')
      writeFileSync(file, out.stripped)
    }
    delete out.stripped
    return { ...out, url: `/media/${name}` }
  }

  /** One content-addressed file by name, or null. The name is checked, never joined raw. */
  readContent(name) {
    const m = CONTENT_NAME.exec(String(name ?? ''))
    if (!m) return null
    const p = join(this.dir, 'content', `${m[1]}.${m[2]}`)
    if (!existsSync(p)) return null
    return { bytes: readFileSync(p), type: `image/${m[2]}` }
  }

  #prepare({ kind, bytes, declaredType = '', filename = '' }) {
    const limits = MEDIA_KINDS[kind]
    if (!limits) throw new MediaError(400, `${kind} is not a media kind this book stores`)
    if (!bytes || bytes.length === 0) throw new MediaError(400, 'the upload is empty')
    if (bytes.length > limits.maxBytes) {
      throw new MediaError(
        413,
        `a ${kind} must be under ${Math.round(limits.maxBytes / 1024)} KB; this is ${Math.round(bytes.length / 1024)} KB`,
      )
    }

    const type = sniffType(bytes)
    if (type === 'markup') {
      throw new MediaError(
        400,
        'SVG and other markup are refused because they can execute script on every page that renders them',
      )
    }
    if (!type || !ALLOWED_TYPES.has(type)) {
      throw new MediaError(400, 'that file is not a PNG, JPEG, WebP or GIF')
    }
    if (declaredType && declaredType !== type) {
      throw new MediaError(
        400,
        `the upload claims to be ${declaredType} but its contents are ${type}`,
      )
    }
    if (filename) {
      const ext = /\.([A-Za-z0-9]{1,8})$/.exec(String(filename))?.[1]?.toLowerCase() ?? ''
      if (!EXTENSIONS[type].includes(ext)) {
        throw new MediaError(400, `the file is named .${ext || '(none)'} but its contents are ${type}`)
      }
    }

    const stripped = stripMetadata(bytes, type, limits)
    const ext = type.split('/')[1]
    const hash = sha256(stripped.bytes)
    return {
      stripped: stripped.bytes,
      kind,
      type,
      ext,
      sha256: hash,
      bytes: stripped.bytes.length,
      originalBytes: bytes.length,
      width: stripped.width,
      height: stripped.height,
      removed: stripped.removed,
    }
  }

  /** Check one https URL: host is a public DNS name, not .onion, port 443. Returns the URL object. */
  #checkUrl(url) {
    const raw = String(url ?? '').trim()
    if (raw.length > MAX_URL) throw new MediaError(400, 'the image address is too long')
    if (!/^https:\/\//i.test(raw)) {
      throw new MediaError(400, 'the image address must be https:// (plain http, and every other scheme, is refused)')
    }
    let canonical
    try {
      // The project-link rules: printable ASCII, no userinfo, no port but
      // 443, no IP literal in any notation, no punycode, no trailing dot,
      // no encoded slashes.
      canonical = canonicalLink('website', raw)
    } catch (err) {
      throw new MediaError(400, `the image address is refused: ${err.message.replace(/^Website /, '')}`)
    }
    const u = new URL(canonical)
    if (u.hostname.endsWith('.onion')) {
      throw new MediaError(400, 'this book cannot reach .onion addresses; upload the image instead')
    }
    if (u.protocol !== 'https:' || (u.port !== '' && u.port !== '443')) throw new MediaError(400, 'the image address must be https on port 443')
    return u
  }

  async #resolve(hostname, signal) {
    let answers
    try {
      answers = await Promise.race([
        this.lookup(hostname),
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('timed out')), { once: true })),
      ])
    } catch (err) {
      throw new MediaError(400, `that image's host could not be resolved: ${err.message}`)
    }
    const list = (Array.isArray(answers) ? answers : [answers]).filter(Boolean)
    if (!list.length) throw new MediaError(400, "that image's host has no address")
    // ANY private answer refuses the whole name: a name that also points
    // inside is a probe whichever answer a connection would have used.
    const blocked = list.find((a) => isPrivateAddress(a.address))
    if (blocked) throw new MediaError(400, "that image's host resolves to a private or internal address, which this server will not fetch from")
    const a = list[0]
    return { address: a.address, family: a.family ?? (a.address.includes(':') ? 6 : 4) }
  }

  /**
   * Fetch a creator-supplied URL ONCE, server-side, and store the result.
   *
   * The whole point is that the browser never talks to their host. It also
   * means a URL that later changes cannot change what we serve.
   */
  async ingestUrl({ assetId, kind, url, timeoutMs = 8_000 }) {
    const limits = MEDIA_KINDS[kind]
    if (!limits) throw new MediaError(400, `${kind} is not a media kind this book stores`)
    const signal = AbortSignal.timeout(timeoutMs)
    let current = this.#checkUrl(url)
    let res
    for (let hop = 0; ; hop++) {
      const pin = await this.#resolve(current.hostname, signal)
      try {
        res = await this.transport({
          ...pin,
          hostname: current.hostname,
          path: `${current.pathname}${current.search}`,
          headers: { host: current.hostname, accept: 'image/png, image/jpeg, image/webp, image/gif', 'user-agent': 'xmrpad-media/1' },
          signal,
        })
      } catch (err) {
        throw new MediaError(400, `that image could not be fetched: ${err.message}`)
      }
      const status = res.statusCode ?? res.status
      if (status >= 300 && status < 400) {
        res.destroy?.()
        const location = res.headers?.location
        if (!location) throw new MediaError(400, `that image returned HTTP ${status} with no location`)
        if (hop >= MAX_REDIRECTS) throw new MediaError(400, `that image redirected more than ${MAX_REDIRECTS} times`)
        let next
        try {
          next = new URL(String(location), current).href
        } catch {
          throw new MediaError(400, 'that image redirected to an address that is not a URL')
        }
        current = this.#checkUrl(next)
        continue
      }
      if (status < 200 || status >= 300) {
        res.destroy?.()
        throw new MediaError(400, `that image returned HTTP ${status}`)
      }
      break
    }

    const declared = Number(res.headers?.['content-length'] ?? 0)
    if (declared > limits.maxBytes) {
      res.destroy?.()
      throw new MediaError(413, `that image is ${Math.round(declared / 1024)} KB, over the limit`)
    }
    const ctype = String(res.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (ctype && !ALLOWED_TYPES.has(ctype)) {
      res.destroy?.()
      throw new MediaError(400, `that address serves ${ctype}, not a PNG, JPEG, WebP or GIF`)
    }
    const parts = []
    let total = 0
    try {
      for await (const chunk of res) {
        total += chunk.length
        if (total > limits.maxBytes) {
          res.destroy?.()
          throw new MediaError(413, `that image is over the ${Math.round(limits.maxBytes / 1024)} KB limit`)
        }
        if (signal.aborted) throw new Error('timed out')
        parts.push(chunk)
      }
    } catch (err) {
      if (err instanceof MediaError) throw err
      throw new MediaError(400, `that image could not be fetched: ${err.message}`)
    }
    return this.store({ assetId, kind, bytes: Buffer.concat(parts), declaredType: ctype })
  }

  read(assetId, kind) {
    for (const ext of ['webp', 'png', 'jpeg', 'gif']) {
      const p = this.path(assetId, kind, ext)
      if (existsSync(p)) {
        return {
          bytes: readFileSync(p),
          type: `image/${ext === 'jpeg' ? 'jpeg' : ext}`,
          size: statSync(p).size,
        }
      }
    }
    return null
  }

  has(assetId, kind) {
    return this.read(assetId, kind) !== null
  }
}
