// V-CHR26, V-CHR27: the HTTP surface (404 when off; the full flow when on)
// and the wording rule: "characters", "collectibles", "creator royalties",
// "collector rewards (a share of trading fees)", "backing". Never the words
// below, in the character code or in anything the character API serves.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { openDb } from '../../server/db.js'
import { Book } from '../../server/book.js'
import { SimWallet } from '../../server/wallet.js'
import { createServer } from '../../server/index.js'
import { actionBytes } from '../../server/opsactions.js'
import crypto from 'node:crypto'
import {
  PNG_B64,
  claimOp,
  collectionOp,
  hex,
  keypair,
  listOp,
  mintOp,
  buyOp,
  DEPOSIT_CONFIRMATIONS,
  EXIT_FINALITY_CONFIRMATIONS,
  testArt,
} from './characters-helpers.mjs'

// Owner wording update (17 Oct): "NFT" and "Liquid NFT" are the product's
// names and allowed; still never "dividends", "yield", "returns", "raise",
// "invest". "profit" is kept on the list as the stricter default.
// "returns" (the money sense) is forbidden; the singular "return" stays legal
// because it is a JavaScript keyword and plain refund wording ("too small to
// return on chain").
export const FORBIDDEN = /\b(rais(e|es|ed|ing)|dividends?|yields?|returns|invest\w*|profit\w*)\b/i

async function serve(options) {
  const db = openDb(':memory:')
  const wallet = new SimWallet()
  const book = new Book(db, wallet, null, null, options)
  const server = createServer({ db, wallet, book })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const seen = []
  const api = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    })
    const text = await res.text()
    seen.push(text)
    let json = null
    try {
      json = JSON.parse(text)
    } catch {}
    return { status: res.status, body: json, text }
  }
  return { db, wallet, book, api, seen, base, close: () => new Promise((r) => server.close(r)) }
}

test('V-CHR26 flag off: every character route answers 404', async () => {
  const s = await serve({})
  try {
    for (const [m, p] of [
      ['GET', '/api/collections'],
      ['GET', `/api/collection/${'a'.repeat(64)}`],
      ['POST', '/api/collection/create'],
      ['GET', `/api/character/${'b'.repeat(64)}`],
      ['POST', '/api/character/mint'],
      ['POST', '/api/character/buy'],
      ['POST', '/api/character/list'],
      ['POST', '/api/character/delist'],
      ['POST', '/api/character/claim'],
      ['POST', '/api/character/creator-claim'],
      ['GET', `/api/characters?owner=${'c'.repeat(64)}`],
    ]) {
      const r = await s.api(m, p, m === 'POST' ? '00' : undefined)
      assert.equal(r.status, 404, `${m} ${p}`)
    }
  } finally {
    await s.close()
  }
})

