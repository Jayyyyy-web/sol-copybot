import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocketServer } from "ws";
import { AddressInfo } from "net";
import { TtlLru } from "../src/cache";
import { RpcPool, classify, heliusCost, usageLine } from "../src/rpcPool";
import { buildEndpointList, redactUrl, tuning } from "../src/config";
import { logsMayBeSwap } from "../src/watcher";
import { LogsSocket, LogsEvent } from "../src/wsLogs";

// ---------- cache ----------
test("TtlLru: expires entries after their TTL", () => {
  let now = 0;
  const c = new TtlLru<string, number>(10, 1000, () => now);
  c.set("a", 1);
  c.set("b", 2, 5000);
  assert.equal(c.get("a"), 1);
  now = 1500;
  assert.equal(c.get("a"), undefined);
  assert.equal(c.get("b"), 2);
  now = 6000;
  assert.equal(c.has("b"), false);
});

test("TtlLru: evicts least recently used beyond max size; ttl 0 disables", () => {
  const c = new TtlLru<string, number>(2, 60_000);
  c.set("a", 1); c.set("b", 2);
  c.get("a"); // a is now most recent
  c.set("c", 3);
  assert.equal(c.has("b"), false);
  assert.equal(c.get("a"), 1);
  assert.equal(c.get("c"), 3);
  c.set("d", 4, 0);
  assert.equal(c.has("d"), false);
  assert.equal(c.hits, 3);
});

// ---------- classification ----------
test("classify: rate limits, credit exhaustion, blocked methods and normal errors", () => {
  assert.equal(classify(200, '{"jsonrpc":"2.0","result":{"meta":{"logMessages":["insufficient funds","upgrade"]}},"id":1}'), "ok");
  assert.equal(classify(429, '{"error":{"code":429,"message":"Too many requests"}}'), "rate");
  assert.equal(classify(429, '{"jsonrpc":"2.0","error":{"code": 429,"message":"Too many requests for a specific RPC call"}}'), "method");
  assert.equal(classify(429, '{"jsonrpc":"2.0","error":{"code":-32429,"message":"max usage reached"}}'), "exhausted");
  assert.equal(classify(401, "Unauthorized"), "exhausted");
  assert.equal(classify(200, '{"jsonrpc":"2.0","error":{"code":-32602,"message":"Request blocked"},"id":1}'), "method");
  assert.equal(classify(200, '{"error":{"code":-32052,"message":"API key is not allowed to access blockchain"}}'), "exhausted");
  assert.equal(classify(200, '{"jsonrpc":"2.0","error":{"code":-32009,"message":"Slot 1 was skipped"},"id":1}'), "ok");
  assert.equal(classify(502, "<html>Bad gateway</html>"), "down");
});

// ---------- endpoint lists ----------
test("endpoint list: primary, backups, then public fallback; RPC_URLS overrides", () => {
  const e = { RPC_URL: "https://a.helius-rpc.com/?api-key=K", RPC_URL_BACKUP: "https://b.example", WS_URL: "wss://a", WS_URL_BACKUP: "wss://b" } as NodeJS.ProcessEnv;
  assert.deepEqual(buildEndpointList(e, "RPC"), ["https://a.helius-rpc.com/?api-key=K", "https://b.example", "https://api.mainnet-beta.solana.com"]);
  assert.deepEqual(buildEndpointList(e, "WS"), ["wss://a", "wss://b", "wss://api.mainnet-beta.solana.com"]);
  assert.deepEqual(buildEndpointList({ RPC_URLS: "https://x, https://y", RPC_PUBLIC_FALLBACK: "false" } as NodeJS.ProcessEnv, "RPC"), ["https://x", "https://y"]);
  assert.deepEqual(buildEndpointList({} as NodeJS.ProcessEnv, "RPC"), ["https://api.mainnet-beta.solana.com"]);
  assert.equal(redactUrl("https://mainnet.helius-rpc.com/?api-key=abc-123"), "https://mainnet.helius-rpc.com/?api-key=***");
  assert.equal(redactUrl("https://solana-mainnet.g.alchemy.com/v2/AbCdEfGh12345678"), "https://solana-mainnet.g.alchemy.com/v2/***");
});

