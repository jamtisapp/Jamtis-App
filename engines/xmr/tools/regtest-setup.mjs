// Brings up a funded wallet on a private regtest chain.
//
// This removes the faucet from the loop entirely. Public testnet and stagenet
// faucets are volunteer-run and are usually empty, which makes them a terrible
// dependency for a test you need to repeat. Here the chain is ours, the coins
// are mined on demand, and the whole thing is reproducible from scratch.
//
//   node tools/regtest-setup.mjs [blocks]

const WALLET = process.env.XMRPAD_WALLET_RPC_URL ?? 'http://127.0.0.1:38085/json_rpc'
const DAEMON = process.env.XMRPAD_DAEMON_URL ?? 'http://127.0.0.1:18181/json_rpc'
const NAME = process.env.XMRPAD_WALLET_NAME ?? 'xmrpad-regtest'
const BLOCKS = Number(process.argv[2] ?? 80)

async function rpc(url, method, params = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
  })
  const json = await res.json()
  if (json.error) throw new Error(`${method}: ${json.error.message} (${json.error.code})`)
  return json.result
}

const wallet = (m, p) => rpc(WALLET, m, p)
const daemon = (m, p) => rpc(DAEMON, m, p)

try {
  await wallet('open_wallet', { filename: NAME, password: '' })
  console.log(`opened wallet ${NAME}`)
} catch {
  await wallet('create_wallet', { filename: NAME, password: '', language: 'English' })
  console.log(`created wallet ${NAME}`)
}

const { address } = await wallet('get_address', { account_index: 0, address_index: [0] })
console.log('primary address :', address)

// Coinbase outputs need 60 blocks to mature, so mine comfortably past that.
console.log(`generating ${BLOCKS} blocks to that address…`)
const gen = await daemon('generateblocks', {
  amount_of_blocks: BLOCKS,
  wallet_address: address,
  starting_nonce: 0,
})
console.log('chain height   :', gen.height)

await wallet('refresh')
const balance = await wallet('get_balance', { account_index: 0 })
const xmr = (a) => (Number(a) / 1e12).toFixed(6)
console.log('balance        :', xmr(balance.balance), 'XMR')
console.log('unlocked       :', xmr(balance.unlocked_balance), 'XMR')

if (BigInt(balance.unlocked_balance) === 0n) {
  console.log('')
  console.log('Nothing is spendable yet: coinbase outputs mature after 60 blocks.')
  console.log('Run this again with a larger block count, for example: node tools/regtest-setup.mjs 140')
} else {
  console.log('')
  console.log('Funded. Start the book with:')
  console.log('  set XMRPAD_NETWORK=regtest')
  console.log('  set XMRPAD_WALLET=rpc')
  console.log(`  set XMRPAD_WALLET_RPC_URL=${WALLET}`)
  console.log('  npm start')
}
