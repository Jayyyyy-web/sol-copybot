import { ParsedTxLike } from "./parser";
import { RpcPool, rpc } from "./rpcPool";

/**
 * Fetch a jsonParsed transaction with a raw JSON-RPC call (one getTransaction = 1 Helius credit).
 * Why not web3.js getParsedTransaction? @solana/web3.js 1.x only understands legacy and v0
 * transactions, and many trading terminals now send version-1 transactions. With web3.js the RPC
 * error made the watcher retry up to 10 times per transaction, burning credits for nothing.
 * The RPC returns the same jsonParsed shape for every version, which is all the parser needs.
 *
 * Goes through the shared RpcPool (failover + credit counter) unless an explicit URL is given.
 */
export const MAX_TX_VERSION = Number(process.env.MAX_TX_VERSION || 1);

export async function fetchParsedTx(rpcUrl: string | undefined, signature: string, commitment: "confirmed" | "finalized" = "confirmed"): Promise<ParsedTxLike | null> {
  const params = [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: MAX_TX_VERSION, commitment }];
  const pool = rpc();
  if (!rpcUrl || pool.urls.includes(rpcUrl)) return (await pool.call<ParsedTxLike | null>("getTransaction", params)) ?? null;
  const r = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params }),
    signal: AbortSignal.timeout(10_000),
  });
  if (r.status === 429) throw new Error("429 rate limited");
  const j = (await r.json()) as { result?: ParsedTxLike | null; error?: { code: number; message: string } };
  if (j.error) throw new Error(`${j.error.code} ${j.error.message}`);
  return j.result ?? null;
}

/** Same as fetchParsedTx but through a given pool (the watcher's; lets tests inject one). */
export async function fetchParsedTxVia(pool: RpcPool, signature: string, commitment: "confirmed" | "finalized" = "confirmed"): Promise<ParsedTxLike | null> {
  const params = [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: MAX_TX_VERSION, commitment }];
  return (await pool.call<ParsedTxLike | null>("getTransaction", params)) ?? null;
}
