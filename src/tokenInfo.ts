import { Connection, PublicKey } from "@solana/web3.js";
import { TtlLru } from "./cache";
import { env, tuning } from "./config";
import { TokenFacts } from "./filters";
import { dexscreenerPairCreatedAt, getPrices } from "./jupiter";

export interface MintInfo { decimals: number; supply: bigint; mintAuthority: string | null; freezeAuthority: string | null }
export interface Holders { topHolderPct: number; top10HolderPct: number }
export interface JupAudit { mintAuthority?: string | null; freezeAuthority?: string | null; decimals?: number; supplyUi?: number; liquidityUsd?: number; createdAtMs?: number }

// All keyed by mint. Sizes/TTLs from .env (see .env.example).
export const caches = {
  mintInfo: new TtlLru<string, MintInfo>(tuning.cacheMaxMints, tuning.mintInfoTtlMs),
  holders: new TtlLru<string, Holders>(tuning.cacheMaxMints, tuning.holdersTtlMs),
  audit: new TtlLru<string, JupAudit>(tuning.cacheMaxMints, tuning.factsTtlMs),
  facts: new TtlLru<string, { at: number; facts: TokenFacts }>(tuning.cacheMaxMints, tuning.factsTtlMs),
};

const inflight = new Map<string, Promise<unknown>>();
/** Collapse concurrent lookups of the same key into one request. */
function once<T>(key: string, f: () => Promise<T>): Promise<T> {
  const p = inflight.get(key) as Promise<T> | undefined;
  if (p) return p;
  const q = f().finally(() => inflight.delete(key));
  inflight.set(key, q);
  return q;
}

/** 1 RPC credit (getAccountInfo), cached per mint for MINT_INFO_TTL_MS. */
export async function getMintInfo(conn: Connection, mint: string): Promise<MintInfo | undefined> {
  const hit = caches.mintInfo.get(mint);
  if (hit) return hit;
  return once(`mi:${mint}`, async () => {
    const acc = await conn.getParsedAccountInfo(new PublicKey(mint), "confirmed");
    const data = acc.value?.data as { parsed?: { info?: Record<string, unknown> } } | undefined;
    const info = data?.parsed?.info;
    if (!info) return undefined;
    const mi: MintInfo = {
      decimals: Number(info.decimals),
      supply: BigInt(String(info.supply)),
      mintAuthority: (info.mintAuthority as string | null) ?? null,
      freezeAuthority: (info.freezeAuthority as string | null) ?? null,
    };
    caches.mintInfo.set(mint, mi);
    return mi;
  });
}

/**
 * Free (not Helius) token audit from Jupiter's token API: mint/freeze authority, supply, liquidity,
 * first-pool time. Lets the bot skip the getAccountInfo call for most tokens.
 */
export async function jupiterAudit(mint: string): Promise<JupAudit | undefined> {
  const hit = caches.audit.get(mint);
  if (hit) return hit;
  return once(`ja:${mint}`, async () => {
    try {
      const r = await fetch(`${env.jupiterApi}/tokens/v2/search?query=${mint}`, { signal: AbortSignal.timeout(4000) });
      if (!r.ok) return undefined;
      const arr = (await r.json()) as Array<{ id: string; decimals?: number; totalSupply?: number; liquidity?: number; createdAt?: string; firstPool?: { createdAt?: string }; audit?: { mintAuthorityDisabled?: boolean; freezeAuthorityDisabled?: boolean } }>;
      const t = Array.isArray(arr) ? arr.find((x) => x.id === mint) : undefined;
      if (!t) return undefined;
      const a: JupAudit = {
        mintAuthority: t.audit?.mintAuthorityDisabled === true ? null : t.audit?.mintAuthorityDisabled === false ? "(enabled per Jupiter audit)" : undefined,
        freezeAuthority: t.audit?.freezeAuthorityDisabled === true ? null : t.audit?.freezeAuthorityDisabled === false ? "(enabled per Jupiter audit)" : undefined,
        decimals: t.decimals, supplyUi: t.totalSupply, liquidityUsd: t.liquidity,
        createdAtMs: t.firstPool?.createdAt ? Date.parse(t.firstPool.createdAt) : t.createdAt ? Date.parse(t.createdAt) : undefined,
      };
      caches.audit.set(mint, a);
      return a;
    } catch { return undefined; }
  });
}

/**
 * Holder concentration, excluding token accounts owned by program-derived addresses
 * (bonding curves, AMM pool vaults), which are off the ed25519 curve.
 * 2 RPC credits (getTokenLargestAccounts + getMultipleAccounts), cached per mint for HOLDERS_TTL_MS.
 */
