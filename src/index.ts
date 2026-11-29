import { Connection } from "@solana/web3.js";
import { env, loadSettings, loadWallets, resolveMode } from "./config";
import { SOL_MINT } from "./constants";
import { Executor, LiveExecutor, PaperExecutor, quoteSolValue } from "./executor";
import { decideExit, ExitReason, Position } from "./exits";
import { evaluateFilters } from "./filters";
import { getPrices, ourPriceImpactPct } from "./jupiter";
import { RiskManager } from "./risk";
import { logRow } from "./store";
import { gatherFacts } from "./tokenInfo";
import { Detection, WalletWatcher } from "./watcher";
import { printReport } from "./report";

async function main() {
  const settings = loadSettings();
  const wallets = loadWallets();
  const mode = resolveMode(process.argv.slice(2));
  const runMinutes = Number((process.argv.find((a) => a.startsWith("--minutes=")) || "").split("=")[1] || 0);
  if (wallets.length === 0) {
    console.error("No enabled wallets in config/wallets.json. Add some (see README: finding wallets).");
    process.exit(1);
  }
  // disableRetryOnRateLimit: fail fast on free-tier 429s; our own code retries where it matters
  const conn = new Connection(env.rpcUrl, { wsEndpoint: env.wsUrl, commitment: "confirmed", disableRetryOnRateLimit: true });
  const exec: Executor = mode === "live" ? new LiveExecutor(conn, settings) : new PaperExecutor(settings);
  const risk = new RiskManager(settings);
  const positions = new Map<string, Position>();
  const pending = new Set<string>();
  let stopping = false;
  const lat: number[] = [];
  let solUsd = 0;
  const refreshSolUsd = async () => { try { solUsd = (await getPrices([SOL_MINT]))[SOL_MINT]?.usdPrice || solUsd; } catch { /* ignore */ } };
  await refreshSolUsd();
  setInterval(refreshSolUsd, 60_000);

  console.log(`\n=== sol-copybot | mode: ${mode.toUpperCase()} | wallets: ${wallets.length} | rpc: ${env.rpcUrl.replace(/api-key=[^&]+/, "api-key=***")} ===\n`);

  async function close(p: Position, reason: ExitReason, exitSig?: string) {
    if (!positions.has(p.mint) || pending.has(`sell:${p.mint}`)) return;
    pending.add(`sell:${p.mint}`);
    try {
      const fill = await exec.sell(p.mint, p.tokensRaw);
      const pnl = fill.solAmount - p.entrySol;
      risk.onExit(pnl);
      positions.delete(p.mint);
      logRow("trades", {
        opened_at: new Date(p.openedAt).toISOString(), closed_at: new Date().toISOString(), mode, wallet: p.wallet, mint: p.mint, dex: p.dex,
        entry_sol: p.entrySol.toFixed(6), tokens: p.tokensRaw.toString(), exit_sol: fill.solAmount.toFixed(6), pnl_sol: pnl.toFixed(6),
        pnl_pct: ((pnl / p.entrySol) * 100).toFixed(2), exit_reason: reason, entry_sig: p.entrySig, exit_sig: exitSig || fill.signature,
        hold_sec: Math.round((Date.now() - p.openedAt) / 1000),
      });
      console.log(`[exit] ${reason} ${p.mint.slice(0, 8)}… pnl ${pnl >= 0 ? "+" : ""}${pnl.toFixed(4)} SOL (${((pnl / p.entrySol) * 100).toFixed(1)}%) | today ${risk.realizedTodaySol.toFixed(4)}`);
    } catch (e) {
      console.warn(`[exit] sell failed for ${p.mint}: ${(e as Error).message}`);
    } finally {
      pending.delete(`sell:${p.mint}`);
    }
  }

  async function onDetect(d: Detection) {
    if (stopping) return;
    const ev = d.ev;
    const base = {
      detected_at: new Date(d.detectedAt).toISOString(), wallet: d.wallet.address, label: d.wallet.label, signature: d.signature,
      slot: ev?.slot, block_time: ev?.blockTime, side: ev?.side, mint: ev?.mint, quote_amount: ev?.quoteAmount, dex: ev?.dex,
      via: d.via, notify_lag_ms: d.notifyLagMs, fetch_ms: d.detectedAt - d.notifiedAt, total_lag_ms: d.totalLagMs, slot_lag: d.slotLag,
    };
    if (d.via === "backfill" && ev?.side === "buy") { logRow("detections", { ...base, action: "skip", reason: "found by backfill (too late to copy)" }); return; }
    if (!ev) { logRow("detections", { ...base, action: "ignored", reason: "not a swap" }); return; }
    if (d.totalLagMs !== undefined && d.via !== "backfill") lat.push(d.totalLagMs);
    console.log(`[detect] ${d.wallet.label || d.wallet.address.slice(0, 6)} ${ev.side.toUpperCase()} ${ev.mint.slice(0, 8)}… ${ev.quoteAmount.toFixed(4)} ${ev.quoteMint === SOL_MINT ? "SOL" : "USD"} on ${ev.dex} via ${d.via} | lag ${d.totalLagMs ?? "?"}ms (ws ${d.notifyLagMs ?? "?"}ms + fetch ${d.detectedAt - d.notifiedAt}ms), slot lag ${d.slotLag ?? "?"}`);

    if (ev.side === "sell") {
      const p = positions.get(ev.mint);
      if (p && settings.exits.followWalletSell && settings.trading.copySells && p.wallet === ev.wallet) {
        logRow("detections", { ...base, action: "copy_sell" });
        await close(p, "wallet_sold");
      } else logRow("detections", { ...base, action: "ignored", reason: p ? "sell by other wallet" : "not holding" });
      return;
    }

    const sizeInSol = ev.quoteMint === SOL_MINT ? ev.quoteAmount : solUsd ? ev.quoteAmount / solUsd : 0;
    if (sizeInSol < settings.trading.minWalletBuySol) { logRow("detections", { ...base, action: "skip", reason: `wallet buy ${sizeInSol.toFixed(3)} SOL < min` }); return; }
    if (pending.has(ev.mint)) { logRow("detections", { ...base, action: "skip", reason: "already evaluating this mint" }); return; }
    const r = risk.check(ev.mint, positions.size + [...pending].filter((x) => !x.startsWith("sell:")).length, positions.has(ev.mint));
    if (!r.ok) { console.log(`[skip] ${r.reason}`); logRow("detections", { ...base, action: "skip", reason: r.reason }); return; }

    pending.add(ev.mint);
    try {
      const t0 = Date.now();
      const [impact, facts] = await Promise.all([
        ourPriceImpactPct(ev.mint, r.sizeSol, settings.live.slippageBps).catch(() => undefined),
        gatherFacts(conn, ev.mint),
      ]);
      facts.priceImpactPct = impact;
      const checkMs = Date.now() - t0;
      const f = evaluateFilters(facts, settings.filters);
      if (!f.pass) {
        console.log(`[skip] filters (${checkMs}ms): ${f.reasons.join("; ")}`);
        logRow("detections", { ...base, action: "skip", reason: f.reasons.join("; ") });
        return;
      }
      const fill = await exec.buy(ev.mint, r.sizeSol);
      risk.onEntry(ev.mint);
      positions.set(ev.mint, { mint: ev.mint, wallet: ev.wallet, dex: ev.dex, openedAt: Date.now(), entrySol: fill.solAmount, tokensRaw: fill.tokensRaw, entrySig: fill.signature });
      logRow("detections", { ...base, action: `copy_buy_${mode}`, reason: `${r.sizeSol} SOL` });
      console.log(`[entry] ${mode} BUY ${ev.mint.slice(0, 8)}… for ${fill.solAmount.toFixed(4)} SOL (checks ${checkMs}ms, notify→fill ${Date.now() - d.notifiedAt}ms incl. ${settings.paper.simulatedLatencyMs}ms simulated latency)`);
    } catch (e) {
      console.warn(`[entry] failed: ${(e as Error).message}`);
      logRow("detections", { ...base, action: "error", reason: (e as Error).message });
    } finally {
      pending.delete(ev.mint);
    }
  }

  const watcher = new WalletWatcher(conn, wallets, (d) => void onDetect(d), 0);
  await watcher.start();

  // exit monitor
  setInterval(async () => {
    for (const p of [...positions.values()]) {
      try {
        const v = await quoteSolValue(p.mint, p.tokensRaw);
        p.lastValueSol = v;
        const reason = decideExit(p, v, Date.now(), settings.exits);
        if (reason) await close(p, reason);
      } catch (e) { console.warn(`[monitor] ${p.mint.slice(0, 8)}: ${(e as Error).message}`); }
    }
  }, settings.exits.pollSeconds * 1000);

  // heartbeat
  setInterval(() => {
    const s = [...lat].sort((a, b) => a - b);
    const pct = (q: number) => (s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : NaN);
    console.log(`[status] open ${positions.size} | live swaps ${s.length} | ws ${watcher.stats.notified} backfilled ${watcher.stats.backfilled} fetch-fail ${watcher.stats.fetchFailed} | lag p50 ${pct(0.5)}ms p90 ${pct(0.9)}ms | realized today ${risk.realizedTodaySol.toFixed(4)} SOL`);
  }, 60_000);

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log("\nShutting down…");
    await watcher.stop();
    for (let i = 0; i < 30 && pending.size > 0; i++) await new Promise((r) => setTimeout(r, 500)); // let in-flight fills finish
    if (mode === "paper") for (const p of [...positions.values()]) await close(p, "shutdown");
    else if (positions.size) console.warn(`[live] ${positions.size} open position(s) left in wallet — manage them manually.`);
    printReport();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (runMinutes > 0) setTimeout(shutdown, runMinutes * 60_000);
}

main().catch((e) => { console.error(e); process.exit(1); });
