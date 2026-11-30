/**
 * A2 — Order flow from candles (pure). Binance klines carry taker BUY volume, so per candle:
 *   aggressive buy  = takerBuyVolume
 *   aggressive sell = volume − takerBuyVolume
 *   delta           = buy − sell,   CVD = running sum of delta
 * That is the exact aggTrades delta at candle resolution, available live (REST) and in the
 * historical kline archive (backtest). Candles without taker volume → functions return null.
 */
import type { Candle } from "../types/index";
import type { EngineConfig } from "./config";
import type { Direction } from "./types";

export type OrderflowCfg = EngineConfig["dataFactors"]["orderflow"];

const hasTaker = (c: Candle) => typeof c.takerBuyVolume === "number" && Number.isFinite(c.takerBuyVolume);
const buyVol = (c: Candle) => c.takerBuyVolume!;
const sellVol = (c: Candle) => c.volume - c.takerBuyVolume!;

/** Running CVD; null when any candle lacks taker volume. */
export function cvd(candles: Candle[]): number[] | null {
  if (!candles.length || !candles.every(hasTaker)) return null;
  let acc = 0;
  return candles.map((c) => (acc += buyVol(c) - sellVol(c)));
}

/** CVD change over the last `bars` candles, as a fraction of their total volume (−1..1). */
export function cvdChangeRatio(candles: Candle[], bars: number): number | null {
  const w = candles.slice(-bars);
  if (w.length < bars || !w.every(hasTaker)) return null;
  const vol = w.reduce((s, c) => s + c.volume, 0);
  const delta = w.reduce((s, c) => s + buyVol(c) - sellVol(c), 0);
  return vol > 0 ? delta / vol : null;
}

export interface Absorption {
  /**
   * "buy"  = heavy aggressive BUYING absorbed (price did not rise) → bearish
   * "sell" = heavy aggressive SELLING absorbed (price did not fall) → bullish
   */
  side: "buy" | "sell";
  /** Aggressive volume in the window ÷ average for a window of the same length. */
  ratio: number;
  /** Price progress in the aggressive direction, in ATR. */
  moveAtr: number;
  zoneLow: number;
  zoneHigh: number;
}

/**
 * Absorption on the last `absWindow` candles: aggressive buy (sell) volume > absMult × its average
 * over the previous `absLookback` candles (per window of the same length), the window's delta is on
 * that side, yet price moved < absMaxMoveAtr × ATR in that direction. The window's range is the zone.
 */
export function detectAbsorption(candles: Candle[], atr: number, p: OrderflowCfg): Absorption | null {
  const n = candles.length;
  const W = p.absWindow;
  if (n < W + p.absLookback || !(atr > 0)) return null;
  const win = candles.slice(n - W);
  const past = candles.slice(n - W - p.absLookback, n - W);
  if (!win.every(hasTaker) || !past.every(hasTaker)) return null;
  const sum = (xs: Candle[], f: (c: Candle) => number) => xs.reduce((s, c) => s + f(c), 0);
  const buy = sum(win, buyVol);
  const sell = sum(win, sellVol);
  const avgBuy = (sum(past, buyVol) / past.length) * W;
  const avgSell = (sum(past, sellVol) / past.length) * W;
  const open = win[0]!.open;
  const zoneHigh = Math.max(...win.map((c) => c.high));
  const zoneLow = Math.min(...win.map((c) => c.low));
  const close = win[W - 1]!.close;
  // Progress = where price ended in the aggressive direction (wicks that were sold into don't count).
  const up = (Math.max(close, open) - open) / atr;
  const down = (open - Math.min(close, open)) / atr;
  const buyRatio = avgBuy > 0 ? buy / avgBuy : 0;
  const sellRatio = avgSell > 0 ? sell / avgSell : 0;
  const candidates: Absorption[] = [];
  if (buy > sell && buyRatio > p.absMult && up < p.absMaxMoveAtr) candidates.push({ side: "buy", ratio: buyRatio, moveAtr: up, zoneLow, zoneHigh });
  if (sell > buy && sellRatio > p.absMult && down < p.absMaxMoveAtr) candidates.push({ side: "sell", ratio: sellRatio, moveAtr: down, zoneLow, zoneHigh });
  return candidates.sort((a, b) => b.ratio - a.ratio)[0] ?? null;
}

/**
 * Delta divergence on the last closed candle: price makes a new high (low) vs the previous
 * `divLookback` candles but CVD stays below its own high (above its low) of that window.
 * "bearish" = new price high without new CVD high; "bullish" = mirror.
 */
export function deltaDivergence(candles: Candle[], lookback: number): "bullish" | "bearish" | null {
  const n = candles.length;
  if (n < lookback + 1) return null;
  const series = cvd(candles.slice(n - lookback - 1));
  if (!series) return null;
  const prev = candles.slice(n - lookback - 1, n - 1);
  const cur = candles[n - 1]!;
  const prevCvd = series.slice(0, -1);
  const curCvd = series.at(-1)!;
  if (cur.high > Math.max(...prev.map((c) => c.high)) && curCvd < Math.max(...prevCvd)) return "bearish";
  if (cur.low < Math.min(...prev.map((c) => c.low)) && curCvd > Math.min(...prevCvd)) return "bullish";
  return null;
}

/** Does an absorption / divergence support a trade in `direction`? */
export const absorptionSupports = (a: Absorption, d: Direction) => (d === "long" ? a.side === "sell" : a.side === "buy");
export const divergenceSupports = (div: "bullish" | "bearish", d: Direction) => (d === "long" ? div === "bullish" : div === "bearish");
