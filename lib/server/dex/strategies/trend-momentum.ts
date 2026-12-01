/**
 * B. Trend Momentum — established pairs (> 24 h, deep liquidity):
 * the last closed 5m candle closes above the 4h high on ≥3x average volume.
 * Detection only: the entry (often a retest of the broken 4h high) comes from analysis.ts.
 */
import { DEX_CONFIG } from "../config";
import type { Candle, DexPair, StrategyResult } from "../types";

/** Cheap check on DexScreener data — decides whether candles are worth fetching. */
export function trendPrefilter(p: DexPair, nowMs: number): { ok: true } | { ok: false; reason: string } {
  const c = DEX_CONFIG.trendMomentum;
  if (p.pairCreatedAt !== null && nowMs - p.pairCreatedAt < c.minAgeH * 3_600_000) return { ok: false, reason: "yoshi < 24h" };
  if (p.liquidityUsd < c.minLiquidityUsd) return { ok: false, reason: "likvidlik past" };
  if (p.volume.h24 < c.minVolume24h) return { ok: false, reason: "24h hajm past" };
  if (!(p.priceChange.m5 > 0)) return { ok: false, reason: "5m narx tushyapti" };
  if (p.volume.m5 < c.prefilterVolRatio * (p.volume.h1 / 12)) return { ok: false, reason: "5m hajm o'rtachadan past" };
  return { ok: true };
}

export function evaluateTrendMomentum(candles: Candle[]): StrategyResult {
  const c = DEX_CONFIG.trendMomentum;
  if (candles.length < c.breakoutLookback + 1) return { ok: false, reason: "shamlar yetarli emas" };

  const last = candles[candles.length - 1]!;
  const prior = candles.slice(-(c.breakoutLookback + 1), -1);
  const high4h = Math.max(...prior.map((k) => k.h));
  if (last.c <= high4h) return { ok: false, reason: "4h cho'qqi yorilmagan" };

  const avgVol = prior.slice(-12).reduce((s, k) => s + k.v, 0) / 12;
  const volMult = avgVol > 0 ? last.v / avgVol : 0;
  if (volMult < c.minVolMultiple) return { ok: false, reason: "breakout hajmi past" };

  return {
    ok: true,
    detection: {
      strategy: "trend_momentum",
      timeStopH: c.timeStopH,
      maxTop10Pct: c.maxTop10Pct,
      score: volMult,
      breakoutLevel: high4h,
      reasons: [
        `5m yopilish 4h cho'qqidan yuqori (+${(((last.c - high4h) / high4h) * 100).toFixed(1)}%)`,
        `Breakout hajmi ${volMult.toFixed(1)}x (1h o'rtacha)`,
      ],
    },
  };
}
