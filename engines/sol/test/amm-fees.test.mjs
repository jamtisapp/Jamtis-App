import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PUMP_SDK, ammCreatorVaultPda, PUMP_AMM_EVENT_AUTHORITY_PDA } from "pump-sdk-v4";
import { GLOBAL_CONFIG_PDA, coinCreatorVaultAuthorityPda } from "@pump-fun/pump-swap-sdk";
import {
  decodePool, creatorVault, sweepCreatorFeeIx, collectCoinCreatorFeeIx, ammCollectToVault,
  PUMP_AMM_GLOBAL_CONFIG, PUMP_AMM_EVENT_AUTHORITY, COLLECT_COIN_CREATOR_FEE,
} from "../shared/amm-fees.js";
import { coinAuthority } from "../shared/vault.js";
import { VAULT } from "../shared/fees.js";

// The $MONEROCHAN pool account, read from mainnet on 2026-10-11 (public data).
const POOL = new PublicKey("CbwvedazheCNb1foNak2HA1vW1wPDqFUFQurgHvV7Tgp");
const poolBytes = Buffer.from(readFileSync(new URL("./fixtures/monerochan-pool.b64", import.meta.url), "utf8").trim(), "base64");
const payer = Keypair.generate().publicKey;

const sameIx = (a, b) => {
  assert.ok(a.programId.equals(b.programId), "program");
  assert.deepEqual(Buffer.from(a.data), Buffer.from(b.data), "data");
  assert.equal(a.keys.length, b.keys.length, "account count");
  a.keys.forEach((k, i) => {
    assert.ok(k.pubkey.equals(b.keys[i].pubkey), `account ${i}: ${k.pubkey.toBase58()} != ${b.keys[i].pubkey.toBase58()}`);
    assert.equal(k.isSigner, b.keys[i].isSigner, `account ${i} signer`);
    assert.equal(k.isWritable, b.keys[i].isWritable, `account ${i} writable`);
  });
};

test("the pool decoder reads the live $MONEROCHAN pool correctly", () => {
  const p = decodePool(poolBytes);
  assert.equal(poolBytes.length, 301);
  assert.equal(p.baseMint.toBase58(), "87sezD3dkRJfmVtJfFivMKTjd4afSDahTjq664Yapump");
  assert.equal(p.quoteMint.toBase58(), "WXMRyRZhsa19ety5erZhHg4N3xj3EVN92u94422teJp");
  assert.equal(p.creatorFeeBps, 200n);
  assert.equal(typeof p.creatorFees, "bigint");
  assert.equal(decodePool(Buffer.alloc(100)), null, "a short account is refused, not misread");
});

test("derived PDAs match both official pump SDKs", () => {
  const p = decodePool(poolBytes);
  assert.ok(PUMP_AMM_GLOBAL_CONFIG.equals(GLOBAL_CONFIG_PDA));
  assert.ok(PUMP_AMM_EVENT_AUTHORITY.equals(PUMP_AMM_EVENT_AUTHORITY_PDA));
  const v = creatorVault(p.coinCreator, p.quoteMint);
  assert.ok(v.authority.equals(ammCreatorVaultPda(p.coinCreator)));
  assert.ok(v.authority.equals(coinCreatorVaultAuthorityPda(p.coinCreator)));
});

test("the hand-encoded sweep is byte-identical to pump-sdk 4.0.0's", async () => {
  const p = decodePool(poolBytes);
  const official = await PUMP_SDK.sweepPoolCreatorFeeInstruction({ payer, mint: p.baseMint, coinCreator: p.coinCreator, quoteMint: p.quoteMint, quoteTokenProgram: TOKEN_PROGRAM_ID });
  const mine = sweepCreatorFeeIx({ payer, pool: POOL, quoteMint: p.quoteMint, poolQuoteTokenAccount: p.poolQuoteTokenAccount, coinCreator: p.coinCreator });
  sameIx(mine, official);
});

test("collect pays only the coin creator's ATA and nobody signs", () => {
  const p = decodePool(poolBytes);
  const dest = getAssociatedTokenAddressSync(p.quoteMint, p.coinCreator, true);
  const ix = collectCoinCreatorFeeIx({ coinCreator: p.coinCreator, quoteMint: p.quoteMint, destination: dest });
  assert.deepEqual(Buffer.from(ix.data), COLLECT_COIN_CREATOR_FEE);
  assert.equal(ix.keys.length, 8);
  assert.ok(ix.keys.every((k) => !k.isSigner), "permissionless: no signer at all");
  assert.ok(ix.keys[5].pubkey.equals(dest));
  assert.deepEqual(ix.keys.filter((k) => k.isWritable).map((k) => k.pubkey.toBase58()), [creatorVault(p.coinCreator, p.quoteMint).ata.toBase58(), dest.toBase58()]);
});

test("ammCollectToVault refuses a pool whose fees do not belong to the splitter", () => {
  // The $MONEROCHAN pool's coin_creator is a wallet, not a vault coin PDA, so the
  // builder must refuse rather than offer a claim the splitter cannot make.
  const auth = coinAuthority(VAULT.programId, decodePool(poolBytes).baseMint);
  assert.throws(() => ammCollectToVault({ payer, poolAddress: POOL, poolData: poolBytes, coinAuthority: auth }), /belong to/);
});

test("ammCollectToVault builds ATA + sweep + collect into the coin PDA when it owns the pool", () => {
  const original = decodePool(poolBytes);
  const auth = coinAuthority(VAULT.programId, original.baseMint);
  // Same pool, with coin_creator rewritten to the vault's coin PDA: the shape every
  // pad coin will have after graduation.
  const patched = Buffer.from(poolBytes);
  auth.toBuffer().copy(patched, 211);
  const r = ammCollectToVault({ payer, poolAddress: POOL, poolData: patched, coinAuthority: auth });
  assert.equal(r.instructions.length, 3);
  assert.ok(r.destination.equals(getAssociatedTokenAddressSync(original.quoteMint, auth, true)), "lands in the coin PDA's own ATA, the one distribute splits");
  const collect = r.instructions[2];
  assert.ok(collect.keys[2].pubkey.equals(auth));
  assert.ok(collect.keys[5].pubkey.equals(r.destination));
  // The only signer in the whole bundle is the payer of rent and fees.
  const signers = new Set(r.instructions.flatMap((ix) => ix.keys.filter((k) => k.isSigner).map((k) => k.pubkey.toBase58())));
  assert.deepEqual([...signers], [payer.toBase58()]);
});
