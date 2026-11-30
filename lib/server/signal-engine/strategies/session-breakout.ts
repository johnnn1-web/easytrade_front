/**
 * 6. Session Breakout (new). On 15m, per UTC day:
 *   1. Asia range = high/low of the 15m bars in [asia.start, asia.end); height within
 *      [minRangeAtr1h, maxRangeAtr1h] × ATR(1H)
 *   2. Breakout: a 15m candle that OPENS in the London or New York window closes beyond the Asia
 *      high (low) — the first such close of the day — with volume > volMult × average
 *   3. The next `confirmBars` candles all close outside the range. A close back inside = sweep →
 *      no signal here (Liquidity Sweep handles sweeps; no duplicate).
 *   4. Signal = limit zone around the broken level (retest): level ± zoneAtr × ATR(15m)
 *
 * SL: the tighter of the Asia midpoint and "below the retest" (zone low − slBufferAtr ATR), but at
 * least minSlAtr × ATR(15m) from the entry midpoint. TP1 = tp1R. TP2 = level + Asia height.
 * One session signal per symbol per day is enforced by the pipeline (maxPerSymbolPerDay).
 */
import type { EngineConfig } from "../config";
import { last, sma } from "../indicators";
import type { Direction, Signal, Strategy, StrategyInput } from "../types";
import { buildEntry, round, sign } from "./helpers";

const H = 3_600_000;
const DAY = 86_400_000;
const M15 = 900_000;

type SessionCfg = EngineConfig["strategies"]["session_breakout"];

/** Last Sunday of a month (UTC date at 00:00). */
function lastSunday(year: number, month: number): number {
  const d = new Date(Date.UTC(year, month + 1, 0));
  return d.getTime() - d.getUTCDay() * DAY;
}

/** n-th Sunday of a month (UTC date at 00:00). */
function nthSunday(year: number, month: number, n: number): number {
  const first = new Date(Date.UTC(year, month, 1));
  return first.getTime() + (((7 - first.getUTCDay()) % 7) + (n - 1) * 7) * DAY;
}

/** EU summer time: last Sunday of March 01:00 UTC → last Sunday of October 01:00 UTC. */
export function isEuDst(t: number): boolean {
  const y = new Date(t).getUTCFullYear();
  return t >= lastSunday(y, 2) + H && t < lastSunday(y, 9) + H;
}

/** US daylight time: 2nd Sunday of March 07:00 UTC → 1st Sunday of November 06:00 UTC. */
export function isUsDst(t: number): boolean {
  const y = new Date(t).getUTCFullYear();
  return t >= nthSunday(y, 2, 2) + 7 * H && t < nthSunday(y, 10, 1) + 6 * H;
}

export interface SessionTimes {
  asia: [number, number];
  windows: { name: "London" | "New York"; start: number; end: number }[];
}

/** Absolute session times for the UTC day that contains `t`. */
export function sessionTimes(t: number, p: SessionCfg): SessionTimes {
  const day = Math.floor(t / DAY) * DAY;
  const shift = (dst: boolean) => (p.dstAdjust && !dst ? p.dstShiftHours * H : 0);
  const lon = shift(isEuDst(day + 12 * H));
  const ny = shift(isUsDst(day + 12 * H));
  return {
    asia: [day + p.asia.startHour * H, day + p.asia.endHour * H],
    windows: [
      { name: "London", start: day + p.london.startHour * H + lon, end: day + p.london.endHour * H + lon },
      { name: "New York", start: day + p.newYork.startHour * H + ny, end: day + p.newYork.endHour * H + ny },
    ],
  };
}

