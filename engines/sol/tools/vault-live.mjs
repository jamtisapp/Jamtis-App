// Live test of the mcp-vault program against a local validator.
// Run: bash tools/vault-validator.sh  (in WSL), then  node tools/vault-live.mjs
//
// Proves on a real runtime what the Rust unit tests cannot: PDA creation, the
// PDA signing the token transfers, the wallet and payee checks, and the delay.
import {
  ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  sendAndConfirmTransaction, LAMPORTS_PER_SOL,
} from '@solana/web3.js';
import {
  createMint, getOrCreateAssociatedTokenAccount, mintTo, getAccount, TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import { readFileSync } from 'node:fs';
import { registerCoinIx, resolvePayee, coinAuthority, PAYEE_KIND } from '../shared/vault.js';

const RPC = 'http://127.0.0.1:8899';
const conn = new Connection(RPC, 'confirmed');
const kp = JSON.parse(readFileSync(new URL('../target/deploy/mcp_vault-keypair.json', import.meta.url)));
const PROGRAM = Keypair.fromSecretKey(Uint8Array.from(kp)).publicKey;

const ERR = ['NotAdmin', 'AlreadyInitialised', 'NotConfig', 'NotInitialised', 'SplitDoesNotAddUp',
  'DeployerFloorBreached', 'LiquidityFloorBreached', 'PlatformCeilingBreached', 'ChangeNotYetEffective',
  'NotThisCoin', 'MintMismatch', 'WrongPayee', 'WrongWallet', 'PayeeIsPermanent', 'BadPayeeKind',
  'BadAccount', 'BadArgument', 'NothingToDistribute', 'Overflow'];

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); };

const pda = (seeds) => PublicKey.findProgramAddressSync(seeds, PROGRAM)[0];
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const ix = (tag, keys, data = Buffer.alloc(0)) => new TransactionInstruction({
  programId: PROGRAM, keys, data: Buffer.concat([Buffer.from([tag]), data]),
});
const send = (signers, ...ixs) => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), signers, { commitment: 'confirmed' });
async function expectErr(name, want, signers, ...ixs) {
  try { await send(signers, ...ixs); ok(name, false, 'transaction succeeded but should have failed'); }
  catch (e) {
    const logs = (e.logs || e.transactionLogs || []).join('\n') + String(e.message);
    const m = /custom program error: 0x([0-9a-f]+)/i.exec(logs);
    const got = m ? ERR[parseInt(m[1], 16)] : 'non-custom';
    ok(name, got === want, `expected ${want}, got ${got}`);
  }
}
const w = (k, s = false, wr = false) => ({ pubkey: k, isSigner: s, isWritable: wr });

// The validator loads the program as upgradeable with this key as its upgrade
// authority (tools/vault-validator.sh), so init's authority check is real.
const admin = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(new URL('../target/test-upgrade-authority.json', import.meta.url)))));
await conn.confirmTransaction(await conn.requestAirdrop(admin.publicKey, 20 * LAMPORTS_PER_SOL));
const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const programData = PublicKey.findProgramAddressSync([PROGRAM.toBuffer()], LOADER)[0];

const liq = Keypair.generate(), buy = Keypair.generate(), plat = Keypair.generate();
const deployer = Keypair.generate();
await conn.confirmTransaction(await conn.requestAirdrop(deployer.publicKey, LAMPORTS_PER_SOL));

// Quote mint standing in for wXMR: 12 decimals, same as the real one.
const quote = await createMint(conn, admin, admin.publicKey, null, 12);

