import type { Build, Params } from './index.js';

export declare class SignRefused extends Error {}

export interface VerifyResult {
  ok: boolean;
  problems: string[];
  /** Decoded transactions (web3.js VersionedTransaction). */
  transactions: any[];
}

export declare function verify(build: Build, o: {
  kind: 'launch' | 'trade' | 'claim' | 'feesPush';
  request: Record<string, unknown> & { wallet: string };
  params: Params;
  web3: any;
  connection?: any;
}): Promise<VerifyResult>;

export declare function signBuild(verified: VerifyResult, wallet: any, extraSigners?: any[]): Promise<any[]>;

export declare function sendAndConfirm(connection: any, tx: any, lastValidBlockHeight: number, o?: { intervalMs?: number; timeoutMs?: number }): Promise<string>;
