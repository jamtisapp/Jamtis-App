// The Monero side. Two interchangeable backends behind one interface:
//
//   rpc  - a real monero-wallet-rpc (stagenet or mainnet)
//   sim  - a deterministic in-process fake, for tests and for developing the
//          book without a wallet running. It is labelled everywhere it surfaces
//          so a simulated market can never be mistaken for a real one.
//
// The only wallet feature the design needs is one subaddress per order, which
// Monero gives natively and for free. No memos, no payment IDs, no integrated
// addresses: the address IS the order.

import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { WALLET_MODE, WALLET_RPC, NETWORK, WALLET_MAX_INFLIGHT, ALLOW_INTEGRATED, MAX_TX_DESTINATIONS } from './config.js'
import { Semaphore } from './mutex.js'
import { parseJsonBig, stringifyJsonBig } from './jsonbig.js'

export class SimWallet {
  /**
   * `locking: true` models Monero's outputs: every received output, change
   * from our own sends included, is spendable only `unlockBlocks` (10)
   * confirmations after the block it was mined in; a transfer consumes whole
   * unlocked outputs and returns change as a new locked output; and a send
   * the unlocked outputs cannot cover is refused with monero-wallet-rpc's own
   * error text. Off by default, so every older test keeps an always-spendable
   * wallet. `feeAtomic` (+ `feePerOutputAtomic` per output, change included)
   * is the network fee each transaction pays; 0 by default.
   */
  constructor({ startHeight = 3_000_000, locking = false, unlockBlocks = 10, feeAtomic = 0n, feePerOutputAtomic = 0n } = {}) {
    this.locking = locking
    this.unlockBlocks = unlockBlocks
    this.feeAtomic = BigInt(feeAtomic)
    this.feePerOutputAtomic = BigInt(feePerOutputAtomic)
    this.txFees = new Map() // txid -> fee
    this.spentOutputs = new Set() // output keys consumed as inputs
    this.change = [] // [{key, amount, height, txid, addressIndex: 0}]
    this.mode = 'sim'
    this.network = NETWORK
    this.blockHeight = startHeight
    this.nextIndex = 1
    this.addresses = new Map() // addressIndex -> address
    this.incoming = new Map() // addressIndex -> [{amount, height, txid}]
    // Payments seen in the mempool and not yet mined: no height, 0
    // confirmations, not part of the balance. mine() confirms them;
    // dropMempool() is a double-spend or an evicted transaction.
    this.pool = new Map() // addressIndex -> [{amount, txid}]
    this.sent = []
    this.primaryAddress = `SIM-${NETWORK}-primary`
  }

  async info() {
    return {
      mode: this.mode,
      simulated: true,
      network: this.network,
      height: this.blockHeight,
      synced: true,
      primaryAddress: this.primaryAddress,
      balanceAtomic: this.#balance(),
      unlockedAtomic: this.locking ? this.#unspent().filter((o) => o.unlocked).reduce((s, o) => s + o.amount, 0n) : this.#balance(),
    }
  }

