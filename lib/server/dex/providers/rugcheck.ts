/**
 * RugCheck (Solana, free, no key). Full report → DexSafety.
 * Results are cached in memory and in Mongo (`DexTokenCache`) for `safety.cacheMinutes`.
 */
import mongoose from "mongoose";
import { DexTokenCache } from "../../models/DexTokenCache";
import { getJson } from "../../signal-engine/providers/http";
import { DEX_CONFIG } from "../config";
import { evaluateSafety, type RugReport } from "../safety";
import type { DexSafety } from "../types";


const memory = new Map<string, { report: RugReport; at: number }>();

async function fetchReport(mint: string): Promise<RugReport | null> {
  const ttl = DEX_CONFIG.safety.cacheMinutes * 60_000;
  const now = Date.now();
  const hit = memory.get(mint);
  if (hit && now - hit.at < ttl) return hit.report;

  const dbUp = mongoose.connection.readyState === 1;
  const stored = dbUp ? await DexTokenCache.findOne({ mint }).lean().catch(() => null) : null;
  if (stored?.report && stored.checkedAt && now - new Date(stored.checkedAt).getTime() < ttl) {
    const report = stored.report as RugReport;
    memory.set(mint, { report, at: new Date(stored.checkedAt).getTime() });
    return report;
  }

  try {
    const full = await getJson<RugReport>(`https://api.rugcheck.xyz/v1/tokens/${mint}/report`, {}, 15_000);
    // Keep only what evaluateSafety reads (the full report is ~50 KB).
    const report: RugReport = {
      mintAuthority: full.mintAuthority ?? null,
      freezeAuthority: full.freezeAuthority ?? null,
      rugged: full.rugged,
      risks: (full.risks ?? []).map((x) => ({ name: x.name, level: x.level })),
      totalHolders: full.totalHolders,
      launchpad: full.launchpad ? { name: full.launchpad.name } : null,
      topHolders: (full.topHolders ?? []).slice(0, 20).map((h) => ({ address: h.address, owner: h.owner, pct: h.pct })),
      knownAccounts: Object.fromEntries(Object.entries(full.knownAccounts ?? {}).map(([k, v]) => [k, { type: v.type }])),
      markets: (full.markets ?? []).map((m) => ({ pubkey: m.pubkey, lp: { lpLockedPct: m.lp?.lpLockedPct, quoteUSD: m.lp?.quoteUSD, baseUSD: m.lp?.baseUSD } })),
      token: { supply: full.token?.supply },
      insiderNetworks: (full.insiderNetworks ?? []).map((x) => ({ size: x.size, currentHolding: x.currentHolding })),
      graphInsidersDetected: full.graphInsidersDetected,
      creatorBalance: full.creatorBalance,
      transferFee: { pct: full.transferFee?.pct },
    };
    memory.set(mint, { report, at: now });
    if (dbUp) await DexTokenCache.updateOne({ mint }, { $set: { report, checkedAt: new Date(now) } }, { upsert: true }).catch(() => undefined);
    return report;
  } catch {
    return null;
  }
}

/** null = RugCheck unavailable (the setup is skipped, never sent unchecked). */
export async function getSafety(mint: string, maxTop10Pct: number): Promise<DexSafety | null> {
  const report = await fetchReport(mint);
  return report ? evaluateSafety(report, maxTop10Pct) : null;
}
