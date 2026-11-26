// SPDX-License-Identifier: MIT
// Copyright (c) Sapling. Derived from core/src/cosign.ts in @saplingcash/sdk@0.1.0.
import { ed25519 } from '@noble/curves/ed25519';

export function sameBytes(a,b){return a.length===b.length&&a.every((value,i)=>value===b[i]);}

/** Wallet first, mint key second. Never co-sign a different message. */
export function cosignAfterWallet(built,fromWallet,wallet,keypairs=[]){
  const message=fromWallet.message.serialize();
  if(!sameBytes(message,built.message.serialize()))throw new Error('The wallet changed the transaction. Review a fresh transaction; nothing was sent.');
  const signers=fromWallet.message.staticAccountKeys.slice(0,fromWallet.message.header.numRequiredSignatures);
  const at=signers.findIndex(k=>k.equals(wallet));
  if(at<0)throw new Error('The connected wallet is not a signer. Nothing was sent.');
  const signature=fromWallet.signatures[at];
  if(!signature||signature.every(b=>b===0)||!ed25519.verify(signature,message,wallet.toBytes()))throw new Error('The wallet signature is missing or invalid. Nothing was sent.');
  for(const key of keypairs)if(!signers.some(s=>s.equals(key.publicKey)))throw new Error('Unexpected mint signer. Nothing was sent.');
  if(keypairs.length)fromWallet.sign(keypairs);
  return fromWallet;
}