  #balance() {
    if (this.locking) return this.#unspent().reduce((s, o) => s + o.amount, 0n)
    let total = 0n
    for (const list of this.incoming.values()) {
      for (const t of list) total += t.amount
    }
    for (const s of this.sent) total -= s.amount
    for (const fee of this.txFees.values()) total -= fee
    return total
  }

  /** Every unspent output (locking mode): mined deposits, our own outputs
   *  received by self-transfer, and change. */
  #unspent() {
    const out = []
    const conf = (h) => Math.max(0, this.blockHeight - h + 1)
    for (const [addressIndex, list] of this.incoming) {
      list.forEach((t, i) => {
        const key = `in:${t.txid}:${i}`
        if (!this.spentOutputs.has(key)) out.push({ key, amount: t.amount, txid: t.txid, height: t.height, addressIndex })
      })
    }
    for (const c of this.change) if (!this.spentOutputs.has(c.key)) out.push({ ...c })
    for (const o of out) o.unlocked = conf(o.height) >= this.unlockBlocks
    return out
  }

  /**
   * Unspent outputs, as RpcWallet.outputs() reports them: { amount, txid,
   * addressIndex, height, unlocked }. null when this wallet does not model
   * outputs (locking off), which turns the hot-float split job off.
   */
  async outputs() {
    if (!this.locking) return null
    return this.#unspent().map(({ amount, txid, addressIndex, height, unlocked }) => ({ amount, txid, addressIndex, height, unlocked }))
  }

  /**
   * Simulation control (locking mode): merge every unspent output into
   * `pieces` outputs on the primary address, mined at the current height, as
   * an operator's sweep_all to self would leave it. Balance unchanged; no fee.
   * For tests that need a wallet holding a few large outputs.
   */
  consolidate(pieces = 1) {
    if (!this.locking) throw new Error('consolidate() needs a SimWallet with locking on')
    const all = this.#unspent()
    const total = all.reduce((s, o) => s + o.amount, 0n)
    for (const o of all) this.spentOutputs.add(o.key)
    const n = BigInt(pieces)
    const txid = crypto.randomBytes(32).toString('hex')
    for (let i = 0n; i < n; i++) {
      const amount = i === 0n ? total / n + (total % n) : total / n
      this.change.push({ key: `consolidate:${txid}:${i}`, amount, height: this.blockHeight, txid, addressIndex: 0 })
    }
    return total
  }

  async height() {
    return this.blockHeight
  }

  async createSubaddress(label) {
    const addressIndex = this.nextIndex++
    const address = `SIM-${NETWORK}-${label}-${addressIndex}`
    this.addresses.set(addressIndex, address)
    return { accountIndex: 0, addressIndex, address }
  }

  async incomingFor(addressIndex) {
    const list = this.incoming.get(addressIndex) ?? []
    const mined = list.map((t) => ({
      amount: t.amount,
      txid: t.txid,
      height: t.height,
      confirmations: Math.max(0, this.blockHeight - t.height + 1),
      pending: false,
    }))
    const pooled = (this.pool.get(addressIndex) ?? []).map((t) => ({
      amount: t.amount,
      txid: t.txid,
      height: 0,
      confirmations: 0,
      pending: true,
    }))
    return [...mined, ...pooled]
  }

  /** Same contract as RpcWallet.validateAddress, decided locally: a SIM-
   *  address is accepted, anything else must parse for the configured network. */
  async validateAddress(address) {
    return vetAddressShape(address)
  }

  async transfer({ address, amountAtomic }) {
    if (!address) throw new Error('refusing to send to an empty address')
    const amount = BigInt(amountAtomic)
    if (amount <= 0n) throw new Error('refusing to send a non-positive amount')
    const vetted = await this.validateAddress(address)
    if (!vetted.ok) throw new Error(`destination address rejected: ${vetted.reason}`)
    return this.#send([{ address, amount }])
  }

  /** One transaction to several destinations. See RpcWallet.transferMany. */
  async transferMany({ destinations, subaddrIndices = null }) {
    const dests = checkDestinations(destinations)
    for (const address of new Set(dests.map((d) => d.address))) {
      const vetted = await this.validateAddress(address)
      if (!vetted.ok) throw new Error(`destination address rejected: ${vetted.reason}`)
    }
    return this.#send(dests, subaddrIndices)
  }

  #send(dests, subaddrIndices = null) {
    const fee = this.feeAtomic + this.feePerOutputAtomic * BigInt(dests.length + 1)
    const total = dests.reduce((s, d) => s + d.amount, 0n)
    const txid = crypto.randomBytes(32).toString('hex')
    if (this.locking) {
      const need = total + fee
      const all = this.#unspent()
      if (all.reduce((s, o) => s + o.amount, 0n) < need) {
        throw new Error('monero-wallet-rpc transfer -> not enough money (-17)')
      }
      const pool = all.filter((o) => o.unlocked && (!subaddrIndices || subaddrIndices.includes(o.addressIndex)))
      // wallet2 prefers one output that covers the payment; failing that it
      // gathers several. Smallest single cover, else largest first.
      const single = pool.filter((o) => o.amount >= need).sort((a, b) => (a.amount < b.amount ? -1 : a.amount > b.amount ? 1 : 0))[0]
      let inputs = single ? [single] : []
      if (!single) {
        let sum = 0n
        for (const o of [...pool].sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0))) {
          if (sum >= need) break
          inputs.push(o)
          sum += o.amount
        }
        if (sum < need) throw new Error('monero-wallet-rpc transfer -> not enough unlocked money (-37)')
      }
      for (const o of inputs) this.spentOutputs.add(o.key)
      const change = inputs.reduce((s, o) => s + o.amount, 0n) - need
      // Mined in the next block, then locked like any received output.
      if (change > 0n) this.change.push({ key: `change:${txid}`, amount: change, height: this.blockHeight + 1, txid, addressIndex: 0 })
    }
    const own = new Map([...this.addresses].map(([i, a]) => [a, i]))
    const at = Date.now()
    for (const d of dests) {
      this.sent.push({ address: d.address, amount: d.amount, txid, height: this.blockHeight, at })
      // A send to one of our own subaddresses arrives back as an incoming
      // transfer on it, the way the real wallet reports a self-transfer.
      if (own.has(d.address)) {
        const list = this.incoming.get(own.get(d.address)) ?? []
        list.push({ amount: d.amount, height: this.blockHeight + 1, txid })
        this.incoming.set(own.get(d.address), list)
      }
    }
    this.txFees.set(txid, fee)
    return { txid, feeAtomic: fee }
  }

  /** The sent transactions, grouped: { txid, at, height, fee, destinations }. */
  #txs() {
    const byTxid = new Map()
    for (const s of this.sent) {
      const t = byTxid.get(s.txid) ?? { txid: s.txid, at: s.at ?? 0, height: s.height, fee: this.txFees.get(s.txid) ?? 0n, destinations: [] }
      t.destinations.push({ address: s.address, amount: s.amount })
      byTxid.set(s.txid, t)
    }
    return [...byTxid.values()]
  }

  /** A payment this wallet already made, or null. See RpcWallet.findTransfer. */
  async findTransfer({ address, amountAtomic, sinceMs = 0, excludeTxids = new Set(), used = null, count = 1 }) {
    const amount = BigInt(amountAtomic)
    for (const t of this.#txs()) {
      if (excludeTxids.has(t.txid) || t.at < sinceMs - 60_000) continue
      const hit = matchDestinations(t, address, amount, used, count)
      if (hit) return hit
    }
    return null
  }

  /** Every deposit, by subaddress. See RpcWallet.incomingTransfers. */
  async incomingTransfers({ minHeight = 0 } = {}) {
    const out = []
    for (const [addressIndex, list] of this.incoming) {
      for (const t of list) {
        if (t.height < minHeight) continue
        out.push({ addressIndex, amount: t.amount, txid: t.txid, height: t.height, confirmations: Math.max(0, this.blockHeight - t.height + 1), pending: false })
      }
    }
    for (const [addressIndex, list] of this.pool) {
      for (const t of list) out.push({ addressIndex, amount: t.amount, txid: t.txid, height: 0, confirmations: 0, pending: true })
    }
    return out
  }

  /** Every payment made. See RpcWallet.outgoingTransfers. */
  async outgoingTransfers({ minHeight = 0 } = {}) {
    return this.#txs()
      .filter((t) => t.height >= minHeight)
      .map((t) => ({
        txid: t.txid,
        amount: t.destinations.reduce((s, d) => s + d.amount, 0n),
        feeAtomic: t.fee,
        height: t.height,
        timestamp: Math.floor(t.at / 1000),
        destinations: t.destinations.map((d) => ({ ...d })),
        pending: false,
      }))
  }

  /**
   * A simulated wallet holds no outputs, so it has nothing to prove. The
   * placeholder is labelled so it can never be pasted into check_reserve_proof
   * and mistaken for a real proof.
   */
  async reserveProof({ message = '' } = {}) {
    void message
    return { signature: 'SIM-not-a-real-proof', simulated: true }
  }

  // --- simulation controls, used by tests and the dev UI only ---

  /** A payment to a subaddress. By default it is mined in the current block
   *  (1 confirmation); { mine: false } leaves it in the mempool instead. */
  pay(addressIndex, amountAtomic, { mine = true } = {}) {
    const txid = crypto.randomBytes(32).toString('hex')
    if (!mine) {
      const pooled = this.pool.get(addressIndex) ?? []
      pooled.push({ amount: BigInt(amountAtomic), txid })
      this.pool.set(addressIndex, pooled)
      return txid
    }
    const list = this.incoming.get(addressIndex) ?? []
    list.push({ amount: BigInt(amountAtomic), height: this.blockHeight, txid })
    this.incoming.set(addressIndex, list)
    return txid
  }

  /** A mempool payment that never confirms (double-spent or evicted). True if
   *  it was in the pool; a mined payment cannot be dropped this way. */
  dropMempool(txid) {
    for (const [addressIndex, list] of this.pool) {
      const i = list.findIndex((t) => t.txid === txid)
      if (i < 0) continue
      list.splice(i, 1)
      if (list.length === 0) this.pool.delete(addressIndex)
      return true
    }
    return false
  }

  mine(blocks = 1) {
    // Anything in the mempool is mined into the next block.
    if (blocks > 0) {
      for (const [addressIndex, list] of this.pool) {
        const mined = this.incoming.get(addressIndex) ?? []
        for (const t of list) mined.push({ amount: t.amount, height: this.blockHeight + 1, txid: t.txid })
        this.incoming.set(addressIndex, mined)
      }
      this.pool.clear()
    }
    this.blockHeight += blocks
    return this.blockHeight
  }
}

