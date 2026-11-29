import { env } from "./config";

export interface JupQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  priceImpactPct: string;
  slippageBps: number;
  routePlan: Array<{ swapInfo: { label?: string } }>;
  contextSlot?: number;
  [k: string]: unknown;
}

async function getJson<T>(url: string, init?: RequestInit, retries = 2): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) });
      if (r.status === 429) throw new Error("rate limited (429)");
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
      return (await r.json()) as T;
    } catch (e) {
      lastErr = e;
      await new Promise((res) => setTimeout(res, 400 * (i + 1)));
    }
  }
  throw lastErr;
}

/** Free Jupiter quote (lite-api). amount is in raw base units of inputMint. */
export async function getQuote(inputMint: string, outputMint: string, amountRaw: bigint | string, slippageBps = 100): Promise<JupQuote> {
  const u = new URL(`${env.jupiterApi}/swap/v1/quote`);
  u.searchParams.set("inputMint", inputMint);
  u.searchParams.set("outputMint", outputMint);
  u.searchParams.set("amount", amountRaw.toString());
  u.searchParams.set("slippageBps", String(slippageBps));
  u.searchParams.set("restrictIntermediateTokens", "true");
  return getJson<JupQuote>(u.toString());
}

export interface JupPrice { usdPrice: number; liquidity?: number; createdAt?: string; decimals?: number }

export async function getPrices(mints: string[]): Promise<Record<string, JupPrice>> {
  if (mints.length === 0) return {};
  const u = `${env.jupiterApi}/price/v3?ids=${mints.join(",")}`;
  return getJson<Record<string, JupPrice>>(u);
}

/** Build a swap transaction (base64, unsigned) for live mode. */
export async function getSwapTx(
  quote: JupQuote,
  userPublicKey: string,
  opts: { priorityFeeLamports?: number; jitoTipLamports?: number }
): Promise<{ swapTransaction: string; lastValidBlockHeight: number }> {
  let prioritizationFeeLamports: unknown = undefined;
  if (opts.jitoTipLamports && opts.jitoTipLamports > 0) prioritizationFeeLamports = { jitoTipLamports: opts.jitoTipLamports };
  else if (opts.priorityFeeLamports && opts.priorityFeeLamports > 0)
    prioritizationFeeLamports = { priorityLevelWithMaxLamports: { maxLamports: opts.priorityFeeLamports, priorityLevel: "veryHigh" } };
  return getJson(`${env.jupiterApi}/swap/v1/swap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      quoteResponse: quote,
      userPublicKey,
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      ...(prioritizationFeeLamports ? { prioritizationFeeLamports } : {}),
    }),
  }, 0);
}

export async function dexscreenerPairCreatedAt(mint: string): Promise<{ createdAtMs?: number; liquidityUsd?: number }> {
  try {
    const arr = await getJson<Array<{ pairCreatedAt?: number; liquidity?: { usd?: number } }>>(
      `https://api.dexscreener.com/tokens/v1/solana/${mint}`, undefined, 0);
    if (!Array.isArray(arr) || arr.length === 0) return {};
    const createdAtMs = Math.min(...arr.map((p) => p.pairCreatedAt || Infinity));
    const liquidityUsd = arr.reduce((s, p) => s + (p.liquidity?.usd || 0), 0);
    return { createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : undefined, liquidityUsd: liquidityUsd || undefined };
  } catch {
    return {};
  }
}

/**
 * Price impact of buying `sizeSol`, measured ourselves: compare the tokens-per-SOL rate of our size
 * with a 10x smaller quote. (Jupiter's priceImpactPct field is unreliable for fresh memecoins.)
 */
export async function ourPriceImpactPct(mint: string, sizeSol: number, slippageBps = 300): Promise<number> {
  const SOL = "So11111111111111111111111111111111111111112";
  const big = BigInt(Math.round(sizeSol * 1e9));
  const small = big / 10n > 0n ? big / 10n : 1n;
  const [qb, qs] = await Promise.all([getQuote(SOL, mint, big, slippageBps), getQuote(SOL, mint, small, slippageBps)]);
  const rb = Number(qb.outAmount) / Number(big);
  const rs = Number(qs.outAmount) / Number(small);
  return rs > 0 ? Math.max(0, ((rs - rb) / rs) * 100) : 100;
}
