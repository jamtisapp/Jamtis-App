#!/usr/bin/env node
// Recovery rehearsal for the 2-of-3 vault, REGTEST ONLY: it mines blocks.
//
//   node tools/vault-drill.mjs <vault-address>
//
// Funds the vault from the book wallet, then proves the spending rules on
// chain: the operator alone is refused, operator + guardian can refill, and
// the two guardians WITHOUT the operator can pay a holder. A recovery path
// nobody has rehearsed is a recovery path nobody has. Ports follow the
// regtest stack: book 38085, buyer 38086, vault keys 38087-38089.

const VAULT = process.argv[2]
if (!VAULT) { console.error('usage: node tools/vault-drill.mjs <vault-address>'); process.exit(2) }
const BOOK = 'http://127.0.0.1:38085/json_rpc'
const BUYER = 'http://127.0.0.1:38086/json_rpc'
const OP = 'http://127.0.0.1:38087/json_rpc'
const GA = 'http://127.0.0.1:38088/json_rpc'
const GB = 'http://127.0.0.1:38089/json_rpc'
const DAEMON = 'http://127.0.0.1:18181/json_rpc'
const XMR = 1_000_000_000_000

const call = async (url, method, params = {}) => {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }) })
  const b = await r.json()
  if (b.error) throw new Error(`${method}: ${b.error.message}`)
  return b.result
}
const x = (a) => (Number(a) / XMR).toFixed(6)
const mine = async (n) => {
  const miner = (await call(BUYER, 'get_address', { account_index: 0 })).address
  await call(DAEMON, 'generateblocks', { amount_of_blocks: n, wallet_address: miner, starting_nonce: 0 })
}
const bal = async (u) => { await call(u, 'refresh'); return (await call(u, 'get_balance', { account_index: 0 })) }
const sync = async (a, b) => {
  const ia = await call(a, 'export_multisig_info'); const ib = await call(b, 'export_multisig_info')
  await call(a, 'import_multisig_info', { info: [ib.info] }); await call(b, 'import_multisig_info', { info: [ia.info] })
}
const cosign = async (builder, cosigner, dest, atomic) => {
  await sync(builder, cosigner)
  const built = await call(builder, 'transfer', { destinations: [{ address: dest, amount: atomic }] })
  const signed = await call(cosigner, 'sign_multisig', { tx_data_hex: built.multisig_txset })
  const sub = await call(cosigner, 'submit_multisig', { tx_data_hex: signed.tx_data_hex })
  return sub.tx_hash_list[0]
}

// 1. Fund: the book sweeps 2 XMR to the vault — the unilateral direction.
await call(BOOK, 'refresh')
const sweep = await call(BOOK, 'transfer', { destinations: [{ address: VAULT, amount: 2 * XMR }] })
console.log(`1. sweep book -> vault : 2.000000 XMR, tx ${sweep.tx_hash.slice(0, 12)}…`)
await mine(12)
for (const u of [OP, GA, GB]) await call(u, 'refresh')
const vb = await bal(OP)
console.log(`   vault sees          : ${x(vb.balance)} XMR (unlocked ${x(vb.unlocked_balance)})`)

// 2. One signer alone must fail.
try {
  await sync(OP, GA)
  const built = await call(OP, 'transfer', { destinations: [{ address: (await call(BUYER, 'get_address', { account_index: 0 })).address, amount: XMR / 10 }] })
  await call(OP, 'submit_multisig', { tx_data_hex: built.multisig_txset })
  console.log('2. operator ALONE     : SPENT — THE VAULT IS NOT A VAULT')
} catch (err) {
  console.log(`2. operator ALONE     : refused (${err.message.slice(0, 60)})`)
}

// 3. Routine refill: operator + guardian A -> the book's hot wallet.
const hot = (await call(BOOK, 'get_address', { account_index: 0 })).address
const t1 = await cosign(OP, GA, hot, XMR / 2)
await mine(12)
console.log(`3. operator+guardianA : refilled 0.500000 XMR to hot wallet, tx ${t1.slice(0, 12)}…`)

// 4. Recovery: the two guardians, WITHOUT the operator, pay a holder.
for (const u of [GA, GB]) await call(u, 'refresh')
const holder = (await call(BUYER, 'get_address', { account_index: 0 })).address
const before = await bal(BUYER)
const t2 = await cosign(GA, GB, holder, XMR / 4)
await mine(12)
const after = await bal(BUYER)
console.log(`4. guardians A+B only : paid holder 0.250000 XMR, tx ${t2.slice(0, 12)}…`)
console.log(`   holder balance      : ${x(before.balance)} -> ${x(after.balance)} (includes mining rewards)`)
for (const u of [OP, GA, GB]) await call(u, 'refresh')
const end = await bal(GA)
console.log(`   vault remaining     : ${x(end.balance)} XMR`)
