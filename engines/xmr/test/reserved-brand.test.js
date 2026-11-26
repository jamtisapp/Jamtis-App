import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { usesReservedBrand } from '../server/symbols.js'

const OWNER = 'ab'.repeat(32)
const OTHER = 'cd'.repeat(32)

test('the Moonero brand, lookalikes included, is detected in names and symbols', () => {
  for (const t of ['MOONERO', 'Moonero', 'M00NERO', 'moon ero', 'MOONEROCAT', 'The Moonero Coin']) assert.equal(usesReservedBrand(t), true, t)
  for (const t of ['MONERO', 'MOON', 'MONEROCHAN', 'Moon Cat']) assert.equal(usesReservedBrand(t), false, t)
})

test('only an owner creator key can launch a coin named Moonero', async () => {
  const book = new Book(openDb(':memory:'), new SimWallet(), null, null, { ownerKeys: [OWNER] })
  const ask = (name, symbol, pubkey) => book.createMarket({ name, symbol, identity: pubkey ? { creator: { pubkey } } : {} })
  for (const [name, symbol, pk] of [['Moonero', 'MOON1', OTHER], ['Fan coin', 'M00NERO', OTHER], ['Moonero', 'MNRO', null]]) {
    await assert.rejects(ask(name, symbol, pk), (err) => err.status === 403 && /reserved for an official coin/.test(err.message), `${name}/${symbol}`)
  }
  const ok = await ask('Moonero', 'MOONERO', OWNER)
  assert.ok(ok.assetId)
  const unrelated = await ask('Moon Cat', 'MCAT', OTHER)
  assert.ok(unrelated.assetId)
})
