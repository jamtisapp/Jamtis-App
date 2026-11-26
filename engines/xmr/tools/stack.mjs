// Start, inspect and stop the project's background processes as one unit.
//
// The reason this exists: background processes were being started ad hoc across
// a long session and never stopped, so a regtest daemon, three wallet RPCs and
// two Node servers accumulated until the machine ran out of memory and killed
// the servers. One command to see them and one to stop them removes that whole
// class of problem.
//
//   node tools/stack.mjs status   # what is running
//   node tools/stack.mjs stop     # stop every background process we started
//
// It only ever touches processes this project started: Node servers answering
// on our ports, and monerod / monero-wallet-rpc inside WSL. It will not touch a
// browser, an editor, or anything else.

import { execFileSync } from 'node:child_process'

const command = process.argv[2] ?? 'status'
const PORTS = [5190, 5191, 5192, 5193]

const ps = (script) => {
  try {
    return execFileSync('powershell', ['-NoProfile', '-Command', script], {
      encoding: 'utf8',
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return ''
  }
}

const wsl = (script) => {
  try {
    return execFileSync('wsl', ['-e', 'bash', '-c', script], {
      encoding: 'utf8',
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return ''
  }
}

async function books() {
  const out = []
  for (const port of PORTS) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(1500),
      })
      if (!res.ok) continue
      const body = await res.json()
      const pid = ps(
        `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue).OwningProcess`,
      )
        .split('\n')[0]
        ?.trim()
      out.push({
        port,
        pid: Number(pid) || null,
        network: body?.data?.network,
        wallet: body?.data?.wallet?.mode,
        simulated: body?.data?.simulated,
      })
    } catch {
      /* nothing there */
    }
  }
  return out
}

function moneroProcesses() {
  const raw = wsl('pgrep -a monerod; pgrep -a monero-wallet-rpc')
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [pid, ...rest] = line.trim().split(/\s+/)
      const cmd = rest.join(' ')
      return {
        pid: Number(pid),
        kind: cmd.includes('monerod') ? 'daemon' : 'wallet-rpc',
        port: Number(/rpc-bind-port (\d+)/.exec(cmd)?.[1]) || null,
        network: /--regtest/.test(cmd)
          ? 'regtest'
          : /--stagenet/.test(cmd)
            ? 'stagenet'
            : /--testnet/.test(cmd)
              ? 'testnet'
              : 'mainnet',
      }
    })
}

const running = { books: await books(), monero: moneroProcesses() }

if (command === 'status') {
  if (running.books.length === 0 && running.monero.length === 0) {
    console.log('nothing of ours is running')
  }
  for (const b of running.books) {
    console.log(
      `book    :${b.port}  pid ${b.pid ?? '?'}  network=${b.network}  wallet=${b.wallet}${b.simulated ? '  (SIMULATED)' : ''}`,
    )
  }
  for (const m of running.monero) {
    console.log(`monero  ${m.kind.padEnd(10)} pid ${m.pid}  network=${m.network}${m.port ? `  rpc :${m.port}` : ''}`)
  }
  process.exit(0)
}

if (command === 'stop') {
  let stopped = 0
  for (const b of running.books) {
    if (!b.pid) continue
    ps(`Stop-Process -Id ${b.pid} -Force -ErrorAction SilentlyContinue`)
    console.log(`stopped book on :${b.port} (pid ${b.pid})`)
    stopped++
  }
  if (running.monero.length) {
    // Wallets first so they close their files cleanly, then the daemon.
    wsl('pkill -f monero-wallet-rpc; sleep 2; pkill -f monerod')
    for (const m of running.monero) {
      console.log(`stopped monero ${m.kind} pid ${m.pid} (${m.network})`)
      stopped++
    }
  }
  console.log(stopped === 0 ? 'nothing was running' : `stopped ${stopped} process(es)`)
  console.log('The regtest chain and its wallets are disposable: rebuild with')
  console.log('  wsl -e bash <your regtest script>  &&  node tools/regtest-setup.mjs 140')
  process.exit(0)
}

console.log('usage: node tools/stack.mjs [status|stop]')
process.exit(1)
