#!/usr/bin/env node
// Entry point for every experiment.
//
//   node sim/run.mjs list
//   node sim/run.mjs fee-sweep --seeds 3 --days 10
//   node sim/run.mjs all --quick
//
// The environment is set BEFORE the engine is imported, because `server/config.js`
// reads it at import time. Everything past this point is a dynamic import for
// that reason alone.

process.env.XMRPAD_WALLET ??= 'sim'
process.env.XMRPAD_NETWORK ??= 'stagenet'
process.env.XMRPAD_ONRAMP ??= 'off'
// A separate signing key, so a simulation can never write over the operator key
// a real deployment is using.
process.env.XMRPAD_OPERATOR_KEY ??= 'sim/out/sim-operator.key'

const EXPERIMENTS = {
  'fee-sweep': './experiments/fee-sweep.mjs',
  'exit-fee': './experiments/exit-fee.mjs',
  graduation: './experiments/graduation.mjs',
  rewards: './experiments/rewards.mjs',
  'sealed-vs-continuous': './experiments/sealed-vs-continuous.mjs',
  escrow: './experiments/escrow.mjs',
  'bank-run': './experiments/bank-run.mjs',
  latency: './experiments/latency.mjs',
}

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      out._.push(arg)
      continue
    }
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) out[key] = true
    else {
      out[key] = /^-?\d+(\.\d+)?$/.test(next) ? Number(next) : next
      i++
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const [command = 'list'] = args._

if (command === 'list' || args.help) {
  console.log('Experiments, each of which replaces one argument with a number:\n')
  for (const [name, path] of Object.entries(EXPERIMENTS)) {
    const { meta } = await import(path)
    console.log(`  ${name.padEnd(22)} ${meta.question}`)
    console.log(`  ${''.padEnd(22)} decides: ${meta.decides}\n`)
  }
  console.log('Flags: --seeds N --days N --agents N --quick')
  process.exit(0)
}

const quick = Boolean(args.quick)
const options = {
  seeds: args.seeds ?? (quick ? 1 : 3),
  days: args.days ?? (quick ? 2 : 10),
  agents: args.agents ?? (quick ? 40 : 120),
  quick,
}

const names = command === 'all' ? Object.keys(EXPERIMENTS) : [command]
for (const name of names) {
  if (!EXPERIMENTS[name]) {
    console.error(`no experiment called ${name}. Run "node sim/run.mjs list".`)
    process.exit(1)
  }
}

const started = Date.now()
for (const name of names) {
  const mod = await import(EXPERIMENTS[name])
  console.log(`\n${'#'.repeat(72)}\n# ${mod.meta.question}\n# decides: ${mod.meta.decides}\n${'#'.repeat(72)}`)
  const out = await mod.run(options)
  if (out?.artifacts) for (const path of out.artifacts) console.log(`\nwritten: ${path}`)
}
console.log(`\nfinished in ${((Date.now() - started) / 1000).toFixed(1)}s`)
