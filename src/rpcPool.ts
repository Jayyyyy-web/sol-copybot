import { Connection, ConnectionConfig } from "@solana/web3.js";
import { env, redactUrl, tuning } from "./config";
import { CreditBudget } from "./budget";

/**
 * Helius credit cost per method (https://www.helius.dev/docs/billing/credits, checked 29 Nov 2026).
 * Standard RPC calls, including getTransaction and getSignaturesForAddress, cost 1 credit.
 */
export const HELIUS_CREDITS: Record<string, number> = {
  getProgramAccounts: 10,
  getTransactionsForAddress: 10,
  getTransfersByAddress: 10,
  // DAS (getAsset etc.) = 10, not used by this bot
};
export const heliusCost = (method: string) => HELIUS_CREDITS[method] ?? 1;
/** Helius websockets: 2 credits per 0.1 MB of streamed data. */
export const HELIUS_WS_CREDITS_PER_BYTE = 2 / 100_000;

export const isHelius = (url: string) => /helius/i.test(url);

export type FailKind = "ok" | "rate" | "exhausted" | "down" | "method";

/**
 * Classify a response. "rate"/"down" put the endpoint on a short back-off, "exhausted" (out of
 * credits / bad key) on a long one, "method" only blocks that one method on that endpoint
 * (e.g. public RPC refusing getTokenLargestAccounts) so the call is retried elsewhere.
 */
export function classify(status: number, body: string): FailKind {
  let errText = "";
  let code: number | undefined;
  let isRpcError = false;
  try {
    const j = JSON.parse(body);
    const first = Array.isArray(j) ? j.find((x) => x && x.error) : j;
    if (first && typeof first === "object" && first.error && first.result === undefined) {
      isRpcError = true;
      code = typeof first.error === "object" ? Number(first.error.code) : undefined;
      errText = typeof first.error === "object" ? String(first.error.message ?? "") : String(first.error);
    }
  } catch {
    errText = body.slice(0, 400); // not JSON (HTML error page, plain text)
  }
  const t = errText.toLowerCase();
  const exhausted = /credit|quota|usage limit|max usage|exceeded your|upgrade|plan limit|not allowed to access|api key|unauthori[sz]ed|forbidden|invalid key/.test(t);
  const methodBlocked = /specific rpc call|request blocked|method not (found|supported|allowed)|not available on|is not available|disabled/.test(t);
  if (status === 401 || status === 402) return "exhausted";
  if (status === 403) return methodBlocked ? "method" : "exhausted";
  if (status === 429) return methodBlocked ? "method" : exhausted ? "exhausted" : "rate";
  if (status === 400 || status === 413) return "ok"; // bad request: our problem, not the endpoint's
  if (status !== 200) return "down";
  if (!isRpcError) return "ok";
  if (code === 429 || code === -32429 || code === -32005 || /too many requests|rate limit/.test(t)) return "rate";
  if (methodBlocked) return "method";
  if (code === -32052 || exhausted) return "exhausted";
  return "ok"; // ordinary JSON-RPC error (e.g. slot skipped): pass it to the caller
}

interface EndpointState { url: string; downUntil: number; fails: number; methodDownUntil: Map<string, number> }

export interface UsageSnapshot {
  startedAt: number;
  uptimeSec: number;
  calls: number;
  heliusCredits: number;
  wsBytes: number;
  wsHeliusBytes: number;
  failovers: number;
  byMethod: Record<string, number>;
  byEndpoint: Record<string, number>;
  activeHttp: string;
  activeWs: string;
}

/**
 * Ordered list of HTTP RPC endpoints with automatic failover and a usage/credit counter.
 * Requests always go to the first endpoint that is not backing off, so traffic returns to the
 * primary on its own once its back-off expires.
 */
export class RpcPool {
  private eps: EndpointState[];
  public readonly startedAt: number;
  public calls = 0;
  public heliusCredits = 0;
  public wsBytes = 0;
  public wsHeliusBytes = 0;
  public failovers = 0;
  public byMethod: Record<string, number> = {};
  public byEndpoint: Record<string, number> = {};
  public activeWs = "";
  public budget?: CreditBudget;
  private lastActive = 0;

