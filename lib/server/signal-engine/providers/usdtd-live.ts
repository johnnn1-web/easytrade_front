/**
 * Real USDT dominance from CoinGecko /global (free, no key). Live only. Every `sampleEveryMin` the value is
 * written to our own history (UsdtdPoint, src "live"); the 1h / 4h change is read from that history, which
 * the backfill script pre-filled with approximate hourly points.
 */
import type { EngineConfig } from "../config";
import type { UsdtD } from "../breadth";
import { loadUsdtdPoints, saveUsdtdLivePoint } from "../market-state";
import { usdtdAt } from "../usdtd";
import { getJson } from "./http";
import { providerEnabled, type ProviderRun } from "./runtime";

interface GlobalResponse {
  data?: { market_cap_percentage?: Record<string, number> };
}

export async function loadUsdtD(run: ProviderRun, cfg: EngineConfig, now: number): Promise<UsdtD | null> {
  if (!providerEnabled(cfg, "usdtd")) return null;
  const P = cfg.providers.usdtd;
  const value = await run.call("usdtd", "global", P.ttlMs, async () => {
    const r = await getJson<GlobalResponse>("https://api.coingecko.com/api/v3/global");
    const v = r.data?.market_cap_percentage?.usdt;
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("no usdt dominance in response");
    return v;
  });
  if (value === null) return null;

  const history = await loadUsdtdPoints(now - 5 * 3_600_000);
  const lastLive = history.filter((p) => p.src === "live").at(-1)?.t ?? 0;
  if (now - lastLive >= P.sampleEveryMin * 60_000) await saveUsdtdLivePoint(now, value);
  return usdtdAt([...history.filter((p) => p.t < now), { t: now, v: value }], now) ?? { value, chg1hPp: null, chg4hPp: null, time: now };
}
