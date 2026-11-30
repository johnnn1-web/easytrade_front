/**
 * A4 — Spot vs futures volume (pure). USD volume (close × volume) of the futures contract vs the
 * same coin's spot pair:
 *   ratioNow  futures ÷ spot USD volume over the last `windowBars` closed 15m bars
 *   baseline  median hourly futures ÷ spot ratio over the last `baselineHours` 1h bars
 *   spike     ratioNow ÷ baseline
 *   driver    "futures" (spike ≥ futuresSpike: leverage-driven, less healthy),
 *             "spot" (spike ≤ spotSpike: real buying/selling, healthier), else "mixed"
 * USD volume makes contract sizes irrelevant (1000PEPE futures vs PEPE spot).
 */
import type { Candle } from "../types/index";
import type { EngineConfig } from "./config";
import type { Direction } from "./types";

export type SpotflowCfg = EngineConfig["dataFactors"]["spotflow"];

export interface SpotFlow {
  ratioNow: number;
  baseline: number;
  spike: number;
  driver: "futures" | "spot" | "mixed";
  /** Futures price change over the window (%). */
  movePct: number;
}

const usd = (c: Candle) => c.close * c.volume;

/** Futures symbol → spot symbol (1000PEPEUSDT → PEPEUSDT, 1MBABYDOGEUSDT → BABYDOGEUSDT). */
export function spotSymbol(futures: string): string {
  return futures.replace(/^(1000000|1000|1M)(?=[A-Z])/, "");
}

/** Sum of USD volume over candles whose openTime exists in both series (aligned window). */
function aligned(fut: Candle[], spot: Candle[]): [Candle, Candle][] {
  const byTime = new Map(spot.map((c) => [c.openTime, c]));
  const out: [Candle, Candle][] = [];
  for (const f of fut) {
    const s = byTime.get(f.openTime);
    if (s) out.push([f, s]);
  }
  return out;
}

function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function baselineRatio(fut1h: Candle[], spot1h: Candle[], p: SpotflowCfg): number {
  const pairs = aligned(fut1h.slice(-p.baselineHours), spot1h.slice(-p.baselineHours - 2));
  if (pairs.length < p.baselineHours * p.minAlignedFrac) return NaN;
  return median(pairs.filter(([, s]) => usd(s) > 0).map(([f, s]) => usd(f) / usd(s)));
}

export function computeSpotFlow(fut15m: Candle[], spot15m: Candle[], baseline: number, p: SpotflowCfg): SpotFlow | null {
  if (!(baseline > 0)) return null;
  const win = fut15m.slice(-p.windowBars);
  const pairs = aligned(win, spot15m);
  if (pairs.length < p.windowBars) return null;
  const spotUsd = pairs.reduce((a, [, s]) => a + usd(s), 0);
  if (!(spotUsd > 0)) return null;
  const ratioNow = pairs.reduce((a, [f]) => a + usd(f), 0) / spotUsd;
  const spike = ratioNow / baseline;
  const first = win[0]!.open;
  const movePct = first > 0 ? ((win.at(-1)!.close - first) / first) * 100 : 0;
  return {
    ratioNow,
    baseline,
    spike,
    driver: spike >= p.futuresSpike ? "futures" : spike <= p.spotSpike ? "spot" : "mixed",
    movePct,
  };
}

/** The window's move goes the trade's way and is big enough to judge what drove it. */
export function moveWithTrade(f: SpotFlow, d: Direction, minMovePct: number): boolean {
  return (d === "long" ? f.movePct : -f.movePct) >= minMovePct;
}
