// Resumable funded stagenet check of launchpad LP fees and 0/50/100% settings.
// Uses the production Book and RpcWallet, not the simulated test harness.
// node tools/launchpad-lp-check.mjs run
// XMRPAD_LPC_DIR (default data/lpfee-check), XMRPAD_LPC_BOOK_RPC (:38116),
// XMRPAD_LPC_FUNDER_RPC (:38084), XMRPAD_LPC_LOG (default docs/stagenet-run.md).
// The isolated book wallet must be served with --wallet-dir, without a wallet
// already open. Never point this tool at a wallet belonging to another book.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PLAN = Object.freeze({ version: 1, seed: 1_000_000_000n, lp: 2_000_000_000n, deposit: 3_000_000_000n, trade: 600_000_000n, maxSend: 6_000_000_000n })
const json = (v) => JSON.stringify(v, (_, x) => typeof x === 'bigint' ? String(x) : x, 2)

export async function run() {
  if (process.env.XMRPAD_NETWORK && process.env.XMRPAD_NETWORK !== 'stagenet') throw new Error('stagenet only')
  const dir = path.resolve(process.env.XMRPAD_LPC_DIR ?? 'data/lpfee-check')
  const stateFile = path.join(dir, 'state.json')
  fs.mkdirSync(dir, { recursive: true })
  // Exclusive process lock: the same state must never have two spenders.
  const lock = fs.openSync(path.join(dir, 'run.lock'), 'wx', 0o600)
  try {
    const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { version: PLAN.version, keys: {}, payments: {}, results: [], done: [] }
    if (state.version !== PLAN.version) throw new Error('incompatible plan; use a new isolated directory')
    const save = () => fs.writeFileSync(stateFile, json(state), { mode: 0o600 })
    const seeds = ['creator', 'lp', 'trader']
    for (const role of seeds) state.keys[role] ??= crypto.randomBytes(32).toString('hex')
    save()
    const bookRpc = process.env.XMRPAD_LPC_BOOK_RPC ?? 'http://127.0.0.1:38116/json_rpc'
    const funderRpc = process.env.XMRPAD_LPC_FUNDER_RPC ?? 'http://127.0.0.1:38084/json_rpc'
    if (bookRpc === funderRpc) throw new Error('book and funding wallets must be separate')
    async function rpc(url, method, params = {}) {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: json({ jsonrpc: '2.0', id: '0', method, params }), signal: AbortSignal.timeout(120_000) })
      if (!r.ok) throw new Error(`${method}: HTTP ${r.status}`)
      const b = await r.json()
      if (b.error) throw new Error(`${method}: ${b.error.message}`)
      return b.result
    }
    // Configure before loading production modules; all overrides are disclosed.
    Object.assign(process.env, {
      XMRPAD_NETWORK: 'stagenet', XMRPAD_WALLET: 'rpc', XMRPAD_WALLET_RPC_URL: bookRpc,
      XMRPAD_DB: path.join(dir, 'book.db'), XMRPAD_OPERATOR_KEY: path.join(dir, 'operator.key'),
      XMRPAD_POOL_LP_FEE: 'on', XMRPAD_BALANCES: 'on', XMRPAD_PAIR_POOLS: 'off', XMRPAD_BACKED_CHARACTERS: 'off',
      XMRPAD_CONFIRMATIONS: '10', XMRPAD_EXIT_FINALITY: '15', XMRPAD_BATCH_PAYOUTS: 'off',
      XMRPAD_HOT_OUTPUTS_TARGET: '0', XMRPAD_TEST_MIN_BUY_ATOMIC: '10000000',
      XMRPAD_MAX_ORDER_ATOMIC: '5000000000', XMRPAD_MAX_MARKET_LIABILITIES_ATOMIC: '13000000000', XMRPAD_MAX_BOOK_LIABILITIES_ATOMIC: '14000000000',
    })
    const { privateKeyFromSeed, rawPublicKey, signOp, spendMarkerFor } = await import('../server/ops.js')
    const keys = Object.fromEntries(seeds.map(role => {
      const priv = privateKeyFromSeed(Buffer.from(state.keys[role], 'hex'))
      return [role, { priv, pub: rawPublicKey(crypto.createPublicKey(priv)) }]
    }))
    const pk = role => Buffer.from(keys[role].pub).toString('hex')
    process.env.XMRPAD_OWNER_KEYS = pk('creator')
    const codec = await import('../shared/ops-codec.js')
    codec.setNetworkByte(2)
    const { openDb } = await import('../server/db.js')
    const { RpcWallet } = await import('../server/wallet.js')
    const { Book } = await import('../server/book.js')
    const { nettypeGate } = await import('../server/safety.js')
    const { waiverMessage } = await import('../server/rules.js')
    const { verifyReceipt, verifyPairReceipt } = await import('../server/receipts.js')
    const { checkInvariants } = await import('../audit/invariants.mjs')
    const { poolCycleMaths } = await import('../server/autocompound.js')
    const { poolLpState } = await import('../server/poollp.js')
    const { verifyBalanceReceipt } = await import('../server/balances.js')
    const { positionsFor } = await import('../server/positions.js')
    if (!state.walletCreated) {
      // Refuse a pre-opened wallet, including an empty wallet with liabilities
      // elsewhere. No existing wallet is adopted or closed by this tool.
      let open = true
      try { await rpc(bookRpc, 'get_address') } catch (e) { if (!/no wallet|not open/i.test(e.message)) throw e; open = false }
      if (open) throw new Error('isolated RPC already has a wallet open; refusing to adopt it')
      await rpc(bookRpc, 'create_wallet', { filename: 'lpfee-check', password: '', language: 'English' })
      state.walletCreated = true
      save()
    } else {
      try { await rpc(bookRpc, 'get_address') } catch (e) {
        if (!/no wallet|not open/i.test(e.message)) throw e
        await rpc(bookRpc, 'open_wallet', { filename: 'lpfee-check', password: '' })
      }
    }
    const address = (await rpc(bookRpc, 'get_address')).address
    if (state.bookAddress && state.bookAddress !== address) throw new Error('book wallet changed')
    state.bookAddress = address
    save()
    const db = openDb(path.join(dir, 'book.db'))
    const wallet = new RpcWallet({ url: bookRpc })
    const book = new Book(db, wallet, null, null, { balances: true, poolLpFee: true, hotFloat: { target: 0 } })
    try {
      book.safety.nettype = await nettypeGate({ wallet, daemons: [book.daemon, book.safety.quorum.secondary], network: 'stagenet' })
      // Wallet RPC reports its daemon's network, checked independently here.
      await new RpcWallet({ url: funderRpc }).assertNetwork('stagenet')
      const report = () => {
        const lines = ['## Launchpad LP fee + auto-compound: funded stagenet check', '',
          `Started ${state.started}; code ${state.commit}. Production Book + RpcWallet, isolated wallet and database.`,
          'Seed 0.001 sXMR; LP deposit 0.002; trading balance deposit 0.003. Stagenet-only minimum-buy override 0.00001 sXMR (seed floor 100 × minimum). Curve base price/slope 1/1 atomic (this market opens directly as a pool). Fees and volatility parameters unchanged. Confirmations 10/15. Not a mainnet-size rehearsal.', '',
          '| Check | Result | Evidence |', '|---|---|---|',
          ...state.results.map(r => `| ${r.name} | ${r.pass ? 'PASS' : 'FAIL'} | ${r.evidence.replaceAll('|', '/').replaceAll('\n', ' ')} |`),
          ...Object.entries(state.payments).map(([name,p]) => `\n${name}: ${p.txid ? `https://stagenet.xmrchain.net/tx/${p.txid}` : 'transfer unresolved; manual reconciliation required'}`), '']
        fs.writeFileSync(path.join(dir, 'report.md'), lines.join('\n'))
      }
      const check = (name, pass, evidence) => {
        const row = { name, pass: Boolean(pass), evidence: typeof evidence === 'string' ? evidence : json(evidence) }
        state.results = state.results.filter(r => r.name !== name)
        state.results.push(row); save(); report()
        console.log(`${pass ? 'PASS' : 'FAIL'} ${name}: ${row.evidence}`)
        if (!pass) throw new Error(name)
      }
      state.started ??= new Date().toISOString()
      state.commit ??= (await import('node:child_process')).execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
      save()
      const expiry = async () => BigInt(await wallet.height()) + 500n
      const random = () => crypto.randomBytes(32)
      const sign = (role, body) => signOp(body, keys[role].priv)
      const wait = async (label, predicate) => {
        const end = Date.now() + 2 * 60 * 60 * 1000
        while (!await predicate()) {
          if (Date.now() > end) throw new Error(`${label}: timeout; rerun to resume`)
          await new Promise(r => setTimeout(r, 20_000))
          await book.tick()
        }
      }
      const pay = async (name, account, to, amount) => {
        if (state.payments[name]?.txid) return
        if (state.payments[name]) throw new Error(`${name}: transfer outcome unknown; inspect wallet history before resuming`)
        const total = Object.values(state.payments).reduce((s,p) => s + BigInt(p.amount), 0n)
        if (total + amount > PLAN.maxSend) throw new Error('funding budget exceeded')
        const b = await rpc(funderRpc, 'get_balance', { account_index: account })
        if (BigInt(b.unlocked_balance) < amount + 100_000_000n) throw new Error(`funding account ${account} short; need ${amount + 100_000_000n} unlocked atomic`)
        state.payments[name] = { account, to, amount: String(amount), attemptedAt: new Date().toISOString() }; save()
        // Never retry a money-moving RPC after an ambiguous transport failure.
        const t = await rpc(funderRpc, 'transfer', { account_index: account, destinations: [{ address: to, amount: Number(amount) }] })
        Object.assign(state.payments[name], { txid: t.tx_hash, fee: String(t.fee) }); save(); report()
      }
      check('network gate: real stagenet wallets and daemon', book.safety.nettype.ok && wallet.mode === 'rpc', book.safety.nettype)
      if (!state.market) {
        const name = 'LP fee funded check', symbol = 'LPFUNDED'
        const feeWaiverSig = crypto.sign(null, waiverMessage({ networkByte: 2, name, symbol }), keys.creator.priv).toString('hex')
        state.market = await book.createMarket({ name, symbol, curve: { basePrice: 1n, slope: 1n }, identity: { creator: { pubkey: pk('creator') } }, modes: { venue: 'pool' }, seedAtomic: PLAN.seed, feeWaiverSig })
        save()
      }
      const asset = state.market.assetId
      if (!state.market.feeWaived || BigInt(state.market.dueAtomic) !== PLAN.seed) throw new Error('unexpected launch funding terms')
      await pay('seed', 0, state.market.payTo, PLAN.seed)
      // Credit the trader's real deposit concurrently with seed confirmation.
      if (!state.deposit) { state.deposit = await book.balances.submitDeposit(sign('trader', codec.encodeBalanceDepositBody({ balancePk: keys.trader.pub, nonce: random(), notAfterHeight: await expiry(), refundTo: (await rpc(funderRpc, 'get_address', { account_index: 1 })).address }))); save() }
      await pay('trading deposit', 1, state.deposit.payTo, PLAN.deposit)
      await wait('pool activation', () => book.market(asset).status === 'active')
      check('new market locked dynamic LP terms', book.market(asset).lpFee?.baseFeeBps === '30', book.market(asset).lpFee)
      if (!state.lp) {
        state.lpRho ??= random().toString('hex'); save()
        state.lp = await book.submitLpAdd(sign('lp', codec.encodeLpAddBody({ assetId: codec.unhex(asset), ownerPk: keys.lp.pub, lpRho: codec.unhex(state.lpRho), minShares: 1n, notAfterHeight: await expiry(), refundTo: (await rpc(funderRpc, 'get_address', { account_index: 6 })).address })))
        save()
      }
      await pay('LP deposit', 6, state.lp.payTo, PLAN.lp)
      const pos = () => db.prepare('SELECT * FROM lp_positions WHERE owner_pk = ? AND lp_rho = ?').get(pk('lp'), state.lpRho)
      await wait('LP shares and deposit finality', async () => {
        if (!pos()) return false
        const d = db.prepare('SELECT * FROM bal_credits WHERE deposit_id = ? AND final = 1 AND voided = 0').get(state.deposit.depositId)
        const o = book.orderStatus(state.lp.orderId)
        const incoming = await wallet.incomingFor(o.addressIndex)
        return Boolean(d) && incoming.some(t => !t.pending && Number(t.confirmations) >= 15)
      })
      check('funded LP position exists', BigInt(pos().shares) > 0n, { shares: pos().shares, asset })
      for (const pct of [100, 50, 0]) {
        if (state.done.includes(pct)) continue
        if (state.runningPct !== undefined) throw new Error(`interrupted ${state.runningPct}% trading phase; reconcile book records before resuming, no trades repeated automatically`)
        state.runningPct = pct; save()
        const set = await book.autocompound.submitSet(sign('lp', codec.encodeAutocompoundSetBody({ ownerPk: keys.lp.pub, targetKind: codec.AUTOCOMPOUND_TARGET.POOL, target: codec.unhex(state.lpRho), pct, nonce: random(), notAfterHeight: await expiry() })))
        check(`${pct}% setting signed`, set.pct === pct && verifyPairReceipt(set.receipt).ok, set.receipt.kind)
        const shares = BigInt(pos().shares)
        const mark = poolLpState(db, asset).growth
        const rho = random()
        const buy = await book.balances.submitBuy(sign('trader', codec.encodeBalanceBuyBody({ balancePk: keys.trader.pub, assetId: codec.unhex(asset), notePk: keys.trader.pub, rho, spendAtomic: PLAN.trade, maxPricePerUnit: 2n ** 64n - 1n, nonce: random(), notAfterHeight: await expiry() })))
        check(`${pct}% buy receipt LP fee`, verifyReceipt(buy.receipt).ok && BigInt(buy.receipt.lpFeeAtomic) > 0n, buy.receipt)
        const note = db.prepare('SELECT units FROM notes WHERE owner_pk = ? AND rho = ?').get(pk('trader'), rho.toString('hex'))
        const sold = await book.balances.submitSell(sign('trader', codec.encodeBalanceSellBody({ ownerPk: keys.trader.pub, assetId: codec.unhex(asset), rho, value: BigInt(note.units), minProceeds: 1n, spendMarker: spendMarkerFor(rho, keys.trader.pub), balancePk: keys.trader.pub, notAfterHeight: await expiry() })))
        check(`${pct}% sell receipt LP fee`, verifyBalanceReceipt(sold.receipt) && BigInt(sold.receipt.lpFeeAtomic) > 0n, sold.receipt)
        const m = book.market(asset), st = poolLpState(db, asset)
        const expected = poolCycleMaths({ shares, growth: st.growth, mark, pct, reserveAtomic: m.reserveAtomic, totalShares: m.lpShares })
        const bal0 = BigInt(db.prepare('SELECT atomic FROM bal_accounts WHERE balance_pk = ?').get(pk('lp'))?.atomic ?? 0)
        const h = Number(await wallet.height())
        await wait('next block for compound', async () => Number(await wallet.height()) > h)
        const view = book.autocompound.viewPool(pk('lp'), state.lpRho)
        const remaining = BigInt(pos().shares)
        const bal1 = BigInt(db.prepare('SELECT atomic FROM bal_accounts WHERE balance_pk = ?').get(pk('lp'))?.atomic ?? 0)
        if (pct === 100) check('100% retains shares and compounds fees', remaining === shares && bal1 === bal0 && st.growth > mark, { shares, growthBefore: mark, growthAfter: st.growth })
        else {
          check(`${pct}% redeems only owned shares, XMR credited`, remaining < shares && bal1 > bal0 && shares - remaining === expected.burn, { expectedBurn: expected.burn, burned: shares - remaining, credited: bal1 - bal0, pct: view.pct })
          const event = db.prepare("SELECT receipt FROM ac_events WHERE kind = 'pool-claim' AND owner_pk = ? AND target = ? ORDER BY created_at DESC LIMIT 1").get(pk('lp'), state.lpRho)
          check(`${pct}% compound receipt verifies`, Boolean(event) && verifyPairReceipt(JSON.parse(event.receipt)).ok, event ? JSON.parse(event.receipt) : 'no event')
          const repeat = await book.autocompound.runCycle(Number(await wallet.height()))
          check(`${pct}% same-height replay moves nothing`, repeat === null && BigInt(pos().shares) === remaining, { shares: pos().shares })
        }
        const invariants = checkInvariants(db, { book, outbox: book.outbox })
        check(`${pct}% ledger invariants`, invariants.length === 0, invariants)
        const position = (await positionsFor(book, [pk('lp')])).launchpadPools.find(r => r.assetId === asset)
        check(`${pct}% positions expose earned fees`, position?.feesEarnedAtomic > 0n && position.each[0]?.autoCompound?.pct === pct, { feesEarnedAtomic: position?.feesEarnedAtomic, pct: position?.each[0]?.autoCompound?.pct })
        state.done.push(pct); delete state.runningPct; save()
      }
      const solvency = await book.safety.liveSolvency(book)
      check('real wallet covers all liabilities', solvency.surplusAtomic >= 0n, solvency)
      state.finished = new Date().toISOString(); save(); report()
      const log = path.resolve(process.env.XMRPAD_LPC_LOG ?? 'docs/stagenet-run.md')
      const marker = `Started ${state.started}; code ${state.commit}.`
      if (!fs.existsSync(log) || !fs.readFileSync(log, 'utf8').includes(marker)) fs.appendFileSync(log, '\n' + fs.readFileSync(path.join(dir, 'report.md'), 'utf8'))
      console.log(`COMPLETE ${state.results.filter(r => r.pass).length}/${state.results.length}; ${log}`)
    } finally { db.close() }
  } finally { fs.closeSync(lock); fs.unlinkSync(path.join(dir, 'run.lock')) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== 'run') throw new Error('usage: node tools/launchpad-lp-check.mjs run')
  await run()
}
