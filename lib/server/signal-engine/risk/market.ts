/**
 * Market measurements used by the risk manager — pure functions, shared by live and backtest.
 */
import { calculateATRSeries } from "../../services/indicators.series";
import type { Candle } from "../../types/index";
import { sma } from "../indicators";

export interface SharpMove {
  /** closeTime of the LAST candle at which the move exceeded the threshold. */
  at: number;
  /** Largest move seen (%), positive number. */
  pct: number;
}

/**
 * Scans every candle closed after `since` and measures, over the `windowMin` minutes ending
 * at that candle, the drop (close vs window high) and the pump (close vs window low).
 * Works on 1m (live) or 5m (backtest) candles.
 */
export function detectSharpMoves(
  candles: Candle[],
  windowMin: number,
  since: number,
  dropPct: number,
  pumpPct: number,
): { drop: SharpMove | null; pump: SharpMove | null } {
  const windowMs = windowMin * 60_000;
  let drop: SharpMove | null = null;
  let pump: SharpMove | null = null;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i]!;
    if (c.closeTime <= since) continue;
    const from = c.closeTime + 1 - windowMs;
    let high = -Infinity;
    let low = Infinity;
    for (let j = i; j >= 0 && candles[j]!.openTime >= from; j--) {
      high = Math.max(high, candles[j]!.high);
      low = Math.min(low, candles[j]!.low);
    }
    const d = high > 0 ? ((high - c.close) / high) * 100 : 0;
    const p = low > 0 ? ((c.close - low) / low) * 100 : 0;
    if (d >= dropPct) drop = { at: c.closeTime, pct: Math.max(d, (drop as SharpMove | null)?.pct ?? 0) };
    if (p >= pumpPct) pump = { at: c.closeTime, pct: Math.max(p, (pump as SharpMove | null)?.pct ?? 0) };
  }
  return { drop, pump };
}

/** Last ATR(period) on 1H divided by the SMA(avgPeriod) of the ATR series. NaN when history is short. */
export function atrRatio(c1h: Candle[], period: number, avgPeriod: number): number {
  if (c1h.length < period + avgPeriod + 1) return NaN;
  const atr = calculateATRSeries(c1h, period).filter(Number.isFinite);
  if (atr.length < avgPeriod) return NaN;
  const avg = sma(atr, avgPeriod);
  return avg > 0 ? atr.at(-1)! / avg : NaN;
}

/** 1H close-to-close returns keyed by candle openTime (last `hours` returns). */
export function hourlyReturns(c1h: Candle[], hours: number): Map<number, number> {
  const out = new Map<number, number>();
  const start = Math.max(1, c1h.length - hours);
  for (let i = start; i < c1h.length; i++) {
    const prev = c1h[i - 1]!.close;
    if (prev > 0) out.set(c1h[i]!.openTime, c1h[i]!.close / prev - 1);
  }
  return out;
}

/** Pearson correlation on the timestamps both series share. NaN when fewer than `minPoints` overlap. */
export function correlation(a: Map<number, number>, b: Map<number, number>, minPoints: number): number {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [t, x] of a) {
    const y = b.get(t);
    if (y !== undefined) {
      xs.push(x);
      ys.push(y);
    }
  }
  const n = xs.length;
  if (n < Math.max(3, minPoints)) return NaN;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN;
}
