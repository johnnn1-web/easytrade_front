/**
 * A5 — Positioning (pure). Three Binance futures ratios:
 *   topPos    top-trader long/short POSITION ratio   (/futures/data/topLongShortPositionRatio)
 *   globalAcc global long/short ACCOUNT ratio        (/futures/data/globalLongShortAccountRatio)
 *   taker     taker buy/sell volume ratio            (/futures/data/takerlongshortRatio)
 * Each current value is ranked against the last `windowDays` (2h points, as the live endpoint gives
 * 360 × 2h = 30 days). Top / bottom `extremePct` % = extreme. The backtest builds the same 2h series
 * from the 5m data.binance.vision metrics archive.
 */
import type { EngineConfig } from "./config";
import type { Direction } from "./types";

export type PositioningCfg = EngineConfig["dataFactors"]["positioning"];

export interface PositioningPoint {
  time: number;
  topPos: number | null;
  globalAcc: number | null;
  taker: number | null;
}

export type Extreme = "high" | "low" | null;

export interface PositioningMetric {
  value: number;
  /** Percentile (0–100) within the window. */
  pct: number;
  extreme: Extreme;
}

export interface Positioning {
  time: number;
  topPos: PositioningMetric | null;
  globalAcc: PositioningMetric | null;
  taker: PositioningMetric | null;
}

const KEYS = ["topPos", "globalAcc", "taker"] as const;

function metric(history: (number | null)[], value: number | null, p: PositioningCfg): PositioningMetric | null {
  if (value === null || !Number.isFinite(value)) return null;
  const xs = history.filter((x): x is number => x !== null && Number.isFinite(x));
  if (xs.length < p.minHistoryPoints) return null;
  const below = xs.filter((x) => x <= value).length;
  const pct = (below / xs.length) * 100;
  return { value, pct, extreme: pct >= 100 - p.extremePct ? "high" : pct <= p.extremePct ? "low" : null };
}

/** `history`: 2h points of the last windowDays (oldest first). `current`: the freshest point. */
export function summarizePositioning(history: PositioningPoint[], current: PositioningPoint, p: PositioningCfg): Positioning {
  const out: Positioning = { time: current.time, topPos: null, globalAcc: null, taker: null };
  for (const k of KEYS) out[k] = metric(history.map((h) => h[k]), current[k], p);
  return out;
}

/** 2h-spaced points of the `windowDays` before `t` from a fine (e.g. 5m) ascending series, plus the last point ≤ t. */
export function windowFromSeries(series: PositioningPoint[], t: number, p: PositioningCfg): { history: PositioningPoint[]; current: PositioningPoint | null } {
  const from = t - p.windowDays * 86_400_000;
  const step = 2 * 3_600_000;
  const history: PositioningPoint[] = [];
  let current: PositioningPoint | null = null;
  let lastBucket = -1;
  for (const pt of series) {
    if (pt.time > t) break;
    current = pt;
    if (pt.time < from) continue;
    const bucket = Math.floor(pt.time / step);
    if (bucket !== lastBucket) {
      history.push(pt);
      lastBucket = bucket;
    }
  }
  return { history, current };
}

/**
 * Crowd vs trade:
 *   "against" — the global account ratio is extreme on the OTHER side (crowd long while we short),
 *               the contrarian setup squeezes feed on
 *   "with"    — the crowd is extreme on OUR side (joining a crowded trade)
 */
export function crowdRelation(pos: Positioning, d: Direction): "against" | "with" | null {
  const e = pos.globalAcc?.extreme;
  if (!e) return null;
  const crowdLong = e === "high";
  return (d === "long") === crowdLong ? "with" : "against";
}

/** Taker flow extreme in the trade direction (aggressive buyers for a long). */
export function takerExtremeWith(pos: Positioning, d: Direction): boolean {
  const e = pos.taker?.extreme;
  return d === "long" ? e === "high" : e === "low";
}

/** Top traders extreme in the trade direction. */
export function topTradersWith(pos: Positioning, d: Direction): boolean {
  const e = pos.topPos?.extreme;
  return d === "long" ? e === "high" : e === "low";
}