export async function holderConcentration(conn: Connection, mint: string, supplyUi: number): Promise<Holders> {
  const hit = caches.holders.get(mint);
  if (hit) return hit;
  return once(`h:${mint}`, async () => {
    const largest = await conn.getTokenLargestAccounts(new PublicKey(mint), "confirmed");
    const accts = largest.value.slice(0, 20);
    const parsed = await conn.getMultipleParsedAccounts(accts.map((a) => a.address), { commitment: "confirmed" });
    const holders: number[] = [];
    accts.forEach((a, i) => {
      const d = parsed.value[i]?.data as { parsed?: { info?: { owner?: string } } } | undefined;
      const owner = d?.parsed?.info?.owner;
      if (owner && !PublicKey.isOnCurve(new PublicKey(owner))) return; // pool / curve PDA
      holders.push(a.uiAmount || 0);
    });
    holders.sort((a, b) => b - a);
    const top = holders[0] || 0;
    const top10 = holders.slice(0, 10).reduce((s, x) => s + x, 0);
    const h = { topHolderPct: (top / supplyUi) * 100, top10HolderPct: (top10 / supplyUi) * 100 };
    caches.holders.set(mint, h);
    return h;
  });
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([p.catch(() => undefined), new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);
}

/** Supply in UI units from whatever we already have (Jupiter first, RPC mint info otherwise). */
async function supplyUiOf(conn: Connection, mint: string): Promise<number | undefined> {
  const a = caches.audit.get(mint);
  if (a?.supplyUi) return a.supplyUi;
  const mi = await getMintInfo(conn, mint);
  return mi ? Number(mi.supply) / 10 ** mi.decimals : undefined;
}

/** Fill in holder concentration on `facts` (used after the cheap checks passed when LAZY_HOLDER_CHECK=true). */
export async function addHolderFacts(conn: Connection, facts: TokenFacts): Promise<TokenFacts> {
  const budget = Number(process.env.FACTS_TIMEOUT_MS || 2500);
  const h = await withTimeout((async () => {
    const s = await supplyUiOf(conn, facts.mint);
    return s ? holderConcentration(conn, facts.mint, s) : undefined;
  })(), budget);
  if (h) Object.assign(facts, h);
  return facts;
}

/**
 * Collect token facts in parallel with a hard time budget (FACTS_TIMEOUT_MS, default 2500 ms) so a
 * rate-limited free RPC can't stall the copy. Anything that doesn't answer in time stays "unknown".
 * Free sources first (Jupiter audit/price, DexScreener); RPC only for what they can't answer.
 */
export async function gatherFacts(conn: Connection, mint: string, priceImpactPct?: number, opts: { holders?: boolean } = {}): Promise<TokenFacts> {
  const wantHolders = opts.holders ?? !tuning.lazyHolderCheck;
  const budget = Number(process.env.FACTS_TIMEOUT_MS || 2500);
  const cached = caches.facts.get(mint);
  if (cached && (!wantHolders || cached.facts.topHolderPct !== undefined)) {
    const ageMinutes = cached.facts.ageMinutes === undefined ? undefined : cached.facts.ageMinutes + (Date.now() - cached.at) / 60000;
    return { ...cached.facts, ageMinutes, priceImpactPct };
  }
  const facts: TokenFacts = { mint, mintAuthority: undefined, freezeAuthority: undefined, priceImpactPct };
  const authorities = (async () => {
    if (tuning.freeAuthorityCheck) {
      const a = await withTimeout(jupiterAudit(mint), Math.min(budget, 1500));
      if (a) {
        if (a.liquidityUsd !== undefined && facts.liquidityUsd === undefined) facts.liquidityUsd = a.liquidityUsd;
        if (a.createdAtMs && facts.ageMinutes === undefined) facts.ageMinutes = (Date.now() - a.createdAtMs) / 60000;
        if (a.mintAuthority !== undefined && a.freezeAuthority !== undefined) {
          facts.mintAuthority = a.mintAuthority;
          facts.freezeAuthority = a.freezeAuthority;
          return;
        }
      }
    }
    const mi = await getMintInfo(conn, mint);
    if (!mi) return;
    facts.mintAuthority = mi.mintAuthority;
    facts.freezeAuthority = mi.freezeAuthority;
  })();
  const jup = (async () => {
    const p = (await getPrices([mint]))[mint];
    if (p?.liquidity !== undefined) facts.liquidityUsd = p.liquidity;
    if (p?.createdAt) facts.ageMinutes = (Date.now() - Date.parse(p.createdAt)) / 60000;
  })();
  const ds = withTimeout(dexscreenerPairCreatedAt(mint), budget);
  await Promise.all([withTimeout(authorities, budget), withTimeout(jup, budget)]);
  if (wantHolders) await addHolderFacts(conn, facts);
  const d = await ds;
  if (d) {
    if (facts.liquidityUsd === undefined && d.liquidityUsd !== undefined) facts.liquidityUsd = d.liquidityUsd;
    if (facts.ageMinutes === undefined && d.createdAtMs) facts.ageMinutes = (Date.now() - d.createdAtMs) / 60000;
  }
  caches.facts.set(mint, { at: Date.now(), facts: { ...facts } });
  return facts;
}