export class RpcWallet {
  constructor({ url, user, pass }) {
    this.mode = 'rpc'
    this.network = NETWORK
    this.url = url
    this.user = user
    this.pass = pass
    this.nonceCount = 0
    this.challenge = null
    const protocol = new URL(url).protocol
    this.httpAgent = protocol === 'https:'
      ? new https.Agent({ keepAlive: true, maxSockets: 1 })
      : new http.Agent({ keepAlive: true, maxSockets: 1 })
    // monero-wallet-rpc is not a web server. Measured on a private chain, it
    // starts resetting connections at roughly two dozen at once, and
    // --max-concurrency does not move that ceiling (tested at 4 and at 32).
    // Without this gate a burst of buyers turns into a burst of HTTP 500s,
    // because every order needs a wallet call and the wallet drops the
    // connection rather than queueing it. Queueing here is strictly better
    // than failing there: a buyer waits instead of being told no.
    this.gate = new Semaphore(WALLET_MAX_INFLIGHT)
  }

  async #call(method, params = {}) {
    return this.gate.run(() => this.#callOnce(method, params))
  }

  async #callOnce(method, params = {}, attempt = 0) {
    const body = stringifyJsonBig({ jsonrpc: '2.0', id: '0', method, params })
    let res
    try {
      res = await this.#send(body)
    } catch (err) {
      // A dropped socket is the wallet refusing load, not a failed operation.
      // Read-only calls are safe to repeat; anything that moves money is not,
      // so only the former is retried.
      const transient = /fetch failed|ECONNRESET|socket|EPIPE|UND_ERR/i.test(String(err.cause?.code ?? err.message))
      if (transient && attempt < 3 && IDEMPOTENT_CALLS.has(method)) {
        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)))
        return this.#callOnce(method, params, attempt + 1)
      }
      throw new Error(`monero-wallet-rpc ${method} -> ${err.cause?.code ?? err.message}`)
    }
    if (res.status === 401 && this.user) {
      this.challenge = parseDigestChallenge(res.headers.get('www-authenticate'))
      res = await this.#send(body)
    }
    if (!res.ok) {
      throw new Error(`monero-wallet-rpc ${method} -> HTTP ${res.status}`)
    }
    // Not res.json(): that rounds every amount above 2^53 atomic to a double
    // before BigInt() sees it. See server/jsonbig.js.
    const json = parseJsonBig(await res.text())
    if (json.error) {
      throw new Error(`monero-wallet-rpc ${method} -> ${json.error.message} (${json.error.code})`)
    }
    return json.result
  }

  async #send(body) {
    const headers = { 'content-type': 'application/json' }
    if (this.challenge) {
      headers.authorization = digestHeader({
        challenge: this.challenge,
        user: this.user,
        pass: this.pass,
        method: 'POST',
        uri: new URL(this.url).pathname,
        nc: ++this.nonceCount,
      })
    }
    return postWithAgent(this.url, { headers, body, agent: this.httpAgent })
  }

  async info() {
    const [height, address, balance] = await Promise.all([
      this.#call('get_height'),
      this.#call('get_address', { account_index: 0, address_index: [0] }),
      this.#call('get_balance', { account_index: 0 }),
    ])
    return {
      mode: this.mode,
      simulated: false,
      network: this.network,
      height: height.height,
      synced: true,
      primaryAddress: address.address,
      balanceAtomic: BigInt(balance.balance),
      unlockedAtomic: BigInt(balance.unlocked_balance),
    }
  }

  async height() {
    const r = await this.#call('get_height')
    return r.height
  }

  /** Make the wallet rescan to the daemon's current chain now. After a reorg
   *  this is what removes transfers from blocks that no longer exist. */
  async refresh() {
    await this.#call('refresh')
  }

  /**
   * A reserve proof over every unspent output in every account, signed with
   * `message` so it cannot be replayed as a statement about another moment.
   * Anyone can check it with check_reserve_proof (address + message +
   * signature). Needs the spend key: a view-only wallet cannot produce one,
   * and that error is surfaced rather than papered over.
   */
  async reserveProof({ message = '' } = {}) {
    const r = await this.#call('get_reserve_proof', { all: true, message: String(message) })
    if (!r || typeof r.signature !== 'string' || !r.signature) {
      throw new Error('monero-wallet-rpc get_reserve_proof returned no signature')
    }
    return { signature: r.signature }
  }

  async createSubaddress(label) {
    const r = await this.#call('create_address', { account_index: 0, label })
    return { accountIndex: 0, addressIndex: r.address_index, address: r.address }
  }

  async incomingFor(addressIndex) {
    // `in` (mined) and `pool` (incoming, unconfirmed). Never `pending`: that is
    // our OWN unconfirmed sends, which are not money arriving.
    const r = await this.#call('get_transfers', {
      in: true,
      pool: true,
      account_index: 0,
      subaddr_indices: [addressIndex],
    })
    const rows = [...(r.in ?? []), ...(r.pool ?? [])]
    return rows.map((t) => ({
      amount: BigInt(t.amount),
      txid: t.txid,
      height: t.height ?? 0,
      // A pool entry has no height and reports 0 (or omits the field).
      confirmations: t.type === 'pool' ? 0 : Number(t.confirmations ?? 0),
      pending: t.type === 'pending' || t.type === 'pool',
      // monero-wallet-rpc flags a pool transaction it has seen a conflicting
      // spend for. Display only: such a payment is not shown as "seen".
      doubleSpendSeen: t.double_spend_seen === true,
    }))
  }

  /**
   * Ask the wallet itself whether `address` is one we may pay: valid, on the
   * configured network, and not integrated unless that is switched on. The
   * structural check runs first so a typo never costs a wallet call.
   * Returns { ok, reason?, kind? }; throws only if the wallet cannot be asked.
   */
  async validateAddress(address) {
    const shape = vetAddressShape(address)
    if (!shape.ok) return shape
    if (shape.kind === 'simulated') {
      return { ok: false, reason: 'a simulated address cannot be paid from a real wallet' }
    }
    const r = await this.#call('validate_address', { address: shape.address, any_net_type: true })
    return judgeValidateAddress(r, shape)
  }

  /**
   * Startup nettype check: the wallet's primary address must parse as an
   * address of the configured network, and the wallet must agree when asked.
   * Throws on mismatch; the caller refuses to start.
   */
  async assertNetwork(network = NETWORK) {
    const a = await this.#call('get_address', { account_index: 0, address_index: [0] })
    return assertWalletAddressNetwork(a?.address, network, (addr) =>
      this.#call('validate_address', { address: addr, any_net_type: true }),
    )
  }

  async transfer({ address, amountAtomic }) {
    if (!address) throw new Error('refusing to send to an empty address')
    const amount = BigInt(amountAtomic)
    if (amount <= 0n) throw new Error('refusing to send a non-positive amount')
    // Every payout, refund, exit and sweep passes here, so this is the one
    // place a destination is guaranteed to have been checked by the wallet.
    // The message matches PREFLIGHT_REFUSAL: nothing was built or sent.
    const vetted = await this.validateAddress(address)
    if (!vetted.ok) throw new Error(`destination address rejected: ${vetted.reason}`)
    const r = await this.#call('transfer', {
      // A BigInt, written by stringifyJsonBig as an exact uint64 literal.
      // Number(amount) rounded every amount above 2^53 atomic (~9007 XMR).
      destinations: [{ address, amount }],
      account_index: 0,
      priority: 1,
      get_tx_key: true,
    })
    return { txid: r.tx_hash, feeAtomic: BigInt(r.fee ?? 0) }
  }

  /**
   * One transaction paying several destinations (a payout batch, or a
   * hot-float split to our own subaddress). `transfer`, not `transfer_split`,
   * on purpose: `transfer` either builds exactly one transaction or refuses
   * before relaying anything ("Transaction would be too large. try
   * /transfer_split.", -16), so every destination in the call is paid by the
   * same txid or none is. `transfer_split` may spread destinations, and even
   * one destination's amount, over several transactions, which would make a
   * crash between them impossible to settle per intent.
   *
   * `subaddrIndices` limits which of our subaddresses the inputs come from
   * (monero-wallet-rpc `subaddr_indices`): the split job uses it so splitting
   * a large deposit never spends the payout-sized outputs it is creating.
   */
  async transferMany({ destinations, subaddrIndices = null }) {
    const dests = checkDestinations(destinations)
    for (const address of new Set(dests.map((d) => d.address))) {
      const vetted = await this.validateAddress(address)
      if (!vetted.ok) throw new Error(`destination address rejected: ${vetted.reason}`)
    }
    const r = await this.#call('transfer', {
      destinations: dests.map((d) => ({ address: d.address, amount: d.amount })),
      account_index: 0,
      ...(subaddrIndices && subaddrIndices.length ? { subaddr_indices: subaddrIndices.map(Number) } : {}),
      priority: 1,
      get_tx_key: true,
    })
    return { txid: r.tx_hash, feeAtomic: BigInt(r.fee ?? 0) }
  }

  /**
   * Unspent outputs of account 0: { amount, txid, addressIndex, height,
   * unlocked }. Read with incoming_transfers (transfer_type "available"),
   * which reports each output's lock state as the wallet itself judges it.
   * Outputs of a transaction still in the pool are not listed until mined.
   */
  async outputs() {
    const [r, h] = await Promise.all([
      this.#call('incoming_transfers', { transfer_type: 'available', account_index: 0 }),
      this.#call('get_height'),
    ])
    const tip = Number(h.height)
    return (r?.transfers ?? [])
      .filter((t) => !t.spent && !t.frozen)
      .map((t) => {
        const height = Number(t.block_height ?? 0)
        return {
          amount: BigInt(t.amount),
          txid: t.tx_hash,
          addressIndex: Number(t.subaddr_index?.minor ?? 0),
          height,
          // Older wallet-rpc builds omit `unlocked`; then the default 10-block
          // rule (an output in block h spends from chain height h + 10).
          unlocked: typeof t.unlocked === 'boolean' ? t.unlocked : height > 0 && height + 10 <= tip,
        }
      })
  }

  /**
   * Look for a payment this wallet already made: an outgoing transfer, mined,
   * pending or still in the pool, paying exactly `amountAtomic` to `address`,
   * no older than a minute before `sinceMs`. This is how the outbox settles a
   * send whose response was lost or whose process died: by asking the wallet
   * what it actually did, never by sending again.
   *
   * The wallet's history is fetched at most once every few seconds, because a
   * crash can leave many intents to check in one pass.
   */
  async findTransfer({ address, amountAtomic, sinceMs = 0, excludeTxids = new Set(), used = null, count = 1 }) {
    const amount = BigInt(amountAtomic)
    const fresh = this.outCache && Date.now() - this.outCache.at < 5_000
    if (!fresh) {
      // Our sends only: mined (`out`) and unmined (`pending`). `pool` is incoming.
      const r = await this.#call('get_transfers', { out: true, pending: true, account_index: 0 })
      this.outCache = { at: Date.now(), rows: [...(r.out ?? []), ...(r.pending ?? [])] }
    }
    for (const t of this.outCache.rows) {
      if (excludeTxids.has(t.txid)) continue
      // Pool entries can carry a zero timestamp; never exclude them on age.
      if (t.timestamp && t.timestamp * 1000 < sinceMs - 60_000) continue
      const tx = {
        txid: t.txid,
        fee: BigInt(t.fee ?? 0),
        destinations: (t.destinations ?? []).map((d) => ({ address: d.address, amount: BigInt(d.amount) })),
      }
      const hit = matchDestinations(tx, address, amount, used, count)
      if (hit) return hit
    }
    return null
  }

  /**
   * Every deposit the wallet knows about, mined, pending or in the pool, with
   * the subaddress it landed on. This and outgoingTransfers() are the chain's
   * side of the ledger: what server/rebuild.js reads when the database is gone
   * and has to be reconstructed from what actually happened on-chain.
   */
  async incomingTransfers({ minHeight = 0 } = {}) {
    // Incoming only: mined `in` and unconfirmed `pool`; `pending` is our sends.
    const r = await this.#call('get_transfers', {
      in: true,
      pool: true,
      account_index: 0,
      ...(minHeight > 0 ? { filter_by_height: true, min_height: minHeight - 1 } : {}),
    })
    const rows = [...(r.in ?? []), ...(r.pool ?? [])]
    return rows.map((t) => ({
      addressIndex: Number(t.subaddr_index?.minor ?? 0),
      amount: BigInt(t.amount),
      txid: t.txid,
      height: t.height ?? 0,
      confirmations: Number(t.confirmations ?? 0),
      pending: t.type === 'pending' || t.type === 'pool',
    }))
  }

  /**
   * Every payment the wallet made or is making, with its destinations.
   *
   * Only `out` (mined) and `pending` (our own sends, not yet mined). The `pool`
   * list of get_transfers is INCOMING unconfirmed money; reading it here made a
   * burst of mempool deposits look like 16 sends the book never made, and the
   * reconciliation froze new money (stagenet payout load test).
   */
  async outgoingTransfers({ minHeight = 0 } = {}) {
    const r = await this.#call('get_transfers', {
      out: true,
      pending: true,
      account_index: 0,
      ...(minHeight > 0 ? { filter_by_height: true, min_height: minHeight - 1 } : {}),
    })
    const rows = [...(r.out ?? []), ...(r.pending ?? [])].filter((t) => t.type !== 'pool' && t.type !== 'in')
    return rows.map((t) => ({
      txid: t.txid,
      amount: BigInt(t.amount ?? 0),
      feeAtomic: BigInt(t.fee ?? 0),
      height: t.height ?? 0,
      timestamp: Number(t.timestamp ?? 0),
      destinations: (t.destinations ?? []).map((d) => ({ address: d.address, amount: BigInt(d.amount) })),
      pending: t.type === 'pending' || t.type === 'pool',
    }))
  }
}