// ---------- HTTP failover ----------
type Handler = (url: string, method: string) => { status: number; body: string } | "throw";
function fakeFetch(h: Handler, log: string[]) {
  return (async (url: string, init?: RequestInit) => {
    const method = JSON.parse(String(init?.body)).method;
    log.push(`${new URL(url).host}:${method}`);
    const r = h(url, method);
    if (r === "throw") throw new Error("ECONNREFUSED");
    const reqId = JSON.parse(String(init?.body)).id;
    return new Response(r.body.replace('"id":1', `"id":${JSON.stringify(reqId)}`), { status: r.status });
  }) as unknown as typeof fetch;
}
const ok = (result: unknown) => ({ status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 1, result }) });
const opts = { ...tuning, rpcCooldownMs: 1000, rpcExhaustedCooldownMs: 60_000, rpcTimeoutMs: 1000 };

test("pool: fails over on 429 and returns to the primary after its back-off", async () => {
  let now = 0;
  let primaryLimited = true;
  const log: string[] = [];
  const pool = new RpcPool(["https://p.helius-rpc.com/?api-key=K", "https://backup.example", "https://api.mainnet-beta.solana.com"],
    fakeFetch((u, m) => (u.includes("helius") && primaryLimited ? { status: 429, body: "Too Many Requests" } : ok(m === "getSlot" ? 42 : null)), log), () => now, opts);
  assert.equal(await pool.call("getSlot"), 42);
  assert.deepEqual(log, ["p.helius-rpc.com:getSlot", "backup.example:getSlot"]);
  assert.equal(pool.failovers, 1);
  log.length = 0;
  await pool.call("getSlot"); // primary still backing off -> straight to backup
  assert.deepEqual(log, ["backup.example:getSlot"]);
  primaryLimited = false;
  now = 1500; // back-off (1 s) over
  log.length = 0;
  await pool.call("getSlot");
  assert.deepEqual(log, ["p.helius-rpc.com:getSlot"]);
  // credits are only counted for Helius calls
  assert.equal(pool.heliusCredits, 2);
  assert.equal(pool.calls, 4);
  assert.equal(pool.byMethod.getSlot, 4);
});

test("pool: network errors and 5xx fail over; out-of-credit gets a long back-off", async () => {
  let now = 0;
  const log: string[] = [];
  const pool = new RpcPool(["https://p.helius-rpc.com", "https://b.example"],
    fakeFetch((u) => (u.includes("helius") ? { status: 429, body: '{"jsonrpc":"2.0","error":{"code":-32429,"message":"max usage reached"}}' } : ok(1)), log), () => now, opts);
  await pool.call("getSlot");
  now = 30_000; // short cooldown would be over, exhausted one is not
  log.length = 0;
  await pool.call("getSlot");
  assert.deepEqual(log, ["b.example:getSlot"]);
  now = 61_000;
  log.length = 0;
  await pool.call("getSlot");
  assert.equal(log[0], "p.helius-rpc.com:getSlot");

  const log2: string[] = [];
  const pool2 = new RpcPool(["https://down.example", "https://five.example", "https://up.example"],
    fakeFetch((u) => (u.includes("down") ? "throw" : u.includes("five") ? { status: 503, body: "unavailable" } : ok(7)), log2), () => 0, opts);
  assert.equal(await pool2.call("getSlot"), 7);
  assert.deepEqual(log2, ["down.example:getSlot", "five.example:getSlot", "up.example:getSlot"]);
});

test("pool: a method blocked on one endpoint only skips that method there", async () => {
  const log: string[] = [];
  const pool = new RpcPool(["https://public.example", "https://full.example"],
    fakeFetch((u, m) => (u.includes("public") && m === "getTokenLargestAccounts" ? { status: 200, body: '{"jsonrpc":"2.0","error":{"code":-32602,"message":"Request blocked"},"id":1}' } : ok(m)), log), () => 0, opts);
  assert.equal(await pool.call("getTokenLargestAccounts", ["M"]), "getTokenLargestAccounts");
  assert.equal(await pool.call("getSlot"), "getSlot");
  assert.equal(await pool.call("getTokenLargestAccounts", ["M"]), "getTokenLargestAccounts");
  assert.deepEqual(log, ["public.example:getTokenLargestAccounts", "full.example:getTokenLargestAccounts", "public.example:getSlot", "full.example:getTokenLargestAccounts"]);
});

