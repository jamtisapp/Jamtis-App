#!/usr/bin/env node
// Check a finished 2-of-3 vault ceremony from PUBLIC material only.
//
//   node tools/vault-ceremony-check.mjs --network mainnet \
//     --address <operator's address> --address <guardian A's> --address <guardian B's> \
//     [--threshold 2] [--signers 3] [--kex <round>:<prefix>:<length> ...] [--json]
//
// Each participant runs `address` in their own finished multisig wallet
// (monero-wallet-cli) and reads the result out. This checks that:
//   - every address decodes as Monero base58 with a valid Keccak checksum,
//   - every address is a STANDARD address of --network (a multisig wallet's
//     primary address; a subaddress or integrated address means someone
//     pasted the wrong thing),
//   - all of them are identical,
//   - the vault is 2-of-3, which is what server/custody.js promises.
//
// --kex is optional and takes only the prefix and the character count of each
// key-exchange message (for example `1:MultisigxV2R1:412`), never the message
// itself: the round-1 message from prepare_multisig carries the participant's
// PRIVATE view key, so it goes to the co-signers and nowhere else, this tool
// included. With --kex it checks every round has one message per signer, the
// right prefix for the round, and no stray rounds.
//
// It refuses, without printing them back, anything that looks like a seed
// (12 or more words in a row, including Polyseed's 16), a hex private key or
// multisig seed (64+ hex characters), a field named after a key or seed, or a
// full kex message. Exit codes: 0 pass, 1 check failed, 2 usage, 3 refused.
//
// The checksum proves an address was not mistyped. It does not prove the keys
// behind it are sound; the wallets themselves are the authority there, which
// is why every participant must also see the same address in their own CLI.

import { pathToFileURL } from 'node:url'
import { decodeAddress } from '../server/moneroaddr.js'

const NETWORKS = ['mainnet', 'stagenet', 'testnet', 'regtest']
const VAULT_THRESHOLD = 2
const VAULT_SIGNERS = 3

/**
 * Why a string must not be accepted, or null if it may be. Never returns any
 * part of the input.
 */
export function secretReason(text) {
  const s = String(text ?? '')
  if (/(spend|view)[\s_-]*key|mnemonic|polyseed|\bseed\b|secret|private/i.test(s)) {
    return 'it names a key or seed field'
  }
  if (/Multisigx?V\d\w*[1-9A-HJ-NP-Za-km-z]{30,}/.test(s)) {
    return 'it is a full kex message; the round-1 message carries a private view key, give only <round>:<prefix>:<length>'
  }
  if (/[0-9a-f]{64,}/i.test(s)) {
    return 'it contains 64 or more hex characters, which is the shape of a private key or a multisig seed'
  }
  let run = 0
  for (const tok of s.split(/\s+/)) {
    if (/^\p{L}+$/u.test(tok)) {
      run += 1
      if (run >= 12) return 'it looks like a seed phrase (12 or more words in a row)'
    } else run = 0
  }
  return null
}

/** Kex rounds per monero src/multisig/multisig_account.cpp (v0.18.x). */
function rounds(threshold, signers) {
  const kex = signers - threshold + 1
  return { kexRounds: kex, setupRounds: kex + 1, exchangeMultisigKeysRounds: kex }
}

/**
 * The check itself, pure. `kex` is an optional list of { round, prefix, length }.
 * Returns { ok, errors, warnings, address, expected }.
 */
