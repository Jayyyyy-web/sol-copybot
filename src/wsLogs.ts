import WebSocket from "ws";
import { redactUrl, tuning } from "./config";
import { RpcPool } from "./rpcPool";

export interface LogsEvent { address: string; signature: string; err: unknown; logs: string[]; slot: number }

type Opts = Pick<typeof tuning, "wsPingMs" | "wsPrimaryRetryMs" | "rpcCooldownMs" | "rpcExhaustedCooldownMs">;

/**
 * logsSubscribe (mentions: wallet) over a plain websocket, with failover across WS_URL,
 * WS_URL_BACKUP, ... and the public endpoint. A socket counts as dead when it errors, closes,
 * or stops answering pings; the next healthy endpoint is used and the caller is told there was a
 * gap (so it can reconcile once). While on a backup it retries the primary every WS_PRIMARY_RETRY_MS.
 */
export class LogsSocket {
  private ws?: WebSocket;
  private idx = -1;
  private downUntil: number[];
  private fails: number[];
  private pingTimer?: NodeJS.Timeout;
  private primaryTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private awaitingPong = false;
  private stopped = false;
  private nextId = 1;
  private pending = new Map<number, string>(); // request id -> address
  private subToAddr = new Map<number, string>();
  public connects = 0;
  public reconnects = 0;
  public lastMessageAt = 0;
  private openedAt = 0;

