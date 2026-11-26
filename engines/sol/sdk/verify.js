// SPDX-License-Identifier: MIT
/* Local verification of a Monerochanpad build, before any wallet signs.
 *
 * Do not trust the API: verify() re-derives everything it can from your own
 * request and from /params (which you should pin, or at least compare with your
 * last copy), decodes each transaction itself, and refuses anything unexpected.
 * With a `connection` it also resolves lookup tables from chain (never from the
 * API), reads the vault records, and simulates.
 *
 * verify() never throws: it returns { ok, problems, transactions }.
 * signBuild() refuses unless verify() passed on exactly these bytes, and refuses
 * if the wallet changed the message while signing.
 *
 * Pass @solana/web3.js in as `web3` (v1.9x). The SDK has no dependencies of its own.
 *
 * Adapted in spirit from Sapling's verify (MIT, @saplingcash/sdk), see
 * third_party/sapling/README.md in the Monerochanpad repo. */

const VERIFIED = new WeakMap();
const KINDS = {
  launch: ['computeBudget', 'pump', 'vault', 'system'],
  trade: ['computeBudget', 'jupiter', 'system', 'associatedToken', 'token'],
  claim: ['computeBudget', 'associatedToken', 'vault', 'pump'],
  feesPush: ['computeBudget', 'pump'],
};
/** Jupiter route_v2 discriminator; args start in_amount u64 @8, quoted_out_amount u64 @16,
 *  slippage_bps u16 @24. Checked against a live build on 2026-10-10. */
const JUP_ROUTE_V2 = 'bb64facc31c4af14';
const BUCKETS = ['deployer', 'liquidity', 'buyback', 'platform'];
/** pump sweep_creator_fee discriminator (pump-sdk 4.0.0 IDL). */
const SWEEP_CREATOR_FEE = '20f6bf3408c949ba';

export class SignRefused extends Error {
  constructor(message) { super(message); this.name = 'SignRefused'; }
}

const u64 = (b, o) => { let v = 0n; for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[o + i]); return v; };
const u32 = (b, o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] * 2 ** 24);
const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * @param {object} build  response of pad.build.*()
 * @param {object} o
 * @param {'launch'|'trade'|'claim'|'feesPush'} o.kind  what you asked for
 * @param {object} o.request  the exact body you sent
 * @param {object} o.params   GET /params (pin it)
 * @param {typeof import('@solana/web3.js')} o.web3
 * @param {import('@solana/web3.js').Connection} [o.connection]  enables lookup tables, chain reads, simulation
 */