function postWithAgent(url, { headers, body, agent }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const transport = u.protocol === 'https:' ? https : http
    const req = transport.request(u, { method: 'POST', headers, agent }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const responseBody = Buffer.concat(chunks).toString('utf8')
        resolve({
          status: res.statusCode ?? 0,
          ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
          headers: { get: (name) => res.headers[String(name).toLowerCase()] ?? null },
          text: async () => responseBody,
        })
      })
    })
    req.on('error', reject)
    req.end(body)
  })
}

/**
 * Calls that can be repeated without consequence. `transfer` is deliberately
 * absent: repeating a transfer that actually went through would send the money
 * twice, and a socket error cannot tell you which happened.
 */
/**
 * Calls that are safe to retry after a transport failure.
 *
 * The distinction is about what a LOST RESPONSE costs, not about whether the
 * call reads or writes. When a connection drops mid-call we cannot know
 * whether the wallet acted, so a retry has to be harmless in both cases.
 *
 * `create_address` is here because the 100-buyer drill rejected three orders
 * outright on ECONNRESET and UND_ERR_SOCKET while every one of them recovered
 * when retried more slowly. Worst case on a retry is a spare subaddress nobody
 * was ever told about: no funds, no collision, and the wallet scans all of its
 * subaddresses regardless. Losing a buyer's order to a dropped socket is a far
 * worse outcome than an unused address.
 *
 * `transfer` is deliberately absent and must stay absent. A lost response
 * there may mean the money already left, and retrying would send it twice.
 * When a transfer fails we surface it and let a human or a later reconciliation
 * decide, because guessing costs real Monero.
 */
