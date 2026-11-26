// The two standalone verifiers (tools/verify-receipt.mjs, web/verify.mjs)
// check character receipts with their own copy of the encoding, and agree
// with the server's.

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { characterReceiptBytes } from '../../server/receipts.js'
import { characterReceiptBytes as webBytes, checkCharacterReceiptSignature } from '../../web/verify.mjs'
import { bootChars, makeCollection, mint, resell } from './characters-helpers.mjs'

test('standalone verifiers accept every character receipt and refuse a tampered one', async () => {
  const ctx = bootChars()
  const col = await makeCollection(ctx, { supply: 4n })
  const a = await mint(ctx, { collectionId: col.collectionId })
  await mint(ctx, { collectionId: col.collectionId })
  await resell(ctx, { seller: a.keys, characterId: a.characterId, price: 2_000_000_000n })
  const receipts = ctx.book.characters.receiptsOf(Buffer.from(a.keys.pub).toString('hex'))
  assert.equal(receipts.length, 3)
  const dir = mkdtempSync(join(tmpdir(), 'xpad-charrcpt-'))
  for (const r of receipts) {
    assert.ok(characterReceiptBytes(r).equals(webBytes(r)), 'web copy encodes the same bytes')
    assert.equal(checkCharacterReceiptSignature(r).valid, true)
    assert.equal(checkCharacterReceiptSignature({ ...r, priceAtomic: '7' }).valid, false)
    const good = join(dir, `${r.kind}.json`)
    writeFileSync(good, JSON.stringify(r))
    const out = execFileSync(process.execPath, ['tools/verify-receipt.mjs', good], { encoding: 'utf8' })
    assert.match(out, /SIGNATURE {2}: VALID/)
    const bad = join(dir, `${r.kind}-bad.json`)
    writeFileSync(bad, JSON.stringify({ ...r, ownerPk: '00'.repeat(32) }))
    assert.throws(() => execFileSync(process.execPath, ['tools/verify-receipt.mjs', bad], { encoding: 'utf8', stdio: 'pipe' }))
  }
})
