import fs from "fs";
import path from "path";
import dotenv from "dotenv";

dotenv.config();

export interface Settings {
  trading: {
    positionSizeSol: number;
    maxPositionSizeSol: number;
    maxOpenPositions: number;
    minWalletBuySol: number;
    copySells: boolean;
    /** Skip wallet buys on these venues (fresh launch curves). Default: pumpfun + raydium-launchlab. */
    skipDexes?: string[];
    /** Mirror the wallet's partial sells (sell the same % of the position). Default true. */
    proportionalSells?: boolean;
  };
  filters: FilterConfig;
  risk: { dailyLossCapSol: number; cooldownSecondsPerMint: number; cooldownSecondsAfterLoss: number };
  exits: { takeProfitPct: number; stopLossPct: number; timeStopMinutes: number; followWalletSell: boolean; pollSeconds: number };
  paper: { simulatedLatencyMs: number; extraSlippageBps: number; networkFeeSol: number; startingBalanceSol: number };
  live: { slippageBps: number; priorityFeeLamports: number; useJito: boolean; jitoTipLamports: number; jitoUrl: string };
}

export interface FilterConfig {
  requireMintAuthorityRevoked: boolean;
  requireFreezeAuthorityRevoked: boolean;
  minLiquidityUsd: number;
  maxTopHolderPct: number;
  maxTop10HolderPct: number;
  minTokenAgeMinutes: number;
  maxTokenAgeHours: number;
  maxPriceImpactPct: number;
  allowUnknownLiquidity: boolean;
  allowUnknownAge: boolean;
  allowUnknownHolders: boolean;
  blacklistMints: string[];
}

export interface WalletEntry { address: string; label?: string; enabled?: boolean }

const root = path.resolve(__dirname, "..", "..");

function readJson<T>(rel: string): T {
  const p = path.isAbsolute(rel) ? rel : path.join(root, rel);
  return JSON.parse(fs.readFileSync(p, "utf8")) as T;
}

export const DEFAULT_SKIP_DEXES = ["pumpfun", "raydium-launchlab"];

export function loadSettings(file = process.env.SETTINGS_FILE || "config/settings.json"): Settings {
  return withDefaults(readJson<Settings>(file));
}

/** Fill in settings added after a user's settings.json was written. */
export function withDefaults(s: Settings): Settings {
  s.trading.skipDexes = s.trading.skipDexes ?? [...DEFAULT_SKIP_DEXES];
  s.trading.proportionalSells = s.trading.proportionalSells ?? true;
  return s;
}

export function loadWallets(file = process.env.WALLETS_FILE || "config/wallets.json"): WalletEntry[] {
  const j = readJson<{ wallets: WalletEntry[] }>(file);
  return j.wallets.filter((w) => w.enabled !== false && !w.address.startsWith("REPLACE"));
}

export const PUBLIC_RPC_URL = "https://api.mainnet-beta.solana.com";
export const PUBLIC_WS_URL = "wss://api.mainnet-beta.solana.com";

const splitList = (v?: string) => (v || "").split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);

/**
 * Ordered endpoint list: RPC_URLS (comma list) if set, otherwise RPC_URL, RPC_URL_BACKUP, RPC_URL_BACKUP_2.
 * The public mainnet endpoint is always appended as the last resort unless RPC_PUBLIC_FALLBACK=false.
 */
export function buildEndpointList(e: NodeJS.ProcessEnv, kind: "RPC" | "WS"): string[] {
  const pub = kind === "RPC" ? PUBLIC_RPC_URL : PUBLIC_WS_URL;
  const listed = splitList(e[`${kind}_URLS`]);
  const urls = listed.length ? listed : [e[`${kind}_URL`], e[`${kind}_URL_BACKUP`], e[`${kind}_URL_BACKUP_2`]].map((x) => (x || "").trim()).filter(Boolean);
  if ((e.RPC_PUBLIC_FALLBACK || "true").toLowerCase() !== "false" || urls.length === 0) urls.push(pub);
  return [...new Set(urls)];
}

/** Hide API keys when printing endpoints. */
export function redactUrl(u: string): string {
  return u.replace(/(api[-_]?key=)[^&]+/gi, "$1***").replace(/(\/v2\/)[A-Za-z0-9_-]{8,}/, "$1***").replace(/(\/)[A-Za-z0-9]{24,}(\/?$)/, "$1***$2");
}

const num = (k: string, d: number) => { const v = process.env[k]; return v === undefined || v === "" || !Number.isFinite(Number(v)) ? d : Number(v); };
const bool = (k: string, d: boolean) => { const v = process.env[k]; return v === undefined || v === "" ? d : !["false", "0", "no", "off"].includes(v.toLowerCase()); };

