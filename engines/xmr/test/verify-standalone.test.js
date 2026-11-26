// The standalone verifier users download from the site (/verify.mjs).
//
// It is a copy of the operator tools' checking code with no imports from the
// book, so the risk is drift: a copy that says VALID where the tool says
// FAILED (or the reverse) would be worse than no copy. Every case here runs
// tools/verify-rules.mjs or tools/verify-receipt.mjs and web/verify.mjs on the
// same input, good and tampered, and requires the same verdict.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import { execFile, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'xmrpad-verify-'))
process.env.XMRPAD_OPERATOR_KEY = join(dir, 'operator.key')
test.after(() => rmSync(dir, { recursive: true, force: true }))

const { openDb } = await import('../server/db.js')
const { Book } = await import('../server/book.js')
const { SimWallet } = await import('../server/wallet.js')
const { createServer, resolveStatic } = await import('../server/index.js')
const { signReceipt, leafHashV1, leafHashV2, buildTree, buildProof } = await import('../server/receipts.js')
const { BOOT_CONFIG, rulesFrom, signRules } = await import('../server/rules.js')
const { rawPublicKey } = await import('../server/ops.js')
const { FEES } = await import('../server/config.js')
const { hex } = await import('../shared/ops-codec.js')
const tool = await import('../tools/verify-rules.mjs')
const standalone = await import('../web/verify.mjs')

const XMR = 1_000_000_000_000n
const HOUR = 3_600_000
const STANDALONE = 'web/verify.mjs'

const newKey = () => {
  const privateKey = crypto.generateKeyPairSync('ed25519').privateKey
  return { privateKey, publicKey: rawPublicKey(crypto.createPublicKey(privateKey)) }
}
const KEY = newKey()

let n = 0
const save = (value) => {
  const file = join(dir, `in-${++n}.json`)
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value))
  return file
}
const node = (args) => spawnSync(process.execPath, args, { encoding: 'utf8' })
/** Async, so an in-process HTTP server can answer the child. */
const nodeAsync = (args) =>
  new Promise((resolve) =>
    execFile(process.execPath, args, { encoding: 'utf8' }, (err, stdout, stderr) =>
      resolve({ status: err ? (err.code ?? 1) : 0, stdout, stderr }),
    ),
  )

// ---------------------------------------------------------------- rules

function rulesHistory() {
  const clock = { t: 1_800_000_000_000 }
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const boot = (over = null) =>
    new Book(db, wallet, null, null, {
      rulesOptions: { now: () => clock.t, notify: null, ...(over ? { config: rulesFrom({ ...BOOT_CONFIG, ...over }) } : {}) },
    })
  boot()
  clock.t += 1000
  boot({ maxOrderAtomic: 5n * XMR })
  clock.t += 1000
  return boot({ maxOrderAtomic: 5n * XMR, platformBps: 50n, maxTotalBps: 600n, createFeeAtomic: BOOT_CONFIG.createFeeAtomic * 2n })
}

const rulesVerdict = (out) =>
  out
    .split(/\r?\n/)
    .filter((l) => /^(VALID|FAILED|INVALID|rules version|rules history|active now|PENDING|  - |\s+v\d+ )/.test(l) || /^\nVALID/.test(l))
    .join('\n')

