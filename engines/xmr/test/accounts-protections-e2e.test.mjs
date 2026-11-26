// Parts A and B together, end to end over HTTP: one book with XMRPAD_ACCOUNTS
// on, the real accounts service (server/accounts.js) attached to the real
// protections (server/protections.js) by createServer, real TOTP codes, and
// the seed-derived keys a browser uses (account key, note keys per index,
// creator / referrer / NFT keys) linked to the account. Vectors V-LINK10..V-LINK16
// in audit/vectors.md; pass/fail in docs/account-protections.md section 10.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { A, Client, ORIGIN, SECRET, FAST_HASH, SoftAuthenticator, registerPasskey, accountKey, clock, enableTotp, keyLogin, roomyLimiter, totpNow } from './accounts-helpers.mjs'
import { openDb, openAccountsDb } from '../server/db.js'
import { Book } from '../server/book.js'
import { SimWallet } from '../server/wallet.js'
import { createServer } from '../server/index.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { ACCOUNT_LINK_HEADER, SECOND_FACTOR_HEADER, linkDigest, securityDigest, signLink, signSecurityRequest } from '../server/protections.js'
import { encodeCreatorClaimBody, encodeExitBody, encodeOrderBody, unhex } from '../shared/ops-codec.js'
import { DEPOSIT_CONFIRMATIONS, EXIT_FINALITY_CONFIRMATIONS, makeMarket } from './attack/helpers.mjs'
import { ANY_FLOOR, NO_PRICE_CAP } from './limits.mjs'

const XMR = 1_000_000_000_000n
const sha = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts.map((p) => Buffer.from(p)))).digest()
const keysFrom = (material) => {
  const priv = privateKeyFromSeed(material)
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}
const hexOf = (b) => Buffer.from(b).toString('hex')

/** The keys a browser derives from one seed (web/js/core.js, web/js/account-crypto.js). */
function wallet(seed = crypto.randomBytes(32)) {
  const acct = accountKey(seed)
  return {
    seed,
    login: acct,
    account: { priv: acct.privateKey, pub: Buffer.from(acct.pk, 'hex') },
    note: (index) => keysFrom(sha('XPAD-NOTE-V1', seed, String(index))),
    creator: keysFrom(sha('XPAD-CREATOR-V1', seed)),
    referrer: keysFrom(sha('XPAD-REFERRER-V1', seed)),
    nft: keysFrom(sha('XPAD-NFT-V1', seed)),
  }
}

