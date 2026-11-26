#!/usr/bin/env node
// Sign and submit an operator action: freeze or unfreeze one market.
//
//   node tools/ops-action.mjs unfreeze <assetId> "deposits re-verified by hand against the wallet"
//   node tools/ops-action.mjs freeze   <assetId> "suspected exploit, pausing while investigating"
//   node tools/ops-action.mjs halt     "*" "kill switch: no new orders, deposits or markets"
//   node tools/ops-action.mjs resume   "*" "incident closed"
//   node tools/ops-action.mjs vault-sync "*" "operator + guardian A exchanged multisig info"
//
// vault-sync changes nothing; its signed timestamp is the vault's published
// "last multisig sync" date (docs/vault-ceremony.md). Sign it right after the
// key holders finish an export_multisig_info / import_multisig_info exchange.
//
// halt stops new orders, liquidity deposits and market creation book-wide;
// exits, refunds and withdrawals keep working. resume lifts only a halt set
// this way: XMRPAD_HALT=on in the environment needs a restart to lift.
//
// Environment:
//   XMRPAD_BOOK_URL      the book (default http://127.0.0.1:5192)
//   XMRPAD_OPERATOR_KEY  path to the operator key (default data/operator.key)
//
// The action is signed locally with the operator key and expires in five
// minutes: long enough to submit, short enough that a copied request dies on
// its own. Every action is single-use — replaying the same signed bytes is
// refused by the book — and lands in the public audit trail at
// /api/ops/actions with its reason, which also appears verbatim on the
// market's own token read while frozen.

import crypto from 'node:crypto'
import { loadOperatorKey } from '../server/receipts.js'
import { actionBytes, assertActionShape } from '../server/opsactions.js'

const [action, assetId, ...reasonParts] = process.argv.slice(2)
const reason = reasonParts.join(' ')

if (!['freeze', 'unfreeze', 'halt', 'resume', 'vault-sync'].includes(action) || !assetId || reason.trim().length < 3) {
  console.error('usage: node tools/ops-action.mjs <freeze|unfreeze> <assetId> <reason...>')
  console.error('       node tools/ops-action.mjs <halt|resume|vault-sync> "*" <reason...>   (whole book)')
  console.error('the reason is required: it is signed, audited, and shown on the market')
  process.exit(2)
}

const BOOK = process.env.XMRPAD_BOOK_URL ?? 'http://127.0.0.1:5192'
const key = loadOperatorKey()
const expiresMs = Date.now() + 5 * 60_000

// Refuse locally what the book would refuse: an over-long reason, control
// characters, an expiry past the ceiling. Nothing is signed until it passes.
try {
  assertActionShape({ action, assetId, reason, expiresMs })
} catch (err) {
  console.error(`not signed: ${err.message}`)
  process.exit(2)
}

const signature = crypto
  .sign(null, actionBytes({ action, assetId, reason, expiresMs }), key.privateKey)
  .toString('hex')

const res = await fetch(`${BOOK}/api/ops/action`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ action, assetId, reason, expiresMs, signatureHex: signature }),
})
const body = await res.json()
if (!body.success) {
  console.error(`refused: ${body.error}`)
  process.exit(1)
}
console.log(JSON.stringify(body.data, null, 2))
