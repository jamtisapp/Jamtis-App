// Creates (or opens) the stagenet wallet through monero-wallet-rpc and reports
// what the book needs: the primary address, the height, and whether the wallet
// is actually talking to a daemon.
//
// Run monero-wallet-rpc first, with --wallet-dir and --disable-rpc-login, bound
// to loopback only. See tools/get-monero.ps1 for the exact command.

const URL_ = process.env.XMRPAD_WALLET_RPC_URL ?? 'http://127.0.0.1:38083/json_rpc'
const NAME = process.env.XMRPAD_WALLET_NAME ?? 'xmrpad-stagenet'

async function rpc(method, params = {}) {
  const res = await fetch(URL_, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
  })
  const json = await res.json()
  if (json.error) {
    const err = new Error(`${method}: ${json.error.message} (${json.error.code})`)
    err.code = json.error.code
    throw err
  }
  return json.result
}

try {
  await rpc('open_wallet', { filename: NAME, password: '' })
  console.log(`opened existing wallet ${NAME}`)
} catch (err) {
  console.log(`could not open ${NAME} (${err.message}); creating it`)
  await rpc('create_wallet', { filename: NAME, password: '', language: 'English' })
  console.log(`created wallet ${NAME}`)
}

const [address, height, balance] = await Promise.all([
  rpc('get_address', { account_index: 0, address_index: [0] }),
  rpc('get_height'),
  rpc('get_balance', { account_index: 0 }),
])

console.log('')
console.log('primary address :', address.address)
console.log('wallet height   :', height.height)
console.log('balance         :', balance.balance, 'piconero')
console.log('unlocked        :', balance.unlocked_balance, 'piconero')
console.log('')
console.log('Fund it from the stagenet faucet: https://community.rino.io/faucet/stagenet/')
console.log('Then start the book with XMRPAD_WALLET=rpc.')