test('rules: the standalone copy gives the same verdict as tools/verify-rules.mjs, good and tampered', (t) => {
  const buyBps = FEES.buyBps
  t.after(() => {
    FEES.buyBps = buyBps
  })
  const book = rulesHistory()
  const doc = book.rules.document()
  const history = doc.history
  assert.ok(history.length >= 4)

  const tampered = []
  const edited = structuredClone(doc)
  edited.history[1].rules.caps.maxOrderAtomic = '0'
  tampered.push(['edited rule', edited])
  tampered.push(['dropped version', { ...doc, history: history.filter((r) => r.version !== 2) }])
  const relinked = structuredClone(doc)
  relinked.history[2].prevHash = relinked.history[0].hash
  tampered.push(['relinked', relinked])
  const pending = history.findLast((r) => r.kind === 'pending')
  const { hash, signature, operatorPk, changes, ...unsigned } = pending
  const rushed = signRules({ ...unsigned, effectiveAt: pending.publishedAt + HOUR }, book.receipts.key)
  tampered.push(['notice cut, re-signed by the real key', { ...doc, history: history.map((r) => (r.version === pending.version ? rushed : r)) }])
  const other = newKey()
  tampered.push(['first version signed by another key', { ...doc, history: history.map((r, i) => (i === 0 ? signRules((({ hash, signature, operatorPk, changes, ...u }) => u)(r), other) : r)) }])
  const badSig = structuredClone(doc)
  badSig.history.at(-1).signature = '00'.repeat(64)
  tampered.push(['zeroed signature', badSig])
  tampered.push(['mismatched document operator', { ...doc, operatorPk: hex(other.publicKey) }])

  // The pure functions agree problem for problem.
  for (const [label, d] of [['good', doc], ...tampered]) {
    assert.deepEqual(standalone.verifyHistory(d.history), tool.verifyHistory(d.history), label)
    assert.deepEqual(
      standalone.verifyHistory(d.history, { operatorPk: 'ab'.repeat(32) }),
      tool.verifyHistory(d.history, { operatorPk: 'ab'.repeat(32) }),
      `${label}, pinned to a wrong key`,
    )
  }

  // And so do the command lines: exit code and every verdict line.
  const cases = [
    ['good', [save(doc)], 0],
    ['good, bare array', [save(history)], 0],
    ['good, one version alone', [save(book.rules.version(2))], 0],
    ['good, pinned to the right key', [save(doc), '--key', doc.operatorPk], 0],
    ['pinned to a wrong key', [save(doc), '--key', 'ab'.repeat(32)], 1],
    ['one version, tampered', [save({ ...book.rules.version(2), effectiveAt: 1 })], 1],
    ['not a rules document', [save({ hello: 'world' })], 1],
    ...tampered.map(([label, d]) => [label, [save(d)], 1]),
  ]
  for (const [label, args, expected] of cases) {
    const a = node(['tools/verify-rules.mjs', ...args])
    const b = node([STANDALONE, 'rules', ...args])
    assert.equal(a.status, expected, `${label}: tool exit ${a.status}\n${a.stdout}${a.stderr}`)
    assert.equal(b.status, a.status, `${label}: standalone exit ${b.status}\n${b.stdout}${b.stderr}`)
    assert.equal(rulesVerdict(b.stdout), rulesVerdict(a.stdout), `${label}: verdict lines differ`)
  }
})

// ---------------------------------------------------------------- receipts

const base = () => ({
  assetId: crypto.randomBytes(32).toString('hex'),
  symbol: 'VRFY',
  ownerPk: crypto.randomBytes(32).toString('hex'),
  rho: crypto.randomBytes(32).toString('hex'),
  units: '123456789',
  pricePerUnitAtomic: '1000',
  paidAtomic: '123456789000',
  paidTxid: crypto.randomBytes(32).toString('hex'),
  height: 3_100_000,
  issuedAt: 1_800_000_000_000,
  venue: 'curve',
  settlementMode: 'instant',
  metadataHash: '',
})
const fees = { platformBps: '100', creatorBps: '200', splits: { creator: '7000', rewards: '3000' }, platformFeeAtomic: '1000', creatorFeeAtomic: '2000', creatorShareAtomic: '1400', holderRewardsAtomic: '600' }
const RECEIPTS = {
  v1: () => base(),
  'v1 + rules': () => ({ ...base(), rulesVersion: '1' }),
  v2: () => ({ ...base(), receiptVersion: 2, ...fees, poolShareAtomic: '0' }),
  v3: () => ({ ...base(), receiptVersion: 3, ...fees, rulesVersion: '2' }),
  'v4 with referrer': () => ({ ...base(), receiptVersion: 4, ...fees, referralBps: '2000', referrerPk: crypto.randomBytes(32).toString('hex'), referrerAtomic: '200', rulesVersion: '3' }),
  'v4 without referrer': () => ({ ...base(), receiptVersion: 4, ...fees, referralBps: '2000', referrerPk: '', referrerAtomic: '0', rulesVersion: '3' }),
}
const TAMPER = {
  units: (r) => ({ ...r, units: String(BigInt(r.units) + 1n) }),
  'paid amount': (r) => ({ ...r, paidAtomic: '1' }),
  'platform fee': (r) => ({ ...r, platformFeeAtomic: '999999' }),
  'split order': (r) => ({ ...r, splits: { rewards: '7000', creator: '3000' } }),
  'pool share': (r) => ({ ...r, poolShareAtomic: '5' }),
  'referrer key': (r) => ({ ...r, referrerPk: 'ee'.repeat(32) }),
  'referrer amount': (r) => ({ ...r, referrerAtomic: '100000' }),
  'rules version stripped': ({ rulesVersion, ...r }) => r,
  'rules version changed': (r) => ({ ...r, rulesVersion: '9' }),
  'version downgraded': (r) => ({ ...r, receiptVersion: Math.max(1, Number(r.receiptVersion ?? 1) - 1) }),
  'operator key swapped': (r) => ({ ...r, operatorPk: hex(newKey().publicKey) }),
  'operator key garbage': (r) => ({ ...r, operatorPk: 'zz' }),
  'signature zeroed': (r) => ({ ...r, signature: '00'.repeat(64) }),
}