export async function verify(build, { kind, request, params, web3, connection } = {}) {
  const problems = [];
  const fail = (p) => { problems.push(p); };
  const result = { ok: false, problems, transactions: [] };
  try {
    if (!web3?.VersionedTransaction || !web3?.PublicKey) throw new Error('pass @solana/web3.js as `web3`');
    if (!KINDS[kind]) throw new Error(`unknown kind ${kind}`);
    if (!params?.programs || !params?.accounts) throw new Error('pass GET /params as `params`');
    if (build?.kind !== kind) fail(`build kind is ${build?.kind}, expected ${kind}`);
    const { PublicKey, VersionedTransaction, TransactionMessage } = web3;
    const P = params.programs;
    const wallet = request?.wallet;
    if (typeof wallet !== 'string') throw new Error('request.wallet is required');

    // The build must describe the request you sent, field by field.
    for (const [k, v] of Object.entries(request)) {
      const got = build?.intent?.[k];
      const want = k === 'payee' ? v : (typeof v === 'number' ? v : String(v));
      if (k === 'payee') {
        if (got?.kind !== v.kind || (v.address && got?.address !== v.address)) fail('build payee differs from the request');
      } else if ((typeof got === 'number' ? got : String(got)) !== want) fail(`build ${k} differs from the request`);
    }

    const allowed = new Set(KINDS[kind].map((n) => P[n]));
    const ata = (owner, mint, tokenProgram) => PublicKey.findProgramAddressSync(
      [new PublicKey(owner).toBuffer(), new PublicKey(tokenProgram).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(P.associatedToken))[0].toBase58();
    const coinPda = (mint) => PublicKey.findProgramAddressSync([new TextEncoder().encode('coin-authority'), new PublicKey(mint).toBuffer()], new PublicKey(P.vault))[0].toBase58();
    const wxmr = params.mints.wxmr.mint, wsol = params.mints.wsol.mint;
    const caps = kind === 'trade' ? params.tradeComputeCaps : params.computeCaps;
    if (!caps) throw new Error('params has no compute caps for this kind');
    if (!Array.isArray(build?.transactions) || build.transactions.length !== 1) fail('expected exactly one transaction per build');

    for (const t of build?.transactions ?? []) {
      let tx;
      try { tx = VersionedTransaction.deserialize(fromB64(t.transaction)); } catch { fail('transaction does not decode'); continue; }
      result.transactions.push(tx);
      const m = tx.message;
      if (tx.version !== 0) fail('not a v0 transaction');
      if (!tx.signatures.every((s) => s.every((x) => x === 0))) fail('transaction arrived already signed');
      const staticKeys = m.staticAccountKeys.map((k) => k.toBase58());
      const required = staticKeys.slice(0, m.header.numRequiredSignatures);
      const wantSigners = kind === 'launch' ? [wallet, request.mint] : [wallet];
      if (staticKeys[0] !== wallet) fail('fee payer is not your wallet');
      if (!same(required, wantSigners) || !same(t.signers ?? [], wantSigners)) fail(`signers must be exactly ${wantSigners.join(', ')}`);

      let tables = [];
      if (m.addressTableLookups.length) {
        if (!connection) { fail('this transaction uses lookup tables; pass a connection so they are read from chain'); continue; }
        tables = await Promise.all(m.addressTableLookups.map(async (l) => (await connection.getAddressLookupTable(l.accountKey)).value));
        if (tables.some((x) => !x)) { fail('a lookup table is missing on chain'); continue; }
      }
      const ixs = TransactionMessage.decompile(m, { addressLookupTableAccounts: tables }).instructions;
      const key = (ix, i) => ix.keys[i]?.pubkey.toBase58();

      let unitLimit = null, unitPrice = null, jupiter = 0, feeTransfers = 0, pumpIxs = 0;
      const vaultTags = [];
      const claimOwners = kind === 'claim' ? new Set([coinPda(request.mint), ...(build.expected?.payouts ?? []).map((p) => p.owner)]) : new Set();
      for (const ix of ixs) {
        const program = ix.programId.toBase58();
        const d = Uint8Array.from(ix.data);
        if (!allowed.has(program)) { fail(`program ${program} is not expected in a ${kind} build`); continue; }
        for (const k of ix.keys) if (k.isSigner && !wantSigners.includes(k.pubkey.toBase58())) fail('an instruction asks for an extra signer');
        if (program === P.computeBudget) {
          if (d[0] === 2 && d.length === 5 && unitLimit === null) unitLimit = u32(d, 1);
          else if (d[0] === 3 && d.length === 9 && unitPrice === null) unitPrice = u64(d, 1);
          else fail('unexpected compute budget instruction');
        } else if (program === P.system) {
          if (d.length !== 12 || u32(d, 0) !== 2 || key(ix, 0) !== wallet) { fail('unexpected system instruction'); continue; }
          const to = key(ix, 1), lamports = u64(d, 4);
          if (kind === 'launch' && to === params.accounts.treasury && lamports === BigInt(params.fees.launchFeeLamports)) feeTransfers++;
          else if (kind === 'trade' && to === ata(wallet, wsol, P.token)) { /* wrapping your own SOL */ }
          else fail(`SOL transfer of ${lamports} lamports to ${to} is not expected`);
        } else if (program === P.associatedToken) {
          const tag = d.length === 0 ? 0 : d.length === 1 ? d[0] : -1;
          const [payer, account, owner, mint, , tokenProgram] = [0, 1, 2, 3, 4, 5].map((i) => key(ix, i));
          const ownerOk = kind === 'trade' ? owner === wallet : claimOwners.has(owner);
          if (![0, 1].includes(tag) || (kind === 'claim' && tag !== 1) || payer !== wallet || !ownerOk || ![P.token, P.token2022].includes(tokenProgram) || account !== ata(owner, mint, tokenProgram)) fail('unexpected token-account creation');
        } else if (program === P.token) {
          const wsolAta = ata(wallet, wsol, P.token);
          const ok = (d.length === 1 && d[0] === 17 && key(ix, 0) === wsolAta) || (d.length === 1 && d[0] === 9 && key(ix, 0) === wsolAta && key(ix, 1) === wallet && key(ix, 2) === wallet);
          if (!ok) fail('unexpected token instruction (approval, transfer, authority change or close)');
        } else if (program === P.jupiter) {
          jupiter++;
          if (hex(d.subarray(0, 8)) !== JUP_ROUTE_V2 || d.length < 26) { fail('unrecognized Jupiter instruction; amount and slippage cannot be confirmed'); continue; }
          const inAmount = u64(d, 8), quotedOut = u64(d, 16), slippage = u16(d, 24);
          if (String(inAmount) !== String(request.amount)) fail('swap input amount differs from your request');
          if (slippage > Number(request.slippageBps ?? 100)) fail('swap slippage is above your request');
          if (String(quotedOut) !== String(build.expected?.outAmount)) fail('swap quoted output differs from the build');
          const onChainMin = (quotedOut * BigInt(10_000 - slippage)) / 10_000n;
          if (onChainMin < BigInt(build.expected?.minOut ?? 0) - 1n) fail('on-chain minimum output is below the build\'s minimum');
        } else if (program === P.vault) {
          vaultTags.push(d[0]);
          if (kind === 'launch') {
            const payee = request.payee?.kind === 'wallet' ? request.payee.address : wallet;
            if (d[0] !== 4 || d.length !== 34 || key(ix, 0) !== coinPda(request.mint) || key(ix, 1) !== request.mint || key(ix, 2) !== wallet) fail('vault register_coin does not match your coin');
            else if (new PublicKey(d.subarray(1, 33)).toBase58() !== payee) fail('vault register_coin records a different payee');
          } else if (kind === 'claim') {
            const coin = coinPda(request.mint);
            if (d[0] === 7) { if (key(ix, 0) !== coin || key(ix, 9) !== P.pump) fail('vault collect is not for your coin'); }
            else if (d[0] === 6) {
              const payouts = build.expected?.payouts ?? [];
              const dests = BUCKETS.map((b) => { const p = payouts.find((x) => x.bucket === b); return p ? ata(p.owner, wxmr, P.token) : null; });
              if (key(ix, 0) !== params.accounts.vaultConfig || key(ix, 1) !== coin || key(ix, 3) !== wxmr) fail('vault distribute is not for your coin');
              if (!BUCKETS.every((_, i) => dests[i] && key(ix, 4 + i) === dests[i])) fail('vault distribute pays accounts other than the listed payouts');
            } else fail('unexpected vault instruction');
          }
        } else if (program === P.pump) {
          pumpIxs++;
          if (kind === 'launch' && !ix.keys.some((k) => k.pubkey.toBase58() === request.mint && k.isSigner)) fail('pump create is not for your mint');
          if (kind === 'claim') {
            // Only pump's permissionless sweep_creator_fee, for this coin, into the coin PDA's creator vault, before collect.
            const vault = PublicKey.findProgramAddressSync([new TextEncoder().encode('creator-vault'), new PublicKey(coinPda(request.mint)).toBuffer()], new PublicKey(P.pump))[0].toBase58();
            if (hex(d) !== SWEEP_CREATOR_FEE || key(ix, 0) !== wallet || key(ix, 2) !== request.mint || key(ix, 3) !== wxmr || key(ix, 9) !== vault) fail('pump instruction in a claim is not the creator-fee sweep for your coin');
            if (vaultTags.length) fail('the creator-fee sweep must come before collect');
          }
        }
      }
      if (unitLimit === null || unitPrice === null) fail('compute budget must be explicit');
      else {
        if (unitLimit > caps.maxUnitLimit || unitPrice > BigInt(caps.maxMicroLamportsPerUnit)) fail('compute budget above the published caps');
        if (caps.maxPriorityLamports != null && (BigInt(unitLimit) * unitPrice) / 1_000_000n > BigInt(caps.maxPriorityLamports)) fail('priority fee above the published cap');
      }
      if (kind === 'launch' && (feeTransfers !== 1 || pumpIxs !== 1 || !same(vaultTags, [4]))) fail('launch must be one pump create, one register_coin and one launch-fee transfer');
      if (kind === 'trade' && jupiter !== 1) fail('trade must contain exactly one Jupiter swap');
      if (kind === 'claim' && !(same(vaultTags, [6]) || same(vaultTags, [7, 6]))) fail('claim must be [sweep, collect,] distribute');
      if (kind === 'claim' && (pumpIxs > 1 || (pumpIxs === 1 && !same(vaultTags, [7, 6])))) fail('a creator-fee sweep must be followed by collect');

      if (connection && !problems.length) await chainChecks({ kind, tx, t, request, build, params, web3, connection, ata, coinPda, fail });
    }
  } catch (e) {
    fail(`verify could not run: ${e?.message ?? e}`);
  }
  result.ok = problems.length === 0;
  if (result.ok) VERIFIED.set(result, result.transactions.map((tx) => tx.message.serialize()));
  return result;
}

async function chainChecks({ kind, tx, request, build, params, web3, connection, ata, coinPda, fail }) {
  const { PublicKey } = web3;
  const P = params.programs, wallet = request.wallet, wxmr = params.mints.wxmr.mint;
  if (kind === 'claim') {
    const [cfg, rec] = await connection.getMultipleAccountsInfo([new PublicKey(params.accounts.vaultConfig), new PublicKey(coinPda(request.mint))]);
    if (!cfg || cfg.owner.toBase58() !== P.vault || !rec || rec.owner.toBase58() !== P.vault) return fail('vault config or coin record not found on chain');
    const k = (d, o) => new PublicKey(d.subarray(o, o + 32)).toBase58();
    const owners = { deployer: k(rec.data, 32), liquidity: k(cfg.data, 40), buyback: k(cfg.data, 72), platform: k(cfg.data, 104) };
    for (const p of build.expected?.payouts ?? []) if (owners[p.bucket] !== p.owner) fail(`the ${p.bucket} payout owner is not the one recorded on chain`);
  }
  if (kind === 'feesPush') return; // pump.fun only pays its configured shareholders; nothing of yours moves
  const watch = [wallet];
  let curve = null, inAcct = null, outAcct = null;
  if (kind === 'launch') {
    curve = PublicKey.findProgramAddressSync([new TextEncoder().encode('bonding-curve'), new PublicKey(request.mint).toBuffer()], new PublicKey(P.pump))[0].toBase58();
    watch.push(curve, coinPda(request.mint));
  } else if (kind === 'claim') {
    for (const p of build.expected?.payouts ?? []) watch.push(ata(p.owner, wxmr, P.token));
  } else if (kind === 'trade') {
    const { inputMint, outputMint } = build.expected ?? {};
    const prog = async (mint) => (await connection.getAccountInfo(new PublicKey(mint)))?.owner.toBase58();
    if (inputMint !== params.mints.wsol.mint) { inAcct = ata(wallet, inputMint, await prog(inputMint)); watch.push(inAcct); }
    if (outputMint !== params.mints.wsol.mint) { outAcct = ata(wallet, outputMint, await prog(outputMint)); watch.push(outAcct); }
  }
  const before = await connection.getMultipleAccountsInfo(watch.map((a) => new PublicKey(a)));
  const sim = await connection.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed', accounts: { encoding: 'base64', addresses: watch } });
  const v = sim?.value;
  if (!v || v.err) return fail(`simulation failed: ${JSON.stringify(v?.err ?? 'no result').slice(0, 160)}`);
  if (!Array.isArray(v.accounts) || v.accounts.length !== watch.length) return fail('simulation did not return every watched account');
  const data = (i) => (v.accounts[i] ? fromB64(v.accounts[i].data[0]) : null);
  const amount = (bytes) => (bytes && bytes.length >= 72 ? u64(bytes, 64) : 0n);
  if (kind === 'launch') {
    const c = data(1);
    if (!c || v.accounts[1].owner !== P.pump || c.length < 123) return fail('simulation did not create the pump curve');
    if (new PublicKey(c.subarray(49, 81)).toBase58() !== coinPda(request.mint)) fail('simulated coin creator is not the vault PDA');
    if (new PublicKey(c.subarray(83, 115)).toBase58() !== wxmr) fail('simulated quote is not wXMR');
    if (u64(c, 115) !== BigInt(params.fees.creatorFeeBps)) fail('simulated creator fee differs from /params');
    if (v.accounts[2]?.owner !== P.vault) fail('simulation did not register the coin with the vault');
  } else if (kind === 'claim') {
    (build.expected?.payouts ?? []).forEach((p, i) => {
      const delta = amount(data(1 + i)) - amount(before[1 + i]?.data);
      if (String(delta) !== String(p.amount)) fail(`simulated ${p.bucket} payout differs from the build`);
    });
  } else if (kind === 'trade') {
    let i = 1;
    if (inAcct) { const spent = amount(before[i]?.data) - amount(data(i)); if (spent > BigInt(request.amount)) fail('simulation spends more than your amount'); i++; }
    if (outAcct) { const got = amount(data(i)) - amount(before[i]?.data); if (got < BigInt(build.expected.minOut)) fail('simulated output is below the minimum'); }
  }
}

/**
 * Sign a verified build. `wallet` is a wallet-adapter object ({ publicKey, signTransaction })
 * or a web3 Keypair. `extraSigners` (launch: your mint Keypair) sign after the wallet.
 * Refuses unless verify() passed on these bytes, and refuses if the wallet changed the message.
 * @returns {Promise<import('@solana/web3.js').VersionedTransaction[]>}
 */
export async function signBuild(verified, wallet, extraSigners = []) {
  const bytes = VERIFIED.get(verified);
  if (!verified?.ok || !bytes) throw new SignRefused('verify() did not pass for this build. Nothing was signed.');
  const out = [];
  for (let i = 0; i < verified.transactions.length; i++) {
    let tx = verified.transactions[i];
    if (!same(Array.from(tx.message.serialize()), Array.from(bytes[i]))) throw new SignRefused('transaction changed after verify(). Nothing was signed.');
    if (typeof wallet?.signTransaction === 'function') tx = await wallet.signTransaction(tx);
    else if (wallet?.secretKey) tx.sign([wallet]);
    else throw new SignRefused('wallet must have signTransaction() or be a Keypair.');
    if (!same(Array.from(tx.message.serialize()), Array.from(bytes[i]))) throw new SignRefused('the wallet modified the transaction while signing. Nothing else was signed; do not send it.');
    if (extraSigners.length) tx.sign(extraSigners);
    out.push(tx);
  }
  return out;
}

/**
 * Send through YOUR connection and wait for confirmation by polling (no websocket).
 * Resolves with the signature, rejects on error or once the blockhash expired.
 */
export async function sendAndConfirm(connection, tx, lastValidBlockHeight, { intervalMs = 2000, timeoutMs = 90_000 } = {}) {
  const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3, preflightCommitment: 'confirmed' });
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const st = (await connection.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error(`Transaction failed on chain: ${JSON.stringify(st.err)}`);
    if (st && ['confirmed', 'finalized'].includes(st.confirmationStatus)) return sig;
    if ((await connection.getBlockHeight('confirmed')) > lastValidBlockHeight) throw new Error(`Blockhash expired before ${sig} confirmed. Check its status before retrying.`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${sig}. Check its status before retrying.`);
}