const IDEMPOTENT_CALLS = new Set([
  'get_height',
  'get_address',
  'get_balance',
  'get_transfers',
  'get_transfer_by_txid',
  'create_address',
  'refresh',
  // Signs a statement about outputs; moves nothing, so a repeat is harmless.
  'get_reserve_proof',
  // A pure check on a string.
  'validate_address',
  // Lists outputs; moves nothing.
  'incoming_transfers',
])

/** Validate and normalise a multi-destination send, before any wallet call.
 *  Refusals here say "tx not possible" so the outbox reads them as
 *  PREFLIGHT_REFUSAL: nothing was built. */
function checkDestinations(destinations) {
  if (!Array.isArray(destinations) || destinations.length === 0) {
    throw new Error('refusing a transfer with no destinations (tx not possible)')
  }
  if (destinations.length > MAX_TX_DESTINATIONS) {
    throw new Error(
      `refusing a transfer to ${destinations.length} destinations: at most ${MAX_TX_DESTINATIONS} fit in one transaction (tx not possible)`,
    )
  }
  return destinations.map((d) => {
    if (!d?.address) throw new Error('refusing to send to an empty address')
    const amount = BigInt(d.amountAtomic ?? d.amount)
    if (amount <= 0n) throw new Error('refusing to send a non-positive amount')
    return { address: d.address, amount }
  })
}