  constructor(urls: string[], private fetchImpl: typeof fetch = fetch, private now: () => number = Date.now, private opts = tuning) {
    if (!urls.length) throw new Error("RpcPool needs at least one URL");
    for (const u of urls) if (!/^https?:\/\//.test(u)) throw new Error(`RPC URL must start with http(s):// — got "${redactUrl(u)}". Paste the full URL, not only the key.`);
    this.eps = urls.map((url) => ({ url, downUntil: 0, fails: 0, methodDownUntil: new Map() }));
    this.startedAt = now();
  }

  get urls() { return this.eps.map((e) => e.url); }
  get primary() { return this.eps[0].url; }

  /** Index order of endpoints to try for this method right now. */
  private order(method: string): EndpointState[] {
    const t = this.now();
    const healthy = this.eps.filter((e) => e.downUntil <= t && (e.methodDownUntil.get(method) ?? 0) <= t);
    // if everything is backing off, still try them all (soonest-recovering first) rather than fail outright
    const rest = this.eps.filter((e) => !healthy.includes(e)).sort((a, b) => a.downUntil - b.downUntil);
    return [...healthy, ...rest];
  }

  activeUrl(method = "getSlot"): string { return this.order(method)[0].url; }

  /** Record WS bytes (for the Helius data-streaming estimate). */
  addWsBytes(url: string, n: number) {
    this.wsBytes += n;
    if (isHelius(url)) { this.wsHeliusBytes += n; this.heliusCredits += n * HELIUS_WS_CREDITS_PER_BYTE; this.budget?.add(n * HELIUS_WS_CREDITS_PER_BYTE); }
  }

  private count(url: string, methods: string[]) {
    const host = hostOf(url);
    for (const m of methods) {
      this.calls++;
      this.byMethod[m] = (this.byMethod[m] || 0) + 1;
      this.byEndpoint[host] = (this.byEndpoint[host] || 0) + 1;
      if (isHelius(url)) { this.heliusCredits += heliusCost(m); this.budget?.add(heliusCost(m)); }
    }
  }

  private markFail(e: EndpointState, kind: FailKind, methods: string[]) {
    const t = this.now();
    if (kind === "method") {
      for (const m of methods) e.methodDownUntil.set(m, t + this.opts.rpcExhaustedCooldownMs);
      return;
    }
    e.fails++;
    const ms = kind === "exhausted" ? this.opts.rpcExhaustedCooldownMs : Math.min(this.opts.rpcCooldownMs * 2 ** (e.fails - 1), 15 * 60_000);
    e.downUntil = t + ms;
    console.warn(`[rpc] ${redactUrl(e.url)} ${kind === "exhausted" ? "out of credits / key refused" : kind === "rate" ? "rate limited" : "unreachable"} — backing off ${Math.round(ms / 1000)}s`);
  }

  /**
   * POST a JSON-RPC body (single or batch) with failover. Returns the raw Response of the first
   * endpoint that answered acceptably, or the last answer if every endpoint failed.
   */
  async post(body: string): Promise<Response> {
    let methods: string[] = [];
    try { const j = JSON.parse(body); methods = (Array.isArray(j) ? j : [j]).map((x) => String(x.method)); } catch { methods = ["unknown"]; }
    const key = methods[0] || "unknown";
    const order = this.order(key);
    let last: Response | undefined;
    let lastErr: unknown;
    for (let i = 0; i < order.length; i++) {
      const e = order[i];
      this.count(e.url, methods);
      try {
        const r = await this.fetchImpl(e.url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(this.opts.rpcTimeoutMs) });
        const text = await r.text();
        const kind = classify(r.status, text);
        const resp = new Response(text, { status: r.status, headers: { "content-type": "application/json" } });
        if (kind === "ok") {
          if (e.fails) e.fails = 0;
          const idx = this.eps.indexOf(e);
          if (idx !== this.lastActive) {
            console.log(`[rpc] HTTP now using ${idx === 0 ? "primary" : `backup #${idx}`}: ${redactUrl(e.url)}`);
            this.lastActive = idx;
          }
          return resp;
        }
        this.markFail(e, kind, methods);
        last = resp;
      } catch (err) {
        lastErr = err;
        this.markFail(e, "down", methods);
      }
      if (i + 1 < order.length) this.failovers++;
    }
    if (last) return last;
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  /** JSON-RPC call returning `result`; throws on error. */
  async call<T>(method: string, params: unknown[] = []): Promise<T> {
    const r = await this.post(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
    if (r.status === 429) throw new Error("429 rate limited");
    const j = (await r.json()) as { result?: T; error?: { code: number; message: string } };
    if (j.error) throw new Error(`${j.error.code} ${j.error.message}`);
    return j.result as T;
  }

  /** web3.js Connection whose HTTP traffic goes through this pool (counted + failover). */
  connection(extra: ConnectionConfig = {}): Connection {
    const poolFetch = (async (_input: unknown, init?: RequestInit) => this.post(String(init?.body ?? ""))) as unknown as typeof fetch;
    return new Connection(this.primary, { commitment: "confirmed", disableRetryOnRateLimit: true, ...extra, fetch: poolFetch });
  }

  snapshot(): UsageSnapshot {
    return {
      startedAt: this.startedAt, uptimeSec: Math.max(1, Math.round((this.now() - this.startedAt) / 1000)),
      calls: this.calls, heliusCredits: Math.round(this.heliusCredits * 10) / 10, wsBytes: this.wsBytes, wsHeliusBytes: this.wsHeliusBytes,
      failovers: this.failovers, byMethod: { ...this.byMethod }, byEndpoint: { ...this.byEndpoint },
      activeHttp: hostOf(this.activeUrl()), activeWs: this.activeWs ? hostOf(this.activeWs) : "",
    };
  }
}

export function hostOf(u: string): string { try { return new URL(u).host; } catch { return redactUrl(u); } }

/** One-line usage summary for the status log. */
export function usageLine(s: UsageSnapshot, monthly = tuning.monthlyCredits): string {
  const h = s.uptimeSec / 3600;
  const perHr = s.calls / h;
  const credHr = s.heliusCredits / h;
  const days = credHr > 0 ? monthly / (credHr * 24) : Infinity;
  const top = Object.entries(s.byMethod).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([m, n]) => `${m} ${Math.round(n / h)}`).join(", ");
  return `[rpc] ${s.calls} calls (${Math.round(perHr)}/h: ${top || "none"}) | est Helius credits ${Math.round(credHr)}/h ≈ ${Math.round(credHr * 24)}/day${Number.isFinite(days) ? ` → ${(monthly / 1000).toFixed(0)}k lasts ~${days.toFixed(0)} days` : ""} | ws ${(s.wsBytes / 1e6).toFixed(2)} MB | http ${s.activeHttp} ws ${s.activeWs || "-"} | failovers ${s.failovers}`;
}

let shared: RpcPool | undefined;
/** Process-wide pool built from .env (RPC_URL, RPC_URL_BACKUP, ..., public fallback). */
export function rpc(): RpcPool {
  if (!shared) { shared = new RpcPool(env.rpcUrls); shared.budget = new CreditBudget(); }
  return shared;
}