test("pool: when every endpoint fails the last error is surfaced; JSON-RPC app errors are not failovers", async () => {
  const pool = new RpcPool(["https://a.example", "https://b.example"], fakeFetch(() => ({ status: 429, body: "slow down" }), []), () => 0, opts);
  await assert.rejects(pool.call("getSlot"), /429/);
  const log: string[] = [];
  const pool2 = new RpcPool(["https://a.example", "https://b.example"], fakeFetch(() => ({ status: 200, body: '{"jsonrpc":"2.0","error":{"code":-32009,"message":"Slot skipped"},"id":1}' }), log), () => 0, opts);
  await assert.rejects(pool2.call("getBlock"), /Slot skipped/);
  assert.equal(log.length, 1);
});

test("pool: web3 Connection traffic is routed and counted", async () => {
  const log: string[] = [];
  const pool = new RpcPool(["https://p.helius-rpc.com", "https://b.example"], fakeFetch((u) => (u.includes("helius") ? "throw" : ok(123)), log), () => 0, opts);
  const conn = pool.connection();
  assert.equal(await conn.getSlot(), 123);
  assert.deepEqual(log, ["p.helius-rpc.com:getSlot", "b.example:getSlot"]);
  assert.equal(pool.byEndpoint["b.example"], 1);
  assert.match(usageLine(pool.snapshot()), /est Helius credits/);
  assert.equal(heliusCost("getProgramAccounts"), 10);
  assert.equal(heliusCost("getTransaction"), 1);
});

test("pool: rejects a bare API key instead of a URL", () => {
  assert.throws(() => new RpcPool(["abc123"]), /must start with http/);
});

// ---------- log prefilter ----------
test("logsMayBeSwap: plain transfers/closes skipped, DEX programs and odd logs fetched", () => {
  const sys = ["Program 11111111111111111111111111111111 invoke [1]", "Program 11111111111111111111111111111111 success"];
  const close = ["Program ComputeBudget111111111111111111111111111111 invoke [1]", "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [1]", "Program log: Instruction: CloseAccount"];
  const pump = ["Program ComputeBudget111111111111111111111111111111 invoke [1]", "Program 6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P invoke [1]", "Program log: Instruction: Buy"];
  assert.equal(logsMayBeSwap(sys), false);
  assert.equal(logsMayBeSwap(close), false);
  assert.equal(logsMayBeSwap(pump), true);
  assert.equal(logsMayBeSwap([]), true);
  assert.equal(logsMayBeSwap([...sys, "Log truncated"]), true);
});

