// "Add funds with SOL" (docs/solana-wallet-pay.md): the hand-built Solana
// transaction against fixtures from the reference SDKs, the vendored curve
// check, amounts without floats, the plain-words status mapping and the wording.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'

const T = await import('../web/js/solana-tx.js')
const W = await import('../web/js/addfunds-words.js')
const SW = await import('../web/js/solana-wallet.js')

const fx = (name) => JSON.parse(readFileSync(new URL(`./fixtures/solana/${name}`, import.meta.url), 'utf8'))
const hex = (b) => Buffer.from(b).toString('hex')
const unhex = (h) => Uint8Array.from(Buffer.from(h, 'hex'))

const VENDOR = new URL('../web/vendor/noble-ed25519-3.2.0.js', import.meta.url)
const VENDOR_SHA256 = 'a4f631d1876b5d9e43a86cd71194ca27b5e1451edf4ba4db9a418f40a475569a'

test('vendored @noble/ed25519 3.2.0 is the registry file (sha256 pinned), MIT licence alongside', () => {
  assert.equal(crypto.createHash('sha256').update(readFileSync(VENDOR)).digest('hex'), VENDOR_SHA256)
  assert.match(readFileSync(new URL('../web/vendor/noble-ed25519.LICENSE', import.meta.url), 'utf8'), /MIT License[\s\S]*Paul Miller/)
})

test('vendored @noble/ed25519 loads standalone and its strict decoding rejects non-points', async () => {
  const { Point } = await import(VENDOR.href)
  assert.equal(typeof Point.fromBytes, 'function')
  // y = 2 is not on ed25519 (x² would be a non-square); the identity (y = 1) is.
  assert.equal(T.isOnCurve(unhex(`02${'00'.repeat(31)}`)), false)
  assert.equal(T.isOnCurve(unhex(`01${'00'.repeat(31)}`)), true)
  // Non-canonical y (≥ p) is refused, as the reference SDK does.
  assert.equal(T.isOnCurve(unhex(`ee${'ff'.repeat(30)}7f`)), false)
})

test('base58: Bitcoin reference vectors, both ways', () => {
  const vectors = [
    ['', ''],
    ['61', '2g'],
    ['626262', 'a3gV'],
    ['636363', 'aPEr'],
    ['73696d706c792061206c6f6e6720737472696e67', '2cFupjhnEsSn59qHXstmK2ffpLv2'],
    ['00eb15231dfceb60925886b67d065299925915aeb172c06647', '1NS17iag9jJgTHD1VXjvLCEnZuQ3rJDE9L'],
    ['516b6fcd0f', 'ABnLTmg'],
    ['bf4f89001e670274dd', '3SEo3LWLoPntC'],
    ['572e4794', '3EFU7m'],
    ['ecac89cad93923c02321', 'EJDM8drfXA6uyA'],
    ['10c8511e', 'Rt5zm'],
    ['00000000000000000000', '1111111111'],
    ['000111d38e5fc9071ffcd20b4a763cc9ae4f252bb4e48fd66a835e252ada93ff480d6dd43dc62a641155a5', '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'],
    ['000000287fb4cd', '111233QC4'],
  ]
  for (const [h, s] of vectors) {
    assert.equal(T.base58Encode(unhex(h)), s, h)
    assert.equal(hex(T.base58Decode(s)), h, s)
  }
  for (const bad of ['0', 'O', 'I', 'l', 'abc+', ' 1']) assert.throws(() => T.base58Decode(bad), /not base58/, bad)
  for (let i = 0; i < 200; i++) {
    const b = crypto.randomBytes(i % 40)
    if (i % 7 === 0) b.fill(0, 0, Math.min(3, b.length))
    assert.equal(hex(T.base58Decode(T.base58Encode(b))), hex(b))
  }
  assert.equal(hex(T.pubkey('11111111111111111111111111111111')), '00'.repeat(32))
  assert.throws(() => T.pubkey('2g'), /not a Solana address/)
  assert.throws(() => T.pubkey('1'.repeat(45)), /not a Solana address/)
})

test('compact-u16: the documented encodings, minimal decoding only', () => {
  const vectors = [[0, '00'], [1, '01'], [127, '7f'], [128, '8001'], [255, 'ff01'], [256, '8002'], [16383, 'ff7f'], [16384, '808001'], [65535, 'ffff03']]
  for (const [n, h] of vectors) {
    assert.equal(hex(T.compactU16(n)), h, String(n))
    assert.deepEqual(T.readCompactU16(unhex(h)), [n, h.length / 2])
  }
  assert.throws(() => T.compactU16(65536))
  assert.throws(() => T.compactU16(-1))
  assert.throws(() => T.readCompactU16(unhex('8000')), /not minimal/)
  assert.throws(() => T.readCompactU16(unhex('ffff04')), /out of range/)
  assert.throws(() => T.readCompactU16(unhex('80')), /past the end/)
})

