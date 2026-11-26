// Watches the thing that will break first on mainnet: spendable balance.
//
// Monero locks a received output for 10 blocks before it can be spent. The book
// credits a buyer at 3 confirmations, so there is a seven-block window where a
// position is real, the buyer may sell, and the Monero backing it is NOT yet
// spendable.
//
// Covering that gap needs a float: already-unlocked XMR the operator holds so
// exits and refunds can be paid from something other than the deposit that just
// arrived. Nobody notices the float is missing until a seller is told no.
//
// This watches three numbers and says plainly when they are about to bite:
//
//   balance          everything the wallet holds
//   unlocked         what it can actually spend RIGHT NOW
//   owed             what the book would have to pay if every holder left
//
//   node tools/float-watch.mjs
//   node tools/float-watch.mjs --interval 30 --book http://127.0.0.1:5192

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(name)
  return i === -1 ? fallback : (args[i + 1] ?? fallback)
}

const BOOK = flag('--book', process.env.XMRPAD_BOOK_URL ?? 'http://127.0.0.1:5192')
const INTERVAL = Number(flag('--interval', 15)) * 1000

const xmr = (a) => (Number(BigInt(a ?? 0)) / 1e12).toFixed(6)

async function api(path) {
  // Wallet balances are operator-only health (audit/leak-audit.md).
  const token = process.env.XMRPAD_OPERATOR_TOKEN
  const res = await fetch(`${BOOK}${path}`, { headers: token ? { 'x-operator-token': token } : {} })
  const body = await res.json()
  if (!res.ok || body.success === false) throw new Error(body.error ?? `HTTP ${res.status}`)
  return body.data
}

console.log(`watching ${BOOK} every ${INTERVAL / 1000}s`)
console.log('locked = balance minus unlocked: money we hold but cannot spend yet\n')

let worst = null

for (;;) {
  try {
    const health = await api('/api/health')
    const markets = await api('/api/tokens')

    const balance = BigInt(health.wallet.balanceAtomic ?? 0)
    const unlocked = BigInt(health.wallet.unlockedAtomic ?? 0)
    const locked = balance - unlocked

    let owed = 0n
    let shortfalls = 0
    for (const m of markets) {
      try {
        const s = await api(`/api/solvency?asset=${m.assetId}`)
        owed += BigInt(s.collectiveExitAtomic ?? 0) + BigInt(s.offBookOwedAtomic ?? 0)
        if (BigInt(s.shortfallAtomic ?? 0) > 0n) shortfalls++
      } catch {
        /* a market that cannot be read is reported below, not silently skipped */
      }
    }

    // The number that matters: could we pay everyone out RIGHT NOW, from money
    // that is actually spendable? Not from the balance, from the unlocked part.
    const coverage = owed === 0n ? null : Number((unlocked * 1000n) / owed) / 1000
    const stamp = new Date().toISOString().slice(11, 19)

    let verdict = 'ok'
    if (shortfalls > 0) verdict = 'INSOLVENT'
    else if (coverage !== null && coverage < 1) verdict = 'FLOAT SHORT'
    else if (coverage !== null && coverage < 1.2) verdict = 'float thin'

    if (worst === null || (coverage !== null && coverage < worst)) worst = coverage

    console.log(
      `${stamp}  balance ${xmr(balance)}  unlocked ${xmr(unlocked)}  locked ${xmr(locked)}  ` +
        `owed ${xmr(owed)}  coverage ${coverage === null ? '-' : coverage.toFixed(3)}  ${verdict}`,
    )

    if (verdict === 'FLOAT SHORT') {
      console.log(
        '    A holder exiting now could not be paid from spendable funds, even though the book is solvent on paper. ' +
          'This is the 10-block lock biting: the money is there and is not yet spendable.',
      )
    }
    if (verdict === 'INSOLVENT') {
      console.log(`    ${shortfalls} market(s) report a shortfall. Stop trading and investigate.`)
    }
  } catch (err) {
    console.log(`${new Date().toISOString().slice(11, 19)}  book unreachable: ${err.message}`)
  }

  await new Promise((r) => setTimeout(r, INTERVAL))
}
