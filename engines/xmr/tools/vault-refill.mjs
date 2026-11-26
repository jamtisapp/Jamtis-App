#!/usr/bin/env node
// Spend from the vault, co-signed: refill the hot float, or execute recovery.
//
//   node tools/vault-refill.mjs <signer1-rpc> <signer2-rpc> <destination> <atomic>
//
// Any two of the vault's three wallets. For a float refill the destination is
// the hot wallet's address; for recovery it is a holder's address from the
// guardian manifest, and the two signers are the guardians acting without the
// operator — the transaction is identical, which is the point: recovery needs
// no special mode, only the same co-signing that a routine refill exercises.
// Run refills routinely BECAUSE they rehearse recovery.
//
// Flow: sync partial key images both ways (multisig wallets cannot know what
// they own without this), build on signer1, co-sign on signer2, submit.

const [rpc1, rpc2, destination, atomicStr] = process.argv.slice(2)
if (!rpc1 || !rpc2 || !destination || !/^\d+$/.test(atomicStr ?? '')) {
  console.error('usage: node tools/vault-refill.mjs <signer1-rpc> <signer2-rpc> <destination> <atomic>')
  process.exit(2)
}

const call = async (url, method, params = {}) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
  })
  const body = await res.json()
  if (body.error) throw new Error(`${method} on ${url}: ${body.error.message}`)
  return body.result
}

console.log('step 1: sync multisig info (partial key images)')
const info1 = await call(rpc1, 'export_multisig_info')
const info2 = await call(rpc2, 'export_multisig_info')
await call(rpc1, 'import_multisig_info', { info: [info2.info] })
await call(rpc2, 'import_multisig_info', { info: [info1.info] })
console.log('  both signers synced')

console.log(`step 2: build the transaction on signer 1 (${atomicStr} atomic -> ${destination.slice(0, 12)}…)`)
const built = await call(rpc1, 'transfer', {
  destinations: [{ address: destination, amount: Number(atomicStr) }],
  do_not_relay: true,
  get_tx_metadata: false,
})
if (!built.multisig_txset) {
  console.error('the wallet did not return a multisig txset — is this actually a multisig wallet?')
  process.exit(1)
}
console.log('  built, unsigned')

console.log('step 3: co-sign on signer 2')
const signed = await call(rpc2, 'sign_multisig', { tx_data_hex: built.multisig_txset })
console.log('  co-signed')

console.log('step 4: submit')
const submitted = await call(rpc2, 'submit_multisig', { tx_data_hex: signed.tx_data_hex })
console.log('  txid(s):', (submitted.tx_hash_list ?? []).join(', '))
console.log('\ndone. One signature alone could not have done this — that is the property being paid for.')