test('amounts: decimal strings to base units and back, never through a float', () => {
  assert.equal(T.parseUnits('0.25', 9), 250_000_000n)
  assert.equal(T.parseUnits('1', 9), 1_000_000_000n)
  assert.equal(T.parseUnits('.5', 6), 500_000n)
  assert.equal(T.parseUnits('0,1', 9), 100_000_000n)
  assert.equal(T.parseUnits(' 12.000001 ', 6), 12_000_001n)
  assert.equal(T.parseUnits('0.000000001', 9), 1n)
  // 0.1 + 0.2 style float error cannot happen: the digits are the digits.
  assert.equal(T.parseUnits('0.3', 9), 300_000_000n)
  assert.equal(T.parseUnits('18446744073.709551615', 9), (1n << 64n) - 1n)
  for (const bad of ['', '.', 'abc', '1e9', '-1', '1.2.3', '0x10', '1,000.5']) assert.throws(() => T.parseUnits(bad, 9), undefined, bad)
  assert.throws(() => T.parseUnits('0.0000000001', 9), /At most 9 digits/)
  assert.throws(() => T.parseUnits('18446744073.709551616', 9), /too large/)
  assert.equal(T.formatUnits(250_000_000n, 9), '0.25')
  assert.equal(T.formatUnits(1_000_000_000n, 9), '1')
  assert.equal(T.formatUnits(1n, 9), '0.000000001')
  assert.equal(T.formatUnits(123_456_789n, 6, 2), '123.45')
  assert.equal(T.formatUnits(0n, 6), '0')
})

test('ATA derivation and the on-curve check match the reference SDK on every vector', async () => {
  const f = fx('ata.json')
  assert.equal(f.tokenProgram, T.TOKEN_PROGRAM)
  assert.equal(f.ataProgram, T.ATA_PROGRAM)
  assert.ok(f.ata.length >= 16)
  for (const v of f.ata) {
    const r = await T.findProgramAddress([T.pubkey(v.owner), T.pubkey(T.TOKEN_PROGRAM), T.pubkey(v.mint)], T.ATA_PROGRAM)
    assert.equal(r.address, v.ata, `${v.owner} / ${v.mint}`)
    assert.equal(r.bump, v.bump)
    assert.equal(await T.associatedTokenAddress(v.owner, v.mint), v.ata)
  }
  for (const c of f.curve) assert.equal(T.isOnCurve(T.pubkey(c.address)), c.onCurve, c.address)
  // A program address cannot own an associated token account here (funds could be stuck).
  await assert.rejects(T.associatedTokenAddress(f.ata[0].ata, T.USDC_MINT), /not a wallet address/)
})

const deposit = (f, coin) => ({
  depositAddress: f.to,
  depositAmount: T.formatUnits(BigInt(f.lamports ?? f.amount), T.COINS[coin].decimals),
  depositAmountBase: f.lamports ?? f.amount,
  mint: f.mint ?? null,
  memo: f.memo,
})

for (const [name, coin] of [['sol-transfer.json', 'SOL'], ['sol-transfer-memo.json', 'SOL'], ['usdc-transfer.json', 'USDC-SOL'], ['usdc-transfer-create-ata-memo.json', 'USDC-SOL']]) {
  test(`serialization: ${name} is byte-identical to the reference SDK`, async () => {
    const f = fx(name)
    const b = await T.buildPayment({ coin, payer: f.payer, deposit: deposit(f, coin), recentBlockhash: f.blockhash, destinationAtaExists: f.destinationAtaExists ?? true })
    assert.equal(hex(b.message), f.messageHex)
    assert.equal(hex(b.transaction), f.transactionHex)
    const tx = T.decodeTransaction(unhex(f.transactionHex))
    assert.equal(tx.signatures.length, 1)
    assert.equal(tx.header.numRequiredSignatures, 1)
    assert.equal(tx.recentBlockhash, f.blockhash)
    const s = T.describePayment(tx)
    assert.equal(s.payer, f.payer)
    assert.equal(s.memo, f.memo)
    assert.deepEqual(s.other, [])
    if (coin === 'SOL') {
      assert.deepEqual(s.sol, [{ from: f.payer, to: f.to, lamports: BigInt(f.lamports) }])
    } else {
      assert.deepEqual(s.token, [{ source: f.sourceAta, mint: f.mint, destination: f.destinationAta, owner: f.payer, amount: BigInt(f.amount), decimals: 6 }])
      assert.equal(s.createAta.length, f.destinationAtaExists ? 0 : 1)
      if (s.createAta[0]) assert.deepEqual(s.createAta[0], { payer: f.payer, ata: f.destinationAta, owner: f.to, mint: f.mint })
    }
  })
}

