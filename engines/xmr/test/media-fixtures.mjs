// Image fixtures for the media tests, built in code: nothing is downloaded.
//
// PNG and GIF fixtures are real, decodable images. The JPEG and WebP ones are
// structurally exact containers (every marker, chunk, length and size field
// as a real file has them) around image data that is opaque bytes: the
// stripper never decodes pixels, it only has to copy them unchanged, and the
// tests compare those bytes before and after.

import zlib from 'node:zlib'
import crypto from 'node:crypto'

export const SECRET = 'SECRET-CAMERA-SN-12345'
export const GPS = 'GPS 51N 30m 26s'

// ---------------------------------------------------------------- PNG

export function pngChunk(type, data = Buffer.alloc(0)) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const t = Buffer.from(type, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(zlib.crc32(data, zlib.crc32(t)))
  return Buffer.concat([len, t, data, crc])
}

export const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export function ihdr(w, h, depth = 8, color = 2) {
  const d = Buffer.alloc(13)
  d.writeUInt32BE(w, 0)
  d.writeUInt32BE(h, 4)
  d[8] = depth
  d[9] = color
  return pngChunk('IHDR', d)
}

/** A real w x h RGB PNG, IDAT split in two. */
export function idatFor(w, h) {
  const rows = []
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + 3 * w)
    for (let x = 0; x < w; x++) row.set([(x * 40) & 255, (y * 40) & 255, 128], 1 + 3 * x)
    rows.push(row)
  }
  const z = zlib.deflateSync(Buffer.concat(rows))
  const mid = Math.floor(z.length / 2)
  return [pngChunk('IDAT', z.subarray(0, mid)), pngChunk('IDAT', z.subarray(mid))]
}

/** The EXIF payload a phone writes: TIFF header, Make, and a GPS IFD. */
export function exifTiff() {
  // Big-endian TIFF: IFD0 with Make (0x010f) and GPSInfo (0x8825); a GPS IFD
  // with GPSLatitudeRef 'N' and a descriptive string we can search for.
  const make = Buffer.from(`${SECRET}\0`, 'latin1')
  const gpsText = Buffer.from(`${GPS}\0`, 'latin1')
  const ifd0At = 8
  const ifd0Len = 2 + 2 * 12 + 4
  const makeAt = ifd0At + ifd0Len
  const gpsAt = makeAt + make.length
  const gpsLen = 2 + 2 * 12 + 4
  const gpsTextAt = gpsAt + gpsLen
  const b = Buffer.alloc(gpsTextAt + gpsText.length)
  b.write('MM\0*', 0, 'latin1')
  b.writeUInt32BE(ifd0At, 4)
  let o = ifd0At
  b.writeUInt16BE(2, o)
  o += 2
  b.writeUInt16BE(0x010f, o); b.writeUInt16BE(2, o + 2); b.writeUInt32BE(make.length, o + 4); b.writeUInt32BE(makeAt, o + 8); o += 12
  b.writeUInt16BE(0x8825, o); b.writeUInt16BE(4, o + 2); b.writeUInt32BE(1, o + 4); b.writeUInt32BE(gpsAt, o + 8); o += 12
  b.writeUInt32BE(0, o)
  make.copy(b, makeAt)
  o = gpsAt
  b.writeUInt16BE(2, o)
  o += 2
  b.writeUInt16BE(0x0001, o); b.writeUInt16BE(2, o + 2); b.writeUInt32BE(2, o + 4); b.write('N\0', o + 8, 'latin1'); o += 12
  b.writeUInt16BE(0x001b, o); b.writeUInt16BE(7, o + 2); b.writeUInt32BE(gpsText.length, o + 4); b.writeUInt32BE(gpsTextAt, o + 8); o += 12
  b.writeUInt32BE(0, o)
  gpsText.copy(b, gpsTextAt)
  return b
}

export const XMP = `<?xpacket begin=""?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description exif:GPSLatitude="51,30.4N" tiff:Make="${SECRET}"/></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`

