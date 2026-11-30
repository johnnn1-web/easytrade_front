/**
 * A4 live: spot klines (api.binance.com) for the watch set's spot pairs. Futures candles come from
 * MarketData. Coins without a spot pair (HTTP 400) are remembered for `noSpotTtlMs` → extra.spotflow = null.
 */
import type { Candle } from "../../types/index";
import type { EngineConfig } from "../config";
import { mapLimit } from "../data/live";
import { baselineRatio, computeSpotFlow, spotSymbol, type SpotFlow } from "../spotflow";
import type { MarketData } from "../types";
import { getJson } from "./http";
import { providerEnabled, type ProviderRun } from "./runtime";

const SPOT_KLINES = "https://api.binance.com/api/v3/klines";
const noSpotUntil = new Map<string, number>();

type RawKline = [number, string, string, string, string, string, number, ...unknown[]];

async function spotKlines(run: ProviderRun, symbol: string, interval: string, limit: number, ttl: number, now: number): Promise<Candle[] | "none" | null> {
  const res = await run.call("spotflow", `${symbol}:${interval}:${limit}`, ttl, async () => {
    try {
      return await getJson<RawKline[]>(SPOT_KLINES, { symbol, interval, limit });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("HTTP 400")) return "none" as const;
      throw error;
    }
  });
  if (res === null || res === "none") return res;
  return res
    .map((k) => ({ openTime: k[0], open: Number(k[1]), high: Number(k[2]), low: Number(k[3]), close: Number(k[4]), volume: Number(k[5]), closeTime: k[6] }))
    .filter((c) => c.closeTime <= now);
}

export async function loadSpotflow(run: ProviderRun, symbols: string[], data: MarketData[], cfg: EngineConfig, now: number): Promise<Map<string, SpotFlow | null>> {
  const out = new Map<string, SpotFlow | null>();
  if (!providerEnabled(cfg, "spotflow") || !symbols.length) return out;
  const P = cfg.providers.spotflow;
  const p = cfg.dataFactors.spotflow;
  await mapLimit(symbols, 4, async (futures) => {
    const md = data.find((d) => d.symbol === futures);
    if (!md) return;
    const spot = spotSymbol(futures);
    if ((noSpotUntil.get(spot) ?? 0) > now) {
      out.set(futures, null);
      return;
    }
    const [h1, m15] = await Promise.all([
      spotKlines(run, spot, "1h", p.baselineHours + 2, P.baselineTtlMs, now),
      spotKlines(run, spot, "15m", p.windowBars + 2, P.windowTtlMs, now),
    ]);
    if (h1 === "none" || m15 === "none") {
      noSpotUntil.set(spot, now + P.noSpotTtlMs);
      out.set(futures, null);
      return;
    }
    if (!h1 || !m15) return; // provider failure → no factor
    out.set(futures, computeSpotFlow(md.c15m, m15, baselineRatio(md.c1h, h1, p), p));
  });
  return out;
}
