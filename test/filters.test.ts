import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateFilters, TokenFacts } from "../src/filters";
import { RiskManager } from "../src/risk";
import { decideExit } from "../src/exits";
import { resolveMode, LIVE_CONFIRM_PHRASE, Settings } from "../src/config";
import fs from "fs";
import path from "path";

const settings: Settings = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "config", "settings.json"), "utf8"));
const good: TokenFacts = { mint: "M", mintAuthority: null, freezeAuthority: null, liquidityUsd: 50_000, topHolderPct: 5, top10HolderPct: 25, ageMinutes: 60, priceImpactPct: 1 };

test("a clean token passes all filters", () => {
  assert.deepEqual(evaluateFilters(good, settings.filters), { pass: true, reasons: [] });
});

test("each red flag is caught", () => {
  const cases: Array<[Partial<TokenFacts>, RegExp]> = [
    [{ mintAuthority: "Auth" }, /mint authority NOT revoked/],
    [{ freezeAuthority: "Auth" }, /freeze authority NOT revoked/],
    [{ liquidityUsd: 2000 }, /liquidity/],
    [{ liquidityUsd: undefined }, /liquidity unknown/],
    [{ topHolderPct: 35 }, /top holder/],
    [{ top10HolderPct: 80 }, /top10/],
    [{ ageMinutes: 1 }, /age/],
    [{ ageMinutes: 60 * 24 * 30 }, /age/],
    [{ priceImpactPct: 12 }, /price impact/],
  ];
  for (const [patch, re] of cases) {
    const r = evaluateFilters({ ...good, ...patch }, settings.filters);
    assert.equal(r.pass, false, JSON.stringify(patch));
    assert.match(r.reasons.join(";"), re);
  }
});

test("risk: position cap, cooldowns and daily loss cap", () => {
  let now = Date.parse("2026-11-29T00:00:00Z");
  const rm = new RiskManager(settings, () => now);
  const first = rm.check("A", 0, false);
  assert.equal(first.ok, true);
  assert.ok(first.sizeSol <= settings.trading.maxPositionSizeSol);
  assert.equal(rm.check("A", settings.trading.maxOpenPositions, false).ok, false);
  rm.onEntry("A");
  assert.match(rm.check("A", 0, false).reason!, /mint cooldown/);
  rm.onExit(-0.01);
  assert.match(rm.check("B", 0, false).reason!, /cooldown after loss/);
  now += settings.risk.cooldownSecondsAfterLoss * 1000 + 1;
  rm.onExit(-settings.risk.dailyLossCapSol);
  assert.match(rm.check("C", 0, false).reason!, /daily loss cap/);
  now += 24 * 3600 * 1000; // next UTC day resets
  assert.equal(rm.check("C", 0, false).ok, true);
});

test("exits: TP, SL and time stop", () => {
  const p = { mint: "M", wallet: "W", dex: "pumpfun", openedAt: 0, entrySol: 1, tokensRaw: 1n, entrySig: "s" };
  const cfg = { takeProfitPct: 50, stopLossPct: 25, timeStopMinutes: 30 };
  assert.equal(decideExit(p, 1.6, 1000, cfg), "take_profit");
  assert.equal(decideExit(p, 0.7, 1000, cfg), "stop_loss");
  assert.equal(decideExit(p, 1.1, 31 * 60_000, cfg), "time_stop");
  assert.equal(decideExit(p, 1.1, 1000, cfg), null);
});

test("live mode needs env + flag + confirm phrase, otherwise paper", () => {
  const base = { rpcUrl: "", wsUrl: "", jupiterApi: "", dataDir: "", logLevel: "" };
  const warn = console.warn; console.warn = () => undefined;
  try {
    assert.equal(resolveMode([], { ...base, mode: "paper", confirmLive: "" }), "paper");
    assert.equal(resolveMode(["--live"], { ...base, mode: "paper", confirmLive: LIVE_CONFIRM_PHRASE }), "paper");
    assert.equal(resolveMode(["--live"], { ...base, mode: "live", confirmLive: "" }), "paper");
    assert.equal(resolveMode([], { ...base, mode: "live", confirmLive: LIVE_CONFIRM_PHRASE }), "paper");
    assert.equal(resolveMode(["--live"], { ...base, mode: "live", confirmLive: LIVE_CONFIRM_PHRASE }), "live");
  } finally { console.warn = warn; }
});
