/**
 * Sample recent pump.fun / PumpSwap / Raydium activity and list the most active traders.
 *   npm run find-wallets -- [--sample=150]
 * This only finds ACTIVE wallets (many are bots). Vet each candidate with `npm run replay -- <addr>`
 * before adding it to config/wallets.json.
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { env } from "./config";
import { parseSwap } from "./parser";
import { fetchParsedTx } from "./rpcTx";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PROGRAMS = ["6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P", "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA"];

async function main() {
  const sample = Number((process.argv.find((a) => a.startsWith("--sample=")) || "=150").split("=")[1]);
  const conn = new Connection(env.rpcUrl, "confirmed");
  const tally = new Map<string, { swaps: number; sol: number }>();
  for (const prog of PROGRAMS) {
    const sigs = (await conn.getSignaturesForAddress(new PublicKey(prog), { limit: sample })).filter((s) => !s.err);
    for (const s of sigs) {
      try {
        const tx = await fetchParsedTx(env.rpcUrl, s.signature);
        const k0 = tx?.transaction.message.accountKeys.find((k) => typeof k !== "string" && k.signer);
        const signer = k0 && typeof k0 !== "string" ? String(k0.pubkey) : undefined;
        if (tx && signer) {
          const ev = parseSwap(tx, signer);
          if (ev) { const t = tally.get(signer) || { swaps: 0, sol: 0 }; t.swaps++; t.sol += ev.quoteAmount; tally.set(signer, t); }
        }
      } catch { await sleep(1000); }
      await sleep(120);
    }
  }
  const top = [...tally].sort((a, b) => b[1].swaps - a[1].swaps).slice(0, 20);
  console.log("most active signers in the sample (wallet, swaps, SOL volume):");
  for (const [w, t] of top) console.log(`${w}  ${t.swaps}  ${t.sol.toFixed(2)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