test('V-CHR27 flag on: the whole flow over HTTP, uploaded art moderated, and no forbidden word anywhere it serves', async () => {
  const s = await serve({ backedCharacters: true })
  const ctx = { book: s.book, wallet: s.wallet }
  try {
    const creator = keypair()
    // Shared character art was removed: refused, never opened.
    const shared = { kind: 'moneritar', manifestVersion: '1', body: 'b', parts: [] }
    let r = await s.api('POST', '/api/collection/create', { op: hex(collectionOp(ctx, { creator })), art: shared })
    assert.equal(r.status, 400, r.text)
    assert.match(r.body.error, /shared character art .* was removed/)
    // Approved uploaded art: open after the fee.
    const art = testArt()
    r = await s.api('POST', '/api/collection/create', { op: hex(collectionOp(ctx, { creator, art })), art, imageBase64: PNG_B64 })
    assert.equal(r.status, 200, r.text)
    const id = r.body.data.collectionId
    s.book.characters.applyOpsAction({ action: 'char-art-approve', assetId: id, reason: 'test art' })
    s.wallet.pay(r.body.data.feeAddrIndex, r.body.data.feeAtomic)
    s.wallet.mine(DEPOSIT_CONFIRMATIONS)
    await s.book.tick()
    // Uploaded art: pending, not served, not mintable until approved.
    const up = { kind: 'upload' }
    r = await s.api('POST', '/api/collection/create', { op: hex(collectionOp(ctx, { creator, art: up, imageBase64: PNG_B64 })), art: up, imageBase64: PNG_B64 })
    assert.equal(r.status, 200, r.text)
    const upId = r.body.data.collectionId
    assert.equal(r.body.data.art.status, 'pending')
    s.wallet.pay(r.body.data.feeAddrIndex, r.body.data.feeAtomic)
    s.wallet.mine(DEPOSIT_CONFIRMATIONS)
    await s.book.tick()
    assert.equal((await s.api('GET', `/api/collection/${upId}/art`)).status, 404)
    r = await s.api('POST', '/api/character/mint', hex(mintOp(ctx, { collectionId: upId, keys: keypair() })))
    assert.equal(r.status, 409)
    assert.match(r.body.error, /moderation/)
    const expiresMs = Date.now() + 60_000
    const reason = 'checked by a human: safe for work'
    const signatureHex = crypto.sign(null, actionBytes({ action: 'char-art-approve', assetId: upId, reason, expiresMs }), s.book.receipts.key.privateKey).toString('hex')
    r = await s.api('POST', '/api/ops/action', { action: 'char-art-approve', assetId: upId, reason, expiresMs, signatureHex })
    assert.equal(r.status, 200, r.text)
    const artRes = await fetch(`${s.base}/api/collection/${upId}/art`)
    assert.equal(artRes.status, 200)
    assert.equal(artRes.headers.get('content-type'), 'image/png')
    assert.equal(Buffer.from(await artRes.arrayBuffer()).toString('base64'), PNG_B64)

    // Mint two, list one, buy it, claim.
    const buyerA = keypair()
    const buyerB = keypair()
    const mintVia = async (keys) => {
      const placed = await s.api('POST', '/api/character/mint', hex(mintOp(ctx, { collectionId: id, keys })))
      assert.equal(placed.status, 200, placed.text)
      const st = await s.api('GET', `/api/character/order/${placed.body.data.orderId}`)
      assert.equal(st.body.data.refundTo, undefined, 'no refund address in the public status')
      s.wallet.pay(s.book.characters.orderStatus(placed.body.data.orderId).addressIndex, placed.body.data.priceAtomic)
      s.wallet.mine(DEPOSIT_CONFIRMATIONS)
      await s.book.tick()
      s.wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
      await s.book.tick()
      return s.book.characters.orderStatus(placed.body.data.orderId).characterId
    }
    const chA = await mintVia(buyerA)
    await mintVia(buyerB)
    r = await s.api('GET', `/api/character/${chA}`)
    assert.equal(r.status, 200)
    assert.equal(r.body.data.backing.lockedForever, true)
    assert.match(r.body.data.backing.statement, /locked to this NFT forever/)
    assert.equal(r.body.data.product.name, 'Liquid NFT', 'users see the product name')
    assert.match(r.body.data.backing.warning, /set a price/)
    r = await s.api('POST', '/api/character/list', hex(listOp(ctx, { keys: buyerA, characterId: chA, price: 3_000_000_000n })))
    assert.equal(r.status, 200, r.text)
    const listingId = r.body.data.listingId
    const buyer = keypair()
    r = await s.api('POST', '/api/character/buy', hex(buyOp(ctx, { keys: buyer, listingId, maxPrice: 3_000_000_000n })))
    assert.equal(r.status, 200, r.text)
    s.wallet.pay(s.book.characters.orderStatus(r.body.data.orderId).addressIndex, 3_000_000_000n)
    s.wallet.mine(DEPOSIT_CONFIRMATIONS)
    await s.book.tick()
    s.wallet.mine(EXIT_FINALITY_CONFIRMATIONS)
    await s.book.tick()
    r = await s.api('POST', '/api/character/creator-claim', hex(claimOp(ctx, { keys: creator, collectionId: id, kind: 'creator' })))
    assert.equal(r.status, 200, r.text)
    for (const path of [
      '/api/collections',
      `/api/collection/${id}`,
      `/api/collection/${upId}`,
      `/api/character/${chA}`,
      `/api/character/${chA}/proof`,
      `/api/characters?owner=${hex(buyer.pub)}`,
      `/api/character/receipts?owner=${hex(buyerA.pub)}`,
      `/api/character/listing/${listingId}`,
    ]) {
      const g = await s.api('GET', path)
      assert.equal(g.status, 200, `${path}: ${g.text}`)
    }
    // Refusals are served text too.
    await s.api('POST', '/api/character/claim', hex(claimOp(ctx, { keys: buyer, collectionId: id })))
    await s.api('POST', '/api/character/mint', hex(mintOp(ctx, { collectionId: 'f'.repeat(64), keys: buyer })))
    // The signed rules' characters section and its labels.
    const { describeField } = await import('../../server/rules.js')
    s.seen.push(JSON.stringify(s.book.activeRules.characters))
    for (const k of Object.keys(s.book.activeRules.characters)) s.seen.push(describeField(`characters.${k}`))
    for (const text of s.seen) {
      const m = FORBIDDEN.exec(text)
      assert.equal(m, null, `served text uses "${m?.[0]}": ${text.slice(Math.max(0, (m?.index ?? 0) - 80), (m?.index ?? 0) + 80)}`)
    }
  } finally {
    await s.close()
  }
})

test('V-CHR27c the Liquid NFT web pages and their scripts use none of the forbidden words', () => {
  const files = [
    'web/nfts.html',
    'web/collection.html',
    'web/nft.html',
    'web/nft-create.html',
    'web/nft.css',
    'web/js/nft-lib.js',
    'web/js/nfts.js',
    'web/js/collection.js',
    'web/js/nft.js',
    'web/js/nft-create.js',
    'web/js/nft-wallet.js',
    'web/js/fee-panel.js',
    'web/fee-panel.css',
  ]
  for (const f of files) {
    const src = readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8')
    const m = FORBIDDEN.exec(src)
    assert.equal(m, null, `${f} uses "${m?.[0]}" near: ${src.slice(Math.max(0, (m?.index ?? 0) - 60), (m?.index ?? 0) + 60)}`)
    // The product's own words are present where users read them.
    if (f.endsWith('.html')) assert.match(src, /Liquid NFT/, `${f} names the product`)
  }
})

test('V-CHR27b the character source and its docs-facing strings use none of the forbidden words', () => {
  const src = readFileSync(new URL('../../server/characters.js', import.meta.url), 'utf8')
  const m = FORBIDDEN.exec(src)
  assert.equal(m, null, `server/characters.js uses "${m?.[0]}" near: ${src.slice(Math.max(0, (m?.index ?? 0) - 60), (m?.index ?? 0) + 60)}`)
})