function evaluate(symbol: string, input: StrategyInput): Signal | null {
  const { data, ind, cfg } = input;
  const p = cfg.strategies.session_breakout;
  const c = data.c15m;
  const n = c.length;
  const lastBar = c[n - 1];
  if (!lastBar) return null;

  const times = sessionTimes(lastBar.openTime, p);
  const [asiaStart, asiaEnd] = times.asia;
  if (lastBar.openTime < asiaEnd) return null;

  // 1. Asia range.
  let high = -Infinity;
  let low = Infinity;
  let bars = 0;
  let firstAfter = -1;
  for (let i = 0; i < n; i++) {
    const bar = c[i]!;
    if (bar.openTime >= asiaStart && bar.openTime < asiaEnd) {
      high = Math.max(high, bar.high);
      low = Math.min(low, bar.low);
      bars += 1;
    } else if (bar.openTime >= asiaEnd && firstAfter < 0) firstAfter = i;
  }
  const expected = (asiaEnd - asiaStart) / M15;
  if (bars < expected * p.minAsiaBarsFrac || firstAfter < 1) return null;
  const height = high - low;
  const atr1h = last(ind.h1.atr);
  if (!(atr1h > 0) || height < p.minRangeAtr1h * atr1h || height > p.maxRangeAtr1h * atr1h) return null;

  // 2. Breakout bar = exactly confirmBars before the last closed bar.
  const b = n - 1 - p.confirmBars;
  if (b < firstAfter || b < p.volAvgPeriod) return null;
  const bar = c[b]!;
  const window = times.windows.find((w) => bar.openTime >= w.start && bar.openTime < w.end);
  if (!window) return null;
  const d: Direction | null = bar.close > high ? "long" : bar.close < low ? "short" : null;
  if (!d) return null;
  const s = sign(d);
  const level = d === "long" ? high : low;
  // First close beyond the level since Asia ended (a later re-break is not a session breakout).
  for (let i = firstAfter; i < b; i++) if (s * (c[i]!.close - level) > 0) return null;
  const vols = c.map((x) => x.volume);
  const avg = sma(vols, p.volAvgPeriod, b);
  const volRatio = avg > 0 ? bar.volume / avg : NaN;
  if (!(volRatio > p.volMult)) return null;

  // 3. No close back inside during confirmation (else: sweep).
  for (let i = b + 1; i < n; i++) if (s * (c[i]!.close - level) <= 0) return null;

  // 4. Levels.
  const atr = last(ind.m15.atr);
  if (!(atr > 0)) return null;
  const zone: [number, number] = [level - p.zoneAtr * atr, level + p.zoneAtr * atr];
  const mid = level;
  const asiaMid = (high + low) / 2;
  const belowRetest = d === "long" ? zone[0] - p.slBufferAtr * atr : zone[1] + p.slBufferAtr * atr;
  // Tighter = closer to the entry.
  let stop = d === "long" ? Math.max(asiaMid, belowRetest) : Math.min(asiaMid, belowRetest);
  const minSl = p.minSlAtr * (p.minSlAtrTf === "1h" ? atr1h : atr);
  if (s * (mid - stop) < minSl) stop = mid - s * minSl;
  const risk = Math.abs(mid - stop);

  const sig = buildEntry({
    input,
    strategy: "session_breakout",
    direction: d,
    zone,
    stopLoss: stop,
    tp1: mid + s * p.tp1R * risk,
    tp2: level + s * p.tp2RangeMult * height,
    confidence: p.baseConfidence + Math.min(p.volBonusMax, Math.max(0, (volRatio - p.volMult) * 4)),
    invalidation: { timeframe: "15m", level: asiaMid, description: "15m close back past the Asia midpoint" },
    reasons: [
      `${window.name} breakout of Asia ${d === "long" ? "high" : "low"} (range ${(height / atr1h).toFixed(1)} ATR 1H)`,
      `Breakout volume ${volRatio.toFixed(1)}x`,
      `${p.confirmBars} closes outside range — retest zone`,
    ],
    factors: {
      sb_session: window.name,
      sb_range_atr1h: round(height / atr1h, 3),
      sb_vol_ratio: round(volRatio, 2),
      sb_asia_high: high,
      sb_asia_low: low,
    },
  });
  return sig && { ...sig, expiresAt: lastBar.closeTime + p.validMin * 60_000 };
}

export const sessionBreakout: Strategy = { name: "session_breakout", evaluate };