const receiptVerdict = (out) =>
  out
    .split(/\r?\n/)
    .filter((l) => /SIGNATURE|INCLUSION|leaf matches|leaf version|recomputed root|published root|No liability proof|not signed by/.test(l))
    .join('\n')

function proofsFor(receipt) {
  const others = [1, 2, 3, 4].map(() => ({ assetId: receipt.assetId, ownerPk: crypto.randomBytes(32).toString('hex'), rho: crypto.randomBytes(32).toString('hex'), units: '7' }))
  const notes = [others[0], { assetId: receipt.assetId, ownerPk: receipt.ownerPk, rho: receipt.rho, units: receipt.units }, ...others.slice(1)]
  const make = (hash, version, index = 1) => {
    const leaves = notes.map(hash)
    const { root, levels } = buildTree(leaves)
    return { leaf: hex(leaves[index]), ...(version ? { leafVersion: version } : {}), path: buildProof(levels, index), root: hex(root) }
  }
  const v2 = make(leafHashV2, 2)
  return {
    'v2 proof': [v2, []],
    'v1 proof (no leafVersion)': [make(leafHashV1, null), []],
    'v2 proof, published root given': [v2, ['--root', v2.root]],
    'v2 proof, a different root': [v2, ['--root', 'ab'.repeat(32)]],
    "somebody else's leaf": [make(leafHashV2, 2, 0), []],
    'v1 leaf claimed as v2': [{ ...make(leafHashV1, null), leafVersion: 2 }, []],
    'path step flipped': [{ ...v2, path: v2.path.map((s, i) => (i === 0 ? { ...s, side: s.side === 'right' ? 'left' : 'right' } : s)) }, []],
  }
}

