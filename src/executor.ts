import { Connection, Keypair, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { Settings } from "./config";
import { LAMPORTS_PER_SOL, SOL_MINT } from "./constants";
import { getQuote, getSwapTx } from "./jupiter";
import { parseSwap } from "./parser";
import { fetchParsedTx } from "./rpcTx";
import { env } from "./config";

export interface Fill { tokensRaw: bigint; solAmount: number; signature: string; priceImpactPct?: number }

export interface Executor {
  readonly mode: "paper" | "live";
  buy(mint: string, sizeSol: number): Promise<Fill>;
  sell(mint: string, tokensRaw: bigint): Promise<Fill>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Current SOL value of a token amount, from a Jupiter sell quote. */
export async function quoteSolValue(mint: string, tokensRaw: bigint, slippageBps = 100): Promise<number> {
  const q = await getQuote(mint, SOL_MINT, tokensRaw, slippageBps);
  return Number(q.outAmount) / LAMPORTS_PER_SOL;
}

/** Paper fills: Jupiter quote after a simulated delay, minus extra slippage and a network fee. */
export class PaperExecutor implements Executor {
  readonly mode = "paper" as const;
  private n = 0;
  constructor(private s: Settings) {}

  async buy(mint: string, sizeSol: number): Promise<Fill> {
    await sleep(this.s.paper.simulatedLatencyMs);
    const q = await getQuote(SOL_MINT, mint, BigInt(Math.round(sizeSol * LAMPORTS_PER_SOL)), this.s.live.slippageBps);
    const haircut = BigInt(10_000 - this.s.paper.extraSlippageBps);
    return {
      tokensRaw: (BigInt(q.outAmount) * haircut) / 10_000n,
      solAmount: sizeSol + this.s.paper.networkFeeSol,
      signature: `paper-buy-${Date.now()}-${++this.n}`,
    };
  }

  async sell(mint: string, tokensRaw: bigint): Promise<Fill> {
    await sleep(this.s.paper.simulatedLatencyMs);
    const q = await getQuote(mint, SOL_MINT, tokensRaw, this.s.live.slippageBps);
    const out = (Number(q.outAmount) / LAMPORTS_PER_SOL) * (1 - this.s.paper.extraSlippageBps / 10_000);
    return { tokensRaw, solAmount: Math.max(out - this.s.paper.networkFeeSol, 0), signature: `paper-sell-${Date.now()}-${++this.n}` };
  }
}

/**
 * REAL MONEY. Only constructed when MODE=live + --live + CONFIRM_LIVE are all set.
 * The private key is read from the local .env (PRIVATE_KEY, base58) and never logged.
 */
export class LiveExecutor implements Executor {
  readonly mode = "live" as const;
  private kp: Keypair;
  constructor(private conn: Connection, private s: Settings) {
    const pk = process.env.PRIVATE_KEY;
    if (!pk) throw new Error("Live mode needs PRIVATE_KEY in your local .env (never commit it).");
    this.kp = Keypair.fromSecretKey(bs58.decode(pk.trim()));
    console.log(`[live] trading wallet ${this.kp.publicKey.toBase58()}`);
  }

  private async send(inputMint: string, outputMint: string, amountRaw: bigint): Promise<string> {
    const q = await getQuote(inputMint, outputMint, amountRaw, this.s.live.slippageBps);
    const useJito = this.s.live.useJito && this.s.live.jitoTipLamports > 0;
    const { swapTransaction } = await getSwapTx(q, this.kp.publicKey.toBase58(), {
      priorityFeeLamports: this.s.live.priorityFeeLamports,
      jitoTipLamports: useJito ? this.s.live.jitoTipLamports : 0,
    });
    const tx = VersionedTransaction.deserialize(Buffer.from(swapTransaction, "base64"));
    tx.sign([this.kp]);
    const raw = Buffer.from(tx.serialize());
    let sig: string;
    if (useJito) {
      const r = await fetch(this.s.live.jitoUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: [raw.toString("base64"), { encoding: "base64" }] }),
      });
      const j = (await r.json()) as { result?: string; error?: unknown };
      if (!j.result) throw new Error(`Jito send failed: ${JSON.stringify(j.error)}`);
      sig = j.result;
    } else {
      sig = await this.conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 3 });
    }
    const bh = await this.conn.getLatestBlockhash("confirmed");
    const res = await this.conn.confirmTransaction({ signature: sig, ...bh }, "confirmed");
    if (res.value.err) throw new Error(`tx ${sig} failed: ${JSON.stringify(res.value.err)}`);
    return sig;
  }

  private async actual(sig: string) {
    for (let i = 0; i < 10; i++) {
      const tx = await fetchParsedTx(env.rpcUrl, sig).catch(() => null);
      if (tx) return parseSwap(tx, this.kp.publicKey.toBase58());
      await sleep(500);
    }
    return null;
  }

  async buy(mint: string, sizeSol: number): Promise<Fill> {
    const sig = await this.send(SOL_MINT, mint, BigInt(Math.round(sizeSol * LAMPORTS_PER_SOL)));
    const ev = await this.actual(sig);
    if (!ev) throw new Error(`could not parse own buy ${sig}`);
    return { tokensRaw: BigInt(Math.round(ev.tokenAmount * 10 ** ev.tokenDecimals)), solAmount: ev.quoteAmount, signature: sig };
  }

  async sell(mint: string, tokensRaw: bigint): Promise<Fill> {
    const sig = await this.send(mint, SOL_MINT, tokensRaw);
    const ev = await this.actual(sig);
    return { tokensRaw, solAmount: ev ? ev.quoteAmount : 0, signature: sig };
  }
}