export function pngWithMetadata(w = 4, h = 3) {
  const [i1, i2] = idatFor(w, h)
  return Buffer.concat([
    PNG_SIG,
    ihdr(w, h),
    pngChunk('gAMA', Buffer.from([0, 0, 0xb1, 0x8f])),
    pngChunk('sRGB', Buffer.from([0])),
    pngChunk('iCCP', Buffer.concat([Buffer.from(`${SECRET} profile\0\0`, 'latin1'), zlib.deflateSync(Buffer.from('icc'))])),
    pngChunk('tIME', Buffer.from([0x07, 0xea, 10, 18, 12, 0, 0])),
    pngChunk('tEXt', Buffer.from(`Comment\0${GPS}`, 'latin1')),
    pngChunk('zTXt', Buffer.concat([Buffer.from('Author\0\0', 'latin1'), zlib.deflateSync(Buffer.from(SECRET))])),
    pngChunk('iTXt', Buffer.from(`XML:com.adobe.xmp\0\0\0\0\0${XMP}`, 'utf8')),
    pngChunk('eXIf', exifTiff()),
    pngChunk('prVt', Buffer.from(SECRET)),
    i1,
    i2,
    pngChunk('tEXt', Buffer.from(`After\0${SECRET}`, 'latin1')),
    pngChunk('IEND'),
  ])
}

export const plainPng = (w = 4, h = 3) => Buffer.concat([PNG_SIG, ihdr(w, h), ...idatFor(w, h), pngChunk('IEND')])

/** Every chunk of a PNG, as [type, data], parsed independently of the code under test. */
export function pngChunks(b) {
  const out = []
  let off = 8
  while (off < b.length) {
    const len = b.readUInt32BE(off)
    out.push([b.toString('latin1', off + 4, off + 8), b.subarray(off + 8, off + 8 + len)])
    off += 12 + len
  }
  return out
}

// ---------------------------------------------------------------- JPEG

export const seg = (marker, data) => {
  const h = Buffer.alloc(4)
  h[0] = 0xff
  h[1] = marker
  h.writeUInt16BE(data.length + 2, 2)
  return Buffer.concat([h, data])
}

export function sof0(w, h) {
  const d = Buffer.alloc(6 + 9)
  d[0] = 8
  d.writeUInt16BE(h, 1)
  d.writeUInt16BE(w, 3)
  d[5] = 3
  d.set([1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1], 6)
  return seg(0xc0, d)
}

/** Entropy-coded bytes with stuffed FF00 and restart markers, as a real scan has. */
export function scanBytes(n = 200, seed = 1) {
  const r = crypto.createHash('sha256').update(String(seed)).digest()
  const out = []
  for (let i = 0; i < n; i++) {
    const v = r[i % 32] ^ (i & 0xff)
    if (v === 0xff) out.push(0xff, 0x00)
    else out.push(v)
    if (i === 70) out.push(0xff, 0xd0)
    if (i === 140) out.push(0xff, 0xd1)
  }
  out.push(0xff, 0x00, 0x12)
  return Buffer.from(out)
}

export function jfifApp0({ thumb = 0 } = {}) {
  const d = Buffer.alloc(14 + 3 * thumb * thumb)
  d.write('JFIF\0', 0, 'latin1')
  d.set([1, 2, 1, 0, 72, 0, 72, thumb, thumb], 5)
  d.fill(0x7a, 14) // the "thumbnail" pixels
  return seg(0xe0, d)
}

export const DQT = seg(0xdb, Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 1)]))
export const DHT = seg(0xc4, Buffer.concat([Buffer.from([0x00]), Buffer.from([0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0]), Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])]))
export const SOS_HEAD = seg(0xda, Buffer.from([3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]))
export const ADOBE = seg(0xee, Buffer.concat([Buffer.from('Adobe', 'latin1'), Buffer.from([0, 100, 0, 0, 0, 0, 1])]))

export function jpegWithMetadata(w = 64, h = 48) {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jfifApp0({ thumb: 2 }),
    seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exifTiff()])),
    seg(0xe1, Buffer.from(`http://ns.adobe.com/xap/1.0/\0${XMP}`, 'latin1')),
    seg(0xe2, Buffer.concat([Buffer.from('ICC_PROFILE\0\x01\x01', 'latin1'), Buffer.from(SECRET)])),
    seg(0xed, Buffer.from(`Photoshop 3.0\0 8BIM ${GPS}`, 'latin1')),
    ADOBE,
    seg(0xfe, Buffer.from(`taken at ${GPS}`, 'latin1')),
    DQT,
    sof0(w, h),
    DHT,
    SOS_HEAD,
    scanBytes(),
    Buffer.from([0xff, 0xd9]),
  ])
}

/** Every entropy-coded scan of a JPEG, parsed independently. */
export function jpegScans(b) {
  const scans = []
  let off = 2
  while (off < b.length) {
    const m = b[off + 1]
    if (m === 0xd9) break
    const len = b.readUInt16BE(off + 2)
    off += 2 + len
    if (m === 0xda) {
      const start = off
      while (!(b[off] === 0xff && b[off + 1] !== 0x00 && !(b[off + 1] >= 0xd0 && b[off + 1] <= 0xd7))) off++
      scans.push(b.subarray(start, off))
    }
  }
  return Buffer.concat(scans)
}

