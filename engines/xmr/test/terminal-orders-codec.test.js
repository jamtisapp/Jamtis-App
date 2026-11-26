import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import * as codec from '../shared/ops-codec.js'
import { keypair, signOp, hex } from './attack/helpers.mjs'
import { verifyOp } from '../server/ops.js'

const bytes=()=>crypto.randomBytes(32)
const args=k=>({ownerPk:k.pub,nonce:bytes(),triggerKind:1,triggerPriceAtomic:123n,notAfterHeight:3_000_500n,executionHash:bytes()})

test('terminal order signs trigger, exact execution hash, owner, nonce and expiry in the existing network-bound codec', () => {
  const k=keypair(), fields=args(k)
  const encoded=codec.encodeTerminalOrderBody(fields)
  const parsed=verifyOp(signOp(encoded,k.priv),2)
  assert.equal(parsed.opcode,codec.OPCODE.TERMINAL_ORDER)
  assert.equal(parsed.fields.triggerKind,1)
  assert.equal(parsed.fields.triggerPriceAtomic,123n)
  assert.equal(parsed.fields.notAfterHeight,fields.notAfterHeight)
  assert.equal(hex(parsed.fields.ownerPk),hex(k.pub))
  assert.equal(hex(parsed.fields.executionHash),hex(fields.executionHash))
  assert.equal(hex(parsed.fields.nonce),hex(fields.nonce))
})

test('terminal codec refuses missing price/expiry, unknown trigger kinds and malformed execution hashes', () => {
  const k=keypair(), fields=args(k)
  for(const over of [{triggerPriceAtomic:0n},{notAfterHeight:0n},{triggerKind:99},{executionHash:new Uint8Array(31)}]) {
    assert.throws(()=>codec.encodeTerminalOrderBody({...fields,...over}))
  }
  for(const triggerKind of [1,2,3]) assert.doesNotThrow(()=>codec.encodeTerminalOrderBody({...fields,triggerKind}))
})

test('terminal cancellation binds only its signed owner, exact order ID, nonce and expiry', () => {
  const k=keypair(), orderId=bytes(), nonce=bytes()
  const encoded=codec.encodeTerminalCancelBody({ownerPk:k.pub,orderId,nonce,notAfterHeight:3_000_500n})
  const signed=signOp(encoded,k.priv), parsed=verifyOp(signed,2)
  assert.equal(parsed.opcode,codec.OPCODE.TERMINAL_CANCEL)
  assert.equal(hex(parsed.fields.orderId),hex(orderId))
  assert.equal(hex(parsed.fields.nonce),hex(nonce))
  assert.throws(()=>verifyOp(signOp(encoded,keypair().priv),2))
  assert.throws(()=>verifyOp(signed,1))
  assert.throws(()=>codec.encodeTerminalCancelBody({ownerPk:k.pub,orderId,nonce,notAfterHeight:0n}))
})

test('mutating a signed terminal trigger or execution binding invalidates its signature', () => {
  const k=keypair(), encoded=codec.encodeTerminalOrderBody(args(k))
  const signed=signOp(encoded,k.priv)
  for(const at of [codec.HEADER_LEN+64,codec.HEADER_LEN+65,codec.HEADER_LEN+81]) {
    const altered=Uint8Array.from(signed);altered[at]^=1
    assert.throws(()=>verifyOp(altered,2))
  }
})
