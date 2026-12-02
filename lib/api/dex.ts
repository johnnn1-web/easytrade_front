import { apiFetch } from "./client";

export type DexStrategyId = "new_launch" | "trend_momentum" | "first_pullback" | "migration" | "accumulation";
export type DexStatus = "pending" | "open" | "tp1" | "tp2" | "trail" | "sl" | "be" | "timeout" | "rug" | "expired";

export interface DexStrategyStats {
  signals: number;
  open: number;
  closed: number;
  wins: number;
  losses: number;
  rugs: number;
  winRate: number;
  avgPct: number;
  totalPct: number;
  avgR: number;
  totalR: number;
  bestPct: number | null;
  worstPct: number | null;
}

export interface DexStatsResponse {
  days: number;
  overall: DexStrategyStats;
  byStrategy: Record<DexStrategyId, DexStrategyStats>;
  enabled: boolean;
  telegram: { enabled: boolean; configured: boolean };
}

export interface DexSafetyRecord {
  ok: boolean;
  level: "green" | "yellow" | "red";
  mintAuthority: boolean;
  freezeAuthority: boolean;
  lpLockedPct: number | null;
  top10Pct: number | null;
  maxHolderPct?: number | null;
  insiderPct?: number | null;
  warnings: string[];
}

export interface DexSignalRecord {
  _id: string;
  mint: string;
  symbol: string;
  name: string;
  url: string;
  strategy: DexStrategyId;
  status: DexStatus;
  entryMode: "market" | "zone";
  zoneLow: number | null;
  zoneHigh: number | null;
  fillBy: string | null;
  filledAt: string | null;
  plannedEntry: number | null;
  entry: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  riskPct: number;
  entryLiquidityUsd: number;
  entryFdv: number;
  resultPct: number | null;
  resultR: number | null;
  realizedPct: number;
  maxUpPct: number;
  maxDownPct: number;
  lastPrice: number | null;
  lastLiquidityUsd: number | null;
  reasons: string[];
  /** Chart analysis: why the entry / stop / targets sit where they do. */
  notes: string[];
  safety: DexSafetyRecord | null;
  createdAt: string;
  closedAt: string | null;
}

export interface DexRunResult {
  candidates: number;
  pairs: number;
  setups: number;
  sent: number;
  updated: number;
  closed: number;
  tookMs: number;
}

export function fetchDexStats(days: number): Promise<DexStatsResponse> {
  return apiFetch<DexStatsResponse>("/api/dex/stats", { auth: true, query: { days: String(days) } });
}

export function fetchDexSignals(limit = 100): Promise<{ signals: DexSignalRecord[] }> {
  return apiFetch<{ signals: DexSignalRecord[] }>("/api/dex/signals", { auth: true, query: { limit: String(limit) } });
}

export function runDexNow(): Promise<DexRunResult> {
  return apiFetch<DexRunResult>("/api/dex/run", { method: "POST", auth: true });
}