test('receipts v1-v4: the standalone copy gives the same verdict as tools/verify-receipt.mjs, good and tampered', () => {
  let checked = 0
  const outcomes = { valid: 0, invalid: 0, proven: 0, unproven: 0 }
  for (const [name, make] of Object.entries(RECEIPTS)) {
    const good = signReceipt(make(), KEY)
    const inputs = [[`${name}: good`, good, 0]]
    for (const [what, edit] of Object.entries(TAMPER)) {
      const bad = edit(good)
      if (JSON.stringify(bad) === JSON.stringify(good)) continue
      inputs.push([`${name}: ${what}`, bad, null])
    }
    for (const [label, receipt, expected] of inputs) {
      const file = save(receipt)
      const a = node(['tools/verify-receipt.mjs', file])
      const b = node([STANDALONE, 'receipt', file])
      if (expected !== null) assert.equal(a.status, expected, `${label}: tool exit ${a.status}\n${a.stdout}${a.stderr}`)
      assert.equal(b.status, a.status, `${label}: exit codes differ\n--- tool\n${a.stdout}${a.stderr}\n--- standalone\n${b.stdout}${b.stderr}`)
      assert.equal(receiptVerdict(b.stdout), receiptVerdict(a.stdout), `${label}: verdict lines differ`)
      // The exported check agrees with the exit code.
      assert.equal(standalone.checkReceiptSignature(receipt).valid, a.status === 0, label)
      outcomes[a.status === 0 ? 'valid' : 'invalid']++
      checked++
    }
    // Inclusion proofs, good and bad, against the good receipt.
    const file = save(good)
    for (const [label, [proof, extra]] of Object.entries(proofsFor(good))) {
      const pf = save(proof)
      const a = node(['tools/verify-receipt.mjs', file, '--proof', pf, ...extra])
      const b = node([STANDALONE, 'receipt', file, '--proof', pf, ...extra])
      assert.equal(b.status, a.status, `${name}, ${label}: exit codes differ\n${a.stdout}\n${b.stdout}`)
      assert.equal(receiptVerdict(b.stdout), receiptVerdict(a.stdout), `${name}, ${label}: verdict lines differ`)
      const rootIdx = extra.indexOf('--root')
      assert.equal(standalone.checkInclusion(good, proof, rootIdx === -1 ? null : extra[rootIdx + 1]).proven, a.status === 0)
      outcomes[a.status === 0 ? 'proven' : 'unproven']++
      checked++
    }
  }
  assert.ok(checked > 80, `only ${checked} cases ran`)
  // Edits to a field a version does not sign (a pool share on a v3 receipt)
  // verify in both, which is right; everything signed must be rejected. Each
  // version: 3 good proofs, 4 bad.
  const versions = Object.keys(RECEIPTS).length
  assert.ok(outcomes.invalid >= versions * 6, JSON.stringify(outcomes))
  assert.equal(outcomes.proven, versions * 3, JSON.stringify(outcomes))
  assert.equal(outcomes.unproven, versions * 4, JSON.stringify(outcomes))
  // At least one of each outcome, or the comparison proves nothing.
  const good = save(signReceipt(RECEIPTS.v3(), KEY))
  assert.match(node([STANDALONE, 'receipt', good]).stdout, /SIGNATURE {2}: VALID/)
  assert.match(node([STANDALONE, 'receipt', save({ ...JSON.parse(readFileSync(good, 'utf8')), units: '1' })]).stdout, /SIGNATURE {2}: INVALID/)
})

// ---------------------------------------------------------------- served, and live against a book

test('/verify.mjs is served as one standalone file; nothing else with .mjs is', async (t) => {
  assert.ok(resolveStatic('/verify.mjs'))
  for (const bad of ['/web/verify.mjs', '/js/verify.mjs', '/verify.mjs.bak', '/Verify.mjs', '/tools/verify-rules.mjs', '/verify.mjs/']) {
    assert.equal(resolveStatic(bad), null, bad)
  }
  const text = readFileSync(new URL('../web/verify.mjs', import.meta.url), 'utf8')
  const imports = [...text.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1])
  assert.ok(imports.length > 0)
  for (const spec of imports) assert.match(spec, /^node:/, `verify.mjs imports ${spec}; it must use Node built-ins only`)
  assert.match(text, /STANDALONE COPY/)

  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const server = createServer({ db, wallet, book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r) }))
  const res = await fetch(`http://127.0.0.1:${server.address().port}/verify.mjs`)
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type'), /javascript/)
  assert.equal(await res.text(), text)
  for (const page of ['/rules.html', '/reserves.html']) {
    const html = await (await fetch(`http://127.0.0.1:${server.address().port}${page}`)).text()
    assert.match(html, /href="\/verify\.mjs"/, `${page} points users at /verify.mjs`)
    assert.doesNotMatch(html, /tools\//, `${page} no longer names the operator's tools`)
  }
})

/** A wallet whose reserve proof claims to be real, for the wallet-rpc path. */
function realishWallet() {
  const sim = new SimWallet()
  return new Proxy(sim, {
    get(target, prop) {
      if (prop === 'info') return async () => ({ ...(await target.info()), simulated: false, primaryAddress: '5AbcRealLookingAddress' })
      if (prop === 'reserveProof') return async () => ({ signature: 'ReserveProofV2abc', simulated: false })
      const v = Reflect.get(target, prop, target)
      return typeof v === 'function' ? v.bind(target) : v
    },
  })
}