async function bootBoth() {
  const c = clock()
  const db = openDb(':memory:')
  const sim = new SimWallet()
  const book = new Book(db, sim, null, null, { accounts: true, protections: { now: c.now } })
  const adb = openAccountsDb(':memory:')
  const accounts = new A.Accounts({ db: adb, secret: SECRET, origin: ORIGIN, mailer: A.makeMailer({ mode: 'memory', now: c.now }), now: c.now, serverHash: FAST_HASH })
  const server = createServer({ db, wallet: sim, book, accounts, limiter: roomyLimiter() })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`
  const close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r) })
  const http = async (path, { body, headers = {}, json = false } = {}) => {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': json ? 'application/json' : 'text/plain', origin: ORIGIN, ...headers },
      body: json ? JSON.stringify(body) : hexOf(body),
    })
    const out = await res.json()
    return { status: res.status, ...out }
  }
  return { c, db, sim, book, adb, accounts, port, base, close, http, client: () => new Client(port) }
}

function orderOp(assetId, keys) {
  return signOp(encodeOrderBody({ assetId: unhex(assetId), buyerPk: keys.pub, rho: crypto.randomBytes(32), maxPricePerUnit: NO_PRICE_CAP, refundTo: '' }), keys.priv)
}

/** Pay and fill an order, then mine past exit finality. Returns the note. */
async function fill(env, orderId, atomic = XMR) {
  const order = env.book.orderStatus(orderId)
  env.sim.pay(order.addressIndex, atomic)
  env.sim.mine(DEPOSIT_CONFIRMATIONS)
  await env.book.settleOrders()
  env.sim.mine(EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS)
  const n = env.db.prepare('SELECT rho, units FROM notes WHERE order_id = ?').get(orderId)
  assert.ok(n, `order ${orderId} filled`)
  return { rho: Buffer.from(n.rho, 'hex'), units: BigInt(n.units) }
}

function exitOp(env, assetId, keys, note, payoutTo = 'SIM-e2e-exit') {
  return signOp(
    encodeExitBody({
      assetId: unhex(assetId),
      value: note.units,
      ownerPk: keys.pub,
      rho: note.rho,
      unitsToSell: note.units,
      minProceeds: ANY_FLOOR,
      spendMarker: spendMarkerFor(note.rho, keys.pub),
      notAfterHeight: BigInt(env.sim.blockHeight + 1000),
      payoutTo,
    }),
    keys.priv,
  )
}

const link = (env, w, sub) =>
  signLink({ network: env.book.protections.network, accountPk: hexOf(w.account.pub), key: hexOf(sub.pub), nonce: crypto.randomBytes(16).toString('hex') }, w.account.priv, sub.priv)

/** A signed security request over HTTP; `code` goes in the second-factor header. */
async function security(env, w, action, params = {}, code = null) {
  const network = env.book.protections.network
  const nonce = crypto.randomBytes(16).toString('hex')
  const body = signSecurityRequest({ network, accountPk: hexOf(w.account.pub), action, nonce, params }, w.account.priv)
  const path = action === 'state' ? '/api/security/state' : '/api/security/change'
  return env.http(path, { body, json: true, headers: code ? { [SECOND_FACTOR_HEADER]: code } : {} })
}

/** A fresh TOTP code: the clock moves one step first, so no code is ever reused by accident. */
const code = (env, totp) => {
  env.c.advance(30_000)
  return totpNow(totp.secret, env.c)
}

test('R-LINK3 last TOTP cannot be removed while payout second factor remains required', async t => {
  const env = await bootBoth()
  t.after(env.close)
  const w = wallet(), client = env.client()
  await keyLogin(client, w.login)
  const totp = await enableTotp(client, env.c)
  assert.equal((await security(env, w, 'enable-2fa', {}, code(env, totp))).status, 200)
  const refused = await client.post('/api/account/totp/disable', { secondFactor: { totp: code(env, totp) } })
  assert.equal(refused.status, 409, refused.text)
  assert.equal(env.accounts.hasSecondFactor(w.login.pk), true)
  assert.equal((await security(env, w, 'disable-2fa', {}, code(env, totp))).status, 200)
  const waiting = await client.post('/api/account/totp/disable', { secondFactor: { totp: code(env, totp) } })
  assert.equal(waiting.status, 409, 'scheduled weakening must not remove the only working factor early')
  env.c.advance(24 * 60 * 60 * 1000 + 1)
  await env.book.tick()
  await keyLogin(client, w.login)
  const removed = await client.post('/api/account/totp/disable', { secondFactor: { totp: code(env, totp) } })
  assert.equal(removed.status, 200, removed.text)
})

test('R-LINK3 last passkey remains usable; an alternate factor permits removal', async t => {
  const env = await bootBoth()
  t.after(env.close)
  const w = wallet(), client = env.client(), authenticator = new SoftAuthenticator()
  await keyLogin(client, w.login)
  const registered = await registerPasskey(client, w.login, authenticator)
  assert.equal(registered.res.status, 200, registered.res.text)
  const codes = registered.res.data.recoveryCodes
  assert.equal((await security(env, w, 'enable-2fa', {}, codes[0])).status, 200)
  const id = registered.res.data.id
  const refused = await client.post('/api/account/passkey/remove', { id, secondFactor: { recoveryCode: codes[1] } })
  assert.equal(refused.status, 409, refused.text)
  assert.equal(env.accounts.hasSecondFactor(w.login.pk), true)
  await enableTotp(client, env.c, { recoveryCode: codes[2] })
  const removed = await client.post('/api/account/passkey/remove', { id, secondFactor: { recoveryCode: codes[3] } })
  assert.equal(removed.status, 200, removed.text)
  assert.equal(env.accounts.hasSecondFactor(w.login.pk), true, 'TOTP survives passkey removal')
})

test('V-LINK10..16 end to end: key login, TOTP, protections on, keys linked, birth-linked order, gated exits, unlink, freeze', async (t) => {
  const env = await bootBoth()
  t.after(env.close)
  const { assetId } = await makeMarket({ book: env.book, wallet: env.sim })
  const w = wallet()
  const accountPk = hexOf(w.account.pub)

  // A note bought BEFORE protections are on (index 1): unprotected so far.
  const k1 = w.note(1)
  const o1 = await env.http('/api/order', { body: orderOp(assetId, k1) })
  assert.equal(o1.status, 200, o1.error)
  const n1 = await fill(env, o1.data.orderId)

  // Part A: the account exists only once the account key logs in.
  const client = env.client()
  await keyLogin(client, w.login)
  const totp = await enableTotp(client, env.c)

  // Wiring (V-LINK10): part B now verifies with part A. Without a code: refused.
  const noCode = await security(env, w, 'enable-2fa')
  assert.equal(noCode.status, 403)
  const wrongCode = await security(env, w, 'enable-2fa', {}, '000000')
  assert.equal(wrongCode.status, 403, 'a wrong TOTP code is refused by part A')
  env.c.advance(60_000) // past part A's short delay after a failure
  const on = await security(env, w, 'enable-2fa', {}, code(env, totp))
  assert.equal(on.status, 200, on.error)
  assert.equal(on.data.state.secondFactor, true)

  // Link every key the browser knows: note #1, creator, referrer, NFT.
  for (const sub of [k1, w.creator, w.referrer, w.nft]) {
    const r = await env.http('/api/security/link', { body: link(env, w, sub), json: true })
    assert.equal(r.status, 200, r.error)
  }

  // V-LINK11: a NEW note, birth-linked: the link rides beside the order.
  const k2 = w.note(2)
  const op2 = orderOp(assetId, k2)
  const badLink = await env.http('/api/order', { body: op2, headers: { [ACCOUNT_LINK_HEADER]: JSON.stringify(link(env, w, w.note(99))) } })
  assert.equal(badLink.status, 400, 'a link for another key refuses the order')
  assert.equal(env.db.prepare('SELECT COUNT(*) AS n FROM orders WHERE buyer_pk = ?').get(hexOf(k2.pub)).n, 0, 'no order was created')
  const o2 = await env.http('/api/order', { body: op2, headers: { [ACCOUNT_LINK_HEADER]: JSON.stringify(link(env, w, k2)) } })
  assert.equal(o2.status, 200, o2.error)
  // Linked before the note even exists, and the op stored is byte-for-byte the op sent.
  assert.equal(env.db.prepare("SELECT account_pk FROM prot_links WHERE sub_pk = ? AND status = 'linked'").get(hexOf(k2.pub))?.account_pk, accountPk)
  assert.equal(env.db.prepare('SELECT op_hex FROM orders WHERE id = ?').get(o2.data.orderId).op_hex, hexOf(op2))
  const n2 = await fill(env, o2.data.orderId)
  const n2b = await fill(env, (await env.http('/api/order', { body: orderOp(assetId, k2) })).data.orderId)

  // V-LINK12: exits on the birth-linked note.
  const exit2 = exitOp(env, assetId, k2, n2)
  const none = await env.http('/api/exit', { body: exit2 })
  assert.equal(none.status, 403)
  assert.match(none.error, /second factor required/)
  // A code first spent on another request (a limit change) is bound to that one.
  const spent = code(env, totp)
  const lim = await security(env, w, 'limit-set', { atomic: String(1000n * XMR) }, spent)
  assert.equal(lim.status, 200, lim.error)
  const other = await env.http('/api/exit', { body: exit2, headers: { [SECOND_FACTOR_HEADER]: spent } })
  assert.equal(other.status, 403)
  assert.match(other.error, /already used for a different request/)
  // The right, fresh code: accepted, once.
  const good = code(env, totp)
  const ok = await env.http('/api/exit', { body: exit2, headers: { [SECOND_FACTOR_HEADER]: good } })
  assert.equal(ok.status, 200, ok.error)
  // The same code on a second exit (another note of the same key): refused.
  const again = await env.http('/api/exit', { body: exitOp(env, assetId, k2, n2b), headers: { [SECOND_FACTOR_HEADER]: good } })
  assert.equal(again.status, 403)
  // The note bought before protections, now linked: gated too.
  assert.equal((await env.http('/api/exit', { body: exitOp(env, assetId, k1, n1) })).status, 403)

  // V-LINK13: a seed-only user on the same book is unchanged.
  const stranger = wallet()
  const s1 = stranger.note(1)
  const so = await env.http('/api/order', { body: orderOp(assetId, s1) })
  const sn = await fill(env, so.data.orderId)
  const sx = await env.http('/api/exit', { body: exitOp(env, assetId, s1, sn) })
  assert.equal(sx.status, 200, sx.error)
  assert.equal(env.db.prepare('SELECT COUNT(*) AS n FROM prot_links WHERE sub_pk = ?').get(hexOf(s1.pub)).n, 0)

  // V-LINK14: unlink. Without the second factor: refused. With it: pending 24 h, cancelable.
  const key1 = hexOf(k1.pub)
  assert.equal((await security(env, w, 'unlink', { key: key1 })).status, 403)
  const u = await security(env, w, 'unlink', { key: key1 }, code(env, totp))
  assert.equal(u.status, 200, u.error)
  assert.equal(u.data.pending, true)
  assert.equal(u.data.effectiveAt, env.c.now() + 24 * 60 * 60 * 1000)
  assert.ok(u.data.state.pending.some((p) => p.action === 'unlink' && p.params.key === key1))
  assert.ok(u.data.state.links.some((l) => l.key === key1), 'still linked while pending')
  const cancel = await security(env, w, 'cancel-change', { id: u.data.changeId })
  assert.equal(cancel.status, 200, cancel.error)
  env.c.advance(48 * 60 * 60 * 1000)
  await env.book.tick()
  assert.equal((await env.http('/api/exit', { body: exitOp(env, assetId, k1, n1) })).status, 403, 'cancelled: the key stays gated')
  // Part A recorded the alerts of the weakening request (its in-app list; the
  // session has long expired by now, so read the store directly).
  const kinds = env.adb.prepare('SELECT kind FROM account_alerts WHERE account_pk = ?').all(accountPk).map((r) => r.kind)
  assert.ok(kinds.includes('change-requested'), `unlink request alerted through part A (${kinds.join(',')})`)
  assert.ok(kinds.includes('change-cancelled'))
  assert.ok(!kinds.includes('key-linked'), 'links are in-app only on the book side, never mailed')

  // The seed holder cannot move a linked key to an account they control.
  const attackerAccount = wallet()
  const steal = await env.http('/api/security/link', { body: link(env, attackerAccount, k1), json: true })
  assert.equal(steal.status, 409)

  // V-LINK15: a new note created while linked is gated from its first moment.
  const k3 = w.note(3)
  const o3 = await env.http('/api/order', { body: orderOp(assetId, k3), headers: { [ACCOUNT_LINK_HEADER]: JSON.stringify(link(env, w, k3)) } })
  assert.equal(o3.status, 200, o3.error)
  const n3 = await fill(env, o3.data.orderId)
  assert.equal((await env.http('/api/exit', { body: exitOp(env, assetId, k3, n3) })).status, 403)

  // V-LINK16: freeze by the account key alone (no second factor) blocks every linked key.
  const fr = await security(env, w, 'freeze')
  assert.equal(fr.status, 200, fr.error)
  const withCode = await env.http('/api/exit', { body: exitOp(env, assetId, k3, n3), headers: { [SECOND_FACTOR_HEADER]: code(env, totp) } })
  assert.equal(withCode.status, 403)
  assert.match(withCode.error, /frozen/)
  assert.match((await env.http('/api/exit', { body: exitOp(env, assetId, k1, n1) })).error, /frozen/)
  const creatorClaim = signOp(
    encodeCreatorClaimBody({ assetId: unhex(assetId), ownerPk: w.creator.pub, nonce: crypto.randomBytes(32), minProceeds: 0n, notAfterHeight: BigInt(env.sim.blockHeight + 100), payoutTo: 'SIM-e2e-creator' }),
    w.creator.priv,
  )
  assert.match((await env.http('/api/creator/claim', { body: creatorClaim })).error, /frozen/)
  // The stranger is still not affected by someone else's freeze.
  const s2 = stranger.note(2)
  const sn2 = await fill(env, (await env.http('/api/order', { body: orderOp(assetId, s2) })).data.orderId)
  assert.equal((await env.http('/api/exit', { body: exitOp(env, assetId, s2, sn2) })).status, 200)
})

test('V-LINK17 the browser helpers (web/js/account-link.js) produce links and security requests the book accepts', async (t) => {
  const env = await bootBoth()
  t.after(env.close)
  const L = await import('../web/js/account-link.js')
  const { accountKeyFromSeed } = await import('../web/js/account-crypto.js')
  const seed = crypto.randomBytes(32)
  const account = await accountKeyFromSeed(new Uint8Array(seed))
  // A note key the way core.js derives it (WebCrypto Ed25519 from the same material).
  const material = sha('XPAD-NOTE-V1', seed, '7')
  const key = await crypto.webcrypto.subtle.importKey('pkcs8', Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), material]), { name: 'Ed25519' }, true, ['sign'])
  const jwk = await crypto.webcrypto.subtle.exportKey('jwk', key)
  const sub = { key, publicKey: new Uint8Array(Buffer.from(jwk.x, 'base64url')) }
  const network = env.book.protections.network
  const stmt = await L.signLinkStatement({ network, account, sub })
  assert.equal(linkDigest({ network, ...stmt }), crypto.createHash('sha256').update(L.linkMessage({ network, ...stmt })).digest('hex'))
  const r = await env.http('/api/security/link', { body: stmt, json: true })
  assert.equal(r.status, 200, r.error)
  assert.equal(stmt.key, hexOf(keysFrom(material).pub), 'browser and server derive the same note key')
  // Security request: same digest both sides, and the book accepts the signature.
  const req = await L.signSecurityRequest({ network, account, action: 'state' })
  assert.equal(req.digest, securityDigest({ network, ...req.body }))
  const st = await env.http('/api/security/state', { body: req.body, json: true })
  assert.equal(st.status, 200, st.error)
  assert.deepEqual(st.data.state.links.map((l) => l.key), [stmt.key])
  // The account key is never linked to itself.
  await assert.rejects(L.signLinkStatement({ network, account, sub: { key: account.privateKey, publicKey: new Uint8Array(Buffer.from(account.publicKeyHex, 'hex')) } }), /not linked to itself/)
})

test('V-LINK18 no public API reveals a link; a link header on a book without protections is refused, not ignored', async (t) => {
  const env = await bootBoth()
  t.after(env.close)
  const { assetId } = await makeMarket({ book: env.book, wallet: env.sim })
  const w = wallet()
  const k = w.note(1)
  const o = await env.http('/api/order', { body: orderOp(assetId, k), headers: { [ACCOUNT_LINK_HEADER]: JSON.stringify(link(env, w, k)) } })
  assert.equal(o.status, 200, o.error)
  await fill(env, o.data.orderId)
  for (const sub of [w.creator, w.referrer, w.nft]) await env.http('/api/security/link', { body: link(env, w, sub), json: true })
  const accountPk = hexOf(w.account.pub)
  const publicGets = [
    '/api/health',
    `/api/notes?owner=${hexOf(k.pub)}`,
    `/api/lp/positions?owner=${hexOf(k.pub)}`,
    `/api/referral/dashboard?referrer=${hexOf(w.referrer.pub)}`,
    `/api/creator?asset=${assetId}`,
    `/api/token?asset=${assetId}`,
    `/api/fills?asset=${assetId}`,
    `/api/order/${o.data.orderId}`,
    '/api/security/policy',
    `/api/characters?owner=${hexOf(w.nft.pub)}`,
  ]
  for (const path of publicGets) {
    const text = await (await fetch(env.base + path)).text()
    assert.ok(!text.includes(accountPk), `${path} names the account key`)
    assert.ok(!/"links?"\s*:\s*\[|linked_?to|prot_links/i.test(text), `${path} mentions links`)
  }
  // A refused exit says a second factor is needed (only the key holder can
  // even ask), and never which account.
  const ex = await env.http('/api/exit', { body: exitOp(env, assetId, k, { rho: crypto.randomBytes(32), units: 1n }) })
  assert.ok(!JSON.stringify(ex).includes(accountPk))

  // Book without protections: the header is refused, so the browser never
  // believes an unprotected note is protected.
  const db = openDb(':memory:')
  const sim = new SimWallet()
  const plain = new Book(db, sim, null, null, { accounts: false })
  const server = createServer({ db, wallet: sim, book: plain, limiter: roomyLimiter() })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r) }))
  const { assetId: a2 } = await makeMarket({ book: plain, wallet: sim })
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/order`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain', [ACCOUNT_LINK_HEADER]: JSON.stringify(link(env, w, w.note(5))) },
    body: hexOf(orderOp(a2, w.note(5))),
  })
  assert.equal(res.status, 400)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 0)
})
