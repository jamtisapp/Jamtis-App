import test from 'node:test'
import assert from 'node:assert/strict'
import { reserveCoverage } from '../tools/reserve-coverage.mjs'

test('a cryptographically good proof of already-spent outputs does not cover liabilities',()=>{
  const result=reserveCoverage({good:true,total:7_541_744_223,spent:7_541_744_223},6_113_191_642n)
  assert.equal(result.unspentAtomic,0n)
  assert.equal(result.covered,false)
})

test('only the unspent portion of a good proof counts as backing',()=>{
  assert.equal(reserveCoverage({good:true,total:100n,spent:30n},70n).covered,true)
  assert.equal(reserveCoverage({good:true,total:100n,spent:30n},71n).covered,false)
  assert.equal(reserveCoverage({good:false,total:100n,spent:0n},1n).covered,false)
})

test('malformed negative and already-rounded RPC amounts fail closed',()=>{
  for(const checked of [{good:true,total:-1,spent:0},{good:true,total:100,spent:-1},{good:true,total:100,spent:101},{good:true,total:Number.MAX_SAFE_INTEGER+1,spent:0}]){
    assert.throws(()=>reserveCoverage(checked,1n),/negative|spent|safe|integer/i)
  }
})
