import { tuning } from "./config";

export type BudgetMode = "normal" | "saver" | "strict";

/**
 * Rolling Helius credit budget. Credits are bucketed per minute for the last 24 h.
 *  - normal: spend freely (fast reconcile, quick fetch retries, holder check on every buy)
 *  - saver : the last hour ran > 1.5x the hourly share, or 85% of the daily budget is used
 *  - strict: the daily budget is used up; only the essentials run
 * The free plan resets monthly, so HELIUS_DAILY_CREDIT_BUDGET ≈ monthly credits / 31 with a little headroom.
 */
export class CreditBudget {
  private buckets = new Map<number, number>();
  private last: BudgetMode = "normal";
  constructor(public daily = tuning.dailyCreditBudget, private now: () => number = Date.now, private log = true) {}

  add(credits: number) {
    if (!(credits > 0)) return;
    const m = Math.floor(this.now() / 60_000);
    this.buckets.set(m, (this.buckets.get(m) || 0) + credits);
    if (this.buckets.size > 1500) for (const k of this.buckets.keys()) if (k <= m - 1440) this.buckets.delete(k);
  }

  usedLast(minutes: number): number {
    const m = Math.floor(this.now() / 60_000);
    let s = 0;
    for (const [k, v] of this.buckets) if (k > m - minutes) s += v;
    return s;
  }

  mode(): BudgetMode {
    if (!(this.daily > 0)) return "normal"; // 0 = no budget
    const day = this.usedLast(1440);
    const hour = this.usedLast(60);
    const m: BudgetMode = day >= this.daily ? "strict" : day >= 0.85 * this.daily || hour > 1.5 * (this.daily / 24) ? "saver" : "normal";
    if (m !== this.last && this.log) console.log(`[budget] ${this.last} → ${m} (last 24h ${Math.round(day)} / ${this.daily} credits, last hour ${Math.round(hour)})`);
    this.last = m;
    return m;
  }
}

/** Knobs that depend on the budget mode. */
export function effective(mode: BudgetMode, t = tuning) {
  if (mode === "normal") return {
    reconcileMs: t.reconcileMs, reconcileOpenMs: t.reconcileOpenMs, slotPollMs: t.slotPollMs, lazyHolderCheck: t.lazyHolderCheck,
    fetchRetryMs: t.fetchRetryMs, fetchMaxMs: t.fetchMaxMs, fetchMissed: true,
  };
  if (mode === "saver") return {
    reconcileMs: Math.max(t.reconcileMs, 300_000), reconcileOpenMs: Math.max(t.reconcileOpenMs, 60_000), slotPollMs: t.slotPollMs > 0 ? Math.max(t.slotPollMs, 120_000) : 0,
    lazyHolderCheck: true, fetchRetryMs: Math.max(t.fetchRetryMs, 500), fetchMaxMs: Math.min(t.fetchMaxMs, 3000), fetchMissed: false,
  };
  return {
    reconcileMs: 0, reconcileOpenMs: Math.max(t.reconcileOpenMs, 120_000), slotPollMs: 0, lazyHolderCheck: true,
    fetchRetryMs: Math.max(t.fetchRetryMs, 700), fetchMaxMs: Math.min(t.fetchMaxMs, 2500), fetchMissed: false,
  };
}