// ---------- websocket failover ----------
function wsServer(behaviour: "refuse-subscribe" | "good") {
  const wss = new WebSocketServer({ port: 0 });
  let subId = 100;
  wss.on("connection", (sock) => {
    if (behaviour === "refuse-subscribe") { sock.close(1011, "nope"); return; }
    sock.on("message", (m) => {
      const j = JSON.parse(String(m));
      if (j.method === "logsSubscribe") {
        const id = ++subId;
        sock.send(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: id }));
        setTimeout(() => sock.send(JSON.stringify({ jsonrpc: "2.0", method: "logsNotification", params: { subscription: id, result: { context: { slot: 9 }, value: { signature: `sig-${(wss.address() as AddressInfo).port}`, err: null, logs: ["x"] } } } })), 20);
      }
    });
  });
  const url = () => `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  return { wss, url };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("ws: dead primary fails over to backup, gap is reported, primary is retried later", async () => {
  const bad = wsServer("refuse-subscribe");
  const good = wsServer("good");
  await wait(50);
  const events: LogsEvent[] = [];
  const gaps: string[] = [];
  const badUrl = bad.url();
  const sock = new LogsSocket([badUrl, good.url()], ["WALLET"], (e) => events.push(e), (g) => gaps.push(g), undefined,
    { wsPingMs: 1000, wsPrimaryRetryMs: 600, rpcCooldownMs: 200, rpcExhaustedCooldownMs: 1000 });
  sock.start();
  let primary2: WebSocketServer | undefined;
  try {
  for (let i = 0; i < 60 && !events.length; i++) await wait(50);
  assert.ok(events.length >= 1, "got a notification via the backup");
  assert.equal(events[0].address, "WALLET");
  assert.equal(sock.activeIndex, 1);
  // primary comes back: next retry should move to it
  bad.wss.close();
  primary2 = new WebSocketServer({ port: Number(new URL(badUrl).port) });
  primary2.on("connection", (s) => s.on("message", (m) => { const j = JSON.parse(String(m)); s.send(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: 1 })); }));
  for (let i = 0; i < 60 && (sock.activeIndex as number) !== 0; i++) await wait(50);
  assert.equal(sock.activeIndex as number, 0, "switched back to primary");
  assert.ok(gaps.length >= 1, "reconnect reported as a gap");
  } finally {
    sock.stop();
    good.wss.close(); bad.wss.close(); primary2?.close();
  }
});

// ---------- daily credit budget ----------
import { CreditBudget, effective } from "../src/budget";
import { WalletWatcher } from "../src/watcher";

test("budget: normal → saver on a hot hour or 85% of the day → strict when the day is spent; recovers as credits age out", () => {
  let now = 0;
  const b = new CreditBudget(24_000, () => now, false); // 1000/hour share
  for (let i = 0; i < 60; i++) { b.add(20); now += 60_000; } // 1200 in an hour: fine
  assert.equal(b.mode(), "normal");
  b.add(400); // hour = 1580 > 1.5 x 1000
  assert.equal(b.mode(), "saver");
  now += 61 * 60_000; // that hour ages out
  assert.equal(b.mode(), "normal");
  b.add(24_000);
  assert.equal(b.mode(), "strict");
  now += 24 * 3600_000 + 60_000;
  assert.equal(b.mode(), "normal");
  assert.equal(new CreditBudget(0, () => 0, false).mode(), "normal"); // 0 = no budget
});

test("budget: saver/strict slow things down, never speed them up", () => {
  const t = { ...tuning, reconcileMs: 30_000, reconcileOpenMs: 15_000, slotPollMs: 30_000, lazyHolderCheck: false, fetchRetryMs: 200, fetchMaxMs: 4000 };
  const n = effective("normal", t), s = effective("saver", t), x = effective("strict", t);
  assert.equal(n.reconcileMs, 30_000); assert.equal(n.fetchMissed, true); assert.equal(n.lazyHolderCheck, false);
  assert.equal(s.reconcileMs, 300_000); assert.equal(s.reconcileOpenMs, 60_000); assert.equal(s.lazyHolderCheck, true); assert.equal(s.fetchMissed, false);
  assert.equal(x.reconcileMs, 0); assert.equal(x.slotPollMs, 0); assert.ok(x.fetchMaxMs <= s.fetchMaxMs);
});

test("watcher: an unfetchable signature is retried a bounded number of times, then dropped for good", async () => {
  const log: string[] = [];
  const pool = new RpcPool(["https://backup.example"], fakeFetch(() => ok(null), log), Date.now, opts);
  const t = { ...tuning, fetchRetryMs: 10, fetchMaxMs: 50, maxFetchAttempts: 3 };
  const w = new WalletWatcher(pool, [{ address: "W", label: "w", enabled: true } as never], () => {}, 0, () => false, t, [], undefined);
  const handle = (w as unknown as { handle: (w: unknown, s: string, at: number, via: string) => Promise<void> }).handle.bind(w);
  const wallet = { address: "W", label: "w" };
  for (let i = 0; i < 6; i++) await handle(wallet, "SIG", Date.now(), "backfill");
  const calls = log.length;
  assert.ok(calls >= 3 && calls <= 3 * 6, `bounded getTransaction calls, got ${calls}`);
  await handle(wallet, "SIG", Date.now(), "ws");
  assert.equal(log.length, calls, "no more calls once given up");
  assert.equal(w.stats.fetchFailed, 3);
});
