// Fetch-by-URL for token art (server/media.js ingestUrl), from the position
// of a creator who wants the book's server to make a request for them: to
// its own loopback, the cloud metadata service, a LAN router, through a DNS
// name that answers public first and private second (rebinding), through a
// redirect, an odd IP spelling, or with a body that never ends.
//
// DNS and the network are both injected: a stub resolver and a stub
// transport stand in for them, so every case is exact and nothing leaves
// this machine.

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Media, httpsTransport, isPrivateAddress, pinnedLookup, stripMetadata } from '../server/media.js'
import { plainPng, pngWithMetadata, SECRET } from './media-fixtures.mjs'

const ASSET = 'cd'.repeat(32)
const PUBLIC = '93.184.216.34'
const dir = () => mkdtempSync(join(tmpdir(), 'xmrpad-ssrf-'))

function fakeRes(status, headers = {}, chunks = []) {
  const res = {
    statusCode: status,
    headers,
    destroyed: false,
    read: 0,
    destroy() {
      res.destroyed = true
    },
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) {
        if (res.destroyed) return
        res.read++
        yield c
      }
    },
  }
  return res
}

/** A stub world: `dns` maps a name to a list of answers (or a function of the call count). */
function world({ dns = {}, routes = {} } = {}) {
  const lookups = []
  const requests = []
  const lookup = async (host) => {
    lookups.push(host)
    const a = dns[host]
    const v = typeof a === 'function' ? a(lookups.filter((h) => h === host).length) : a
    if (!v) throw new Error('ENOTFOUND')
    return v.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
  }
  const transport = async (req) => {
    requests.push(req)
    const r = routes[`${req.hostname}${req.path}`]
    if (!r) return fakeRes(404)
    return typeof r === 'function' ? r(req) : r
  }
  return { lookups, requests, media: new Media({ dir: dir(), lookup, transport }) }
}

const png = (h = {}) => fakeRes(200, { 'content-type': 'image/png', ...h }, [pngWithMetadata()])

test('V-SSRF1 every private, internal and special-purpose address is refused, in every IPv6 disguise', () => {
  for (const ip of [
    '0.0.0.0', '0.1.2.3', '127.0.0.1', '127.255.255.254', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.127.255.255',
    '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '224.0.0.1', '239.255.255.255', '240.0.0.1',
    '255.255.255.255', '192.0.0.8', '192.0.2.1', '198.18.0.1', '198.51.100.7', '203.0.113.9',
    '::', '::1', '0:0:0:0:0:0:0:1', 'fc00::1', 'fdff:ffff::1', 'fe80::1', 'febf::1', 'fec0::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', '::FFFF:192.168.0.1',
    '::127.0.0.1', '::10.0.0.1', '::8.8.8.8',
    '64:ff9b::127.0.0.1', '64:ff9b::a00:1', '64:ff9b::a9fe:a9fe', '64:ff9b:1::1',
    '2002:7f00:1::', '2002:c0a8:101::1', '2001:db8::1', '2001:0:4136:e378::1', '100::1',
    'fe80::1%eth0', 'not-an-ip', '', '1.2.3', '1.2.3.256', '::ffff:1.2.3', '1:2:3:4:5:6:7:8:9',
  ]) {
    assert.equal(isPrivateAddress(ip), true, `${ip} must be refused`)
  }
  for (const ip of [PUBLIC, '8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1']) {
    assert.equal(isPrivateAddress(ip), false, `${ip} is public`)
  }
})

test('V-SSRF2 schemes, IP literals in odd forms, userinfo, ports, onion and localhost are refused before any DNS or connection', async () => {
  const w = world()
  for (const url of [
    'http://cdn.example.test/a.png', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'file:///etc/passwd', 'ftp://cdn.example.test/a.png',
    'gopher://cdn.example.test/', '', '//cdn.example.test/a.png',
    'https://127.0.0.1/a.png', 'https://2130706433/a.png', 'https://0177.0.0.1/a.png', 'https://0x7f.1/a.png', 'https://0x7f000001/',
    'https://127.1/a.png', 'https://[::1]/a.png', 'https://[::ffff:127.0.0.1]/', 'https://169.254.169.254/latest/meta-data/',
    'https://user:pw@cdn.example.test/a.png', 'https://cdn.example.test@127.0.0.1/', 'https://cdn.example.test:8443/a.png', 'https://cdn.example.test:80/a.png',
    `https://${'a'.repeat(56)}.onion/a.png`, 'https://localhost/a.png', 'https://metadata.google.internal/', 'https://xn--80ak6aa92e.com/a.png',
    'https://cdn.example.test./a.png', 'https://cdn.example.test/%2e%2e/a.png', `https://cdn.example.test/${'a'.repeat(3000)}`,
  ]) {
    await assert.rejects(w.media.ingestUrl({ assetId: ASSET, kind: 'logo', url }), /must be https|refused|onion|too long/, url)
  }
  assert.equal(w.lookups.length, 0, 'nothing was resolved')
  assert.equal(w.requests.length, 0, 'nothing was connected to')
})

