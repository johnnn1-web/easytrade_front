/**
 * Real USDT dominance from CoinGecko /global (free, no key). Live only. The 1h / 4h change comes from
 * the samples kept in EngineMarketState (`usdtdHistory`), one every `sampleEveryMin`.
 */
import type { EngineConfig } from "../config";
import { changeSince, type UsdtD } from "../breadth";
import { loadUsdtdHistory, saveUsdtdHistory } from "../market-state";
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

  let history = await loadUsdtdHistory();
  const lastT = history.at(-1)?.t ?? 0;
  if (now - lastT >= P.sampleEveryMin * 60_000) {
    history = [...history, { t: now, v: value }].filter((s) => s.t >= now - P.keepHours * 3_600_000);
    await saveUsdtdHistory(history);
  }
  return { value, chg1hPp: changeSince(history, value, now, 3_600_000), chg4hPp: changeSince(history, value, now, 4 * 3_600_000), time: now };
}
