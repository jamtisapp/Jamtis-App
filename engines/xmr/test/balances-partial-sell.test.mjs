// Partial balance sells: BALANCE_SELL's value may be less than the note; the
// unsold rest comes back as a change note (sellChangeRho) for the same key,
// carrying the parent's order_id so its finality is unchanged.

import test from 'node:test'
import assert from 'node:assert/strict'
import { makeMarket, buy } from './attack/helpers.mjs'
import { XMR, balBoot, balanceBuy, balanceOf, deposit, hex, keypair, pkOf, rejects, sellOp, EXIT_FINALITY_CONFIRMATIONS, DEPOSIT_CONFIRMATIONS } from './balances-helpers.mjs'
import { sellChangeRho } from '../server/balances.js'
import { quoteSell } from '../server/curve.js'
import { checkInvariants, summarize } from '../audit/invariants.mjs'

const clean = (env, step) => {
  const v = checkInvariants(env.db, { book: env.book })
  assert.deepEqual(v, [], `${step}: ${summarize(v)}`)
}
const noteAt = (env, owner, rhoHex) => env.db.prepare('SELECT * FROM notes WHERE owner_pk = ? AND rho = ?').get(pkOf(owner), rhoHex)
const shareOf = (env, assetId, owner) => {
  try {
    return BigInt(env.db.prepare('SELECT units FROM dividend_shares WHERE asset_id = ? AND owner_pk = ?').get(assetId, pkOf(owner))?.units ?? 0)
  } catch {
    return null
  }
}

test('partial sells of 25/50/75% leave an exact change note; 100% leaves none; the change sells again', async () => {
  const env = balBoot()
  const { assetId } = await makeMarket(env)
  const bal = keypair()
  for (const pct of [25n, 50n, 75n, 100n]) {
    const seller = keypair()
    const n = await buy({ ...env, assetId, atomic: XMR, keys: seller })
    const total = BigInt(n.units)
    const part = (total * pct) / 100n
    const parent = noteAt(env, seller, hex(n.rho))
    const before = env.book.market(assetId)
    const expected = quoteSell(before, part, 0n, { terminalBps: env.book.terminalBpsFor('pad') })
    const balBefore = balanceOf(env, bal)
    const s = await env.book.balances.submitSell(sellOp(env, { owner: seller, bal, assetId, rho: n.rho, units: part }))
    assert.equal(s.units, part)
    assert.equal(s.creditedAtomic, expected.payoutAtomic, `${pct}%: quoted for the sold units only`)
    assert.equal(balanceOf(env, bal) - balBefore, s.creditedAtomic)
    assert.equal(env.book.market(assetId).sold, before.sold - part, `${pct}%: the curve gives back only the sold units`)
    assert.equal(noteAt(env, seller, hex(n.rho)).spent, 1, 'the parent note is spent')
    const sellRow = env.db.prepare('SELECT units FROM bal_sells WHERE id = ?').get(s.sellId)
    assert.equal(BigInt(sellRow.units), part)
    const changeRho = sellChangeRho(hex(n.rho))
    const change = noteAt(env, seller, changeRho)
    if (pct === 100n) {
      assert.equal(change, undefined, 'a whole sell makes no change note')
      assert.equal(s.changeRho, undefined)
      assert.equal(s.receipt.changeRho, undefined, 'a whole sell receipt is unchanged')
    } else {
      assert.ok(change, 'the change note exists')
      assert.equal(BigInt(change.units), total - part)
      assert.equal(change.spent, 0)
      assert.equal(change.asset_id, assetId)
      assert.equal(change.order_id, parent.order_id, 'the change inherits the parent order (finality)')
      assert.equal(s.changeRho, changeRho)
      assert.equal(s.changeUnits, total - part)
      assert.equal(s.receipt.changeRho, changeRho)
      assert.equal(s.receipt.changeUnits, String(total - part))
      const share = shareOf(env, assetId, seller)
      if (share !== null) assert.equal(share, total - part, 'holder-reward share follows the live units')
    }
    clean(env, `${pct}% sell`)
    if (pct !== 100n) {
      // The change note sells again, partially then whole.
      const rest = total - part
      const half = rest / 2n
      const crho = Buffer.from(changeRho, 'hex')
      if (half > 0n) {
        await env.book.balances.submitSell(sellOp(env, { owner: seller, bal, assetId, rho: crho, units: half }))
        const grand = noteAt(env, seller, sellChangeRho(changeRho))
        assert.equal(BigInt(grand.units), rest - half)
        assert.equal(grand.order_id, parent.order_id)
        clean(env, `${pct}% change partial`)
        await env.book.balances.submitSell(sellOp(env, { owner: seller, bal, assetId, rho: Buffer.from(grand.rho, 'hex'), units: rest - half }))
      } else {
        await env.book.balances.submitSell(sellOp(env, { owner: seller, bal, assetId, rho: crho, units: rest }))
      }
      const live = env.db.prepare('SELECT COUNT(*) AS n FROM notes WHERE owner_pk = ? AND spent = 0').get(pkOf(seller)).n
      assert.equal(live, 0, 'everything sold, nothing left over')
      const share = shareOf(env, assetId, seller)
      if (share !== null) assert.equal(share, 0n)
      clean(env, `${pct}% change sold`)
    }
  }
})