test('the payment refuses anything but exactly the deposit', async () => {
  const f = fx('sol-transfer.json')
  const ok = deposit(f, 'SOL')
  const build = (d, coin = 'SOL', payer = f.payer) => T.buildPayment({ coin, payer, deposit: d, recentBlockhash: f.blockhash })
  await assert.rejects(build({ ...ok, depositAmount: '0.26' }), /two different amounts/)
  await assert.rejects(build({ ...ok, depositAmountBase: '0', depositAmount: '0' }), /zero/)
  await assert.rejects(build({ ...ok, depositAddress: f.payer }), /your own wallet/)
  await assert.rejects(build({ ...ok, depositAddress: 'not-an-address' }), /not a Solana address/)
  await assert.rejects(build({ ...ok, mint: T.USDC_MINT }), /token was asked for/)
  await assert.rejects(build({ ...ok, mint: 'So11111111111111111111111111111111111111112', depositAmount: '0.25', depositAmountBase: '250000' }, 'USDC-SOL'), /not USDC/)
  await assert.rejects(build(ok, 'BTC'), /cannot pay with BTC/)

  // Tampered bytes never pass the check that runs before a wallet sees them.
  const good = unhex(f.transactionHex)
  const more = Uint8Array.from(good)
  const at = more.length - 8
  more[at] ^= 1 // the lamports
  assert.throws(() => T.checkPayment(more, { coin: 'SOL', payer: f.payer, deposit: ok }), /does not match the deposit/)
  assert.throws(() => T.checkPayment(good, { coin: 'SOL', payer: f.payer, deposit: { ...ok, memo: 'x' } }), /memo/)
  assert.throws(() => T.checkPayment(good, { coin: 'SOL', payer: f.payer, deposit: { ...ok, depositAddress: fx('ata.json').ata[4].owner } }), /does not match/)
  assert.throws(() => T.checkPayment(good, { coin: 'USDC-SOL', payer: f.payer, deposit: ok }), /not exactly one USDC transfer/)
  assert.throws(() => T.decodeTransaction(Uint8Array.from([...good, 0])), /trailing bytes/)
  assert.throws(() => T.decodeTransaction(good.subarray(0, good.length - 1)), /past the end/)
  // An extra program in the message is refused.
  const extra = T.compileMessage({ payer: f.payer, recentBlockhash: f.blockhash, instructions: [T.systemTransfer(f.payer, f.to, 250_000_000n), { programId: T.pubkey(T.TOKEN_PROGRAM), keys: [], data: Uint8Array.of(9) }] })
  assert.throws(() => T.checkPayment(T.unsignedTransaction(T.serializeMessage(extra), 1), { coin: 'SOL', payer: f.payer, deposit: ok }), /unexpected program/)
})

test('status words: every server state maps to plain words, no internals', () => {
  const states = ['waiting_payment', 'confirming', 'exchanging', 'sending', 'arrived', 'credited', 'held', 'refunded', 'failed', 'expired']
  const steps = { waiting_payment: 0, confirming: 0, exchanging: 1, sending: 2, arrived: 2, credited: 3 }
  for (const state of states) {
    const v = W.swapView({ state, etaMinutes: 12, supportUrl: 'https://example.invalid/help' })
    assert.ok(v.title && v.detail, state)
    if (state in steps) assert.equal(v.step, steps[state], state)
    assert.equal(v.tone, state === 'credited' ? 'done' : ['held', 'refunded', 'failed', 'expired'].includes(state) ? 'stop' : 'run', state)
    assert.equal(v.final, ['credited', 'refunded', 'failed', 'expired'].includes(state), state)
    if (['held', 'refunded', 'failed', 'expired'].includes(state)) assert.equal(v.support, 'https://example.invalid/help')
    assert.ok(!/subaddress|atomic|confirmation|txid|memo/i.test(`${v.title} ${v.detail}`), `${state}: ${v.title} ${v.detail}`)
  }
  assert.equal(W.swapView({ state: 'sending', etaMinutes: 12 }).title, 'Arriving in ~12 min')
  assert.equal(W.swapView({ state: 'credited' }).title, 'Ready to trade')
  assert.equal(W.swapView({ state: 'exchanging' }).title, 'Exchanging')
  assert.equal(W.swapView({ state: 'waiting_payment' }).title, 'Sending')
  assert.equal(W.swapView({ state: 'sending' }).title, 'Arriving in a few minutes')
  assert.equal(W.swapView({ state: 'something-new' }).final, false)
  assert.deepEqual(W.STEPS, ['Sending', 'Exchanging', 'Arriving', 'Ready to trade'])
})

