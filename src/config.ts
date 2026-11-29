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

export function loadSettings(file = process.env.SETTINGS_FILE || "config/settings.json"): Settings {
  return readJson<Settings>(file);
}

export function loadWallets(file = process.env.WALLETS_FILE || "config/wallets.json"): WalletEntry[] {
  const j = readJson<{ wallets: WalletEntry[] }>(file);
  return j.wallets.filter((w) => w.enabled !== false && !w.address.startsWith("REPLACE"));
}

export const env = {
  rpcUrl: process.env.RPC_URL || "https://api.mainnet-beta.solana.com",
  wsUrl: process.env.WS_URL || "wss://api.mainnet-beta.solana.com",
  jupiterApi: (process.env.JUPITER_API || "https://lite-api.jup.ag").replace(/\/$/, ""),
  mode: (process.env.MODE || "paper").toLowerCase(),
  confirmLive: process.env.CONFIRM_LIVE || "",
  dataDir: path.resolve(process.env.DATA_DIR || path.join(root, "data")),
  logLevel: process.env.LOG_LEVEL || "info",
};

export const LIVE_CONFIRM_PHRASE = "I_UNDERSTAND_I_CAN_LOSE_IT_ALL";

/** Live trading needs MODE=live in .env, the --live CLI flag, and the confirm phrase. Anything else = paper. */
export function resolveMode(argv: string[], e = env): "paper" | "live" {
  const flag = argv.includes("--live");
  if (flag && e.mode === "live" && e.confirmLive === LIVE_CONFIRM_PHRASE) return "live";
  if (flag || e.mode === "live") {
    console.warn(
      `[mode] Live requested but not fully enabled (need MODE=live, --live flag and CONFIRM_LIVE=${LIVE_CONFIRM_PHRASE}). Running PAPER.`
    );
  }
  return "paper";
}