test('V-SSRF3 a name with ANY private answer is refused, even when another answer is public', async () => {
  const w = world({
    dns: { 'mixed.example.test': [PUBLIC, '10.0.0.5'], 'inside.example.test': ['127.0.0.1'], 'v6.example.test': ['::1'], 'mapped.example.test': ['::ffff:169.254.169.254'], 'none.example.test': [] },
    routes: {},
  })
  for (const host of ['mixed', 'inside', 'v6', 'mapped']) {
    await assert.rejects(w.media.ingestUrl({ assetId: ASSET, kind: 'logo', url: `https://${host}.example.test/a.png` }), /private or internal/, host)
  }
  await assert.rejects(w.media.ingestUrl({ assetId: ASSET, kind: 'logo', url: 'https://none.example.test/a.png' }), /no address/)
  await assert.rejects(w.media.ingestUrl({ assetId: ASSET, kind: 'logo', url: 'https://gone.example.test/a.png' }), /could not be resolved: ENOTFOUND/)
  assert.equal(w.requests.length, 0)
})

test('V-SSRF4 DNS rebinding: the checked address is the one connected to; the name is never resolved a second time', async () => {
  // First answer public, every later answer private: a rebinding name.
  const w = world({
    dns: { 'rebind.example.test': (n) => (n === 1 ? [PUBLIC] : ['127.0.0.1']) },
    routes: { 'rebind.example.test/a.png': png() },
  })
  const stored = await w.media.ingestUrl({ assetId: ASSET, kind: 'logo', url: 'https://rebind.example.test/a.png' })
  assert.equal(stored.type, 'image/png')
  assert.deepEqual(w.lookups, ['rebind.example.test'], 'one lookup only')
  assert.equal(w.requests.length, 1)
  assert.equal(w.requests[0].address, PUBLIC, 'the socket goes to the address that was checked')
  assert.equal(w.requests[0].hostname, 'rebind.example.test', 'TLS name and Host stay the name')
  assert.equal(w.requests[0].headers.host, 'rebind.example.test')
  assert.equal(w.requests[0].headers.cookie, undefined)
  assert.equal(w.requests[0].headers.authorization, undefined)
  assert.ok(!stored.removed.includes('IDAT'))
  assert.ok(!w.media.read(ASSET, 'logo').bytes.includes(Buffer.from(SECRET)), 'fetched art is stripped too')

  // The default transport really pins: its lookup answers the checked
  // address in both callback styles and never asks DNS.
  const lk = pinnedLookup(PUBLIC, 4)
  lk('rebind.example.test', {}, (err, address, family) => assert.deepEqual([err, address, family], [null, PUBLIC, 4]))
  lk('rebind.example.test', { all: true }, (err, list) => assert.deepEqual(list, [{ address: PUBLIC, family: 4 }]))
  lk('rebind.example.test', (err, address) => assert.equal(address, PUBLIC))
  let opts
  const fakeRequest = (o) => {
    opts = o
    const handlers = {}
    const req = { on: (e, f) => ((handlers[e] = f), req), end: () => handlers.response(fakeRes(200)) }
    return req
  }
  await httpsTransport({ request: fakeRequest })({ address: PUBLIC, family: 4, hostname: 'cdn.example.test', path: '/a.png', headers: { host: 'cdn.example.test' } })
  assert.equal(opts.host, 'cdn.example.test')
  assert.equal(opts.servername, 'cdn.example.test')
  assert.equal(opts.port, 443)
  assert.equal(opts.protocol, 'https:')
  assert.equal(opts.agent, false, 'no pooled sockets')
  opts.lookup('cdn.example.test', { all: true }, (e, list) => assert.equal(list[0].address, PUBLIC))
})

