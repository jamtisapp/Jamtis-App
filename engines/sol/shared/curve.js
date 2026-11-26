import {PublicKey} from '@solana/web3.js';

/**
 * Quote mint stored on a pump bonding curve (BondingCurve layout: quote mint at 83..115),
 * or null when the account is missing, not owned by pump, or too short to carry one.
 * info: an AccountInfo with owner (PublicKey) and data (Buffer/Uint8Array).
 */
export function curveQuoteMint(info,pumpProgramId){
 if(!info||!info.owner||!new PublicKey(info.owner).equals(new PublicKey(pumpProgramId)))return null;
 const data=info.data;if(!data||data.length<115)return null;
 return new PublicKey(data.subarray?data.subarray(83,115):data.slice(83,115)).toBase58();
}
