/**
 * 7. Relative Strength Rotation (new). Uses the cycle's MarketContext:
 *   1. Symbol is on the RS watchlist for the side (strong while BTC fell > btcMovePct in 4h, RS 4h
 *      > +rsMinPct; entries live `watchHours`) and is among the top `topN` by RS score right now
 *   2. BTC trigger: 15m higher low + EMA20 reclaim (long) / lower high + EMA20 loss (short)
 *   3. The symbol's last 15m close breaks the high (low) of its previous `rangeBars` bars (fresh)
 * Levels: limit zone from the trigger close, SL at the range midpoint (min distance), TPs in R.
 */
import { last } from "../indicators";
import type { Direction, Signal, Strategy, StrategyInput } from "../types";
import { buildEntry, entryMid, round, sign, zoneFromClose } from "./helpers";

function evaluate(symbol: string, input: StrategyInput): Signal | null {
  const { data, ind, cfg, ctx } = input;
  const p = cfg.strategies.relative_strength;
  if (!ctx?.btcTrigger || symbol === "BTCUSDT") return null;
  const c = data.c15m;
  const n = c.length;
  if (n < p.rangeBars + 2) return null;
  const atr = last(ind.m15.atr);
  if (!(atr > 0)) return null;

  for (const d of ["long", "short"] as Direction[]) {
    const entry = ctx.rsWatchlist.find((e) => e.symbol === symbol && e.side === d);
    if (!entry || !entry.eligible || entry.expiresAt <= c[n - 1]!.closeTime) continue; // 1
    if (!ctx.btcTrigger[d]) continue; // 2

    let high = -Infinity;
    let low = Infinity;
    for (let i = n - 1 - p.rangeBars; i < n - 1; i++) {
      high = Math.max(high, c[i]!.high);
      low = Math.min(low, c[i]!.low);
    }
    const s = sign(d);
    const level = d === "long" ? high : low;
    const cur = c[n - 1]!;
    const prev = c[n - 2]!;
    if (!(s * (cur.close - level) > 0 && s * (prev.close - level) <= 0)) continue; // 3

    const zone = zoneFromClose(cur.close, atr, p.entryZoneAtr, d);
    const mid = entryMid(zone[0], zone[1]);
    let stop = (high + low) / 2 - s * p.slAtr * atr;
    if (s * (mid - stop) < p.minSlAtr * atr) stop = mid - s * p.minSlAtr * atr;
    const risk = Math.abs(mid - stop);
    const rsAbs = Math.abs(entry.rs4h);
    return buildEntry({
      input,
      strategy: "relative_strength",
      direction: d,
      zone,
      stopLoss: stop,
      tp1: mid + s * p.tp1R * risk,
      tp2: mid + s * p.tp2R * risk,
      confidence: p.baseConfidence + Math.min(p.rsBonusMax, Math.max(0, (rsAbs - p.rsMinPct) * p.rsBonusPerPct)),
      invalidation: { timeframe: "15m", level: (high + low) / 2, description: "15m close back below the range midpoint" },
      reasons: [
        `RS ${entry.rs4h >= 0 ? "+" : ""}${entry.rs4h.toFixed(1)}% vs BTC (4h) while BTC ${entry.btc4hAtSeen.toFixed(1)}%`,
        d === "long" ? "BTC stabilised (higher low + EMA20 reclaim)" : "BTC rejected (lower high + lost EMA20)",
        `Broke ${p.rangeBars}-bar range ${d === "long" ? "high" : "low"}`,
      ],
      factors: {
        rs_rs4h: round(entry.rs4h, 3),
        rs_rs24h: round(entry.rs24h, 3),
        rs_score: round(entry.score, 3),
        rs_btc4h_seen: round(entry.btc4hAtSeen, 3),
        rs_watch_age_h: round((cur.closeTime - entry.addedAt) / 3_600_000, 2),
      },
    });
  }
  return null;
}

export const relativeStrength: Strategy = { name: "relative_strength", evaluate };
