import { env, tuning, WalletEntry } from "./config";
import { parseSwap, SwapEvent } from "./parser";
import { fetchParsedTx } from "./rpcTx";
import { RpcPool } from "./rpcPool";
import { LogsSocket } from "./wsLogs";

export interface Detection {
  ev: SwapEvent | null;
  wallet: WalletEntry;
  signature: string;
  notifiedAt: number; // ms, when the websocket/poll told us
  detectedAt: number; // ms, when the parsed tx was in hand
  notifyLagMs?: number; // notifiedAt - blockTime (blockTime has 1 s resolution)
  totalLagMs?: number; // detectedAt - blockTime
  slotLag?: number; // estimated current slot - tx slot at detection
  via: "ws" | "poll" | "backfill"; // backfilled detections are late by design; excluded from latency stats
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Programs that never mean "swap": transfers, account housekeeping, fees, memos, Jito tips. */
export const NON_SWAP_PROGRAMS = new Set([
  "11111111111111111111111111111111",
  "ComputeBudget111111111111111111111111111111",
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EQVDDwQDxFMNo",
  "AddressLookupTab1e1111111111111111111111111",
  "Vote111111111111111111111111111111111111111",
]);

/**
 * Decide from the websocket log lines alone whether a tx could be a swap, so plain transfers,
 * token-account closes etc. don't cost a getTransaction. Conservative: anything unusual is fetched.
 */
export function logsMayBeSwap(logs: string[] | undefined): boolean {
  if (!logs || logs.length === 0) return true;
  if (logs.some((l) => /log truncated/i.test(l))) return true;
  let found = 0;
  for (const l of logs) {
    const m = /^Program (\w{32,44}) invoke \[\d+\]/.exec(l);
    if (!m) continue;
    found++;
    if (!NON_SWAP_PROGRAMS.has(m[1])) return true;
  }
  return found === 0;
}

class BoundedSet {
  private s = new Set<string>();
  constructor(private max = 20_000) {}
  add(k: string) { this.s.add(k); if (this.s.size > this.max) this.s.delete(this.s.values().next().value as string); }
  has(k: string) { return this.s.has(k); }
}

type Tuning = typeof tuning;

/**
 * Watches wallets with websocket logsSubscribe (mentions: wallet), with failover across WS_URL,
 * WS_URL_BACKUP and the public endpoint. A cheap "reconcile" re-lists recent signatures to catch
 * anything the socket missed: every RECONCILE_MS normally, every RECONCILE_OPEN_MS while we hold a
 * position copied from that wallet (a missed SELL matters), and once right after a reconnect.
 * WATCH_MODE=poll polls getSignaturesForAddress instead (costly: 1 call per wallet per POLL_MS).
 */
export class WalletWatcher {
  private seen = new BoundedSet(); // handled successfully
  private notified = new BoundedSet(); // delivered by ws/poll (fetched or not)
  private skipped = new BoundedSet(); // decided without fetching
  private inflight = new Set<string>();
  private startedAt = Math.floor(Date.now() / 1000) - 2;
  public stats = { notified: 0, prefiltered: 0, backfilled: 0, missedNotFetched: 0, fetchFailed: 0, reconciles: 0, gaps: 0 };
  private polledSlot = 0;
  private polledAt = 0;
  private timers: NodeJS.Timeout[] = [];
  private sock?: LogsSocket;
  private lastReconcile = new Map<string, number>();
  private forceReconcile = new Set<string>();
  private missStreak = 0;

  constructor(
    private pool: RpcPool,
    private wallets: WalletEntry[],
    private onDetect: (d: Detection) => void,
    private minQuote = 0,
    private hasOpenPosition: (wallet: string) => boolean = () => false,
    private t: Tuning = tuning,
    private wsUrls: string[] = env.wsUrls,
  ) {}

  private estSlot(): number | undefined {
    if (!this.polledSlot) return undefined;
    return this.polledSlot + Math.floor((Date.now() - this.polledAt) / 400);
  }

  async start(mode = process.env.WATCH_MODE || "ws") {
    if (this.t.slotPollMs > 0) {
      const tick = async () => { try { this.polledSlot = await this.pool.call<number>("getSlot", [{ commitment: "processed" }]); this.polledAt = Date.now(); } catch { /* ignore */ } };
      await tick();
      this.timers.push(setInterval(tick, this.t.slotPollMs));
    }
    if (mode === "poll") {
      for (const w of this.wallets) { this.startPoll(w); console.log(`[watch] poll ${w.label || ""} ${w.address}`); }
      return;
    }
    const byAddr = new Map(this.wallets.map((w) => [w.address, w]));
    this.sock = new LogsSocket(this.wsUrls, this.wallets.map((w) => w.address), (e) => {
      if (e.err) return;
      const w = byAddr.get(e.address);
      if (!w) return;
      this.notified.add(e.signature);
      if (this.t.prefilterLogs && !logsMayBeSwap(e.logs)) {
        this.stats.prefiltered++;
        this.skipped.add(e.signature);
        return;
      }
      void this.handle(w, e.signature, Date.now(), "ws");
    }, (reason) => {
      this.stats.gaps++;
      if (this.t.reconcileAfterGap) { console.log(`[watch] ${reason} — reconciling`); for (const w of this.wallets) this.forceReconcile.add(w.address); }
    }, this.pool, this.t);
    this.sock.start();
    for (const w of this.wallets) { console.log(`[watch] ws ${w.label || ""} ${w.address}`); this.lastReconcile.set(w.address, Date.now()); }
    this.timers.push(setInterval(() => void this.reconcileTick(), 5000));
  }

