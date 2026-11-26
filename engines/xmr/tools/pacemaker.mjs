// Gives the private chain a realistic heartbeat.
//
// `generateblocks` mines instantly on demand, which is wonderful for asserting
// correctness and terrible for finding the bugs that only appear when time
// behaves the way time actually behaves. Every drill so far ran on a chain
// where we controlled the clock, so three things never got exercised:
//
//   THE 10-BLOCK LOCK      Monero locks a received output for 10 blocks before
//                          it can be spent. We credit a buyer at 3. On mainnet
//                          that means a seller can ask for a payout from money
//                          that is not spendable yet, and the operator needs a
//                          float of already-unlocked XMR to cover it. On a
//                          mine-on-demand chain that gap closes instantly and
//                          the problem is invisible.
//
//   VARIANCE               real block times are not "every two minutes". They
//                          are exponentially distributed with a two-minute
//                          MEAN, so a ten-second block and a nine-minute block
//                          are both ordinary. Code written against a regular
//                          tick breaks on the nine-minute one.
//
//   WAITING                timeouts, expiries, escrow deadlines and sealed
//                          windows are all measured in blocks. Nothing that
//                          depends on elapsed time has ever actually elapsed.
//
//   node tools/pacemaker.mjs                    real speed, real variance
//   node tools/pacemaker.mjs --speed 10         ten times faster
//   node tools/pacemaker.mjs --speed 60 --steady   fast and regular
//   node tools/pacemaker.mjs --chaos            bursts and stalls too

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(name)
  return i === -1 ? fallback : (args[i + 1] ?? true)
}

const DAEMON = process.env.XMRPAD_DAEMON_URL ?? 'http://127.0.0.1:18181/json_rpc'
const SPEED = Number(flag('--speed', 1))
const STEADY = args.includes('--steady')
const CHAOS = args.includes('--chaos')
const MINUTES = Number(flag('--minutes', 0))

/** Monero's target. Everything else is derived from it. */
const TARGET_BLOCK_SECONDS = 120

async function rpc(method, params = {}) {
  const res = await fetch(DAEMON, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: '0', method, params }),
  })
  const json = await res.json()
  if (json.error) throw new Error(`${method}: ${json.error.message}`)
  return json.result
}

/**
 * Real block intervals are exponentially distributed. Sampling from that
 * rather than sleeping a constant is the entire point: a regular tick is a
 * kinder chain than the one we will actually deploy against, and kindness is
 * what hides bugs.
 */
const exponential = (meanSeconds) => -Math.log(1 - Math.random()) * meanSeconds

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Mine to a throwaway address so coinbase rewards never land anywhere that
// matters. A pacemaker that quietly funds the book would corrupt every drill.
const wallet = process.env.XMRPAD_PACEMAKER_ADDRESS ?? null
if (!wallet) {
  console.error(
    'Set XMRPAD_PACEMAKER_ADDRESS to an address that is NOT the book wallet and NOT a buyer wallet.\n' +
      'Coinbase rewards must land somewhere irrelevant, or the pacemaker silently funds a participant.',
  )
  process.exit(2)
}

const meanSeconds = TARGET_BLOCK_SECONDS / SPEED
console.log(`pacemaker: mean ${meanSeconds.toFixed(1)}s per block` +
  `${STEADY ? ' (steady)' : ' (exponentially distributed, like the real chain)'}` +
  `${CHAOS ? ' with bursts and stalls' : ''}`)
console.log(`speed ${SPEED}x  ->  a 10-block lock clears in about ${((10 * meanSeconds) / 60).toFixed(1)} minutes`)
console.log('press ctrl-c to stop\n')

const started = Date.now()
let blocks = 0
let stopped = false
process.on('SIGINT', () => {
  stopped = true
})

while (!stopped) {
  if (MINUTES > 0 && Date.now() - started > MINUTES * 60_000) break

  let wait = STEADY ? meanSeconds : exponential(meanSeconds)
  let count = 1

  if (CHAOS) {
    const roll = Math.random()
    if (roll < 0.05) {
      // A burst: two or three blocks found in quick succession. Real chains do
      // this, and anything assuming one confirmation per tick trips over it.
      count = 2 + Math.floor(Math.random() * 2)
      wait = Math.min(wait, meanSeconds * 0.2)
    } else if (roll < 0.1) {
      // A stall: an unusually long gap. This is what expires an order that
      // nobody expected to expire.
      wait = meanSeconds * (3 + Math.random() * 3)
    }
  }

  await sleep(wait * 1000)
  if (stopped) break

  try {
    const result = await rpc('generateblocks', {
      amount_of_blocks: count,
      wallet_address: wallet,
      starting_nonce: Math.floor(Math.random() * 1e9),
    })
    blocks += count
    const elapsed = (Date.now() - started) / 1000
    const label = count > 1 ? `+${count} blocks (burst)` : '+1 block'
    console.log(
      `${label.padEnd(20)} height ${result.height}  ` +
        `waited ${wait.toFixed(1)}s  ` +
        `avg ${(elapsed / blocks).toFixed(1)}s/block`,
    )
  } catch (err) {
    console.error('mining failed:', err.message)
    await sleep(2000)
  }
}

const elapsed = (Date.now() - started) / 1000
console.log(`\nstopped after ${blocks} blocks in ${(elapsed / 60).toFixed(1)} minutes`)
console.log(`average ${blocks ? (elapsed / blocks).toFixed(1) : '-'}s per block`)
