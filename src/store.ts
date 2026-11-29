import fs from "fs";
import path from "path";
import { env } from "./config";

/** Append-only CSV logs (always) + SQLite (if node:sqlite is available, Node >= 22.5). */
export const CSV_COLUMNS: Record<string, string[]> = {
  detections: ["detected_at", "wallet", "label", "signature", "slot", "block_time", "side", "mint", "quote_amount", "dex", "via", "notify_lag_ms", "fetch_ms", "total_lag_ms", "slot_lag", "action", "reason"],
  rpc_usage: ["at", "session", "uptime_sec", "calls", "helius_credits", "ws_bytes", "failovers", "active_http", "active_ws", "by_method", "by_endpoint"],
  trades: ["opened_at", "closed_at", "mode", "wallet", "mint", "dex", "entry_sol", "tokens", "exit_sol", "pnl_sol", "pnl_pct", "exit_reason", "entry_sig", "exit_sig", "hold_sec"],
};

const esc = (v: unknown) => {
  const s = v === undefined || v === null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

let db: any = null;
function sqlite() {
  if (db !== null) return db;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { DatabaseSync } = require("node:sqlite");
    db = new DatabaseSync(path.join(env.dataDir, "copybot.sqlite"));
    for (const [t, cols] of Object.entries(CSV_COLUMNS)) db.exec(`CREATE TABLE IF NOT EXISTS ${t} (${cols.map((c) => `${c} TEXT`).join(",")})`);
  } catch {
    db = false; // sqlite unavailable; CSV only
  }
  return db;
}

export function logRow(table: keyof typeof CSV_COLUMNS, row: Record<string, unknown>) {
  fs.mkdirSync(env.dataDir, { recursive: true });
  const cols = CSV_COLUMNS[table];
  const file = path.join(env.dataDir, `${table}.csv`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, cols.join(",") + "\n");
  fs.appendFileSync(file, cols.map((c) => esc(row[c])).join(",") + "\n");
  const d = sqlite();
  if (d) {
    try {
      d.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...cols.map((c) => (row[c] === undefined ? null : String(row[c]))));
    } catch { /* ignore */ }
  }
}

export function readCsv(file: string): Record<string, string>[] {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const parseLine = (l: string) => {
    const out: string[] = []; let cur = ""; let q = false;
    for (let i = 0; i < l.length; i++) {
      const ch = l[i];
      if (q) { if (ch === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
      else if (ch === '"') q = true; else if (ch === ",") { out.push(cur); cur = ""; } else cur += ch;
    }
    out.push(cur); return out;
  };
  const [h, ...rest] = lines.map(parseLine);
  return rest.map((r) => Object.fromEntries(h.map((k, i) => [k, r[i] ?? ""])));
}