test('a partial sell refuses 0 units, more than the note, a spent parent, and keeps the floor', async () => {
  const env = balBoot()
  const { assetId } = await makeMarket(env)
  const bal = keypair()
  const seller = keypair()
  const n = await buy({ ...env, assetId, atomic: XMR, keys: seller })
  const total = BigInt(n.units)
  let zero = null
  try {
    zero = sellOp(env, { owner: seller, bal, assetId, rho: n.rho, units: 0n })
  } catch {
    // the encoder may refuse 0 itself; that is a refusal too
  }
  if (zero) await rejects(env.book.balances.submitSell(zero), /at least one unit|must spend a note/)
  await rejects(env.book.balances.submitSell(sellOp(env, { owner: seller, bal, assetId, rho: n.rho, units: total + 1n })), /the note holds/)
  await rejects(env.book.balances.submitSell(sellOp(env, { owner: seller, bal, assetId, rho: n.rho, units: total / 2n, minProceeds: 10n * XMR })), /below the/)
  assert.equal(noteAt(env, seller, hex(n.rho)).spent, 0, 'refusals move nothing')
  assert.equal(noteAt(env, seller, sellChangeRho(hex(n.rho))), undefined)
  clean(env, 'after refusals')
  const op = sellOp(env, { owner: seller, bal, assetId, rho: n.rho, units: total / 4n })
  await env.book.balances.submitSell(op)
  await rejects(env.book.balances.submitSell(op), /already spent/)
  await rejects(env.book.balances.submitSell(sellOp(env, { owner: seller, bal, assetId, rho: n.rho, units: 1n })), /already spent/)
  clean(env, 'after replay')
})

test('finality: a partial sell waits for the deposit like a whole one, and the change keeps the same funding', async () => {
  const env = balBoot()
  const { assetId } = await makeMarket(env)
  const bal = keypair()
  await deposit(env, bal, 2n * XMR, { final: false })
  const r = await balanceBuy(env, { bal, assetId, spend: XMR / 2n })
  const total = r.unitsOut
  await rejects(env.book.balances.submitSell(sellOp(env, { owner: r.note, bal, assetId, rho: r.rhoBytes, units: total / 2n })), /becomes sellable/)
  assert.equal(noteAt(env, r.note, sellChangeRho(r.rho)), undefined)
  env.wallet.mine(EXIT_FINALITY_CONFIRMATIONS - DEPOSIT_CONFIRMATIONS)
  await env.book.balances.submitSell(sellOp(env, { owner: r.note, bal, assetId, rho: r.rhoBytes, units: total / 2n }))
  const change = noteAt(env, r.note, sellChangeRho(r.rho))
  assert.equal(change.order_id, noteAt(env, r.note, r.rho).order_id)
  assert.match(change.order_id, /^bal:/)
  clean(env, 'final partial')
})
