/**
 * D. Migration flush ("half sniper") — pump.fun graduates trading on PumpSwap.
 * Right after a migration, bots and bundlers dump. Most coins die there (~90% observed).
 * We never buy the migration itself. We wait for the post-migration peak, the flush (25–65% off the
 * peak on fading volume), and the first green higher low, then enter.
 * `pair.pairCreatedAt` is the PumpSwap pool creation = migration time. Candles are 1m, since migration.
 */
import { DEX_CONFIG } from "../config";
import { fmtAge, fmtUsdShort } from "../telegram-format";
import type { Candle, DexPair, StrategyResult } from "../types";

/** Cheap check on DexScreener data — alive, in the time window, not dumping, buyers present. */
export function migrationPrefilter(p: DexPair, nowMs: number): { ok: true } | { ok: false; reason: string } {
  const c = DEX_CONFIG.migration;
  if (p.dexId !== "pumpswap") return { ok: false, reason: "PumpSwap emas" };
  if (p.pairCreatedAt === null) return { ok: false, reason: "migratsiya vaqti noma'lum" };
  const ageMin = (nowMs - p.pairCreatedAt) / 60_000;
  if (ageMin < c.minAgeMin) return { ok: false, reason: "migratsiyaga juda yaqin (kutamiz)" };
  if (ageMin > c.maxAgeMin) return { ok: false, reason: "migratsiyadan ko'p vaqt o'tgan" };
  if (p.liquidityUsd < c.minLiquidityUsd) return { ok: false, reason: "o'lik (likvidlik past)" };
  const mc = p.marketCap || p.fdv;
  if (mc < c.minMarketCap || mc > c.maxMarketCap) return { ok: false, reason: "MC diapazondan tashqari" };
  const { buys, sells } = p.txns.m5;
  if (buys + sells < c.minTxns5m) return { ok: false, reason: "5m savdo kam" };
  if (p.priceChange.m5 < c.minChange5mPct) return { ok: false, reason: "hali dump davom etyapti" };
  if (p.priceChange.m5 > c.maxChange5mPct) return { ok: false, reason: "5m yashil — kech (chase)" };
  if ((sells === 0 ? buys : buys / sells) < c.minBuySellRatio5m) return { ok: false, reason: "xaridorlar qaytmagan" };
  return { ok: true };
}

export function evaluateMigrationFlush(p: DexPair, candles: Candle[], nowMs: number): StrategyResult {
  const c = DEX_CONFIG.migration;
  const n = candles.length;
  if (n < c.minCandles) return { ok: false, reason: "shamlar yetarli emas" };

  let peakIdx = 0;
  for (let i = 1; i < n; i++) if (candles[i]!.h > candles[peakIdx]!.h) peakIdx = i;
  if (peakIdx > n - 3) return { ok: false, reason: "cho'qqi juda yangi (flush yo'q)" };
  const peak = candles[peakIdx]!.h;

  const after = candles.slice(peakIdx + 1);
  let lowIdx = 0;
  for (let i = 1; i < after.length; i++) if (after[i]!.l < after[lowIdx]!.l) lowIdx = i;
  const flushLow = after[lowIdx]!.l;
  const flushPct = ((peak - flushLow) / peak) * 100;
  if (flushPct < c.minFlushPct) return { ok: false, reason: `flush sayoz (−${flushPct.toFixed(0)}%)` };
  if (flushPct > c.maxFlushPct) return { ok: false, reason: `flush juda chuqur (−${flushPct.toFixed(0)}%)` };
  if (lowIdx === after.length - 1) return { ok: false, reason: "higher low hali yo'q" };

  const avg = (ks: Candle[]) => (ks.length ? ks.reduce((s, k) => s + k.v, 0) / ks.length : 0);
  const peakVol = avg(candles.slice(0, peakIdx + 1));
  const flushVol = avg(after.slice(0, -1));
  const volRatio = peakVol > 0 ? flushVol / peakVol : 1;
  if (volRatio > c.maxFlushVolRatio) return { ok: false, reason: `flushda sotuv kuchli (hajm ${(volRatio * 100).toFixed(0)}%)` };

  const last = candles[n - 1]!;
  if (!(last.c > last.o)) return { ok: false, reason: "oxirgi sham yashil emas" };
  if (!(last.l > flushLow)) return { ok: false, reason: "higher low yo'q" };
  const roomPct = ((peak - last.c) / peak) * 100;
  if (roomPct < c.minRoomToPeakPct) return { ok: false, reason: "narx cho'qqiga juda yaqin" };

  const ageMs = p.pairCreatedAt === null ? 0 : nowMs - p.pairCreatedAt;
  return {
    ok: true,
    detection: {
      strategy: "migration",
      timeStopH: c.timeStopH,
      maxTop10Pct: c.maxTop10Pct,
      score: (1 / Math.max(volRatio, 0.1)) * Math.min(p.liquidityUsd / c.minLiquidityUsd, 3),
      reasons: [
        `pump.fun → PumpSwap migratsiyasidan ${fmtAge(ageMs)} o'tdi · Liq ${fmtUsdShort(p.liquidityUsd)}`,
        `Migratsiyadan keyingi cho'qqidan flush −${flushPct.toFixed(0)}% (botlar sotdi)`,
        `Flushda hajm cho'qqi davrining ${(volRatio * 100).toFixed(0)}% — sotuv susaygan`,
        `Higher low + yashil sham · 5m B/S ${(p.txns.m5.sells === 0 ? p.txns.m5.buys : p.txns.m5.buys / p.txns.m5.sells).toFixed(1)}x`,
      ],
    },
  };
}
