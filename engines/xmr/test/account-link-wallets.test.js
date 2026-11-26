import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import * as wallets from '../web/js/wallets.js'

const memory=()=>{const m=new Map();return{get:k=>m.get(k)??null,set:(k,v)=>m.set(k,String(v)),remove:k=>m.delete(k)}}
test('protection enumeration covers hidden derived-wallet balances, roles and the actual known note/position owners',async()=>{
  const vault=new wallets.Wallets({store:memory(),seed:crypto.randomBytes(32).toString('hex')})
  const first=vault.create(),second=vault.create();vault.hide(first.id)
  const a=await wallets.roleKey(await vault.root(first.id),'note',7),b=await wallets.roleKey(await vault.root(second.id),'note',9)
  const imported=vault.importAccount(crypto.randomBytes(32).toString('hex'))
  const result=await wallets.protectionWalletKeys({wallets:vault,notes:[{index:7,ownerPk:a.publicKeyHex}],positions:[{index:9,ownerPk:b.publicKeyHex}]})
  assert.equal(result.keys.length,14)
  assert.equal(new Set(result.keys.map(k=>k.publicKeyHex)).size,14)
  assert.ok(result.keys.some(k=>k.walletId===first.id&&k.role==='balance'))
  assert.ok(result.keys.some(k=>k.walletId===first.id&&k.role==='note'&&k.publicKeyHex===a.publicKeyHex))
  assert.ok(result.keys.some(k=>k.walletId===second.id&&k.role==='note'&&k.publicKeyHex===b.publicKeyHex))
  assert.equal(result.keys.some(k=>k.walletId===imported.id),false,'separate imported accounts must not be silently cross-linked')
  assert.deepEqual(result.excludedWallets,[imported.id])
  assert.deepEqual(result.unmatched,[])
})
