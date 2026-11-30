/**
 * MarketContext — the cross-symbol view of one cycle, built once from every symbol's MarketData
 * (pure: live and backtest call it with the same snapshots, closed candles only).
 *
 *   btcTrigger   — BTC 15m stabilisation / rejection state (Relative Strength trigger)
 *   rsWatchlist  — symbols strong while BTC fell (long side) or weak while BTC rose (short side)
 *                  during the last `watchHours`. Rebuilt from candles each cycle, so it needs no
 *                  stored state and is identical in the backtest; live also saves a copy for the website.
 *   breadth      — market-wide direction across the universe (USDT.D proxy), see breadth.ts
 */
import { calculateEMA } from "../services/indicators.service";
import type { Candle } from "../types/index";
import type { EngineConfig } from "./config";
import { computeBreadth } from "./breadth";
import { findSwings, pctChange } from "./indicators";
import type { BtcTriggerState, MarketContext, MarketData, RsWatchEntry } from "./types";

const H = 3_600_000;
const M15 = 900_000;
export const BTC = "BTCUSDT";

/** Close of the last candle with closeTime ≤ time (ascending array), NaN if none. */
export function closeAt(candles: Candle[], time: number): number {
  let lo = 0;
  let hi = candles.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid]!.closeTime <= time) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans >= 0 ? candles[ans]!.close : NaN;
}

/** % return over `hours` ending at `time`, from 15m closes. */
export function returnAt(candles: Candle[], time: number, hours: number): number {
  return pctChange(closeAt(candles, time - hours * H), closeAt(candles, time));
}

export function btcTriggerState(btc15m: Candle[], cfg: EngineConfig): BtcTriggerState | null {
  const p = cfg.strategies.relative_strength;
  const n = btc15m.length;
  if (n < Math.max(p.btcEma, p.btcSwingLookback) + p.reclaimBars + 2) return null;
  const closes = btc15m.map((c) => c.close);
  const ema = calculateEMA(closes, p.btcEma);
  const last = btc15m[n - 1]!;
  const from = n - p.btcSwingLookback;
  const { highs, lows } = findSwings(btc15m.slice(from), p.btcSwingPivot);
  const higherLow = lows.length >= 2 && lows.at(-1)!.price > lows.at(-2)!.price;
  const lowerHigh = highs.length >= 2 && highs.at(-1)!.price < highs.at(-2)!.price;
  const above = (i: number) => closes[i]! > ema[i]!;
  let wasBelow = false;
  let wasAbove = false;
  for (let i = n - 1 - p.reclaimBars; i < n - 1; i++) {
    if (!above(i)) wasBelow = true;
    if (above(i)) wasAbove = true;
  }
  return {
    long: higherLow && above(n - 1) && wasBelow,
    short: lowerHigh && !above(n - 1) && wasAbove,
    btc4hPct: returnAt(btc15m, last.closeTime, p.rsShortHours),
    closeVsEma20Pct: pctChange(ema[n - 1]!, last.close),
  };
}

/** RS watchlist at the latest closed 15m bar. */
export function rsWatchlist(data: MarketData[], btc15m: Candle[], cfg: EngineConfig): RsWatchEntry[] {
  const p = cfg.strategies.relative_strength;
  const out: RsWatchEntry[] = [];
  const steps = Math.round((p.watchHours * H) / M15);
  for (const d of data) {
    if (d.symbol === BTC) continue;
    const c = d.c15m;
    const lastBar = c.at(-1);
    if (!lastBar) continue;
    const now = lastBar.closeTime;
    for (const side of ["long", "short"] as const) {
      const s = side === "long" ? 1 : -1;
      let addedAt = 0;
      let lastSeenAt = 0;
      let btcAtSeen = NaN;
      for (let k = steps - 1; k >= 0; k--) {
        const t = now - k * M15;
        const btc4h = returnAt(btc15m, t, p.rsShortHours);
        const rs4h = returnAt(c, t, p.rsShortHours) - btc4h;
        if (s * btc4h < -p.btcMovePct && s * rs4h > p.rsMinPct) {
          if (!addedAt) addedAt = t;
          lastSeenAt = t;
          btcAtSeen = btc4h;
        }
      }
      if (!lastSeenAt) continue;
      const rs4h = returnAt(c, now, p.rsShortHours) - returnAt(btc15m, now, p.rsShortHours);
      const rs24h = returnAt(c, now, p.rsLongHours) - returnAt(btc15m, now, p.rsLongHours);
      out.push({
        symbol: d.symbol,
        side,
        addedAt,
        lastSeenAt,
        expiresAt: lastSeenAt + p.watchHours * H,
        rs4h,
        rs24h,
        btc4hAtSeen: btcAtSeen,
        score: s * (rs4h + p.rsLongWeight * (Number.isFinite(rs24h) ? rs24h : 0)),
        eligible: false,
      });
    }
  }
  for (const side of ["long", "short"] as const) {
    out
      .filter((e) => e.side === side && Number.isFinite(e.score))
      .sort((a, b) => b.score - a.score)
      .slice(0, p.topN)
      .forEach((e) => (e.eligible = true));
  }
  return out.sort((a, b) => b.score - a.score);
}

export function buildMarketContext(data: MarketData[], cfg: EngineConfig, now: number): MarketContext {
  const btc15m = data.find((d) => d.symbol === BTC)?.c15m ?? [];
  return {
    now,
    btc15m,
    btcTrigger: btc15m.length ? btcTriggerState(btc15m, cfg) : null,
    rsWatchlist: btc15m.length ? rsWatchlist(data, btc15m, cfg) : [],
    breadth: computeBreadth(data, cfg),
  };
}
