import { Connection, PublicKey } from "@solana/web3.js";
import { WalletEntry } from "./config";
import { parseSwap, SwapEvent } from "./parser";

export interface Detection {
  ev: SwapEvent | null;
  wallet: WalletEntry;
  signature: string;
  notifiedAt: number; // ms, when the websocket/poll told us
  detectedAt: number; // ms, when the parsed tx was in hand
  notifyLagMs?: number; // notifiedAt - blockTime (blockTime has 1 s resolution)
  totalLagMs?: number; // detectedAt - blockTime
  slotLag?: number; // our latest seen slot - tx slot at detection
  via: "ws" | "poll" | "backfill"; // backfilled detections are late by design; excluded from latency stats
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Watches wallets with websocket logsSubscribe (mentions: wallet). Falls back to polling
 * getSignaturesForAddress when WATCH_MODE=poll (useful if a free RPC drops websockets).
 */
export class WalletWatcher {
  private seen = new Set<string>(); // handled successfully
  private inflight = new Set<string>();
  private startedAt = Math.floor(Date.now() / 1000) - 2;
  public stats = { notified: 0, backfilled: 0, fetchFailed: 0 };
  private latestSlot = 0;
  private subs: number[] = [];
  private timers: NodeJS.Timeout[] = [];

  constructor(private conn: Connection, private wallets: WalletEntry[], private onDetect: (d: Detection) => void, private minQuote = 0) {}

  async start(mode = process.env.WATCH_MODE || "ws") {
    const tick = async () => { try { this.latestSlot = Math.max(this.latestSlot, await this.conn.getSlot("processed")); } catch { /* ignore */ } };
    await tick();
    this.timers.push(setInterval(tick, 2000));
    for (const w of this.wallets) {
      if (mode === "poll") this.startPoll(w);
      else {
        const id = this.conn.onLogs(new PublicKey(w.address), (logs, ctx) => {
          if (logs.err) return;
          this.latestSlot = Math.max(this.latestSlot, ctx.slot);
          void this.handle(w, logs.signature, Date.now());
        }, "confirmed");
        this.subs.push(id);
        this.startBackfill(w);
      }
      console.log(`[watch] ${mode} ${w.label || ""} ${w.address}`);
    }
  }

  private startPoll(w: WalletEntry) {
    let until: string | undefined;
    const run = async () => {
      try {
        const sigs = await this.conn.getSignaturesForAddress(new PublicKey(w.address), { limit: 10 }, "confirmed");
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

  /** Safety net for dropped websocket messages: re-list recent signatures every BACKFILL_MS (default 30 s). */
  private startBackfill(w: WalletEntry) {
    const every = Number(process.env.BACKFILL_MS || 30000);
    if (every <= 0) return;
    this.timers.push(setInterval(async () => {
      try {
        const sigs = await this.conn.getSignaturesForAddress(new PublicKey(w.address), { limit: 25 }, "confirmed");
        for (const s of sigs.reverse()) {
          if (s.err || (s.blockTime && s.blockTime < this.startedAt) || this.seen.has(s.signature) || this.inflight.has(s.signature)) continue;
          this.stats.backfilled++;
          void this.handle(w, s.signature, Date.now(), "backfill");
        }
      } catch { /* rate limited; try next round */ }
    }, every));
  }

  private async handle(w: WalletEntry, signature: string, notifiedAt: number, via: "ws" | "poll" | "backfill" = "ws") {
    if (this.seen.has(signature) || this.inflight.has(signature)) return;
    this.inflight.add(signature);
    if (via !== "backfill") this.stats.notified++;
    let tx = null;
    for (let i = 0; i < 10 && !tx; i++) {
      try {
        tx = await this.conn.getParsedTransaction(signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" });
      } catch { /* retry */ }
      if (!tx) await sleep(250 * (i + 1));
    }
    const detectedAt = Date.now();
    this.inflight.delete(signature);
    if (!tx) { this.stats.fetchFailed++; console.warn(`[watch] could not fetch ${signature.slice(0, 12)}… (rate limited?) — backfill will retry`); return; }
    this.seen.add(signature);
    const ev = parseSwap(tx as never, w.address, this.minQuote);
    const bt = tx.blockTime ? tx.blockTime * 1000 : undefined;
    this.onDetect({
      ev, wallet: w, signature, notifiedAt, detectedAt, via,
      notifyLagMs: bt ? notifiedAt - bt : undefined,
      totalLagMs: bt ? detectedAt - bt : undefined,
      slotLag: this.latestSlot ? this.latestSlot - tx.slot : undefined,
    });
  }

  async stop() {
    for (const id of this.subs) await this.conn.removeOnLogsListener(id).catch(() => undefined);
    for (const t of this.timers) clearInterval(t);
  }
}
