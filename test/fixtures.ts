import { ParsedTxLike } from "../src/parser";

export const WALLET = "Wa11et1111111111111111111111111111111111111";
export const POOL = "Poo1111111111111111111111111111111111111111";
export const MEME = "MeMe111111111111111111111111111111111111pump";
export const PUMP = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
export const JUP = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
export const WSOL = "So11111111111111111111111111111111111111112";

/** Wallet pays 1.002 SOL (+5000 lamport fee) on pump.fun and receives 1,000,000 MEME (6 decimals). */
export function pumpBuy(): ParsedTxLike {
  return {
    slot: 100, blockTime: 1_700_000_000,
    transaction: { signatures: ["sigBuy"], message: { accountKeys: [{ pubkey: WALLET, signer: true }, { pubkey: POOL }, { pubkey: PUMP }] } },
    meta: {
      err: null, fee: 5000,
      preBalances: [5_000_000_000, 0, 1], postBalances: [5_000_000_000 - 1_002_000_000 - 5000, 0, 1],
      preTokenBalances: [{ accountIndex: 1, mint: MEME, owner: POOL, uiTokenAmount: { amount: "900000000000", decimals: 6 } }],
      postTokenBalances: [
        { accountIndex: 1, mint: MEME, owner: POOL, uiTokenAmount: { amount: "899000000000", decimals: 6 } },
        { accountIndex: 3, mint: MEME, owner: WALLET, uiTokenAmount: { amount: "1000000000000", decimals: 6 } },
      ],
      logMessages: [`Program ${PUMP} invoke [1]`, `Program ${PUMP} success`],
    },
  };
}

/** Wallet sells 500,000 MEME through Jupiter and receives 0.75 SOL as WSOL that gets unwrapped (native). */
export function jupSell(): ParsedTxLike {
  return {
    slot: 120, blockTime: 1_700_000_600,
    transaction: { signatures: ["sigSell"], message: { accountKeys: [{ pubkey: WALLET, signer: true }, { pubkey: JUP }] } },
    meta: {
      err: null, fee: 5000,
      preBalances: [4_000_000_000, 1], postBalances: [4_750_000_000 - 5000, 1],
      preTokenBalances: [{ accountIndex: 3, mint: MEME, owner: WALLET, uiTokenAmount: { amount: "1000000000000", decimals: 6 } }],
      postTokenBalances: [{ accountIndex: 3, mint: MEME, owner: WALLET, uiTokenAmount: { amount: "500000000000", decimals: 6 } }],
      logMessages: [`Program ${JUP} invoke [1]`, "Program whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc invoke [2]"],
    },
  };
}

/** Wallet receives an airdrop of MEME and pays only the fee: not a swap. */
export function airdrop(): ParsedTxLike {
  const t = pumpBuy();
  t.meta!.postBalances = [5_000_000_000 - 5000, 0, 1];
  t.meta!.logMessages = [];
  return t;
}
