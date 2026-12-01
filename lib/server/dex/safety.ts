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
  /** Raw supply (same units as insider holdings and creatorBalance). */
  token?: { supply?: number } | null;
  /** Wallet clusters RugCheck links by funding / transfers (bundles). */
  insiderNetworks?: { size?: number; currentHolding?: number }[] | null;
  graphInsidersDetected?: number;
  creatorBalance?: number;
  transferFee?: { pct?: number } | null;
}

/** Risks we measure ourselves (so their RugCheck "danger" flag does not double count). */
const MEASURED = /mint authority|freeze authority|top 10 holders|lp unlocked|single holder/i;

const pctOfSupply = (raw: number | undefined, supply: number | undefined): number | null =>
  raw === undefined || !supply || supply <= 0 ? null : (raw / supply) * 100;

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

  // Top holders without pools / lockers / known program accounts.
  const known = r.knownAccounts ?? {};
  const pools = new Set((r.markets ?? []).map((m) => m.pubkey).filter(Boolean) as string[]);
  const holders = (r.topHolders ?? []).filter((h) => !known[h.owner] && !known[h.address] && !pools.has(h.owner));
  const top10Pct = r.topHolders ? holders.slice(0, 10).reduce((s, h) => s + (h.pct || 0), 0) : null;
  const maxHolderPct = r.topHolders ? holders.reduce((m, h) => Math.max(m, h.pct || 0), 0) : null;

  // Insider networks: judge by the share they still hold, not by their count (big old tokens have many).
  const supply = r.token?.supply;
  const insiderPct = r.insiderNetworks ? pctOfSupply(r.insiderNetworks.reduce((s, n) => s + (n.currentHolding ?? 0), 0), supply) : null;
  const creatorPct = pctOfSupply(r.creatorBalance, supply);
  const transferFeePct = r.transferFee?.pct ?? 0;

  const failReasons: string[] = [];
  if (r.rugged) failReasons.push("rugged");
  if (r.mintAuthority) failReasons.push("mint authority bor");
  if (r.freezeAuthority) failReasons.push("freeze authority bor");
  if (lpLockedPct === null || lpLockedPct < cfg.minLpLockedPct) failReasons.push(`LP lock ${lpLockedPct === null ? "?" : lpLockedPct.toFixed(0)}%`);
  if (top10Pct !== null && top10Pct >= maxTop10Pct) failReasons.push(`top10 ${top10Pct.toFixed(0)}%`);
  if (maxHolderPct !== null && maxHolderPct > cfg.maxSingleHolderPct) failReasons.push(`bitta holder ${maxHolderPct.toFixed(0)}%`);
  if (insiderPct !== null && insiderPct > cfg.maxInsiderPct) failReasons.push(`insiderlar ${insiderPct.toFixed(0)}%`);
  if (transferFeePct > 0) failReasons.push(`transfer solig'i ${transferFeePct}%`);
  for (const d of dangers) if (!MEASURED.test(d)) failReasons.push(d);

  const softFlags: string[] = [];
  if (maxHolderPct !== null && maxHolderPct > cfg.warnSingleHolderPct) softFlags.push(`bitta holder ${maxHolderPct.toFixed(0)}%`);
  if (insiderPct !== null && insiderPct > cfg.warnInsiderPct) softFlags.push(`insiderlar ${insiderPct.toFixed(0)}%`);
  if (creatorPct !== null && creatorPct > cfg.warnCreatorPct) softFlags.push(`dev ${creatorPct.toFixed(0)}%`);

  const ok = failReasons.length === 0;
  const clean = ok && warnings.length === 0 && softFlags.length === 0 && (lpLockedPct ?? 0) >= 99 && (top10Pct ?? 100) < 20;
  return {
    ok,
    level: !ok ? "red" : clean ? "green" : "yellow",
    mintAuthority: Boolean(r.mintAuthority),
    freezeAuthority: Boolean(r.freezeAuthority),
    lpLockedPct,
    top10Pct,
    maxHolderPct,
    insiderPct,
    creatorPct,
    transferFeePct,
    rugged: Boolean(r.rugged),
    holders: r.totalHolders ?? null,
    launchpad: r.launchpad?.name ?? null,
    dangers,
    warnings: ok ? [...warnings, ...softFlags] : warnings,
    failReasons,
  };
}