/**
 * Does transaction `tx` ({ txid, fee, destinations }) pay `count` outputs of
 * `amount` to `address` that no other intent has already been credited with?
 * `used` maps `${txid}|${address}|${amount}` to how many such outputs earlier
 * intents claimed, so one batch transaction can settle each of its intents
 * exactly once, and never one payment twice.
 */
function matchDestinations(tx, address, amount, used, count) {
  const n = tx.destinations.filter((d) => d.address === address && BigInt(d.amount) === amount).length
  const taken = used?.get(`${tx.txid}|${address}|${amount}`) ?? 0
  if (n - taken < count) return null
  return { txid: tx.txid, feeAtomic: tx.fee, destinations: tx.destinations.length }
}

// --- HTTP digest auth, only used when monero-wallet-rpc runs with a login ---

function parseDigestChallenge(header) {
  if (!header || !/^digest/i.test(header)) {
    throw new Error('monero-wallet-rpc asked for an auth scheme this client does not implement')
  }
  const challenges = String(header).split(/,\s*(?=Digest\s)/i).map((entry) => {
    const out = {}
    for (const m of entry.replace(/^Digest\s+/i, '').matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) {
      out[m[1].toLowerCase()] = m[2] ?? m[3]
    }
    return out
  })
  return challenges.find((challenge) => !/-sess$/i.test(challenge.algorithm ?? '')) ?? challenges[0]
}