test('V-SSRF5 redirects: each hop re-checked; to an internal name, an IP, http or a third hop is refused', async () => {
  const redirect = (to) => fakeRes(302, { location: to })
  const w = world({
    dns: { 'a.example.test': [PUBLIC], 'b.example.test': [PUBLIC], 'c.example.test': [PUBLIC], 'inside.example.test': ['10.1.2.3'] },
    routes: {
      'a.example.test/internal': redirect('https://inside.example.test/x.png'),
      'a.example.test/ip': redirect('https://169.254.169.254/latest/meta-data/'),
      'a.example.test/decimal': redirect('https://2130706433/'),
      'a.example.test/http': redirect('http://b.example.test/a.png'),
      'a.example.test/file': redirect('file:///etc/passwd'),
      'a.example.test/none': fakeRes(301, {}),
      'a.example.test/two': redirect('/hop2'),
      'a.example.test/hop2': redirect('https://b.example.test/a.png'),
      'b.example.test/a.png': png(),
      'a.example.test/three': redirect('https://b.example.test/h2'),
      'b.example.test/h2': redirect('https://c.example.test/h3'),
      'c.example.test/h3': redirect('https://b.example.test/a.png'),
    },
  })
  const go = (path) => w.media.ingestUrl({ assetId: ASSET, kind: 'logo', url: `https://a.example.test${path}` })
  await assert.rejects(go('/internal'), /private or internal/)
  await assert.rejects(go('/ip'), /refused/)
  await assert.rejects(go('/decimal'), /refused/)
  await assert.rejects(go('/http'), /must be https/)
  await assert.rejects(go('/file'), /must be https/)
  await assert.rejects(go('/none'), /no location/)
  await assert.rejects(go('/three'), /more than 2 times/)
  assert.ok(!w.requests.some((r) => r.hostname === 'inside.example.test'), 'never connected inside')
  const ok = await go('/two')
  assert.equal(ok.type, 'image/png')
})

test('V-SSRF6 size is capped while streaming, before reading when declared, and the time is capped', async () => {
  const big = Array.from({ length: 50 }, () => Buffer.alloc(10_000))
  const endless = fakeRes(200, { 'content-type': 'image/png' }, big)
  const w = world({
    dns: { 'big.example.test': [PUBLIC] },
    routes: {
      'big.example.test/stream': endless,
      'big.example.test/declared': fakeRes(200, { 'content-length': '9999999' }, big),
      'big.example.test/html': fakeRes(200, { 'content-type': 'text/html' }, [Buffer.from('<html>')]),
      'big.example.test/500': fakeRes(500),
      'big.example.test/slow': (req) => new Promise((_, reject) => req.signal.addEventListener('abort', () => reject(new Error('aborted by the time cap')))),
    },
  })
  const go = (path, timeoutMs) => w.media.ingestUrl({ assetId: ASSET, kind: 'logo', url: `https://big.example.test${path}`, timeoutMs })
  await assert.rejects(go('/stream'), (e) => e.status === 413)
  assert.ok(endless.destroyed, 'the connection is dropped')
  assert.ok(endless.read <= 21, `stopped reading at the cap (read ${endless.read} of 50 chunks)`)
  await assert.rejects(go('/declared'), /over the limit/)
  await assert.rejects(go('/html'), /serves text\/html/)
  await assert.rejects(go('/500'), /HTTP 500/)
  const t0 = Date.now()
  await assert.rejects(go('/slow', 150), /could not be fetched: aborted by the time cap/)
  assert.ok(Date.now() - t0 < 2000)
})

test('a fetched file is held to the same rules as an upload: type from magic bytes, stripped, hashed', async () => {
  const w = world({
    dns: { 'cdn.example.test': [PUBLIC] },
    routes: {
      'cdn.example.test/lie.png': fakeRes(200, { 'content-type': 'image/jpeg' }, [plainPng()]),
      'cdn.example.test/poly.png': fakeRes(200, { 'content-type': 'image/png' }, [Buffer.concat([plainPng(), Buffer.from('<html>')])]),
      'cdn.example.test/ok.png': fakeRes(200, {}, [pngWithMetadata()]),
    },
  })
  await assert.rejects(w.media.ingestUrl({ assetId: ASSET, kind: 'logo', url: 'https://cdn.example.test/lie.png' }), /claims to be image\/jpeg/)
  await assert.rejects(w.media.ingestUrl({ assetId: ASSET, kind: 'logo', url: 'https://cdn.example.test/poly.png' }), /after IEND/)
  const ok = await w.media.ingestUrl({ assetId: ASSET, kind: 'logo', url: 'https://cdn.example.test/ok.png' })
  assert.ok(w.media.read(ASSET, 'logo').bytes.equals(stripMetadata(pngWithMetadata(), 'image/png').bytes))
  assert.equal(ok.bytes, w.media.read(ASSET, 'logo').size)
})
