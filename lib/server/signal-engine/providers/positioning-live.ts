/**
 * A5 live: three Binance /futures/data ratios per symbol of the watch set. The 30-day 2h history
 * is cached for hours, the current 5m point for minutes (ProviderRun TTL cache). A missing piece
 * → that metric is null → its factor is skipped.
 */
import type { EngineConfig } from "../config";
import { mapLimit } from "../data/live";
import { summarizePositioning, type Positioning, type PositioningPoint } from "../positioning";
import { getJson } from "./http";
import { providerEnabled, type ProviderRun } from "./runtime";

const BASE = "https://fapi.binance.com/futures/data";
const ENDPOINTS = {
  topPos: "topLongShortPositionRatio",
  globalAcc: "globalLongShortAccountRatio",
  taker: "takerlongshortRatio",
} as const;

type Key = keyof typeof ENDPOINTS;
interface RawPoint {
  timestamp: number;
  longShortRatio?: string;
  buySellRatio?: string;
}

const value = (k: Key, r: RawPoint) => Number(k === "taker" ? r.buySellRatio : r.longShortRatio);

async function series(run: ProviderRun, symbol: string, k: Key, period: string, limit: number, ttl: number): Promise<{ time: number; v: number }[] | null> {
  const raw = await run.call("positioning", `${symbol}:${k}:${period}:${limit}`, ttl, () => getJson<RawPoint[]>(`${BASE}/${ENDPOINTS[k]}`, { symbol, period, limit }));
  return raw ? raw.map((r) => ({ time: r.timestamp, v: value(k, r) })).filter((x) => Number.isFinite(x.v)).sort((a, b) => a.time - b.time) : null;
}

export async function loadPositioning(run: ProviderRun, symbols: string[], cfg: EngineConfig): Promise<Map<string, Positioning>> {
  const out = new Map<string, Positioning>();
  if (!providerEnabled(cfg, "positioning") || !symbols.length) return out;
  const P = cfg.providers.positioning;
  await mapLimit(symbols, 3, async (symbol) => {
    const hist: Partial<Record<Key, { time: number; v: number }[] | null>> = {};
    const cur: Partial<Record<Key, { time: number; v: number } | null>> = {};
    await Promise.all(
      (Object.keys(ENDPOINTS) as Key[]).map(async (k) => {
        const [h, c] = await Promise.all([series(run, symbol, k, "2h", 360, P.historyTtlMs), series(run, symbol, k, "5m", 1, P.currentTtlMs)]);
        hist[k] = h;
        cur[k] = c?.at(-1) ?? null;
      }),
    );
    // Merge the three 2h series by timestamp.
    const times = [...new Set((Object.keys(ENDPOINTS) as Key[]).flatMap((k) => (hist[k] ?? []).map((x) => x.time)))].sort((a, b) => a - b);
    const at = (k: Key, t: number) => hist[k]?.find((x) => x.time === t)?.v ?? null;
    const history: PositioningPoint[] = times.map((t) => ({ time: t, topPos: at("topPos", t), globalAcc: at("globalAcc", t), taker: at("taker", t) }));
    const time = Math.max(...(Object.values(cur).filter(Boolean) as { time: number }[]).map((x) => x.time), 0);
    if (!time) return;
    const current: PositioningPoint = { time, topPos: cur.topPos?.v ?? null, globalAcc: cur.globalAcc?.v ?? null, taker: cur.taker?.v ?? null };
    out.set(symbol, summarizePositioning(history, current, cfg.dataFactors.positioning));
  });
  return out;
}
