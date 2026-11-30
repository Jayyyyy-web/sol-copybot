import { DEX_PROGRAMS, LAMPORTS_PER_SOL, QUOTE_MINTS, SOL_MINT, USDC_MINT, USDT_MINT } from "./constants";

/** Minimal shape of a jsonParsed transaction (getParsedTransaction) that we rely on. */
export interface TokenBalanceLike {
  accountIndex: number;
  mint: string;
  owner?: string;
  uiTokenAmount: { amount: string; decimals: number };
}
export interface ParsedTxLike {
  slot: number;
  blockTime?: number | null;
  transaction: {
    signatures: string[];
    message: { accountKeys: Array<{ pubkey: unknown; signer?: boolean } | string> };
  };
  meta: {
    err: unknown;
    fee: number;
    preBalances: number[];
    postBalances: number[];
    preTokenBalances?: TokenBalanceLike[] | null;
    postTokenBalances?: TokenBalanceLike[] | null;
    logMessages?: string[] | null;
  } | null;
}

export interface SwapEvent {
  signature: string;
  slot: number;
  blockTime: number | null;
  wallet: string;
  side: "buy" | "sell";
  mint: string;
  tokenAmount: number; // UI units, always positive
  tokenDecimals: number;
  quoteMint: string; // SOL_MINT / USDC / USDT
  quoteAmount: number; // UI units spent (buy) or received (sell), positive
  pricePerToken: number; // quote per token
  dex: string; // pumpfun / raydium-amm / jupiter / ... / unknown
  tokenBalanceAfter?: number; // wallet's balance of `mint` after this tx (UI units), for proportional sells
}

const keyStr = (k: { pubkey: unknown } | string): string => (typeof k === "string" ? k : String(k.pubkey));

/** Per-mint balance change (UI units) for token accounts owned by `owner`. */
export function tokenDeltas(meta: NonNullable<ParsedTxLike["meta"]>, owner: string): Map<string, { delta: number; decimals: number }> {
  const out = new Map<string, { raw: bigint; decimals: number }>();
  const add = (b: TokenBalanceLike, sign: 1n | -1n) => {
    if (b.owner !== owner) return;
    const cur = out.get(b.mint) || { raw: 0n, decimals: b.uiTokenAmount.decimals };
    cur.raw += sign * BigInt(b.uiTokenAmount.amount || "0");
    out.set(b.mint, cur);
  };
  for (const b of meta.preTokenBalances || []) add(b, -1n);
  for (const b of meta.postTokenBalances || []) add(b, 1n);
  const res = new Map<string, { delta: number; decimals: number }>();
  for (const [mint, v] of out) {
    if (v.raw !== 0n) res.set(mint, { delta: Number(v.raw) / 10 ** v.decimals, decimals: v.decimals });
  }
  return res;
}

/** Wallet's total balance of `mint` (UI units) after the tx, from postTokenBalances. */
export function balanceAfter(meta: NonNullable<ParsedTxLike["meta"]>, owner: string, mint: string): number {
  let raw = 0n; let dec = 0;
  for (const b of meta.postTokenBalances || []) if (b.owner === owner && b.mint === mint) { raw += BigInt(b.uiTokenAmount.amount || "0"); dec = b.uiTokenAmount.decimals; }
  return Number(raw) / 10 ** dec;
}

export function detectDex(tx: ParsedTxLike): string {
  const seen = new Set<string>();
  for (const k of tx.transaction.message.accountKeys) seen.add(keyStr(k));
  for (const line of tx.meta?.logMessages || []) {
    const m = /^Program (\w+) invoke/.exec(line);
    if (m) seen.add(m[1]);
  }
  // Prefer the most specific venue: launchpads first, aggregator last.
  const order = ["pumpfun", "raydium-launchlab", "pumpswap", "raydium-amm", "raydium-cpmm", "raydium-clmm", "meteora-dlmm", "meteora-damm", "orca", "jupiter"];
  const found = [...seen].map((k) => DEX_PROGRAMS[k]).filter(Boolean);
  for (const name of order) if (found.includes(name)) return name;
  return "unknown";
}

/**
 * Turn a parsed transaction into a buy/sell event for `wallet`, or null if it is not a swap
 * (failed tx, plain transfer, airdrop, LP add, etc.). Works for pump.fun, Raydium, Jupiter and
 * anything else, because it only looks at balance changes.
 */
export function parseSwap(tx: ParsedTxLike, wallet: string, minQuoteAmount = 0): SwapEvent | null {
  const meta = tx.meta;
  if (!meta || meta.err) return null;
  const keys = tx.transaction.message.accountKeys.map(keyStr);
  const idx = keys.indexOf(wallet);
  if (idx < 0) return null;

  // Native SOL change; add the tx fee back if this wallet paid it so we measure the swap itself.
  let solDelta = (meta.postBalances[idx] - meta.preBalances[idx]) / LAMPORTS_PER_SOL;
  if (idx === 0) solDelta += meta.fee / LAMPORTS_PER_SOL;

  const deltas = tokenDeltas(meta, wallet);
  const wsol = deltas.get(SOL_MINT);
  if (wsol) solDelta += wsol.delta;

  const quoteChanges: Array<[string, number]> = [[SOL_MINT, solDelta]];
  for (const q of [USDC_MINT, USDT_MINT]) {
    const d = deltas.get(q);
    if (d) quoteChanges.push([q, d.delta]);
  }

  // Main traded token = largest non-quote change.
  let mint = "";
  let tok = { delta: 0, decimals: 0 };
  for (const [m, d] of deltas) {
    if (QUOTE_MINTS.has(m)) continue;
    if (Math.abs(d.delta) > Math.abs(tok.delta) || mint === "") {
      mint = m;
      tok = d;
    }
  }
  if (!mint || tok.delta === 0) return null;

  const side: "buy" | "sell" = tok.delta > 0 ? "buy" : "sell";
  // Quote must move the opposite way. For SOL ignore dust (rent / tips) below 0.0001 SOL.
  const candidates = quoteChanges.filter(([m, d]) => (side === "buy" ? d < 0 : d > 0) && Math.abs(d) > (m === SOL_MINT ? 0.0001 : 0));
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  const [quoteMint, qd] = candidates[0];
  const quoteAmount = Math.abs(qd);
  if (quoteAmount < minQuoteAmount) return null;
  const tokenAmount = Math.abs(tok.delta);

  return {
    signature: tx.transaction.signatures[0],
    slot: tx.slot,
    blockTime: tx.blockTime ?? null,
    wallet,
    side,
    mint,
    tokenAmount,
    tokenDecimals: tok.decimals,
    quoteMint,
    quoteAmount,
    pricePerToken: quoteAmount / tokenAmount,
    dex: detectDex(tx),
    tokenBalanceAfter: balanceAfter(meta, wallet, mint),
  };
}