// ---------------------------------------------------------------- WebP

export function riff(fourcc, data) {
  const h = Buffer.alloc(8)
  h.write(fourcc, 0, 'latin1')
  h.writeUInt32LE(data.length, 4)
  return Buffer.concat([h, data, data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)])
}

export function webpFile(chunks) {
  const body = Buffer.concat(chunks)
  const h = Buffer.alloc(12)
  h.write('RIFF', 0, 'latin1')
  h.writeUInt32LE(body.length + 4, 4)
  h.write('WEBP', 8, 'latin1')
  return Buffer.concat([h, body])
}

export function vp8l(w, h, extra = 21) {
  const d = Buffer.alloc(5 + extra)
  d[0] = 0x2f
  d.writeUInt32LE(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14), 1)
  for (let i = 5; i < d.length; i++) d[i] = (i * 37) & 0xff
  return riff('VP8L', d)
}

export function vp8x(w, h, flags) {
  const d = Buffer.alloc(10)
  d[0] = flags
  d.writeUIntLE(w - 1, 4, 3)
  d.writeUIntLE(h - 1, 7, 3)
  return riff('VP8X', d)
}

export const ALPH = riff('ALPH', Buffer.from([0, 1, 2, 3, 4, 5, 6]))

export function webpWithMetadata(w = 32, h = 16) {
  return webpFile([
    vp8x(w, h, 0x20 | 0x10 | 0x08 | 0x04),
    riff('ICCP', Buffer.from(`${SECRET} icc`)),
    ALPH,
    vp8l(w, h),
    riff('EXIF', exifTiff()),
    riff('XMP ', Buffer.from(XMP)),
    riff('ZZZZ', Buffer.from(SECRET)),
  ])
}

export function animatedWebp(w = 16, h = 16) {
  const frame = (sub) => {
    const head = Buffer.alloc(16)
    head.writeUIntLE(w - 1, 6, 3)
    head.writeUIntLE(h - 1, 9, 3)
    return riff('ANMF', Buffer.concat([head, ...sub]))
  }
  return webpFile([
    vp8x(w, h, 0x02 | 0x08),
    riff('ANIM', Buffer.from([0, 0, 0, 0, 0, 0])),
    frame([vp8l(w, h), riff('ZZZZ', Buffer.from(SECRET))]),
    frame([ALPH, vp8l(w, h, 9)]),
    riff('EXIF', exifTiff()),
  ])
}

// ---------------------------------------------------------------- GIF

/** A real 1x1 GIF89a image block (descriptor + LZW data), white pixel. */
export const GIF_FRAME = Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0x02, 0x02, 0x44, 0x01, 0x00])
export const GIF_GCE = Buffer.from([0x21, 0xf9, 0x04, 0x01, 0x0a, 0x00, 0x00, 0x00])

export function gifHeader(w = 1, h = 1) {
  const b = Buffer.alloc(13 + 6)
  b.write('GIF89a', 0, 'latin1')
  b.writeUInt16LE(w, 6)
  b.writeUInt16LE(h, 8)
  b[10] = 0x80 // global table of 2 colours
  b.set([0xff, 0xff, 0xff, 0, 0, 0], 13)
  return b
}

const subBlocks = (buf) => {
  const out = []
  for (let i = 0; i < buf.length; i += 255) {
    const part = buf.subarray(i, i + 255)
    out.push(Buffer.from([part.length]), part)
  }
  out.push(Buffer.from([0]))
  return Buffer.concat(out)
}

export const gifComment = (text) => Buffer.concat([Buffer.from([0x21, 0xfe]), subBlocks(Buffer.from(text, 'latin1'))])
export const gifApp = (id, data) => Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from(id, 'latin1'), subBlocks(Buffer.from(data))])
export const NETSCAPE = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('NETSCAPE2.0', 'latin1'), Buffer.from([3, 1, 0, 0, 0])])

export function gifWithMetadata() {
  return Buffer.concat([
    gifHeader(),
    NETSCAPE,
    gifComment(`shot at ${GPS}`),
    gifApp('XMP DataXMP', XMP),
    GIF_GCE,
    GIF_FRAME,
    gifComment(SECRET),
    GIF_GCE,
    GIF_FRAME,
    Buffer.from([0x3b]),
  ])
}
