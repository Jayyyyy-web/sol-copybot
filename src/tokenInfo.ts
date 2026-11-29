import { Connection, PublicKey } from "@solana/web3.js";
import { TokenFacts } from "./filters";
import { dexscreenerPairCreatedAt, getPrices } from "./jupiter";

export interface MintInfo { decimals: number; supply: bigint; mintAuthority: string | null; freezeAuthority: string | null }

const mintCache = new Map<string, MintInfo>();

export async function getMintInfo(conn: Connection, mint: string): Promise<MintInfo | undefined> {
  if (mintCache.has(mint)) return mintCache.get(mint);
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
  mintCache.set(mint, mi);
  return mi;
}

/**
 * Holder concentration, excluding token accounts owned by program-derived addresses
 * (bonding curves, AMM pool vaults), which are off the ed25519 curve.
 */
export async function holderConcentration(conn: Connection, mint: string, supply: bigint, decimals: number) {
  const largest = await conn.getTokenLargestAccounts(new PublicKey(mint), "confirmed");
  const accts = largest.value.slice(0, 20);
  const parsed = await conn.getMultipleParsedAccounts(accts.map((a) => a.address), { commitment: "confirmed" });
  const supplyUi = Number(supply) / 10 ** decimals;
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
  return { topHolderPct: (top / supplyUi) * 100, top10HolderPct: (top10 / supplyUi) * 100 };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([p.catch(() => undefined), new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);
}

const factsCache = new Map<string, { at: number; facts: TokenFacts }>();

/**
 * Collect token facts in parallel with a hard time budget (FACTS_TIMEOUT_MS, default 2500 ms) so a
 * rate-limited free RPC can't stall the copy. Anything that doesn't answer in time stays "unknown".
 */
export async function gatherFacts(conn: Connection, mint: string, priceImpactPct?: number): Promise<TokenFacts> {
  const budget = Number(process.env.FACTS_TIMEOUT_MS || 2500);
  const cached = factsCache.get(mint);
  if (cached && Date.now() - cached.at < 60_000) {
    const ageMinutes = cached.facts.ageMinutes === undefined ? undefined : cached.facts.ageMinutes + (Date.now() - cached.at) / 60000;
    return { ...cached.facts, ageMinutes, priceImpactPct };
  }
  const facts: TokenFacts = { mint, mintAuthority: undefined, freezeAuthority: undefined, priceImpactPct };
  const onchain = (async () => {
    const mi = await getMintInfo(conn, mint);
    if (!mi) return;
    facts.mintAuthority = mi.mintAuthority;
    facts.freezeAuthority = mi.freezeAuthority;
    Object.assign(facts, await holderConcentration(conn, mint, mi.supply, mi.decimals));
  })();
  const jup = (async () => {
    const p = (await getPrices([mint]))[mint];
    if (p?.liquidity !== undefined) facts.liquidityUsd = p.liquidity;
    if (p?.createdAt) facts.ageMinutes = (Date.now() - Date.parse(p.createdAt)) / 60000;
  })();
  const ds = withTimeout(dexscreenerPairCreatedAt(mint), budget);
  await Promise.all([withTimeout(onchain, budget), withTimeout(jup, budget)]);
  const d = await ds;
  if (d) {
    if (facts.liquidityUsd === undefined && d.liquidityUsd !== undefined) facts.liquidityUsd = d.liquidityUsd;
    if (facts.ageMinutes === undefined && d.createdAtMs) facts.ageMinutes = (Date.now() - d.createdAtMs) / 60000;
  }
  factsCache.set(mint, { at: Date.now(), facts: { ...facts } });
  return facts;
}
