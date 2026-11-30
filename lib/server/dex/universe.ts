/** Candidate discovery: DexScreener profiles/boosts + GeckoTerminal new/trending pools → unique Solana mints. */
import { DEX_CONFIG } from "./config";
import { getLatestBoosts, getLatestProfiles, getTopBoosts } from "./providers/dexscreener";
import { getNewPoolMints, getTrendingPoolMints } from "./providers/geckoterminal";

const SOURCES = {
  ds_profiles: getLatestProfiles,
  ds_boosts_latest: getLatestBoosts,
  ds_boosts_top: getTopBoosts,
  gt_new_pools: getNewPoolMints,
  gt_trending: getTrendingPoolMints,
} as const;

export interface Discovery {
  mints: string[];
  /** Mints per source, or the error message when a source failed. */
  sources: Record<keyof typeof SOURCES, number | string>;
}

export async function discoverMints(): Promise<Discovery> {
  const keys = Object.keys(SOURCES) as (keyof typeof SOURCES)[];
  const settled = await Promise.allSettled(keys.map((k) => SOURCES[k]()));
  const seen = new Set<string>();
  const sources = {} as Discovery["sources"];
  settled.forEach((r, i) => {
    const k = keys[i]!;
    if (r.status === "rejected") {
      sources[k] = r.reason instanceof Error ? r.reason.message : String(r.reason);
      return;
    }
    sources[k] = r.value.length;
    for (const m of r.value) if (m && !DEX_CONFIG.ignoreMints.has(m)) seen.add(m);
  });
  return { mints: [...seen], sources };
}
