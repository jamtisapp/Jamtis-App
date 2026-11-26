// JSON for money. monero-wallet-rpc and monerod speak uint64 amounts as bare
// JSON numbers, and a JavaScript number is a double: every integer above 2^53
// (about 9007 XMR in atomic units) silently rounds. Two directions to guard:
//
//   reading   `res.json()` rounds a large balance before BigInt() ever sees
//             it. parseJsonBig reads the number's source text instead, and
//             hands back a BigInt for any integer a double cannot hold.
//   writing   `{ amount: Number(atomic) }` rounds the amount we SEND. That is a
//             payout of a different amount than the ledger recorded.
//             stringifyJsonBig writes a BigInt as a bare integer literal.
//
// Both rely on the JSON.parse source-text access and JSON.rawJSON features
// that ship in V8 11.4+ (Node 21+). Where either is missing, the fallback
// fails closed: an unsafe integer is refused rather than rounded.

const hasSource = (() => {
  try {
    let seen = null
    JSON.parse('1', (_k, v, ctx) => {
      seen = ctx?.source ?? null
      return v
    })
    return seen === '1'
  } catch {
    return false
  }
})()

const INTEGER = /^-?\d+$/

/** JSON.parse, except integers outside the safe range come back as BigInt. */
export function parseJsonBig(text) {
  return JSON.parse(text, function reviver(_key, value, ctx) {
    if (typeof value !== 'number' || Number.isSafeInteger(value)) return value
    if (hasSource && ctx && typeof ctx.source === 'string') {
      return INTEGER.test(ctx.source) ? BigInt(ctx.source) : value
    }
    if (Number.isInteger(value)) {
      throw new Error('refusing a JSON integer above 2^53: this runtime cannot read it without rounding')
    }
    return value
  })
}

const MARK = '\u0000bigint:'

/** JSON.stringify, except a BigInt is written as an exact integer literal. */
export function stringifyJsonBig(value) {
  if (typeof JSON.rawJSON === 'function') {
    return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? JSON.rawJSON(v.toString()) : v))
  }
  // Fallback: tag, then unquote. The tag starts with a NUL, which JSON.stringify
  // escapes as \u0000, so no ordinary string can collide with it.
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? `${MARK}${v.toString()}` : v)).replace(
    /"\\u0000bigint:(-?\d+)"/g,
    '$1',
  )
}
