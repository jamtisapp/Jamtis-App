// Zero behaviour change (V-PROT16): with XMRPAD_ACCOUNTS on, a key that never
// turned a protection on behaves exactly as with the flag off. A seeded random
// walk of buys, exits, failed-and-retried payouts and holder claims runs on
// two books, one with the flag off and one with it on (where an unrelated key
// has frozen itself and set a limit), and every observable outcome must match.

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { encodeClaimBody, encodeCreatorClaimBody, encodeExitBody, unhex } from '../shared/ops-codec.js'
import { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } from '../server/ops.js'
import { boot, buy, makeMarket } from './attack/helpers.mjs'
import { clock, enable2fa, protBoot, sec } from './protections-helpers.mjs'
import { ANY_FLOOR } from './limits.mjs'

const XMR = 1_000_000_000_000n

function rng(seed) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

const keyFrom = (seed) => {
  const priv = privateKeyFromSeed(crypto.createHash('sha256').update(seed).digest())
  return { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }
}

async function walk(env, seed) {
  const r = rng(seed)
  const keys = [0, 1, 2].map((i) => keyFrom(`nochange-${seed}-${i}`))
  // Holder rewards and a creator key, so claims of both kinds really pay.
  const { assetId } = await makeMarket(env, {
    name: 'Same',
    symbol: `SAME${seed}`,
    fees: { totalBuyBps: 500, splits: { creator: 5000, rewards: 5000 } },
    identity: { creator: { pubkey: Buffer.from(keys[0].pub).toString('hex') } },
  })
  const notes = []
  const log = []
  const real = { transfer: env.wallet.transfer.bind(env.wallet), many: env.wallet.transferMany.bind(env.wallet) }
  const record = async (what, fn) => {
    try {
      const out = await fn()
      log.push([what, 'ok', JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? v.toString() : /Id$|^id$|txid|receipt|ref/i.test(k) ? '' : v))])
    } catch (err) {
      log.push([what, 'err', err.status ?? 0, String(err.message).replace(/[0-9a-f]{32}/g, 'ID')])
    }
  }
  for (let step = 0; step < 40; step++) {
    const k = keys[Math.floor(r() * 3)]
    const roll = r()
    if (roll < 0.4 || notes.length === 0) {
      const atomic = XMR + BigInt(Math.floor(r() * 2e12))
      await record('buy', async () => {
        const res = await buy({ ...env, assetId, atomic, keys: k })
        notes.push({ keys: k, rho: res.rho, units: res.units })
        return { units: res.units }
      })
    } else if (roll < 0.75) {
      const i = Math.floor(r() * notes.length)
      const n = notes.splice(i, 1)[0]
      const fail = r() < 0.3
      if (fail) {
        env.wallet.transfer = async () => { throw new Error('not enough unlocked money (-37)') }
        env.wallet.transferMany = async () => { throw new Error('not enough unlocked money (-37)') }
      }
      await record('exit', () =>
        env.book.submitExit(
          signOp(
            encodeExitBody({
              assetId: unhex(assetId),
              value: n.units,
              ownerPk: n.keys.pub,
              rho: n.rho,
              unitsToSell: n.units,
              minProceeds: ANY_FLOOR,
              spendMarker: spendMarkerFor(n.rho, n.keys.pub),
              notAfterHeight: BigInt(env.wallet.blockHeight + 100),
              payoutTo: `SIM-out-${step}`,
            }),
            n.keys.priv,
          ),
        ),
      )
      env.wallet.transfer = real.transfer
      env.wallet.transferMany = real.many
    } else if (roll < 0.92) {
      const creator = roll >= 0.86
      const signer = creator ? keys[0] : k
      await record(creator ? 'creator-claim' : 'claim', () =>
        env.book[creator ? 'submitCreatorClaim' : 'submitClaim'](
          signOp(
            (creator ? encodeCreatorClaimBody : encodeClaimBody)({
              assetId: unhex(assetId),
              ownerPk: signer.pub,
              nonce: crypto.createHash('sha256').update(`n-${seed}-${step}`).digest(),
              minProceeds: 0n,
              notAfterHeight: BigInt(env.wallet.blockHeight + 100),
              payoutTo: `SIM-claim-${step}`,
            }),
            signer.priv,
          ),
        ),
      )
    } else {
      await record('retry', async () => (await env.book.retryPayouts()).map((x) => x.status))
    }
  }
  await record('final-retry', async () => (await env.book.retryPayouts()).map((x) => x.status))
  const intents = env.db
    .prepare('SELECT kind, address, amount_atomic, status FROM payout_intents ORDER BY address, kind')
    .all()
    .map((x) => `${x.kind}|${x.address}|${x.amount_atomic}|${x.status}`)
  const exits = env.db.prepare('SELECT payout_to, units, payout_atomic, status FROM exits ORDER BY payout_to').all().map((x) => Object.values(x).join('|'))
  return { log, intents, exits, liabilities: String(env.book.liabilitiesAtomic()), sent: env.wallet.sent.length }
}

for (const seed of [11, 29, 47, 83]) {
  test(`V-PROT16 seed ${seed}: an unprotected key sees identical outcomes with the flag off and on`, async (t) => {
    const off = boot()
    const on = protBoot({ clock: clock() })
    // Someone else on the same book has protections on and is frozen.
    const other = keyFrom(`other-${seed}`)
    await enable2fa(on.book, other)
    await sec(on.book, other, 'limit-set', { atomic: '1' })
    await sec(on.book, other, 'freeze', {}, { proof: null })
    const a = await walk(off, seed)
    const b = await walk(on, seed)
    assert.deepEqual(b.log, a.log)
    assert.deepEqual(b.intents, a.intents)
    assert.deepEqual(b.exits, a.exits)
    assert.equal(b.liabilities, a.liabilities)
    assert.equal(b.sent, a.sent)
    assert.ok(a.log.some((l) => l[0] === 'exit' && l[1] === 'ok'), 'the walk exercised exits')
    assert.ok(a.log.some((l) => /claim/.test(l[0]) && l[1] === 'ok'), 'the walk paid a claim')
    assert.ok(a.intents.length > 0)
    t.diagnostic(`seed ${seed}: ${a.log.map((l) => `${l[0]}:${l[1]}`).join(' ')}`)
    // Flag off: no protection table exists at all.
    assert.equal(off.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'prot_%'").get().n, 0)
    assert.equal(off.book.protections, null)
    assert.equal(off.book.outbox.hold, null)
  })
}