/** Credit-saving and failover knobs. Every one has a default, so an old .env keeps working. */
export const tuning = {
  // reconcile = re-list the wallet's recent signatures to catch anything the websocket missed
  reconcileMs: num("RECONCILE_MS", num("BACKFILL_MS", 30_000)), // every 30 s per wallet (0 = only after gaps)
  reconcileOpenMs: num("RECONCILE_OPEN_MS", 15_000), // while we hold a position copied from that wallet
  reconcileAfterGap: bool("RECONCILE_AFTER_GAP", true), // right after a websocket reconnect
  slotPollMs: num("SLOT_POLL_MS", 30_000), // slot-lag stat only; 0 = off
  prefilterLogs: bool("PREFILTER_LOGS", true), // skip getTransaction for txs whose logs show no swap program
  mintInfoTtlMs: num("MINT_INFO_TTL_MS", 3_600_000),
  holdersTtlMs: num("HOLDERS_TTL_MS", 300_000),
  factsTtlMs: num("FACTS_TTL_MS", 60_000),
  rejectTtlMs: num("REJECT_TTL_MS", 300_000), // re-use a "failed filters" decision for this long
  hardRejectTtlMs: num("HARD_REJECT_TTL_MS", 3_600_000), // ...or this long for mint/freeze authority / blacklist
  cacheMaxMints: num("CACHE_MAX_MINTS", 1000),
  freeAuthorityCheck: bool("FREE_AUTHORITY_CHECK", true), // Jupiter token audit first, RPC only if unknown
  lazyHolderCheck: bool("LAZY_HOLDER_CHECK", false), // true = holder check (2 calls) only after every other filter passed (slower, cheaper)
  // failover
  rpcTimeoutMs: num("RPC_TIMEOUT_MS", 10_000),
  rpcCooldownMs: num("RPC_COOLDOWN_MS", 60_000), // first back-off for a failing endpoint (doubles, max 15 min)
  rpcExhaustedCooldownMs: num("RPC_EXHAUSTED_COOLDOWN_MS", 1_800_000), // credits/auth errors: 30 min
  wsPrimaryRetryMs: num("WS_PRIMARY_RETRY_MS", 600_000), // on a backup websocket, try the primary again every 10 min
  wsPingMs: num("WS_PING_MS", 20_000),
  wsMissThreshold: num("WS_MISS_THRESHOLD", 2), // reconciles in a row that found missed txs -> reconnect websocket
  monthlyCredits: num("HELIUS_MONTHLY_CREDITS", 1_000_000),
  dailyCreditBudget: num("HELIUS_DAILY_CREDIT_BUDGET", 30_000), // self-throttle above this (0 = off)
  wsCommitment: (process.env.WS_COMMITMENT || "processed") as "processed" | "confirmed", // processed = notified ~0.5-1 s earlier
  fetchRetryMs: num("FETCH_RETRY_MS", 200), // getTransaction retry spacing after a notification...
  fetchFirstDelayMs: num("FETCH_FIRST_DELAY_MS", 400), // with processed: wait this long before the first fetch
  fetchMaxMs: num("FETCH_MAX_MS", 4000), // ...for at most this long, then the reconcile takes over
  maxFetchAttempts: num("MAX_FETCH_ATTEMPTS", 3), // per signature, ever (no endless retries)
  exitPollMs: num("EXIT_POLL_MS", 5000), // price check for open positions (Jupiter, free); 0 = settings.json exits.pollSeconds
};

export const env = {
  rpcUrls: buildEndpointList(process.env, "RPC"),
  wsUrls: buildEndpointList(process.env, "WS"),
  rpcUrl: process.env.RPC_URL || process.env.RPC_URLS?.split(",")[0]?.trim() || PUBLIC_RPC_URL,
  wsUrl: process.env.WS_URL || process.env.WS_URLS?.split(",")[0]?.trim() || PUBLIC_WS_URL,
  jupiterApi: (process.env.JUPITER_API || "https://lite-api.jup.ag").replace(/\/$/, ""),
  mode: (process.env.MODE || "paper").toLowerCase(),
  confirmLive: process.env.CONFIRM_LIVE || "",
  dataDir: path.resolve(process.env.DATA_DIR || path.join(root, "data")),
  logLevel: process.env.LOG_LEVEL || "info",
};

export const LIVE_CONFIRM_PHRASE = "I_UNDERSTAND_I_CAN_LOSE_IT_ALL";

/** Live trading needs MODE=live in .env, the --live CLI flag, and the confirm phrase. Anything else = paper. */
export function resolveMode(argv: string[], e: { mode: string; confirmLive: string } = env): "paper" | "live" {
  const flag = argv.includes("--live");
  if (flag && e.mode === "live" && e.confirmLive === LIVE_CONFIRM_PHRASE) return "live";
  if (flag || e.mode === "live") {
    console.warn(
      `[mode] Live requested but not fully enabled (need MODE=live, --live flag and CONFIRM_LIVE=${LIVE_CONFIRM_PHRASE}). Running PAPER.`
    );
  }
  return "paper";
}