/* ---- init ---- */
const config = pda([Buffer.from('config')]);
const walletsBuf = Buffer.concat([liq.publicKey.toBuffer(), buy.publicKey.toBuffer(), plat.publicKey.toBuffer()]);
const initKeys = (signer) => [w(config, false, true), w(signer, true, true), w(SystemProgram.programId), w(programData)];
// A stranger racing to set up the config with their own wallets must be refused.
const stranger = Keypair.generate();
await conn.confirmTransaction(await conn.requestAirdrop(stranger.publicKey, LAMPORTS_PER_SOL));
await expectErr('only the upgrade authority can set up the config', 'NotAdmin', [stranger], ix(1, initKeys(stranger.publicKey), walletsBuf));
await send([admin], ix(1, initKeys(admin.publicKey), walletsBuf));
const cfgInfo = await conn.getAccountInfo(config);
ok('init creates the config PDA, owned by the program', cfgInfo && cfgInfo.owner.equals(PROGRAM));
ok('config starts at 80/50/50/20', cfgInfo && [32, 34, 36, 38].map((o) => cfgInfo.data.readUInt16LE(o)).join('/') === '80/50/50/20');
// A compute-budget ix makes this a distinct transaction, so the runtime's
// duplicate-signature check cannot reject it before the program's own guard runs.
await expectErr('init cannot run twice', 'AlreadyInitialised', [admin],
  ComputeBudgetProgram.setComputeUnitLimit({ units: 200_001 }), ix(1, initKeys(admin.publicKey), walletsBuf));

/* ---- register_coin ---- */
const coinMint = Keypair.generate(); // the new coin's mint key, which signs at launch
const coin = pda([Buffer.from('coin-authority'), coinMint.publicKey.toBuffer()]);
const regKeys = [w(coin, false, true), w(coinMint.publicKey, true), w(admin.publicKey, true, true), w(SystemProgram.programId)];
// Built by the SAME encoder the create page uses, so this proves the site's bytes.
ok('the site derives the same coin PDA', coinAuthority(PROGRAM, coinMint.publicKey).equals(coin));
const choice = resolvePayee({ kind: 'wallet', address: deployer.publicKey.toBase58() }, admin.publicKey);
ok('resolvePayee maps another wallet to kind Wallet', choice.kind === PAYEE_KIND.wallet && choice.payee.equals(deployer.publicKey));
await send([admin, coinMint], registerCoinIx({ programId: PROGRAM, mint: coinMint.publicKey, payer: admin.publicKey, ...choice }));
const coinInfo = await conn.getAccountInfo(coin);
ok('register_coin creates the coin PDA with the payee', coinInfo && Buffer.from(coinInfo.data.subarray(32, 64)).equals(deployer.publicKey.toBuffer()));
await expectErr('a coin cannot be registered twice', 'AlreadyInitialised', [admin, coinMint],
  ix(4, regKeys, Buffer.concat([deployer.publicKey.toBuffer(), Buffer.from([0])])));
try {
  await send([admin], ix(4, [w(coin, false, true), w(coinMint.publicKey), w(admin.publicKey, true, true), w(SystemProgram.programId)],
    Buffer.concat([admin.publicKey.toBuffer(), Buffer.from([0])])));
  ok('register refuses without the mint signature', false);
} catch { ok('register refuses without the mint signature', true); }

/* ---- distribute ---- */
const fee = await getOrCreateAssociatedTokenAccount(conn, admin, quote, coin, true);
const ata = async (owner) => (await getOrCreateAssociatedTokenAccount(conn, admin, quote, owner)).address;
const payeeT = await ata(deployer.publicKey), liqT = await ata(liq.publicKey), buyT = await ata(buy.publicKey), platT = await ata(plat.publicKey);
const FEE = 1_000_000_000n; // pretend pump.fun paid this much creator fee
await mintTo(conn, admin, quote, fee.address, admin, FEE);

const distKeys = (dest) => [w(config), w(coin), w(fee.address, false, true), w(quote),
  ...dest.map((d) => w(d, false, true)), w(TOKEN_PROGRAM_ID)];

// An attacker swapping in their own token account for the platform slice.
const thief = Keypair.generate();
const thiefT = await ata(thief.publicKey);
await expectErr('distribute refuses a destination the config does not name', 'WrongWallet', [admin],
  ix(6, distKeys([payeeT, liqT, buyT, thiefT])));
