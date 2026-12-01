/**
 * pump.fun public frontend API (unofficial, no key) — recently graduated coins and their PumpSwap pool.
 * It has no graduation timestamp: the pool's DexScreener `pairCreatedAt` is the migration time.
 * Graduation usually happens soon after creation, so "complete, newest created first" ≈ recent migrations.
 */
import { getJson } from "../../signal-engine/providers/http";
import { DEX_CONFIG } from "../config";

const BASE = "https://frontend-api-v3.pump.fun";

interface RawCoin {
  mint?: string;
  symbol?: string;
  complete?: boolean;
  pump_swap_pool?: string | null;
  created_timestamp?: number;
  creator?: string;
}

export interface Graduate {
  mint: string;
  symbol: string;
  pool: string;
  createdAt: number;
  creator: string | null;
}

/** Pure: raw API rows → graduates with a PumpSwap pool. */
export function parseGraduates(rows: unknown): Graduate[] {
  if (!Array.isArray(rows)) return [];
  return (rows as RawCoin[])
    .filter((c) => c.complete && c.mint && c.pump_swap_pool && !DEX_CONFIG.ignoreMints.has(c.mint))
    .map((c) => ({ mint: c.mint!, symbol: c.symbol ?? "?", pool: c.pump_swap_pool!, createdAt: c.created_timestamp ?? 0, creator: c.creator ?? null }));
}

export async function getRecentGraduates(): Promise<Graduate[]> {
  const rows = await getJson<unknown>(
    `${BASE}/coins`,
    { offset: 0, limit: DEX_CONFIG.migration.fetchLimit, sort: "created_timestamp", order: "DESC", complete: "true", includeNsfw: "false" },
    10_000,
    { "User-Agent": "Mozilla/5.0" },
  );
  return parseGraduates(rows);
}
