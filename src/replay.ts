/**
 * Historical replay for one wallet on the free RPC:
 *   npm run replay -- <WALLET> [--limit=300] [--penalty=3]
 * Pulls the wallet's recent transactions, parses its swaps, pairs buys with later sells (FIFO per mint)
 * and reports (a) the wallet's own realized PnL and (b) a rough "copier" PnL where every entry costs
 * `penalty`% more and every exit gets `penalty`% less (our latency + slippage). Use it to vet wallets.
 */
import fs from "fs";
import path from "path";
import { Connection, PublicKey } from "@solana/web3.js";
import { env } from "./config";
import { SOL_MINT } from "./constants";
import { parseSwap, SwapEvent } from "./parser";
import { fetchParsedTx } from "./rpcTx";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const arg = (k: string, d: string) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || `=${d}`).split("=")[1];

export interface RoundTrip { mint: string; buySol: number; sellSol: number; openedAt: number; closedAt: number; dex: string }

/** FIFO pairing of a wallet's SOL-quoted swaps into round trips (pure; unit-tested). */
export function pairRoundTrips(events: SwapEvent[]): { trips: RoundTrip[]; open: Map<string, { tokens: number; cost: number }> } {
  const sorted = [...events].filter((e) => e.quoteMint === SOL_MINT).sort((a, b) => a.slot - b.slot);
  const book = new Map<string, { tokens: number; cost: number; openedAt: number; dex: string }>();
  const trips: RoundTrip[] = [];
  for (const e of sorted) {
    const t = (e.blockTime || 0) * 1000;
    const b = book.get(e.mint) || { tokens: 0, cost: 0, openedAt: t, dex: e.dex };
    if (e.side === "buy") {
      if (b.tokens <= 0) b.openedAt = t;
      b.tokens += e.tokenAmount; b.cost += e.quoteAmount; book.set(e.mint, b);
    } else if (b.tokens > 0) {
      const frac = Math.min(1, e.tokenAmount / b.tokens);
      const cost = b.cost * frac;
      trips.push({ mint: e.mint, buySol: cost, sellSol: e.quoteAmount * Math.min(1, b.tokens / e.tokenAmount), openedAt: b.openedAt, closedAt: t, dex: b.dex });
      b.tokens -= Math.min(e.tokenAmount, b.tokens); b.cost -= cost;
      if (b.tokens <= 1e-9) book.delete(e.mint); else book.set(e.mint, b);
    }
  }
  const open = new Map([...book].map(([m, v]) => [m, { tokens: v.tokens, cost: v.cost }]));
  return { trips, open };
}

async function main() {
  const wallet = process.argv[2];
  if (!wallet || wallet.startsWith("--")) { console.error("usage: npm run replay -- <WALLET> [--limit=300] [--penalty=3]"); process.exit(1); }
  const limit = Number(arg("limit", "300"));
  const penalty = Number(arg("penalty", "3")) / 100;
  const delayMs = Number(arg("delay", "120"));
  const rpcUrl = arg("rpc", env.rpcUrl); // e.g. --rpc=https://solana-rpc.publicnode.com (free, faster history)
  const conn = new Connection(env.rpcUrl, "confirmed");

  const sigs: string[] = [];
  let before: string | undefined;
  while (sigs.length < limit) {
    const page = await conn.getSignaturesForAddress(new PublicKey(wallet), { limit: Math.min(1000, limit - sigs.length), before });
    if (!page.length) break;
    for (const s of page) if (!s.err) sigs.push(s.signature);
    before = page[page.length - 1].signature;
    if (page.length < 1000) break;
  }
  console.log(`fetched ${sigs.length} signatures; parsing (free RPC is slow, ~${Math.round((sigs.length * delayMs) / 1000)}s)…`);
  const events: SwapEvent[] = [];
  for (let i = 0; i < sigs.length; i++) {
    for (let a = 0; a < 4; a++) {
      try {
        const tx = await fetchParsedTx(rpcUrl, sigs[i]);
        if (tx) { const ev = parseSwap(tx, wallet); if (ev) events.push(ev); }
        break;
      } catch { await sleep(1000 * (a + 1)); }
    }
    if (i % 50 === 49) console.log(`  ${i + 1}/${sigs.length} (${events.length} swaps)`);
    await sleep(delayMs);
  }
  const { trips, open } = pairRoundTrips(events);
  const pnl = trips.map((t) => t.sellSol - t.buySol);
  const copy = trips.map((t) => t.sellSol * (1 - penalty) - t.buySol * (1 + penalty));
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  const holds = trips.map((t) => (t.closedAt - t.openedAt) / 60000).sort((a, b) => a - b);
  const first = events.length ? Math.min(...events.map((e) => e.blockTime || Infinity)) : 0;
  const last = events.length ? Math.max(...events.map((e) => e.blockTime || 0)) : 0;

  console.log(`\n===== replay ${wallet} =====`);
  console.log(`window: ${first ? new Date(first * 1000).toISOString() : "?"} → ${last ? new Date(last * 1000).toISOString() : "?"}`);
  console.log(`swaps: ${events.length} (buys ${events.filter((e) => e.side === "buy").length}, sells ${events.filter((e) => e.side === "sell").length}) | venues: ${[...new Set(events.map((e) => e.dex))].join(", ")}`);
  console.log(`closed round trips: ${trips.length} | still open: ${open.size}`);
  if (trips.length) {
    console.log(`wallet's own PnL: ${sum(pnl).toFixed(3)} SOL | win rate ${((pnl.filter((x) => x > 0).length / trips.length) * 100).toFixed(1)}% | median hold ${holds[Math.floor(holds.length / 2)].toFixed(1)} min`);
    console.log(`copier estimate (${(penalty * 100).toFixed(1)}% worse in & out): ${sum(copy).toFixed(3)} SOL | win rate ${((copy.filter((x) => x > 0).length / trips.length) * 100).toFixed(1)}%`);
    console.log(`(holds under ~1 min are hard to copy on free infra; wallets with many of those are probably bots)`);
    console.log(`share of trips held < 1 min: ${((holds.filter((h) => h < 1).length / holds.length) * 100).toFixed(0)}%`);
  }
  fs.mkdirSync(env.dataDir, { recursive: true });
  const out = path.join(env.dataDir, `replay-${wallet.slice(0, 8)}.csv`);
  fs.writeFileSync(out, "mint,dex,opened_at,closed_at,buy_sol,sell_sol,pnl_sol,copy_pnl_sol\n" +
    trips.map((t, i) => [t.mint, t.dex, new Date(t.openedAt).toISOString(), new Date(t.closedAt).toISOString(), t.buySol.toFixed(5), t.sellSol.toFixed(5), pnl[i].toFixed(5), copy[i].toFixed(5)].join(",")).join("\n") + "\n");
  console.log(`round trips written to ${out}`);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