function fakeWalletRpc(answer) {
  const calls = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      calls.push({ path: req.url, body: JSON.parse(body) })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(answer))
    })
  })
  return { server, calls }
}

test('live: node verify.mjs <site> checks rules, root and reserves; --wallet-rpc calls check_reserve_proof', async (t) => {
  const wallet = realishWallet()
  const db = openDb(':memory:')
  const book = new Book(db, wallet)
  book.receipts.publishRoot(3_000_000)
  const server = createServer({ db, wallet, book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const site = `http://127.0.0.1:${server.address().port}`
  const good = fakeWalletRpc({ jsonrpc: '2.0', id: '0', result: { good: true, total: '5000', spent: '0' } })
  const bad = fakeWalletRpc({ jsonrpc: '2.0', id: '0', result: { good: false, total: '0', spent: '0' } })
  await new Promise((r) => good.server.listen(0, '127.0.0.1', r))
  await new Promise((r) => bad.server.listen(0, '127.0.0.1', r))
  t.after(async () => {
    for (const s of [server, good.server, bad.server]) await new Promise((r) => { s.closeAllConnections?.(); s.close(r) })
  })

  const plain = await nodeAsync([STANDALONE, site])
  assert.equal(plain.status, 0, plain.stdout + plain.stderr)
  assert.match(plain.stdout, /VALID: every signature/)
  assert.match(plain.stdout, /SIGNATURE {2}: VALID/, 'the liability root signature is checked')
  assert.match(plain.stdout, /check_reserve_proof 5AbcRealLookingAddress reserve\.sig XPAD-RESERVE-PROOF-V1;/)
  assert.match(plain.stdout, /RESERVE PROOF: NOT CHECKED/)
  // The operator tool reaches the same rules verdict over HTTP.
  const toolRun = await nodeAsync(['tools/verify-rules.mjs', site])
  assert.equal(toolRun.status, plain.status)

  const checked = await nodeAsync([STANDALONE, 'reserves', site, '--wallet-rpc', `http://127.0.0.1:${good.server.address().port}`])
  assert.equal(checked.status, 0, checked.stdout)
  assert.match(checked.stdout, /RESERVE PROOF: VALID/)
  assert.equal(good.calls.length, 1)
  assert.equal(good.calls[0].path, '/json_rpc')
  assert.equal(good.calls[0].body.method, 'check_reserve_proof')
  assert.equal(good.calls[0].body.params.signature, 'ReserveProofV2abc')
  assert.match(good.calls[0].body.params.message, /^XPAD-RESERVE-PROOF-V1;/)

  const refused = await nodeAsync([STANDALONE, 'reserves', site, '--wallet-rpc', `http://127.0.0.1:${bad.server.address().port}`])
  assert.equal(refused.status, 1)
  assert.match(refused.stdout, /FAILED/)

  // A book whose root is signed by a key other than the one the user pins.
  const pinnedWrong = await nodeAsync([STANDALONE, 'reserves', site, '--key', 'ab'.repeat(32)])
  assert.equal(pinnedWrong.status, 1)
  assert.match(pinnedWrong.stdout, /not the rules key/)

  // A receipt fetched by id (owner + rho) from the site.
  const missing = await nodeAsync([STANDALONE, 'receipt', site, '--owner', 'ab'.repeat(32), '--rho', 'cd'.repeat(32)])
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /404/)
})

test('a simulated book is reported as simulated, never as a checked reserve', async (t) => {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const server = createServer({ db, wallet, book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r) }))
  const out = await nodeAsync([STANDALONE, 'reserves', `http://127.0.0.1:${server.address().port}`, '--wallet-rpc', 'http://127.0.0.1:9'])
  assert.match(out.stdout, /SIMULATED/)
  assert.doesNotMatch(out.stdout, /RESERVE PROOF: VALID/)
})
