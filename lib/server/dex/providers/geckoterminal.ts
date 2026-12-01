/** GeckoTerminal public API (no key, ~30 req/min): pool discovery and 5m candles. */
import { getJson } from "../../signal-engine/providers/http";
import { DEX_CONFIG } from "../config";
import type { Candle } from "../types";

const BASE = "https://api.geckoterminal.com/api/v2";
const HEADERS = { Accept: "application/json;version=20230302" };

interface PoolList {
  data?: { relationships?: { base_token?: { data?: { id?: string } } } }[];
}

async function poolBaseMints(path: string): Promise<string[]> {
  const res = await getJson<PoolList>(`${BASE}/networks/${DEX_CONFIG.chain}/${path}`, {}, 10_000, HEADERS);
  const prefix = `${DEX_CONFIG.chain}_`;
  return (res.data ?? [])
    .map((p) => p.relationships?.base_token?.data?.id ?? "")
    .filter((id) => id.startsWith(prefix))
    .map((id) => id.slice(prefix.length));
}

export const getNewPoolMints = () => poolBaseMints("new_pools");
export const getTrendingPoolMints = () => poolBaseMints("trending_pools");

/** Closed candles only change once per candle, so a warm instance reuses them within the bucket. */
const candleCache = new Map<string, { bucket: number; candles: Candle[] }>();

/**
 * Closed candles (1m or 5m), ascending. The still-forming candle is dropped.
 * `limit` includes the forming one. `fromCache` = no request was spent.
 */
export async function getOhlcvCached(
  poolAddress: string,
  intervalMin: 1 | 5,
  limit: number,
  nowMs = Date.now(),
): Promise<{ candles: Candle[]; fromCache: boolean }> {
  const key = `${poolAddress}:${intervalMin}`;
  const bucket = Math.floor(nowMs / (intervalMin * 60_000));
  const hit = candleCache.get(key);
  // Callers use one fixed `limit` per interval, so a same-bucket hit is always complete.
  if (hit && hit.bucket === bucket) return { candles: hit.candles, fromCache: true };
  const candles = await getOhlcv(poolAddress, intervalMin, limit, nowMs);
  candleCache.set(key, { bucket, candles });
  if (candleCache.size > 500) candleCache.delete(candleCache.keys().next().value!);
  return { candles, fromCache: false };
}

/** Cached candles for the current bucket, or null — never makes a request. */
export function peekOhlcvCache(poolAddress: string, intervalMin: 1 | 5, nowMs = Date.now()): Candle[] | null {
  const hit = candleCache.get(`${poolAddress}:${intervalMin}`);
  return hit && hit.bucket === Math.floor(nowMs / (intervalMin * 60_000)) ? hit.candles : null;
}

export async function getOhlcv(poolAddress: string, intervalMin: 1 | 5, limit: number, nowMs = Date.now()): Promise<Candle[]> {
  const res = await getJson<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(
    `${BASE}/networks/${DEX_CONFIG.chain}/pools/${poolAddress}/ohlcv/minute`,
    { aggregate: intervalMin, limit, currency: "usd" },
    10_000,
    HEADERS,
  );
  const nowSec = nowMs / 1000;
  return (res.data?.attributes?.ohlcv_list ?? [])
    .map(([t, o, h, l, c, v]) => ({ t: t!, o: o!, h: h!, l: l!, c: c!, v: v! }))
    .filter((k) => k.t + intervalMin * 60 <= nowSec)
    .sort((a, b) => a.t - b.t);
}
