#!/usr/bin/env node
// Create the 2-of-3 vault: operator + guardian A + guardian B.
//
//   node tools/multisig-setup.mjs http://127.0.0.1:38087/json_rpc \
//                                 http://127.0.0.1:38088/json_rpc \
//                                 http://127.0.0.1:38089/json_rpc
//
// Each URL is a monero-wallet-rpc holding a FRESH wallet that will become one
// key of the vault. In production the guardians run theirs on their own
// machines and these exchanges happen over a private channel between the
// three key holders only. The blobs carry no spending power on their own, but
// the first one (prepare_multisig, "MultisigxV2R1...") includes the wallet's
// PRIVATE view key: anyone else who sees all of them can watch the vault.
// See docs/vault-ceremony.md. Running all three locally is for the regtest
// drill only.
//
// Monero 2-of-3 takes two exchange rounds after preparation:
//   1. prepare_multisig            -> each wallet emits an info blob
//   2. make_multisig(others, 2)    -> consumes the two other blobs
//   3. exchange_multisig_keys      -> consumes the round-2 blobs ("another step")
//   4. exchange_multisig_keys      -> consumes the round-3 blobs; verification, ready
//
// Two traps on v0.18.5.1, both found the hard way on the regtest drill:
//
//   1. monero-wallet-rpc has NO multisig flag. Multisig is a per-wallet
//      setting, enabled once in monero-wallet-cli before the wallet is served:
//        monero-wallet-cli --wallet-file W --password "" set enable-multisig-experimental 1
//      Pass the command positionally, with stdin closed. Piping it on stdin
//      loses it to whichever interactive prompt reads first (the
//      background-mining question at creation), and then the ceremony fails
//      at round 3 with "multisig is disabled".
//
//   2. The final verification round can fail with "Failed to derive public
//      key", leaving wallets that cannot be repaired. The regtest drill saw it
//      when driving the CLI one command per process and blamed the reopen
//      (cf. monero-project/monero#9595, not independently verified). The
//      stagenet ceremony narrowed it down: with the CLI default ask-password 2
//      the reopen flow fails; with `set ask-password 0` before
//      prepare_multisig the same flow succeeds. This script keeps every
//      wallet open in its wallet-rpc anyway, which avoids both.
//
// Verified end to end on regtest: ready=true on all three, the operator
// alone refused ("Not enough signers"), operator + guardian refilled the hot
// wallet, and the two guardians WITHOUT the operator paid a holder.
//
// The final address is what goes into XMRPAD_VAULT_ADDRESS. The book only
// ever SENDS to it; spending from it is tools/vault-refill.mjs, which needs
// two of these three wallets to co-sign.

const urls = process.argv.slice(2)
if (urls.length !== 3) {
  console.error('usage: node tools/multisig-setup.mjs <operator-rpc> <guardianA-rpc> <guardianB-rpc>')
  process.exit(2)
}

const call = async (url, method, params = {}) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
  })
  const body = await res.json()
  if (body.error) throw new Error(`${url} ${method}: ${body.error.message}`)
  return body.result
}

const names = ['operator', 'guardian-A', 'guardian-B']

console.log('step 1: prepare_multisig on all three')
const round1 = []
for (let i = 0; i < 3; i++) {
  try {
    const r = await call(urls[i], 'prepare_multisig')
    round1.push(r.multisig_info)
    console.log(`  ${names[i]}: prepared`)
  } catch (err) {
    console.error(`  ${names[i]}: ${err.message}`)
    console.error('  (is the wallet fresh, and was `set enable-multisig-experimental 1` run on it in monero-wallet-cli? wallet-rpc has no flag for it)')
    process.exit(1)
  }
}

console.log('step 2: make_multisig, threshold 2')
const round2 = []
for (let i = 0; i < 3; i++) {
  const others = round1.filter((_, j) => j !== i)
  const r = await call(urls[i], 'make_multisig', { multisig_info: others, threshold: 2 })
  round2.push(r.multisig_info)
  console.log(`  ${names[i]}: ok`)
}

// Exchange rounds repeat until every wallet reports ready. For 2-of-3 on
// v0.18 that is two: one key-exchange round, then a verification round.
// Each wallet stays OPEN in its wallet-rpc for the whole ceremony (see trap 2
// in the header for why).
let prev = round2
let address = null
for (let round = 3; round <= 6; round++) {
  console.log(`step ${round}: exchange_multisig_keys`)
  const next = []
  for (let i = 0; i < 3; i++) {
    const others = prev.filter((_, j) => j !== i)
    const r = await call(urls[i], 'exchange_multisig_keys', { multisig_info: others })
    if (r.address) address = r.address
    next.push(r.multisig_info ?? '')
    console.log(`  ${names[i]}: ok${r.multisig_info ? ', another round needed' : ''}`)
  }
  const ready = await Promise.all(urls.map((u) => call(u, 'is_multisig')))
  if (ready.every((s) => s.ready)) break
  if (next.every((m) => m === '')) {
    console.error('no further key-exchange messages, but the wallets are not ready. DO NOT USE THIS VAULT')
    process.exit(1)
  }
  prev = next
}

console.log('final: verify all three agree on the address and are ready')
for (let i = 0; i < 3; i++) {
  const r = await call(urls[i], 'get_address', { account_index: 0 })
  if (r.address !== address) {
    console.error(`  ${names[i]} disagrees on the vault address — DO NOT USE THIS VAULT`)
    process.exit(1)
  }
  const ms = await call(urls[i], 'is_multisig')
  console.log(`  ${names[i]}: ${r.address.slice(0, 12)}… multisig=${ms.multisig} ready=${ms.ready} threshold=${ms.threshold}/${ms.total}`)
  if (!ms.ready) {
    console.error(`  ${names[i]} is not ready. DO NOT USE THIS VAULT`)
    process.exit(1)
  }
}

console.log('\nvault address (set as XMRPAD_VAULT_ADDRESS):')
console.log(address)
console.log('\neach key holder now backs up their wallet file. Any two of the three can spend; any one alone cannot.')
