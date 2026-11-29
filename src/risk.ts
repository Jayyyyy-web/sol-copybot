import { Settings } from "./config";

/** Tracks daily loss cap, cooldowns, open-position limits. Pure (clock injectable) so it is testable. */
export class RiskManager {
  private dayKey = "";
  private realizedToday = 0;
  private lastTradeByMint = new Map<string, number>();
  private lastLossAt = 0;

  constructor(private s: Settings, private now: () => number = Date.now) {}

  private rollDay() {
    const k = new Date(this.now()).toISOString().slice(0, 10); // UTC day
    if (k !== this.dayKey) { this.dayKey = k; this.realizedToday = 0; }
  }

  /** Size we are allowed to buy, in SOL (0 = blocked) plus the reason if blocked. */
  check(mint: string, openPositions: number, alreadyHolding: boolean): { ok: boolean; sizeSol: number; reason?: string } {
    this.rollDay();
    const t = this.now();
    if (alreadyHolding) return { ok: false, sizeSol: 0, reason: "already holding this mint" };
    if (openPositions >= this.s.trading.maxOpenPositions) return { ok: false, sizeSol: 0, reason: `max open positions (${this.s.trading.maxOpenPositions})` };
    if (-this.realizedToday >= this.s.risk.dailyLossCapSol) return { ok: false, sizeSol: 0, reason: `daily loss cap hit (${this.realizedToday.toFixed(4)} SOL)` };
    const last = this.lastTradeByMint.get(mint);
    if (last && t - last < this.s.risk.cooldownSecondsPerMint * 1000) return { ok: false, sizeSol: 0, reason: "mint cooldown" };
    if (this.lastLossAt && t - this.lastLossAt < this.s.risk.cooldownSecondsAfterLoss * 1000) return { ok: false, sizeSol: 0, reason: "cooldown after loss" };
    // never risk more than the remaining daily budget or the hard max
    const remaining = this.s.risk.dailyLossCapSol + this.realizedToday;
    const size = Math.min(this.s.trading.positionSizeSol, this.s.trading.maxPositionSizeSol, Math.max(remaining, 0));
    if (size <= 0) return { ok: false, sizeSol: 0, reason: "no risk budget left" };
    return { ok: true, sizeSol: size };
  }

  onEntry(mint: string) { this.lastTradeByMint.set(mint, this.now()); }

  onExit(pnlSol: number) {
    this.rollDay();
    this.realizedToday += pnlSol;
    if (pnlSol < 0) this.lastLossAt = this.now();
  }

  get realizedTodaySol() { this.rollDay(); return this.realizedToday; }
}
