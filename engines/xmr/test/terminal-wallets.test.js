import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import * as wallets from '../web/js/wallets.js'
import { verifyOp } from '../server/ops.js'
import { hex, HEADER_LEN } from '../shared/ops-codec.js'

test('browser terminal authorization binds its balance signer and exact complete signed execution', async () => {
  const root=crypto.randomBytes(32), expires=3_000_500n
  const inner=await wallets.buildBalanceBuy({root,noteIndex:7,assetId:'11'.repeat(32),spendAtomic:1_000_000_000_000n,maxPricePerUnit:123n,notAfterHeight:expires,venue:'terminal'})
  const built=await wallets.buildTerminalOrder({root,executionOp:inner.op,triggerKind:1,triggerPriceAtomic:123n,notAfterHeight:expires})
  const parsed=verifyOp(built.op,2), execution=verifyOp(inner.op,2)
  assert.equal(hex(parsed.signerPk),hex(execution.signerPk))
  assert.equal(hex(parsed.fields.executionHash),crypto.createHash('sha256').update(inner.op).digest('hex'))
  assert.equal(built.ownerPk,hex(execution.signerPk))
  assert.match(built.orderId,/^[a-f0-9]{64}$/)
})

test('browser terminal cancellation is signed by the selected note role, never a different derived key', async () => {
  const root=crypto.randomBytes(32), expires=3_000_500n, key=await wallets.roleKey(root,'note',7)
  const signed=await wallets.buildTerminalCancel({root,role:'note',noteIndex:7,orderId:'22'.repeat(32),notAfterHeight:expires})
  assert.equal(hex(verifyOp(signed,2).signerPk),key.publicKeyHex)
  await assert.rejects(wallets.buildTerminalCancel({root,role:'creator',orderId:'22'.repeat(32),notAfterHeight:expires}),/balance or note/)
})

test('cancel-and-replace resting sells get fresh signed execution intent even with identical terms in one block', async () => {
  const root=crypto.randomBytes(32), key=await wallets.roleKey(root,'note',7)
  const args={root,noteIndex:7,note:{ownerPk:key.publicKeyHex,rho:'33'.repeat(32),assetId:'44'.repeat(32),units:'100'},minProceeds:10n,notAfterHeight:3_000_500n,venue:'terminal',resting:true}
  const a=await wallets.buildBalanceSell(args),b=await wallets.buildBalanceSell(args)
  assert.notDeepEqual(a,b,'fresh outer nonces cannot distinguish otherwise identical deterministic inner signatures')
  assert.equal(verifyOp(a,2).fields.terminalNonce.length,32)
  assert.equal(verifyOp(b,2).fields.terminalNonce.length,32)
  const legacy=await wallets.buildBalanceSell({...args,resting:false})
  assert.equal(verifyOp(legacy,2).bodyLen,185,'legacy terminal sells keep their exact body shape')
  assert.equal(verifyOp(a,2).bodyLen,217)
  const changed=Uint8Array.from(a);changed[changed.length-65]^=1
  assert.throws(()=>verifyOp(changed,2),'the new nonce is inside the signed execution, not an unsigned suffix')
  const pad=Uint8Array.from(a);pad[HEADER_LEN+184]=0
  assert.throws(()=>verifyOp(pad,2),/venue/i)
  await assert.rejects(wallets.buildBalanceSell({...args,venue:'pad'}),/terminal venue/)
})
