/** Pure RugCheck report → safety verdict (no I/O, unit-tested). */
import { DEX_CONFIG } from "./config";
import type { DexSafety } from "./types";

export interface RiskItem {
  name: string;
  level: string;
}

export interface RugReport {
  mintAuthority: string | null;
  freezeAuthority: string | null;
  rugged?: boolean;
  risks?: RiskItem[];
  totalHolders?: number;
  launchpad?: { name?: string } | null;
  topHolders?: { address: string; owner: string; pct: number }[] | null;
  knownAccounts?: Record<string, { type?: string }> | null;
  markets?: { pubkey?: string; lp?: { lpLockedPct?: number; quoteUSD?: number; baseUSD?: number } }[] | null;
}

/** Risks we measure ourselves (so their RugCheck "danger" flag does not double count). */
const MEASURED = /mint authority|freeze authority|top 10 holders|lp unlocked/i;

/** Pure: RugCheck report → safety verdict for a given top-10 limit. */
export function evaluateSafety(r: RugReport, maxTop10Pct: number): DexSafety {
  const cfg = DEX_CONFIG.safety;
  const risks = r.risks ?? [];
  const dangers = risks.filter((x) => x.level === "danger").map((x) => x.name);
  const warnings = risks.filter((x) => x.level === "warn").map((x) => x.name);

  // Largest market decides the LP lock.
  const markets = (r.markets ?? []).map((m) => ({ pct: m.lp?.lpLockedPct ?? 0, usd: (m.lp?.quoteUSD ?? 0) + (m.lp?.baseUSD ?? 0) }));
  markets.sort((a, b) => b.usd - a.usd);
  const lpLockedPct = markets.length ? markets[0]!.pct : null;

  // Top-10 holders without pools / lockers / known program accounts.
  const known = r.knownAccounts ?? {};
  const pools = new Set((r.markets ?? []).map((m) => m.pubkey).filter(Boolean) as string[]);
  const holders = (r.topHolders ?? []).filter((h) => !known[h.owner] && !known[h.address] && !pools.has(h.owner));
  const top10Pct = r.topHolders ? holders.slice(0, 10).reduce((s, h) => s + (h.pct || 0), 0) : null;

  const failReasons: string[] = [];
  if (r.rugged) failReasons.push("rugged");
  if (r.mintAuthority) failReasons.push("mint authority bor");
  if (r.freezeAuthority) failReasons.push("freeze authority bor");
  if (lpLockedPct === null || lpLockedPct < cfg.minLpLockedPct) failReasons.push(`LP lock ${lpLockedPct === null ? "?" : lpLockedPct.toFixed(0)}%`);
  if (top10Pct !== null && top10Pct >= maxTop10Pct) failReasons.push(`top10 ${top10Pct.toFixed(0)}%`);
  for (const d of dangers) if (!MEASURED.test(d)) failReasons.push(d);

  const ok = failReasons.length === 0;
  const clean = ok && warnings.length === 0 && (lpLockedPct ?? 0) >= 99 && (top10Pct ?? 100) < 20;
  return {
    ok,
    level: !ok ? "red" : clean ? "green" : "yellow",
    mintAuthority: Boolean(r.mintAuthority),
    freezeAuthority: Boolean(r.freezeAuthority),
    lpLockedPct,
    top10Pct,
    rugged: Boolean(r.rugged),
    holders: r.totalHolders ?? null,
    launchpad: r.launchpad?.name ?? null,
    dangers,
    warnings,
    failReasons,
  };
}