await expectErr('distribute refuses a deployer account that is not the payee', 'WrongPayee', [admin],
  ix(6, distKeys([thiefT, liqT, buyT, platT])));

await send([admin], ix(6, distKeys([payeeT, liqT, buyT, platT])));
const bal = async (a) => (await getAccount(conn, a)).amount;
const got = [await bal(payeeT), await bal(liqT), await bal(buyT), await bal(platT)];
ok('the PDA signed and the fee split 40/25/25/10', got.join(',') === '400000000,250000000,250000000,100000000', got.join(','));
ok('the fee account is empty afterwards', (await bal(fee.address)) === 0n);
await expectErr('distribute with nothing in the fee account is refused', 'NothingToDistribute', [admin],
  ix(6, distKeys([payeeT, liqT, buyT, platT])));

/* ---- set_payee ---- */
const newPayee = Keypair.generate();
await expectErr('only the current payee can redirect the share', 'WrongPayee', [admin],
  ix(5, [w(coin, false, true), w(admin.publicKey, true)], Buffer.concat([admin.publicKey.toBuffer(), Buffer.from([0])])));
await send([deployer], ix(5, [w(coin, false, true), w(deployer.publicKey, true)], Buffer.concat([newPayee.publicKey.toBuffer(), Buffer.from([1])])));
const after = await conn.getAccountInfo(coin);
ok('the payee redirected to holders', Buffer.from(after.data.subarray(32, 64)).equals(newPayee.publicKey.toBuffer()) && after.data[64] === 1);
await conn.confirmTransaction(await conn.requestAirdrop(newPayee.publicKey, LAMPORTS_PER_SOL));
await expectErr('once it is holder rewards, it is permanent', 'PayeeIsPermanent', [newPayee],
  ix(5, [w(coin, false, true), w(newPayee.publicKey, true)], Buffer.concat([deployer.publicKey.toBuffer(), Buffer.from([0])])));

/* ---- propose / apply ---- */
const proposal = (d, l, b, p) => Buffer.concat([u16(d), u16(l), u16(b), u16(p), walletsBuf]);
await expectErr('the deployer floor cannot be lowered, even by the admin', 'DeployerFloorBreached', [admin],
  ix(2, [w(config, false, true), w(admin.publicKey, true)], proposal(0, 100, 60, 40)));
await expectErr('a non-admin cannot propose', 'NotAdmin', [deployer],
  ix(2, [w(config, false, true), w(deployer.publicKey, true)], proposal(80, 60, 40, 20)));
await send([admin], ix(2, [w(config, false, true), w(admin.publicKey, true)], proposal(80, 60, 40, 20)));
await expectErr('a valid change still waits 48 hours', 'ChangeNotYetEffective', [admin], ix(3, [w(config, false, true)]));
const cfgNow = await conn.getAccountInfo(config);
ok('the live split did not change yet', [32, 34, 36, 38].map((o) => cfgNow.data.readUInt16LE(o)).join('/') === '80/50/50/20');

/* ---- set_admin: hand admin to a multisig ---- */
const multisig = Keypair.generate();
await conn.confirmTransaction(await conn.requestAirdrop(multisig.publicKey, LAMPORTS_PER_SOL));
await expectErr('a non-admin cannot hand over admin', 'NotAdmin', [deployer],
  ix(8, [w(config, false, true), w(deployer.publicKey, true)], deployer.publicKey.toBuffer()));
await send([admin], ix(8, [w(config, false, true), w(admin.publicKey, true)], multisig.publicKey.toBuffer()));
const handed = await conn.getAccountInfo(config);
ok('admin is now the multisig', Buffer.from(handed.data.subarray(0, 32)).equals(multisig.publicKey.toBuffer()));
await expectErr('the old admin lost its power', 'NotAdmin', [admin],
  ComputeBudgetProgram.setComputeUnitLimit({ units: 200_002 }), ix(8, [w(config, false, true), w(admin.publicKey, true)], admin.publicKey.toBuffer()));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
