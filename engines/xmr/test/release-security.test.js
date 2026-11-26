import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { normaliseArt } from '../server/characters.js'
import { pngWithMetadata, pngChunks, SECRET, GPS, plainPng } from './media-fixtures.mjs'
import { balBoot, deposit, keypair, XMR } from './balances-helpers.mjs'
import { bootChars, makeCollection } from './attack/characters-helpers.mjs'
import { Safety } from '../server/safety.js'

test('R-ART1 character uploads strip private metadata before storing; signed source digest stays stable', () => {
  const input = pngWithMetadata()
  const art = normaliseArt({ kind: 'upload' }, input.toString('base64'))
  const stored = Buffer.from(art.image.b64, 'base64')
  assert.equal(stored.includes(Buffer.from(SECRET)), false)
  assert.equal(stored.includes(Buffer.from(GPS)), false)
  assert.deepEqual(pngChunks(stored).filter(([t]) => t === 'IDAT'), pngChunks(input).filter(([t]) => t === 'IDAT'))
  assert.equal(art.image.sha256, crypto.createHash('sha256').update(stored).digest('hex'))
  assert.equal(art.descriptor.sha256, crypto.createHash('sha256').update(input).digest('hex'))
  assert.throws(() => normaliseArt({ kind: 'upload' }, Buffer.concat([plainPng(), Buffer.from('<html>')]).toString('base64')), /trailing|after|end/i)
})

test('R-ART1 legacy approved uploads are sanitized on read and publish the served digest', async t => {
  const env = bootChars()
  t.after(() => env.db.close())
  const image = pngWithMetadata(), b64 = image.toString('base64')
  const c = await makeCollection(env, { art: { kind: 'upload' }, imageBase64: b64 })
  env.db.prepare("UPDATE char_collections SET art_status = 'approved' WHERE collection_id = ?").run(c.collectionId)
  env.db.prepare('UPDATE char_art SET b64 = ?, sha256 = ? WHERE collection_id = ?').run(b64, crypto.createHash('sha256').update(image).digest('hex'), c.collectionId)
  const served = env.book.characters.art(c.collectionId)
  assert.equal(served.bytes.includes(Buffer.from(SECRET)), false)
  assert.equal(env.book.characters.publicCollection(c.collectionId).art.sha256, crypto.createHash('sha256').update(served.bytes).digest('hex'))
})

for (const fault of ['vanished', 'amount', 'refresh', 'intact']) {
  test(`R-BAL3 reorg rechecks final balance funding and persists a book-wide hold: ${fault}`, async t => {
    const env = balBoot()
    t.after(() => env.db.close())
    const d = await deposit(env, keypair(), 2n * XMR)
    await env.book.tick()
    assert.equal(env.db.prepare('SELECT final FROM bal_credits WHERE deposit_id = ?').get(d.depositId).final, 1)
    const incident = { divergedAt: env.wallet.blockHeight - 2, depth: 3, oldTip: env.wallet.blockHeight, newTip: env.wallet.blockHeight + 1 }
    let pending = incident
    env.book.reorgWatch = { check: async () => { const i = pending; pending = null; return i }, record: () => {}, status: () => ({}) }
    if (fault === 'vanished') env.wallet.incoming.delete(d.addressIndex)
    if (fault === 'amount') env.wallet.incoming.get(d.addressIndex)[0].amount = XMR
    if (fault === 'refresh') env.wallet.refresh = async () => { throw new Error('local injected refresh failure') }
    await env.book.tick()
    const held = env.book.safety.moneyOutBlocked()
    if (fault === 'intact') assert.equal(held, null)
    else {
      assert.match(held ?? '', /balance.*reorg|reorg.*balance/i)
      assert.match(env.book.safety.holdFills() ?? '', /balance.*reorg|reorg.*balance/i, 'fills must pause along with payouts')
      assert.equal(env.db.prepare("SELECT value FROM book_flags WHERE key = 'balance-reorg'").get()?.value, 'on')
      assert.ok(new Safety(env.db, { secondary: null }).moneyOutBlocked(), 'a fresh safety instance must load the persisted hold')
      await env.book.tick()
      assert.ok(env.book.safety.moneyOutBlocked(), 'ordinary ticks must not clear operator-review holds')
    }
  })
}
