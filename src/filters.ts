import { FilterConfig } from "./config";

/** Everything we know about a token at decision time. undefined = unknown. */
export interface TokenFacts {
  mint: string;
  mintAuthority: string | null | undefined;
  freezeAuthority: string | null | undefined;
  liquidityUsd?: number;
  topHolderPct?: number; // largest non-pool holder, % of supply
  top10HolderPct?: number; // top 10 non-pool holders, % of supply
  ageMinutes?: number;
  priceImpactPct?: number; // of our intended buy, from the Jupiter quote
}

export interface FilterResult { pass: boolean; reasons: string[] }

/** Pure function: decide whether a token is safe enough to copy. Unit-tested. */
export function evaluateFilters(f: TokenFacts, cfg: FilterConfig): FilterResult {
  const reasons: string[] = [];
  if (cfg.blacklistMints.includes(f.mint)) reasons.push("blacklisted");
  if (cfg.requireMintAuthorityRevoked && f.mintAuthority !== null) reasons.push(f.mintAuthority === undefined ? "mint authority unknown" : "mint authority NOT revoked");
  if (cfg.requireFreezeAuthorityRevoked && f.freezeAuthority !== null) reasons.push(f.freezeAuthority === undefined ? "freeze authority unknown" : "freeze authority NOT revoked");

  if (f.liquidityUsd === undefined) {
    if (!cfg.allowUnknownLiquidity) reasons.push("liquidity unknown");
  } else if (f.liquidityUsd < cfg.minLiquidityUsd) reasons.push(`liquidity $${Math.round(f.liquidityUsd)} < $${cfg.minLiquidityUsd}`);

  if (f.topHolderPct !== undefined && f.topHolderPct > cfg.maxTopHolderPct) reasons.push(`top holder ${f.topHolderPct.toFixed(1)}% > ${cfg.maxTopHolderPct}%`);
  if (f.top10HolderPct !== undefined && f.top10HolderPct > cfg.maxTop10HolderPct) reasons.push(`top10 ${f.top10HolderPct.toFixed(1)}% > ${cfg.maxTop10HolderPct}%`);
  if (f.topHolderPct === undefined && f.top10HolderPct === undefined && !cfg.allowUnknownHolders) reasons.push("holder concentration unknown (public RPC blocks getTokenLargestAccounts; use a free Helius key)");

  if (f.ageMinutes === undefined) {
    if (!cfg.allowUnknownAge) reasons.push("token age unknown");
  } else {
    if (f.ageMinutes < cfg.minTokenAgeMinutes) reasons.push(`age ${f.ageMinutes.toFixed(1)}m < ${cfg.minTokenAgeMinutes}m`);
    if (f.ageMinutes > cfg.maxTokenAgeHours * 60) reasons.push(`age ${(f.ageMinutes / 60).toFixed(1)}h > ${cfg.maxTokenAgeHours}h`);
  }
  if (f.priceImpactPct !== undefined && f.priceImpactPct > cfg.maxPriceImpactPct) reasons.push(`price impact ${f.priceImpactPct.toFixed(2)}% > ${cfg.maxPriceImpactPct}%`);
  return { pass: reasons.length === 0, reasons };
}
