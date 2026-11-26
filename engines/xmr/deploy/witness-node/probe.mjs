#!/usr/bin/env node
import { resolve } from 'node:path'
import { localHostname, parseArgs } from '../../ops/resilience/lib.mjs'

export function assessWitness(info, { maxLag = 3 } = {}) {
  const problems = []
  if (!info || typeof info !== 'object') problems.push('missing get_info result')
  else {
    if (info.mainnet !== true || info.testnet === true || info.stagenet === true) problems.push('witness is not mainnet')
    if (info.restricted !== true) problems.push('restricted RPC is not reported enabled')
    const height = Number(info.height)
    const target = Number(info.target_height || info.height)
    if (!Number.isSafeInteger(height) || !Number.isSafeInteger(target)) problems.push('invalid height fields')
    else if (target - height > Number(maxLag)) problems.push(`witness is ${target - height} blocks behind target`)
    if (info.offline === true) problems.push('witness reports offline mode')
    if (info.synchronized === false) problems.push('witness reports unsynchronized')
  }
  return { ok: problems.length === 0, problems }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const endpoint = new URL(options.url ?? 'http://127.0.0.1:18089/json_rpc')
  if (!localHostname(endpoint.hostname) && !options['allow-remote']) throw new Error('remote witness probe requires explicit --allow-remote')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Number(options['timeout-ms'] ?? 5000))
  try {
    const response = await fetch(endpoint, {
      method: 'POST', signal: controller.signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'xmrpad-witness-probe', method: 'get_info' }),
    })
    if (!response.ok) throw new Error(`witness returned HTTP ${response.status}`)
    const body = await response.json()
    if (body.error) throw new Error(`witness RPC error ${body.error.code}: ${body.error.message}`)
    const result = assessWitness(body.result, { maxLag: options['max-lag'] ?? 3 })
    console.log(JSON.stringify({ ...result, checkedAt: new Date().toISOString(), endpoint: endpoint.origin }))
    process.exitCode = result.ok ? 0 : 1
  } finally {
    clearTimeout(timer)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) main().catch(error => {
  console.error(error.message ?? error)
  process.exitCode = 2
})
