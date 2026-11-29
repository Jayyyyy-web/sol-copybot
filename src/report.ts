import path from "path";
import { env, tuning } from "./config";
import { readCsv } from "./store";

const n = (x: string) => Number(x);
function pct(arr: number[], q: number) {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

export function printReport(dir = env.dataDir) {
  const trades = readCsv(path.join(dir, "trades.csv"));
  const det = readCsv(path.join(dir, "detections.csv"));
  const swaps = det.filter((d) => d.side);
  const live = swaps.filter((d) => d.via !== "backfill");
  const lags = live.map((d) => n(d.total_lag_ms)).filter((x) => Number.isFinite(x));
  const ws = live.map((d) => n(d.notify_lag_ms)).filter((x) => Number.isFinite(x));
  const slot = live.map((d) => n(d.slot_lag)).filter((x) => Number.isFinite(x));
  console.log("\n===== sol-copybot report =====");
  console.log(`data dir: ${dir}`);
  console.log(`tx notifications: ${det.length} | swaps parsed: ${swaps.length} (buys ${swaps.filter((d) => d.side === "buy").length}, sells ${swaps.filter((d) => d.side === "sell").length})`);
  const byAction: Record<string, number> = {};
  for (const d of det) byAction[d.action] = (byAction[d.action] || 0) + 1;
  console.log(`found live (ws/poll): ${live.length} | found late by backfill: ${swaps.length - live.length}`);
  console.log(`actions: ${Object.entries(byAction).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`);
  if (lags.length) {
    console.log(`detection lag vs block time (ms; block time has 1 s resolution): p50 ${pct(lags, 0.5)} | p90 ${pct(lags, 0.9)} | max ${Math.max(...lags)}`);
    console.log(`  of which websocket notify lag: p50 ${pct(ws, 0.5)} | p90 ${pct(ws, 0.9)}`);
    if (slot.length) console.log(`  slot lag at detection: p50 ${pct(slot, 0.5)} | p90 ${pct(slot, 0.9)} (1 slot ≈ 400 ms)`);
  }
  const reasons: Record<string, number> = {};
  for (const d of det.filter((x) => x.action === "skip")) for (const r of d.reason.split("; ")) reasons[r.replace(/[\d.$]+/g, "#")] = (reasons[r.replace(/[\d.$]+/g, "#")] || 0) + 1;
  if (Object.keys(reasons).length) console.log(`top skip reasons: ${Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} (${v})`).join(" | ")}`);

  printUsage(dir);

  if (!trades.length) { console.log("trades: none yet"); return; }
  const pnl = trades.map((t) => n(t.pnl_sol));
  const wins = pnl.filter((x) => x > 0);
  let eq = 0, peak = 0, dd = 0;
  for (const p of pnl) { eq += p; peak = Math.max(peak, eq); dd = Math.min(dd, eq - peak); }
  console.log(`trades: ${trades.length} | win rate ${((wins.length / trades.length) * 100).toFixed(1)}% | total PnL ${eq.toFixed(4)} SOL | avg ${(eq / trades.length).toFixed(5)} SOL | max drawdown ${dd.toFixed(4)} SOL`);
  const exits: Record<string, number> = {};
  for (const t of trades) exits[t.exit_reason] = (exits[t.exit_reason] || 0) + 1;
  console.log(`exit reasons: ${Object.entries(exits).map(([k, v]) => `${k}=${v}`).join(", ")}`);
  const byWallet: Record<string, number[]> = {};
  for (const t of trades) (byWallet[t.wallet] ||= []).push(n(t.pnl_sol));
  for (const [w, arr] of Object.entries(byWallet)) console.log(`  ${w.slice(0, 8)}…: ${arr.length} trades, PnL ${arr.reduce((a, b) => a + b, 0).toFixed(4)} SOL`);
}

/** RPC calls and estimated Helius credits, from data/rpc_usage.csv (written every minute by the bot). */
export function printUsage(dir = env.dataDir, monthly = tuning.monthlyCredits) {
  const rows = readCsv(path.join(dir, "rpc_usage.csv"));
  if (!rows.length) { console.log("rpc usage: no data yet (written every minute while the bot runs)"); return; }
  const lastBySession = new Map<string, Record<string, string>>();
  for (const r of rows) lastBySession.set(r.session, r); // rows are in time order; keep each session's final snapshot
  let sec = 0, calls = 0, credits = 0, failovers = 0;
  const methods: Record<string, number> = {};
  for (const r of lastBySession.values()) {
    sec += n(r.uptime_sec); calls += n(r.calls); credits += n(r.helius_credits); failovers += n(r.failovers);
    try { for (const [m, c] of Object.entries(JSON.parse(r.by_method || "{}") as Record<string, number>)) methods[m] = (methods[m] || 0) + c; } catch { /* ignore */ }
  }
  const h = Math.max(sec, 1) / 3600;
  const credHr = credits / h;
  const last = rows[rows.length - 1];
  console.log(`rpc usage: ${lastBySession.size} session(s), ${h.toFixed(1)} h running | ${calls} calls (${Math.round(calls / h)}/h) | failovers ${failovers}`);
  console.log(`  est Helius credits: ${Math.round(credits)} total, ${Math.round(credHr)}/h ≈ ${Math.round(credHr * 24)}/day${credHr > 0 ? ` → ${(monthly / 1000).toFixed(0)}k credits last ~${(monthly / (credHr * 24)).toFixed(0)} days at this rate` : ""}`);
  console.log(`  calls per hour by method: ${Object.entries(methods).sort((a, b) => b[1] - a[1]).map(([m, c]) => `${m} ${(c / h).toFixed(0)}`).join(", ") || "none"}`);
  console.log(`  last endpoints used: http ${last.active_http || "?"} | ws ${last.active_ws || "?"}`);
}

if (require.main === module) printReport(process.argv[2] ? path.resolve(process.argv[2]) : undefined);