export function checkCeremony({ network, threshold = VAULT_THRESHOLD, signers = VAULT_SIGNERS, addresses = [], kex = null }) {
  const errors = []
  const warnings = []
  if (!NETWORKS.includes(network)) errors.push(`--network must be one of ${NETWORKS.join(', ')}`)
  if (threshold !== VAULT_THRESHOLD || signers !== VAULT_SIGNERS) {
    errors.push(`the vault is ${VAULT_THRESHOLD}-of-${VAULT_SIGNERS} (operator + two guardians); this ceremony reports ${threshold}-of-${signers}`)
  }
  const expected = rounds(VAULT_THRESHOLD, VAULT_SIGNERS)

  if (addresses.length !== signers) {
    errors.push(`expected ${signers} addresses, one from each participant; got ${addresses.length}`)
  }
  const want = network === 'regtest' ? 'mainnet' : network
  const decoded = addresses.map((a) => decodeAddress(a))
  decoded.forEach((d, i) => {
    const who = `participant ${i + 1}`
    if (!d.ok) return errors.push(`${who}: not a valid Monero address (${d.reason})`)
    if (d.network !== want) errors.push(`${who}: a ${d.network} address, but --network is ${network}`)
    if (d.kind !== 'standard') errors.push(`${who}: a ${d.kind}, not a multisig wallet's primary address (run \`address\`, use index 0)`)
  })
  const first = addresses[0]
  addresses.forEach((a, i) => {
    if (i > 0 && a !== first) errors.push(`participant ${i + 1}: address differs from participant 1`)
  })

  if (kex) {
    const byRound = new Map()
    for (const k of kex) {
      if (!byRound.has(k.round)) byRound.set(k.round, [])
      byRound.get(k.round).push(k)
    }
    for (let r = 1; r <= expected.setupRounds; r++) {
      const list = byRound.get(r) ?? []
      const prefix = r === 1 ? 'MultisigxV2R1' : 'MultisigxV2Rn'
      if (list.length !== signers) errors.push(`kex round ${r}: expected ${signers} messages, one per signer; got ${list.length}`)
      for (const k of list) {
        if (/^MultisigV1|^MultisigxV1/.test(k.prefix)) {
          errors.push(`kex round ${r}: ${k.prefix} is the older multisig format; monero-wallet-cli v0.18 rejects it, so a wallet older than v0.18 took part`)
        } else if (k.prefix !== prefix) {
          errors.push(`kex round ${r}: prefix should be ${prefix}, got ${k.prefix}`)
        }
      }
      if (new Set(list.map((k) => k.length)).size > 1) {
        warnings.push(`kex round ${r}: message lengths differ (${list.map((k) => k.length).join(', ')}); check nothing was truncated in copying`)
      }
    }
    for (const r of byRound.keys()) {
      if (!(r >= 1 && r <= expected.setupRounds)) {
        errors.push(`kex round ${r}: a 2-of-3 setup has ${expected.setupRounds} message rounds (prepare, make, one exchange); there is no round ${r}`)
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings, address: errors.length === 0 ? first : null, expected }
}

function usage(msg) {
  if (msg) console.error(msg)
  console.error('usage: node tools/vault-ceremony-check.mjs --network <mainnet|stagenet|testnet|regtest>')
  console.error('         --address <a1> --address <a2> --address <a3> [--threshold 2] [--signers 3]')
  console.error('         [--kex <round>:<prefix>:<length> ...] [--json]')
  process.exit(2)
}

function main(argv) {
  // Scan before parsing: an unquoted seed arrives as many separate arguments,
  // and the refusal must not depend on which flag it landed after.
  const whole = secretReason(argv.join(' '))
  const each = argv.map((a, i) => [i + 1, secretReason(a)]).find(([, r]) => r)
  if (whole || each) {
    const where = each ? `argument ${each[0]}` : 'the arguments'
    console.error(`REFUSED: ${where} ${each ? each[1] : whole}.`)
    console.error('Nothing was checked and nothing is shown. This tool takes public addresses only.')
    console.error('If a seed or key was typed into a shared terminal, clear its history.')
    process.exit(3)
  }

  const opts = { addresses: [], kex: [] }
  let json = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => {
      const v = argv[++i]
      if (v === undefined) usage(`${a} needs a value`)
      return v
    }
    if (a === '--network') opts.network = next()
    else if (a === '--address') opts.addresses.push(next().trim())
    else if (a === '--threshold') opts.threshold = Number(next())
    else if (a === '--signers') opts.signers = Number(next())
    else if (a === '--kex') {
      const m = /^(\d+):(Multisig\w+):(\d+)$/.exec(next())
      if (!m) usage('--kex takes <round>:<prefix>:<length>, for example 1:MultisigxV2R1:412')
      opts.kex.push({ round: Number(m[1]), prefix: m[2], length: Number(m[3]) })
    } else if (a === '--json') json = true
    else usage(`unknown argument ${i + 1}`)
  }
  if (!opts.network) usage('--network is required')
  if (opts.kex.length === 0) opts.kex = null

  const r = checkCeremony(opts)
  if (json) {
    console.log(JSON.stringify(r, null, 2))
  } else {
    for (const w of r.warnings) console.log(`warning: ${w}`)
    if (r.ok) {
      console.log(`PASS: all ${opts.addresses.length} participants report the same valid ${opts.network} address, 2-of-3.`)
      console.log(r.address)
      console.log('Now read the first and last 8 characters aloud to each other on a call. Only then fund it.')
    } else {
      for (const e of r.errors) console.log(`FAIL: ${e}`)
      console.log('DO NOT FUND this vault. Find the mismatch, or run the ceremony again with fresh wallets.')
    }
  }
  process.exit(r.ok ? 0 : 1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
}
