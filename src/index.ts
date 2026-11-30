import { env, loadSettings, loadWallets, redactUrl, resolveMode, tuning } from "./config";
import { TtlLru } from "./cache";
import { rpc, usageLine } from "./rpcPool";
import { effective } from "./budget";
import { SOL_MINT } from "./constants";
import { Executor, LiveExecutor, PaperExecutor, quoteSolValue } from "./executor";
import { decideExit, ExitReason, Position, walletSellFraction } from "./exits";
import { evaluateFilters } from "./filters";
import { getPrices, ourPriceImpactPct } from "./jupiter";
import { RiskManager } from "./risk";
import { logRow } from "./store";
import { addHolderFacts, caches, gatherFacts } from "./tokenInfo";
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
  // All HTTP RPC goes through the pool: failover to backups + a per-method credit counter.
  // disableRetryOnRateLimit: fail fast on free-tier 429s; the pool moves on to the next endpoint.
  const pool = rpc();
  const conn = pool.connection();
  // mint -> recent "failed filters" decision, so repeat buys of a rejected token cost no RPC calls
  const rejected = new TtlLru<string, string>(tuning.cacheMaxMints, tuning.rejectTtlMs);
  const budgetMode = () => pool.budget?.mode() ?? "normal";
  const lazyHolders = () => effective(budgetMode()).lazyHolderCheck;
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

  console.log(`\n=== sol-copybot | mode: ${mode.toUpperCase()} | wallets: ${wallets.length} ===`);
  console.log(`rpc (in failover order): ${env.rpcUrls.map(redactUrl).join("  →  ")}`);
  console.log(`ws  (in failover order): ${env.wsUrls.map(redactUrl).join("  →  ")}`);
  console.log(`budget: ${tuning.dailyCreditBudget ? tuning.dailyCreditBudget + " Helius credits/day (self-throttles above it)" : "off"} | ws ${tuning.wsCommitment} | reconcile ${tuning.reconcileMs / 1000}s (${tuning.reconcileOpenMs / 1000}s with open position) | fetch retry ${tuning.fetchRetryMs}ms for ${tuning.fetchMaxMs / 1000}s | exit checks every ${(tuning.exitPollMs || settings.exits.pollSeconds * 1000) / 1000}s | slot poll ${tuning.slotPollMs ? tuning.slotPollMs / 1000 + "s" : "off"} | log prefilter ${tuning.prefilterLogs ? "on" : "off"} | lazy holder check ${tuning.lazyHolderCheck ? "on" : "off"}\n`);

  /** Sell `fraction` (0..1] of a position; 1 closes it. Partial sells keep the rest open with its cost scaled down. */
  async function close(p: Position, reason: ExitReason, exitSig?: string, fraction = 1) {
    if (!positions.has(p.mint) || pending.has(`sell:${p.mint}`)) return;
    pending.add(`sell:${p.mint}`);
    try {
      const full = fraction >= 1;
      const tokens = full ? p.tokensRaw : (p.tokensRaw * BigInt(Math.round(fraction * 1_000_000))) / 1_000_000n;
      if (tokens <= 0n) return;
      const cost = full ? p.entrySol : p.entrySol * (Number(tokens) / Number(p.tokensRaw));
      const fill = await exec.sell(p.mint, tokens);
      const pnl = fill.solAmount - cost;
      risk.onExit(pnl);
      if (full || tokens >= p.tokensRaw) positions.delete(p.mint);
      else { p.tokensRaw -= tokens; p.entrySol -= cost; }
      logRow("trades", {
        opened_at: new Date(p.openedAt).toISOString(), closed_at: new Date().toISOString(), mode, wallet: p.wallet, mint: p.mint, dex: p.dex,
        entry_sol: cost.toFixed(6), tokens: tokens.toString(), exit_sol: fill.solAmount.toFixed(6), pnl_sol: pnl.toFixed(6),
        pnl_pct: ((pnl / cost) * 100).toFixed(2), exit_reason: reason, entry_sig: p.entrySig, exit_sig: exitSig || fill.signature,
        hold_sec: Math.round((Date.now() - p.openedAt) / 1000),
      });
      console.log(`[exit] ${reason}${full ? "" : ` ${(fraction * 100).toFixed(0)}%`} ${p.mint.slice(0, 8)}… pnl ${pnl >= 0 ? "+" : ""}${pnl.toFixed(4)} SOL (${((pnl / cost) * 100).toFixed(1)}%) | today ${risk.realizedTodaySol.toFixed(4)}`);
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
        const frac = settings.trading.proportionalSells ? walletSellFraction(ev.tokenAmount, ev.tokenBalanceAfter) : 1;
        logRow("detections", { ...base, action: "copy_sell", reason: frac < 1 ? `wallet sold ${(frac * 100).toFixed(0)}% of its bag` : "full exit" });
        await close(p, frac < 1 ? "wallet_sold_partial" : "wallet_sold", undefined, frac);
      } else logRow("detections", { ...base, action: "ignored", reason: p ? "sell by other wallet" : "not holding" });
      return;
    }

    const skip = settings.trading.skipDexes || [];
    if (skip.includes(ev.dex)) { console.log(`[skip] dex ${ev.dex}`); logRow("detections", { ...base, action: "skip", reason: `dex ${ev.dex}` }); return; }

    const sizeInSol = ev.quoteMint === SOL_MINT ? ev.quoteAmount : solUsd ? ev.quoteAmount / solUsd : 0;
    if (sizeInSol < settings.trading.minWalletBuySol) { logRow("detections", { ...base, action: "skip", reason: `wallet buy ${sizeInSol.toFixed(3)} SOL < min` }); return; }
    if (pending.has(ev.mint)) { logRow("detections", { ...base, action: "skip", reason: "already evaluating this mint" }); return; }
    const prior = rejected.get(ev.mint);
    if (prior !== undefined) { logRow("detections", { ...base, action: "skip", reason: `recently rejected: ${prior}` }); return; }
    const r = risk.check(ev.mint, positions.size + [...pending].filter((x) => !x.startsWith("sell:")).length, positions.has(ev.mint));
    if (!r.ok) { console.log(`[skip] ${r.reason}`); logRow("detections", { ...base, action: "skip", reason: r.reason }); return; }

    pending.add(ev.mint);
    try {
      const t0 = Date.now();
      const [impact, facts] = await Promise.all([
        ourPriceImpactPct(ev.mint, r.sizeSol, settings.live.slippageBps).catch(() => undefined),
        gatherFacts(conn, ev.mint, undefined, { holders: !lazyHolders() }),
      ]);
      facts.priceImpactPct = impact;
      let f = evaluateFilters(facts, settings.filters);
      if (f.pass === false && lazyHolders() && facts.topHolderPct === undefined) {
        // only the (missing) holder check failed? then it's worth the 2 RPC calls to find out
        const rest = evaluateFilters(facts, { ...settings.filters, allowUnknownHolders: true });
        if (rest.pass) { await addHolderFacts(conn, facts); f = evaluateFilters(facts, settings.filters); }
        else f = rest; // failed on cheap checks already; holder check skipped (saves 2 credits)
      }
      const checkMs = Date.now() - t0;
      if (!f.pass) {
        const hard = f.reasons.some((x) => /NOT revoked|blacklisted/.test(x));
        rejected.set(ev.mint, f.reasons.join("; "), hard ? tuning.hardRejectTtlMs : tuning.rejectTtlMs);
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

  const hasOpen = (wallet: string) => [...positions.values()].some((p) => p.wallet === wallet);
  const watcher = new WalletWatcher(pool, wallets, (d) => void onDetect(d), 0, hasOpen);
  await watcher.start();

  // exit monitor
  let exitBusy = false; // never let two price-check rounds overlap (no double sells)
  setInterval(async () => {
    if (exitBusy || positions.size === 0) return;
    exitBusy = true;
    try { for (const p of [...positions.values()]) {
      try {
        const v = await quoteSolValue(p.mint, p.tokensRaw);
        p.lastValueSol = v;
        const reason = decideExit(p, v, Date.now(), settings.exits);
        if (reason) await close(p, reason);
      } catch (e) { console.warn(`[monitor] ${p.mint.slice(0, 8)}: ${(e as Error).message}`); }
    } } finally { exitBusy = false; }
  }, tuning.exitPollMs || settings.exits.pollSeconds * 1000);

  // heartbeat
  setInterval(() => {
    const s = [...lat].sort((a, b) => a - b);
    const pct = (q: number) => (s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : NaN);
    const st = watcher.stats;
    console.log(`[status] open ${positions.size} | live swaps ${s.length} | ws fetched ${st.notified} prefiltered ${st.prefiltered} backfilled ${st.backfilled} missed ${st.missedNotFetched} fetch-fail ${st.fetchFailed} | lag p50 ${pct(0.5)}ms p90 ${pct(0.9)}ms | cache hits ${caches.mintInfo.hits + caches.holders.hits + caches.audit.hits + rejected.hits} | realized today ${risk.realizedTodaySol.toFixed(4)} SOL`);
    logUsage();
  }, 60_000);

  const sessionId = new Date(pool.startedAt).toISOString();
  function logUsage() {
    const u = pool.snapshot();
    const b = pool.budget;
    console.log(usageLine(u) + (b && b.daily ? ` | budget ${budgetMode()}: ${Math.round(b.usedLast(1440))}/${b.daily} last 24h` : ""));
    logRow("rpc_usage", {
      at: new Date().toISOString(), session: sessionId, uptime_sec: u.uptimeSec, calls: u.calls, helius_credits: u.heliusCredits,
      ws_bytes: u.wsBytes, failovers: u.failovers, active_http: u.activeHttp, active_ws: u.activeWs,
      by_method: JSON.stringify(u.byMethod), by_endpoint: JSON.stringify(u.byEndpoint),
    });
  }

  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log("\nShutting down…");
    await watcher.stop();
    logUsage();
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
