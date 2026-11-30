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

export type ExitReason = "take_profit" | "stop_loss" | "time_stop" | "wallet_sold" | "wallet_sold_partial" | "shutdown";

/**
 * Share of its holding the wallet just sold (0..1), so the bot can sell the same share of its position.
 * 1 = full exit (wallet has (almost) nothing left, or the balance is unknown).
 */
export function walletSellFraction(tokensSold: number, balanceAfter: number | undefined, fullExitAt = 0.95): number {
  if (balanceAfter === undefined || !(tokensSold > 0)) return 1;
  const before = tokensSold + Math.max(balanceAfter, 0);
  const f = tokensSold / before;
  return f >= fullExitAt ? 1 : f;
}

/** Pure exit rule: TP / SL / time stop based on the current sell-quote value. */
export function decideExit(p: Position, valueSol: number, now: number, cfg: ExitConfig): ExitReason | null {
  const pnlPct = ((valueSol - p.entrySol) / p.entrySol) * 100;
  if (cfg.takeProfitPct > 0 && pnlPct >= cfg.takeProfitPct) return "take_profit";
  if (cfg.stopLossPct > 0 && pnlPct <= -cfg.stopLossPct) return "stop_loss";
  if (cfg.timeStopMinutes > 0 && now - p.openedAt >= cfg.timeStopMinutes * 60_000) return "time_stop";
  return null;
}