function digestHeader({ challenge, user, pass, method, uri, nc }) {
  const algorithm = (challenge.algorithm ?? 'MD5').toUpperCase()
  const algo = algorithm.startsWith('SHA-256')
    ? 'sha256'
    : 'md5'
  const h = (s) => crypto.createHash(algo).update(s).digest('hex')
  const cnonce = crypto.randomBytes(8).toString('hex')
  const ncHex = String(nc).padStart(8, '0')
  const initialHa1 = h(`${user}:${challenge.realm}:${pass}`)
  const ha1 = algorithm.endsWith('-SESS') ? h(`${initialHa1}:${challenge.nonce}:${cnonce}`) : initialHa1
  const ha2 = h(`${method}:${uri}`)
  const qop = (challenge.qop ?? 'auth').split(',')[0].trim()
  const response = h(`${ha1}:${challenge.nonce}:${ncHex}:${cnonce}:${qop}:${ha2}`)
  const parts = [
    `username="${user}"`,
    `realm="${challenge.realm}"`,
    `nonce="${challenge.nonce}"`,
    `uri="${uri}"`,
    `qop=${qop}`,
    `nc=${ncHex}`,
    `cnonce="${cnonce}"`,
    `response="${response}"`,
  ]
  if (challenge.opaque) parts.push(`opaque="${challenge.opaque}"`)
  if (challenge.algorithm) parts.push(`algorithm=${challenge.algorithm}`)
  return `Digest ${parts.join(', ')}`
}

