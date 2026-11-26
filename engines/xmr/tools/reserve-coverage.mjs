// Shared acceptance guard for native Monero reserve verification results.
const amount=(value,name)=>{
  if(typeof value==='number'&&!Number.isSafeInteger(value))throw new Error(`${name} must be a safe exact integer, not a rounded RPC number`)
  if(!['number','bigint','string'].includes(typeof value)||(typeof value==='string'&&!/^\d+$/.test(value)))throw new Error(`${name} must be an exact non-negative integer`)
  const n=BigInt(value)
  if(n<0n)throw new Error(`${name} must not be negative`)
  return n
}
export function reserveCoverage(checked, liabilitiesAtomic) {
  const total=amount(checked?.total,'proved reserve'),spent=amount(checked?.spent,'spent reserve'),liabilities=amount(liabilitiesAtomic,'liabilities')
  if(spent>total)throw new Error('spent reserve cannot exceed the proved total')
  const unspent=total-spent
  return {covered:checked.good===true&&unspent>=liabilities,totalAtomic:total,spentAtomic:spent,unspentAtomic:unspent,liabilitiesAtomic:liabilities}
}
