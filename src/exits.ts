export interface Position {
  mint: string;
  wallet: string;
  dex: string;
  openedAt: number;
  entrySol: number;
  tokensRaw: bigint;
  entrySig: string;
  lastValueSol?: number;
}

export interface ExitConfig { takeProfitPct: number; stopLossPct: number; timeStopMinutes: number }

export type ExitReason = "take_profit" | "stop_loss" | "time_stop" | "wallet_sold" | "shutdown";

/** Pure exit rule: TP / SL / time stop based on the current sell-quote value. */
export function decideExit(p: Position, valueSol: number, now: number, cfg: ExitConfig): ExitReason | null {
  const pnlPct = ((valueSol - p.entrySol) / p.entrySol) * 100;
  if (cfg.takeProfitPct > 0 && pnlPct >= cfg.takeProfitPct) return "take_profit";
  if (cfg.stopLossPct > 0 && pnlPct <= -cfg.stopLossPct) return "stop_loss";
  if (cfg.timeStopMinutes > 0 && now - p.openedAt >= cfg.timeStopMinutes * 60_000) return "time_stop";
  return null;
}
