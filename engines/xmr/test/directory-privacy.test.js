// Directory corrections over HTTP: unreviewed corrections and submitter
// identity stay with the operator (audit/leak-audit.md, owner decision 4).
// The public sees accepted corrections only: what changed and on what
// evidence, never who sent it, their note, or the reviewer's notes.

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const keyDir = mkdtempSync(join(tmpdir(), 'xmrpad-dirpriv-'))
process.env.XMRPAD_OPERATOR_KEY = join(keyDir, 'operator.key')
test.after(() => rmSync(keyDir, { recursive: true, force: true }))

const { openDb } = await import('../server/db.js')
const { Book } = await import('../server/book.js')
const { SimWallet } = await import('../server/wallet.js')
const { createServer } = await import('../server/index.js')
const { Directory, openDirectory } = await import('../server/directory.js')

const TOKEN = 'directory-privacy-token'
const SECRETS = ['Alice Submitter', 'Bob Pending', 'Carol Rejected', 'my phone is 555-0100', 'reviewer-eve', 'internal review note']

async function boot(t) {
  const directory = new Directory(openDirectory(':memory:'))
  directory.upsertEntry({ slug: 'shop', name: 'Shop', website: 'https://shop.test/', category: 'Businesses' })
  const accepted = directory.submit({ slug: 'shop', field: 'website', newValue: 'https://new-shop.test/', evidenceUrl: 'https://shop.test/moved', note: 'my phone is 555-0100', submitter: 'Alice Submitter' })
  directory.review({ id: accepted.id, decision: 'accepted', reviewer: 'reviewer-eve', reviewNote: 'internal review note' })
  const pending = directory.submit({ slug: 'shop', field: 'name', newValue: 'Totally Different Name', submitter: 'Bob Pending' })
  const rejected = directory.submit({ slug: 'shop', field: 'description', newValue: 'spam spam', submitter: 'Carol Rejected' })
  directory.review({ id: rejected.id, decision: 'rejected', reviewer: 'reviewer-eve' })

  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet)
  const server = createServer({ db, wallet, book, directory })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const before = process.env.XMRPAD_OPERATOR_TOKEN
  process.env.XMRPAD_OPERATOR_TOKEN = TOKEN
  t.after(() => {
    if (before === undefined) delete process.env.XMRPAD_OPERATOR_TOKEN
    else process.env.XMRPAD_OPERATOR_TOKEN = before
    return new Promise((r) => { server.closeAllConnections?.(); server.close(r) })
  })
  const base = `http://127.0.0.1:${server.address().port}`
  const get = async (path, headers = {}) => {
    const res = await fetch(base + path, { headers })
    return { status: res.status, text: await res.text() }
  }
  return { get, accepted, pending, rejected }
}

test('public: /api/directory/submissions lists accepted corrections only, with no submitter', async (t) => {
  const { get, accepted, pending, rejected } = await boot(t)
  for (const path of ['/api/directory/submissions', '/api/directory/submissions?slug=shop', '/api/directory/submissions?status=accepted']) {
    const { status, text } = await get(path)
    assert.equal(status, 200, path)
    const rows = JSON.parse(text).data
    assert.deepEqual(rows.map((r) => r.id), [accepted.id], path)
    assert.deepEqual(Object.keys(rows[0]).sort(), ['evidenceUrl', 'field', 'id', 'newValue', 'oldValue', 'reviewedAt', 'slug', 'status'])
    for (const s of SECRETS) assert.ok(!text.includes(s), `${path} leaks "${s}"`)
    assert.ok(!text.includes(pending.id) && !text.includes(rejected.id), `${path} lists an unaccepted correction`)
    assert.ok(!text.includes('Totally Different Name'), 'a pending value is not public')
  }
  // Asking for the queue without the token is refused, not quietly answered.
  for (const status of ['pending', 'rejected', '']) {
    const res = await get(`/api/directory/submissions?status=${status}`)
    assert.equal(res.status, 401, `status=${status}`)
    for (const s of SECRETS) assert.ok(!res.text.includes(s))
  }
  const wrong = await get('/api/directory/submissions?status=pending', { 'x-operator-token': 'wrong' })
  assert.equal(wrong.status, 401)
})

test('public: entry and list show the accepted change without who sent it', async (t) => {
  const { get, pending } = await boot(t)
  for (const path of ['/api/directory/entry?slug=shop', '/api/directory']) {
    const { status, text } = await get(path)
    assert.equal(status, 200, path)
    for (const s of SECRETS) assert.ok(!text.includes(s), `${path} leaks "${s}"`)
    assert.ok(!text.includes(pending.id), `${path} names a pending correction`)
    assert.ok(!text.includes('Totally Different Name'), `${path} shows a pending value`)
  }
  const entry = JSON.parse((await get('/api/directory/entry?slug=shop')).text).data
  assert.equal(entry.entry.website, 'https://new-shop.test/', 'the accepted correction applies')
  assert.equal(entry.entry.correctedFields.length, 1)
  assert.equal(entry.corrections.length, 1)
  assert.equal(entry.corrections[0].status, 'accepted')
})

test('operator: the token shows the whole queue with submitters and notes', async (t) => {
  const { get, pending, rejected, accepted } = await boot(t)
  const h = { 'x-operator-token': TOKEN }
  const queue = JSON.parse((await get('/api/directory/submissions', h)).text).data
  assert.deepEqual(queue.map((r) => r.id), [pending.id], 'the operator default is the pending queue')
  assert.equal(queue[0].submitter, 'Bob Pending')
  const all = JSON.parse((await get('/api/directory/submissions?status=', h)).text).data
  assert.deepEqual(new Set(all.map((r) => r.id)), new Set([pending.id, rejected.id, accepted.id]))
  assert.ok(all.some((r) => r.note === 'my phone is 555-0100'))
  const entry = JSON.parse((await get('/api/directory/entry?slug=shop', h)).text).data
  assert.equal(entry.corrections.length, 3)
})