  constructor(
    private urls: string[],
    private addresses: string[],
    private onLogs: (e: LogsEvent) => void,
    private onGap: (reason: string) => void = () => undefined,
    private pool?: RpcPool,
    private opts: Opts = tuning,
    private now: () => number = Date.now,
    private commitment: "processed" | "confirmed" | "finalized" = "confirmed",
  ) {
    if (!urls.length) throw new Error("LogsSocket needs at least one websocket URL");
    for (const u of urls) if (!/^wss?:\/\//.test(u)) throw new Error(`WS URL must start with ws(s):// — got "${redactUrl(u)}"`);
    this.downUntil = urls.map(() => 0);
    this.fails = urls.map(() => 0);
  }

  get activeUrl(): string | undefined { return this.idx >= 0 ? this.urls[this.idx] : undefined; }
  get activeIndex(): number { return this.idx; }

  start() { this.connect(this.pick()); }

  private pick(): number {
    const t = this.now();
    for (let i = 0; i < this.urls.length; i++) if (this.downUntil[i] <= t) return i;
    let best = 0;
    for (let i = 1; i < this.urls.length; i++) if (this.downUntil[i] < this.downUntil[best]) best = i;
    return best;
  }

  private connect(i: number) {
    if (this.stopped) return;
    this.cleanup();
    this.idx = i;
    const url = this.urls[i];
    if (this.pool) this.pool.activeWs = url;
    const ws = new WebSocket(url, { handshakeTimeout: 10_000 });
    this.ws = ws;
    let opened = false;
    ws.on("open", () => {
      opened = true;
      this.openedAt = this.now();
      this.connects++;
      this.lastMessageAt = this.now();
      console.log(`[ws] connected to ${i === 0 ? "primary" : `backup #${i}`}: ${redactUrl(url)}`);
      for (const a of this.addresses) this.subscribe(a);
      this.pingTimer = setInterval(() => this.heartbeat(), this.opts.wsPingMs);
      if (i !== 0 && this.opts.wsPrimaryRetryMs > 0) this.primaryTimer = setTimeout(() => this.tryPrimary(), this.opts.wsPrimaryRetryMs);
      if (this.connects > 1) this.onGap(`websocket reconnected (${redactUrl(url)})`);
    });
    ws.on("pong", () => { this.awaitingPong = false; });
    ws.on("message", (data: WebSocket.RawData) => this.onMessage(url, data));
    ws.on("unexpected-response", (_req, res) => {
      // e.g. 401/403/429 on upgrade = bad key or out of credits
      const code = res.statusCode || 0;
      this.fail(i, code === 401 || code === 402 || code === 403 || code === 429 ? "exhausted" : "down", `HTTP ${code} on upgrade`);
    });
    ws.on("error", (e: Error) => { if (!opened) this.fail(i, "down", e.message); else console.warn(`[ws] error: ${e.message}`); });
    ws.on("close", (code: number) => {
      if (this.ws !== ws || this.stopped) return;
      this.fail(i, opened ? "closed" : "down", `closed (${code})`);
    });
  }

  private subscribe(address: string) {
    const id = this.nextId++;
    this.pending.set(id, address);
    this.ws?.send(JSON.stringify({ jsonrpc: "2.0", id, method: "logsSubscribe", params: [{ mentions: [address] }, { commitment: this.commitment }] }));
  }

  private onMessage(url: string, data: WebSocket.RawData) {
    const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    this.lastMessageAt = this.now();
    this.pool?.addWsBytes(url, buf.length);
    let j: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: { subscription: number; result: { context: { slot: number }; value: { signature: string; err: unknown; logs: string[] } } } };
    try { j = JSON.parse(buf.toString("utf8")); } catch { return; }
    if (j.id !== undefined && this.pending.has(j.id)) {
      const addr = this.pending.get(j.id)!;
      this.pending.delete(j.id);
      if (typeof j.result === "number") this.subToAddr.set(j.result, addr);
      else console.warn(`[ws] logsSubscribe refused for ${addr.slice(0, 6)}…: ${j.error?.message || JSON.stringify(j).slice(0, 120)}`);
      return;
    }
    if (j.method === "logsNotification" && j.params) {
      const addr = this.subToAddr.get(j.params.subscription);
      if (!addr) return;
      const v = j.params.result.value;
      this.onLogs({ address: addr, signature: v.signature, err: v.err, logs: v.logs || [], slot: j.params.result.context.slot });
    }
  }

  private heartbeat() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.awaitingPong) { this.fail(this.idx, "down", "no pong (dead socket)"); return; }
    if (this.pending.size > 0 && this.now() - this.openedAt > 15_000) { this.fail(this.idx, "down", "logsSubscribe never answered"); return; }
    if (this.subToAddr.size > 0 && this.now() - this.openedAt > 120_000) this.fails[this.idx] = 0; // healthy for 2 min
    this.awaitingPong = true;
    try { this.ws.ping(); } catch { /* close handler will fire */ }
  }

  /** Called by the watcher when reconciles keep finding txs the socket never delivered. */
  forceReconnect(reason: string) {
    if (this.idx < 0) return;
    this.fail(this.idx, "down", reason);
  }

  private tryPrimary() {
    if (this.stopped || this.idx === 0) return;
    if (this.downUntil[0] > this.now()) { this.primaryTimer = setTimeout(() => this.tryPrimary(), this.opts.wsPrimaryRetryMs); return; }
    console.log(`[ws] trying primary again: ${redactUrl(this.urls[0])}`);
    this.connect(0);
  }

  private fail(i: number, kind: "down" | "exhausted" | "closed", why: string) {
    if (this.stopped) return;
    const t = this.now();
    if (kind === "closed") {
      // a socket that was working and closed: retry the same endpoint quickly once, then back off
      this.fails[i]++;
      if (this.fails[i] > 1) this.downUntil[i] = t + Math.min(this.opts.rpcCooldownMs * 2 ** (this.fails[i] - 2), 15 * 60_000);
    } else {
      this.fails[i]++;
      this.downUntil[i] = t + (kind === "exhausted" ? this.opts.rpcExhaustedCooldownMs : Math.min(this.opts.rpcCooldownMs * 2 ** (this.fails[i] - 1), 15 * 60_000));
    }
    console.warn(`[ws] ${redactUrl(this.urls[i])}: ${why}${this.downUntil[i] > t ? ` — backing off ${Math.round((this.downUntil[i] - t) / 1000)}s` : ""}`);
    this.cleanup();
    this.reconnects++;
    const next = this.pick();
    const wait = this.downUntil[next] > t ? Math.min(this.downUntil[next] - t, 30_000) : 1000;
    this.reconnectTimer = setTimeout(() => this.connect(next), wait);
  }

  private cleanup() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.primaryTimer) clearTimeout(this.primaryTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.pingTimer = this.primaryTimer = this.reconnectTimer = undefined;
    this.awaitingPong = false;
    this.pending.clear();
    this.subToAddr.clear();
    const ws = this.ws;
    this.ws = undefined;
    if (ws) { ws.removeAllListeners(); ws.on("error", () => undefined); try { ws.terminate(); } catch { /* ignore */ } }
  }

  stop() { this.stopped = true; this.cleanup(); }
}
