// Refuses to let a heavy job start on a machine that cannot take it.
//
// This exists because of a real incident: over one long session the background
// stack grew to a regtest daemon, three wallet RPCs, two Node servers and a
// pile of Playwright Chromiums, and with an antivirus scan on top the machine
// dropped to 1.0 GB free of 13.8 GB. Both servers were killed by memory
// pressure and nobody noticed until a port check came back empty.
//
// Memory is the binding constraint here, not CPU. A busy CPU makes things slow;
// exhausted memory makes things die.
//
//   node tools/load-guard.mjs              # report and exit 0/1
//   node tools/load-guard.mjs --need 2     # require 2 GB free before going
//   node tools/load-guard.mjs --quiet      # exit code only, for scripting
//
// Exit codes: 0 = go, 1 = wait, 2 = stop.

import os from 'node:os'
import { execFileSync } from 'node:child_process'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = args.indexOf(name)
  return i === -1 ? fallback : (args[i + 1] ?? true)
}
const quiet = args.includes('--quiet')

/** GB of free memory a new heavy job should find before it starts. */
const NEED_GB = Number(flag('--need', 2))
const GB = 1024 ** 3

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** CPU busy percentage, sampled rather than guessed. */
async function cpuBusy(sampleMs = 500) {
  const snapshot = () =>
    os.cpus().reduce(
      (acc, c) => {
        for (const [k, v] of Object.entries(c.times)) acc[k] = (acc[k] ?? 0) + v
        return acc
      },
      {},
    )
  const a = snapshot()
  await sleep(sampleMs)
  const b = snapshot()
  const total = Object.keys(b).reduce((sum, k) => sum + (b[k] - a[k]), 0)
  const idle = b.idle - a.idle
  return total === 0 ? 0 : Math.round(((total - idle) / total) * 100)
}

/** Our own long-lived processes, so a session can see what it left running. */
async function inventory() {
  const found = { books: [], monero: [], browsers: 0 }

  for (const port of [5190, 5191, 5192, 5193]) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(1500),
      })
      if (res.ok) {
        const body = await res.json()
        found.books.push({ port, network: body?.data?.network, wallet: body?.data?.wallet?.mode })
      }
    } catch {
      /* nothing listening there, which is the normal case */
    }
  }

  try {
    const out = execFileSync('wsl', ['-e', 'bash', '-c', 'pgrep -a monerod; pgrep -a monero-wallet-rpc'], {
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    found.monero = out
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [pid, ...rest] = line.trim().split(/\s+/)
        const cmd = rest.join(' ')
        const port = /rpc-bind-port (\d+)/.exec(cmd)?.[1]
        const kind = cmd.includes('monerod') ? 'daemon' : 'wallet-rpc'
        return { pid: Number(pid), kind, port: port ? Number(port) : null }
      })
  } catch {
    /* no WSL, or nothing running in it */
  }

  try {
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-Command', "(Get-Process chrome,msedge,chromium -ErrorAction SilentlyContinue | Measure-Object).Count"],
      { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    found.browsers = Number(out.trim()) || 0
  } catch {
    /* not fatal */
  }

  return found
}

/** Is an antivirus scan competing for the disk right now? */
function scanRunning() {
  try {
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-Command', '(Get-MpComputerStatus).FullScanInProgress'],
      { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    return /true/i.test(out)
  } catch {
    return false
  }
}

const freeGb = os.freemem() / GB
const totalGb = os.totalmem() / GB
const busy = await cpuBusy()
const stack = await inventory()
const scanning = scanRunning()

const reasons = []
let code = 0

if (freeGb < 1) {
  reasons.push(`only ${freeGb.toFixed(1)} GB of memory is free; a new job here will kill something`)
  code = 2
} else if (freeGb < NEED_GB) {
  reasons.push(`${freeGb.toFixed(1)} GB free is under the ${NEED_GB} GB a heavy job should have`)
  code = Math.max(code, 1)
}

if (busy > 85) {
  reasons.push(`the CPU is ${busy}% busy`)
  code = Math.max(code, 1)
}

const longLived = stack.books.length + stack.monero.length
if (longLived >= 6) {
  reasons.push(`${longLived} of our own background processes are already running; stop the ones you are not using`)
  code = Math.max(code, 1)
}

if (scanning) {
  reasons.push('an antivirus full scan is running, so disk work will be slow but not dangerous')
  code = Math.max(code, 1)
}

const verdict = code === 0 ? 'GO' : code === 1 ? 'WAIT' : 'STOP'

if (!quiet) {
  console.log(`verdict     : ${verdict}`)
  console.log(`memory      : ${freeGb.toFixed(1)} GB free of ${totalGb.toFixed(1)} GB`)
  console.log(`cpu         : ${busy}% busy`)
  console.log(`av scan     : ${scanning ? 'running' : 'no'}`)
  console.log(`browsers    : ${stack.browsers} process(es)`)
  console.log(
    `our stack   : ${stack.books.length} book(s), ${stack.monero.length} monero process(es)`,
  )
  for (const b of stack.books) console.log(`  book  :${b.port} network=${b.network} wallet=${b.wallet}`)
  for (const m of stack.monero) console.log(`  monero ${m.kind}${m.port ? ` :${m.port}` : ''} pid ${m.pid}`)
  if (reasons.length) {
    console.log('')
    for (const r of reasons) console.log(`  - ${r}`)
    console.log('')
    console.log('Free things up with: node tools/stack.mjs stop')
  }
}

process.exit(code)