export function makeWallet() {
  if (WALLET_MODE === 'sim') return new SimWallet()
  return new RpcWallet(WALLET_RPC)
}

/** Structural check only. The wallet itself is the final authority on an
 * address, so this exists to catch typos early, not to replace it. */
export function looksLikeMoneroAddress(addr, network = NETWORK) {
  const a = String(addr ?? '').trim()
  if (!a) return { ok: false, reason: 'no address given' }
  if (a.startsWith('SIM-')) {
    return { ok: true, kind: 'simulated', address: a }
  }
  if (!/^[123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz]+$/.test(a)) {
    return { ok: false, reason: 'contains characters a Monero address cannot contain' }
  }
  const prefixes = {
    mainnet: { standard: ['4'], sub: ['8'], integrated: ['4'] },
    // A regtest chain formats addresses exactly like mainnet.
    regtest: { standard: ['4'], sub: ['8'], integrated: ['4'] },
    stagenet: { standard: ['5'], sub: ['7'], integrated: ['5'] },
    testnet: { standard: ['9', 'A', 'B'], sub: ['B'], integrated: ['A'] },
  }[network]
  const first = a[0]
  const known = [...prefixes.standard, ...prefixes.sub, ...prefixes.integrated]
  if (!known.includes(first)) {
    return {
      ok: false,
      reason: `that is not a ${network} address (${network} addresses start with ${known.join(', ')})`,
    }
  }
  if (a.length !== 95 && a.length !== 106) {
    return {
      ok: false,
      reason: `a Monero address is 95 characters, or 106 with an integrated payment ID; this is ${a.length}`,
    }
  }
  return {
    ok: true,
    kind: prefixes.sub.includes(first) ? 'subaddress' : a.length === 106 ? 'integrated' : 'standard',
    address: a,
  }
}

/**
 * The nettype monero-wallet-rpc reports for an address of our network. A
 * regtest chain uses mainnet address formatting and the wallet has no regtest
 * mode, so on regtest the wallet says "mainnet"; the daemon says "fakechain".
 */
export const walletNettypeFor = (network) => (network === 'regtest' ? 'mainnet' : network)

/** Structure plus policy: the address parses for `network`, and an integrated
 *  address is refused unless XMRPAD_ALLOW_INTEGRATED is on. */
export function vetAddressShape(address, { network = NETWORK, allowIntegrated = ALLOW_INTEGRATED } = {}) {
  const check = looksLikeMoneroAddress(address, network)
  if (!check.ok) return check
  if (check.kind === 'integrated' && !allowIntegrated) {
    return {
      ok: false,
      reason:
        'integrated addresses (with a payment ID) are refused; give a standard address or a subaddress. ' +
        'A payout to an integrated address with the wrong payment ID is lost.',
    }
  }
  return check
}

/** Read monero-wallet-rpc's validate_address answer against our policy. */
export function judgeValidateAddress(r, shape, { network = NETWORK, allowIntegrated = ALLOW_INTEGRATED } = {}) {
  if (!r || r.valid !== true) return { ok: false, reason: 'the wallet says this is not a valid Monero address' }
  const want = walletNettypeFor(network)
  if (r.nettype !== want) {
    return { ok: false, reason: `the wallet says this is a ${r.nettype ?? 'unknown'} address; this book runs on ${network}` }
  }
  if (r.integrated === true && !allowIntegrated) {
    return { ok: false, reason: 'integrated addresses (with a payment ID) are refused' }
  }
  if (r.openalias_address) {
    return { ok: false, reason: 'OpenAlias names are refused; give the address itself' }
  }
  return { ok: true, kind: r.integrated ? 'integrated' : r.subaddress ? 'subaddress' : 'standard', address: shape.address }
}

/**
 * The wallet half of the startup nettype gate. The primary address must parse
 * as a standard address of `network` AND the wallet, asked through
 * `validateRpc`, must agree on its nettype. Throws on any mismatch.
 */
export async function assertWalletAddressNetwork(address, network, validateRpc) {
  const shape = looksLikeMoneroAddress(address, network)
  if (!shape.ok || shape.kind === 'simulated') {
    throw new Error(
      `nettype gate: the wallet's primary address does not belong to ${network} (${shape.reason ?? 'simulated address'}); refusing to start`,
    )
  }
  if (shape.kind !== 'standard') {
    throw new Error(`nettype gate: the wallet's primary address parses as ${shape.kind}, not a primary address; refusing to start`)
  }
  const r = await validateRpc(shape.address)
  const want = walletNettypeFor(network)
  if (!r || r.valid !== true || r.nettype !== want) {
    throw new Error(
      `nettype gate: monero-wallet-rpc reports its primary address as ${r?.nettype ?? 'invalid'}, configured network is ${network}; refusing to start`,
    )
  }
  return { ok: true, network, walletNettype: r.nettype, primaryAddress: shape.address }
}
