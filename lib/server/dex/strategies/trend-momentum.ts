/**
 * B. Trend Momentum — established pairs (> 24 h, deep liquidity):
 * the last closed 5m candle closes above the 4h high on ≥3x average volume.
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

export function evaluateTrendMomentum(p: DexPair, candles: Candle[]): StrategyResult {
  const c = DEX_CONFIG.trendMomentum;
  if (candles.length < c.breakoutLookback + 1) return { ok: false, reason: "shamlar yetarli emas" };

  const last = candles[candles.length - 1]!;
  const prior = candles.slice(-(c.breakoutLookback + 1), -1);
  const high4h = Math.max(...prior.map((k) => k.h));
  if (last.c <= high4h) return { ok: false, reason: "4h cho'qqi yorilmagan" };

  const avgVol = prior.slice(-12).reduce((s, k) => s + k.v, 0) / 12;
  const volMult = avgVol > 0 ? last.v / avgVol : 0;
  if (volMult < c.minVolMultiple) return { ok: false, reason: "breakout hajmi past" };

  const entry = p.priceUsd;
  if (entry > last.c * (1 + c.maxChasePct / 100)) return { ok: false, reason: "narx breakoutdan uzoqlashgan" };

  // Stop under the breakout candle, clamped to [minRiskPct, maxRiskPct] below entry.
  const minStop = entry * (1 - c.maxRiskPct / 100);
  const maxStop = entry * (1 - c.minRiskPct / 100);
  const stopLoss = Math.min(Math.max(last.l, minStop), maxStop);
  const risk = entry - stopLoss;

  return {
    ok: true,
    setup: {
      strategy: "trend_momentum",
      entry,
      stopLoss,
      tp1: entry + c.tp1R * risk,
      tp2: entry + c.tp2R * risk,
      timeStopH: c.timeStopH,
      maxTop10Pct: c.maxTop10Pct,
      score: volMult,
      reasons: [
        `5m yopilish 4h cho'qqidan yuqori (+${(((last.c - high4h) / high4h) * 100).toFixed(1)}%)`,
        `Breakout hajmi ${volMult.toFixed(1)}x (1h o'rtacha)`,
        `Stop breakout shami ostida (−${((risk / entry) * 100).toFixed(1)}%)`,
      ],
    },
  };
}