test('errors: rejected, not enough SOL, expired price, refused bytes', () => {
  assert.equal(W.errorWords(Object.assign(new Error('User rejected the request.'), { code: 4001 })).kind, 'rejected')
  assert.equal(W.errorWords(new Error('Transaction simulation failed: Attempt to debit an account but found no record of a prior credit.')).kind, 'funds')
  assert.match(W.errorWords(new Error('insufficient lamports 5000, need 250005000')).text, /Not enough SOL/)
  assert.match(W.errorWords(new Error('insufficient funds'), 'USDC-SOL').text, /Not enough USDC/)
  assert.equal(W.errorWords(new Error('quote expired')).kind, 'expired')
  assert.equal(W.errorWords(new Error('Blockhash not found')).kind, 'expired')
  assert.equal(W.errorWords(new Error('this quote was already used; get a new one')).kind, 'expired')
  // The book's own refusal names base units; the person never sees that wording.
  const small = W.errorWords(new Error('0.001 SOL is estimated to deliver at least 12 atomic XMR; the floor is 99 (the minimum buy of 1 plus a margin). Send more.'))
  assert.equal(small.kind, 'small')
  assert.ok(!/atomic/.test(small.text))
  assert.equal(W.errorWords(new Error('this swap is larger than the on-ramp routes')).kind, 'large')
  assert.equal(W.errorWords(new Error('refusing to sign: the memo does not match')).kind, 'refused')
  assert.equal(W.errorWords(new Error('xmrpad is unreachable (fetch failed)')).kind, 'network')
  assert.match(W.quoteLine({ etaMinutes: 25 }, '1.2345'), /^You get ~1\.2345 XMR in your balance, arriving in ~25 min\.$/)
  for (const [coin, list] of Object.entries(W.PRESETS)) for (const p of list) assert.ok(T.parseUnits(p, T.COINS[coin].decimals) > 0n)
})

test('wallet: phone detection and the wallet-browser deep links', () => {
  assert.equal(SW.isPhone('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 5), true)
  assert.equal(SW.isPhone('Mozilla/5.0 (Linux; Android 15)', 5), true)
  assert.equal(SW.isPhone('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', 5), true) // iPadOS
  assert.equal(SW.isPhone('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 0), false)
  const [phantom, solflare] = SW.deepLinks('https://xmrpad.example/wallet.html?addfunds=sol')
  assert.equal(phantom.href, 'https://phantom.app/ul/browse/https%3A%2F%2Fxmrpad.example%2Fwallet.html%3Faddfunds%3Dsol?ref=https%3A%2F%2Fxmrpad.example')
  assert.equal(solflare.href, 'https://solflare.com/ul/v1/browse/https%3A%2F%2Fxmrpad.example%2Fwallet.html%3Faddfunds%3Dsol?ref=https%3A%2F%2Fxmrpad.example')
  assert.equal(SW.shortAddress('GM4eCsQuaLNXApYz6YYUQVMxajTaJ7dB4TbroFGBaou9'), 'GM4e…aou9')
})

test('wording: the add-funds flow makes no money promises and shows no internals', () => {
  const files = ['web/js/addfunds.js', 'web/js/addfunds-words.js', 'web/js/solana-wallet.js']
  for (const f of files) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
    // Only what a person can read: string and template literals.
    const strings = (src.match(/'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g) ?? []).join('\n')
    for (const w of ['invest', 'returns', 'yield', 'dividend', 'raise', 'profit']) assert.ok(!new RegExp(`\\b${w}`, 'i').test(strings), `${f} says "${w}"`)
    for (const w of ['subaddress', 'atomic', 'confirmations', 'lamport']) assert.ok(!new RegExp(w, 'i').test(strings.replace(/expectedXmrAtomic/g, '')), `${f} shows "${w}"`)
  }
})

test('the pages that load the wallet code keep a self-only CSP and load nothing remote', () => {
  for (const page of ['index.html', 'wallet.html', 'token.html']) {
    const html = readFileSync(new URL(`../web/${page}`, import.meta.url), 'utf8')
    const csp = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1] ?? ''
    assert.match(csp, /default-src 'self'/, page)
    assert.match(csp, /script-src 'self'(;|$)/, page)
    assert.match(csp, /connect-src 'self'(;|$)/, page)
    assert.ok(!/<script[^>]+src="https?:/i.test(html), page)
  }
  for (const f of ['web/js/addfunds.js', 'web/js/solana-wallet.js', 'web/js/solana-tx.js', 'web/addfunds.css']) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')
    assert.ok(!/fetch\(\s*['`]https?:/.test(src), `${f} fetches a remote URL`)
    assert.ok(!/import\s*\(?\s*['"]https?:/.test(src), `${f} imports a remote module`)
    assert.ok(!/url\(\s*['"]?https?:/.test(src), `${f} loads a remote asset`)
  }
})