  private async reconcileTick() {
    const now = Date.now();
    for (const w of this.wallets) {
      const every = this.hasOpenPosition(w.address) ? this.t.reconcileOpenMs : this.t.reconcileMs;
      const due = this.forceReconcile.has(w.address) || (every > 0 && now - (this.lastReconcile.get(w.address) || 0) >= every);
      if (!due) continue;
      this.forceReconcile.delete(w.address);
      this.lastReconcile.set(w.address, now);
      await this.reconcile(w);
    }
  }

  /** Re-list recent signatures and deal with anything the websocket never delivered. */
  async reconcile(w: WalletEntry) {
    this.stats.reconciles++;
    try {
      const sigs = await this.pool.call<Array<{ signature: string; err: unknown; blockTime?: number | null }>>("getSignaturesForAddress", [w.address, { limit: 25, commitment: "confirmed" }]);
      const fetchMissed = this.hasOpenPosition(w.address);
      const nowSec = Date.now() / 1000;
      let missed = 0;
      for (const s of sigs.reverse()) {
        if (s.err || (s.blockTime && s.blockTime < this.startedAt)) continue;
        if (this.seen.has(s.signature) || this.inflight.has(s.signature) || this.skipped.has(s.signature)) continue;
        if (this.notified.has(s.signature)) { // delivered, but the fetch failed earlier
          if (fetchMissed) { this.stats.backfilled++; void this.handle(w, s.signature, Date.now(), "backfill"); }
          continue;
        }
        if (s.blockTime && nowSec - s.blockTime < 10) continue; // the socket may still deliver it
        missed++;
        if (fetchMissed) { this.stats.backfilled++; void this.handle(w, s.signature, Date.now(), "backfill"); }
        else { this.stats.missedNotFetched++; this.skipped.add(s.signature); }
      }
      if (missed) console.log(`[reconcile] ${w.label || w.address.slice(0, 6)}: ${missed} tx(s) the websocket missed${fetchMissed ? " — fetching (open position)" : " — not fetched (no open position, too late to copy a buy)"}`);
      this.missStreak = missed ? this.missStreak + 1 : 0;
      if (this.sock && this.missStreak >= this.t.wsMissThreshold && this.t.wsMissThreshold > 0) {
        this.missStreak = 0;
        this.sock.forceReconnect(`missed txs in ${this.t.wsMissThreshold} reconciles in a row`);
      }
    } catch (e) { console.warn(`[reconcile] ${(e as Error).message}`); }
  }

  private startPoll(w: WalletEntry) {
    let until: string | undefined;
    const run = async () => {
      try {
        const sigs = await this.pool.call<Array<{ signature: string; err: unknown }>>("getSignaturesForAddress", [w.address, { limit: 10, commitment: "confirmed" }]);
        if (until === undefined) { until = sigs[0]?.signature || ""; return; } // skip history on first poll
        const fresh = [];
        for (const s of sigs) { if (s.signature === until) break; fresh.push(s); }
        if (sigs[0]) until = sigs[0].signature;
        for (const s of fresh.reverse()) if (!s.err) void this.handle(w, s.signature, Date.now(), "poll");
      } catch (e) { console.warn(`[poll] ${(e as Error).message}`); }
    };
    void run();
    this.timers.push(setInterval(run, Number(process.env.POLL_MS || 2000)));
  }

  private async handle(w: WalletEntry, signature: string, notifiedAt: number, via: "ws" | "poll" | "backfill" = "ws") {
    if (this.seen.has(signature) || this.inflight.has(signature)) return;
    this.inflight.add(signature);
    if (via !== "backfill") this.stats.notified++;
    let tx = null;
    // a "confirmed" notification can arrive a moment before getTransaction can serve it: few, spaced retries
    for (let i = 0; i < 6 && !tx; i++) {
      try {
        tx = await fetchParsedTx(undefined, signature);
      } catch { /* retry */ }
      if (!tx) await sleep(300 * (i + 1));
    }
    const detectedAt = Date.now();
    this.inflight.delete(signature);
    if (!tx) { this.stats.fetchFailed++; console.warn(`[watch] could not fetch ${signature.slice(0, 12)}… (rate limited?) — reconcile will retry`); return; }
    this.seen.add(signature);
    const ev = parseSwap(tx, w.address, this.minQuote);
    const bt = tx.blockTime ? tx.blockTime * 1000 : undefined;
    const est = this.estSlot();
    this.onDetect({
      ev, wallet: w, signature, notifiedAt, detectedAt, via,
      notifyLagMs: bt ? notifiedAt - bt : undefined,
      totalLagMs: bt ? detectedAt - bt : undefined,
      slotLag: est ? Math.max(0, est - tx.slot) : undefined,
    });
  }

  get wsActive(): string | undefined { return this.sock?.activeUrl; }

  async stop() {
    this.sock?.stop();
    for (const t of this.timers) clearInterval(t);
  }
}
