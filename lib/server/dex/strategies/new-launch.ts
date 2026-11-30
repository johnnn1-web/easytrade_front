/**
 * A. New Launch — fresh pairs (15 min – 24 h) with real flow:
 * liquidity, 5m volume, buyers > sellers, price rising but not vertical.
 */
import { DEX_CONFIG } from "../config";
import { fmtAge, fmtUsdShort } from "../telegram-format";
import type { DexPair, StrategyResult } from "../types";

export function evaluateNewLaunch(p: DexPair, nowMs: number): StrategyResult {
  const c = DEX_CONFIG.newLaunch;
  if (p.pairCreatedAt === null) return { ok: false, reason: "yoshi noma'lum" };
  const ageMin = (nowMs - p.pairCreatedAt) / 60_000;
  if (ageMin < c.minAgeMin) return { ok: false, reason: "juda yangi" };
  if (ageMin > c.maxAgeH * 60) return { ok: false, reason: "yoshi > 24h" };
  if (p.liquidityUsd < c.minLiquidityUsd) return { ok: false, reason: "likvidlik past" };
  if (p.fdv < c.minFdv || p.fdv > c.maxFdv) return { ok: false, reason: "FDV diapazondan tashqari" };
  if (p.volume.m5 < c.minVolume5m) return { ok: false, reason: "5m hajm past" };

  const { buys, sells } = p.txns.m5;
  if (buys + sells < c.minTxns5m) return { ok: false, reason: "5m tx kam" };
  const bs = sells === 0 ? buys : buys / sells;
  if (bs < c.minBuySellRatio5m) return { ok: false, reason: "B/S past" };
  if (!(p.priceChange.m5 > 0)) return { ok: false, reason: "5m narx tushyapti" };
  if (!(p.priceChange.h1 > 0)) return { ok: false, reason: "1h narx tushyapti" };
  if (p.priceChange.h1 >= c.maxChange1hPct) return { ok: false, reason: "1h juda vertikal (chase)" };

  const entry = p.priceUsd;
  return {
    ok: true,
    setup: {
      strategy: "new_launch",
      entry,
      stopLoss: entry * (1 - c.slPct / 100),
      tp1: entry * (1 + c.tp1Pct / 100),
      tp2: entry * (1 + c.tp2Pct / 100),
      timeStopH: c.timeStopH,
      maxTop10Pct: c.maxTop10Pct,
      // Flow per unit of liquidity, boosted by buy pressure.
      score: (p.volume.m5 / Math.max(p.liquidityUsd, 1)) * Math.min(bs, 5),
      reasons: [
        `Yoshi ${fmtAge(ageMin * 60_000)}`,
        `5m hajm ${fmtUsdShort(p.volume.m5)} · ${buys + sells} tx`,
        `Xaridlar/sotuvlar ${bs.toFixed(1)}x`,
        `Narx 5m +${p.priceChange.m5.toFixed(1)}% · 1h +${p.priceChange.h1.toFixed(0)}%`,
      ],
    },
  };
}
