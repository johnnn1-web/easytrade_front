/**
 * C. First pullback ("reload") — the entry most memecoin traders recommend:
 * never buy the first vertical pump. Wait for the first retrace (38–70% of the impulse)
 * on drying volume, then enter when a higher low prints and buyers return.
 * PumpSwap pairs (pump.fun graduates) get a score bonus: the post-migration flush is this setup.
 * Detection only: entry, stop and targets come from analysis.ts (TP1 = the impulse peak).
 */
import { DEX_CONFIG } from "../config";
import { fmtAge } from "../telegram-format";
import type { Candle, DexPair, StrategyResult } from "../types";

/** Cheap check on DexScreener data — decides whether candles are worth fetching. */
export function pullbackPrefilter(p: DexPair, nowMs: number): { ok: true } | { ok: false; reason: string } {
  const c = DEX_CONFIG.firstPullback;
  if (p.pairCreatedAt === null) return { ok: false, reason: "yoshi noma'lum" };
  const ageMin = (nowMs - p.pairCreatedAt) / 60_000;
  if (ageMin < c.minAgeMin || ageMin > c.maxAgeH * 60) return { ok: false, reason: "yoshi diapazondan tashqari" };
  if (p.liquidityUsd < c.minLiquidityUsd) return { ok: false, reason: "likvidlik past" };
  if (p.fdv < c.minFdv || p.fdv > c.maxFdv) return { ok: false, reason: "FDV diapazondan tashqari" };
  if (Math.max(p.priceChange.h1, p.priceChange.h6) < c.minImpulseChangePct) return { ok: false, reason: "impuls yo'q" };
  if (p.priceChange.m5 < c.minChange5mPct) return { ok: false, reason: "5m keskin tushyapti" };
  if (p.priceChange.m5 > c.maxChange5mPct) return { ok: false, reason: "5m yashil — pullback emas" };
  const { buys, sells } = p.txns.m5;
  const bs = sells === 0 ? buys : buys / sells;
  if (bs < c.minBuySellRatio5m) return { ok: false, reason: "5m xaridorlar qaytmagan" };
  return { ok: true };
}

export function evaluateFirstPullback(p: DexPair, candles: Candle[], nowMs: number): StrategyResult {
  const c = DEX_CONFIG.firstPullback;
  const n = candles.length;
  if (n < DEX_CONFIG.analysis.minCandles) return { ok: false, reason: "shamlar yetarli emas" };

  // Peak = highest high; at least `minPullbackCandles` candles must follow it.
  let peakIdx = 0;
  for (let i = 1; i < n; i++) if (candles[i]!.h > candles[peakIdx]!.h) peakIdx = i;
  if (peakIdx > n - 1 - c.minPullbackCandles) return { ok: false, reason: "cho'qqi juda yangi (pullback yo'q)" };
  const peak = candles[peakIdx]!.h;

  // Impulse low = lowest low before the peak.
  let lowIdx = 0;
  for (let i = 1; i <= peakIdx; i++) if (candles[i]!.l < candles[lowIdx]!.l) lowIdx = i;
  const impulseLow = candles[lowIdx]!.l;
  const impulse = peak - impulseLow;
  const impulsePct = (impulse / impulseLow) * 100;
  if (!(impulseLow > 0) || impulsePct < c.minImpulsePct) return { ok: false, reason: `impuls kichik (+${impulsePct.toFixed(0)}%)` };

  // Pullback low after the peak (not on the last candle — the last one must make the higher low).
  const after = candles.slice(peakIdx + 1);
  let pbIdx = 0;
  for (let i = 1; i < after.length; i++) if (after[i]!.l < after[pbIdx]!.l) pbIdx = i;
  const pullbackLow = after[pbIdx]!.l;
  const retrace = (peak - pullbackLow) / impulse;
  if (retrace < c.minRetrace) return { ok: false, reason: `pullback sayoz (${(retrace * 100).toFixed(0)}%)` };
  if (retrace > c.maxRetrace) return { ok: false, reason: `pullback juda chuqur (${(retrace * 100).toFixed(0)}%)` };
  if (pbIdx === after.length - 1) return { ok: false, reason: "higher low hali yo'q" };

  // Sellers drying up: pullback volume vs impulse volume.
  const avg = (ks: Candle[]) => (ks.length ? ks.reduce((s, k) => s + k.v, 0) / ks.length : 0);
  const impulseVol = avg(candles.slice(lowIdx, peakIdx + 1));
  const pullbackVol = avg(after.slice(0, -1));
  const volRatio = impulseVol > 0 ? pullbackVol / impulseVol : 1;
  if (volRatio > c.maxPullbackVolRatio) return { ok: false, reason: `pullbackda sotuv kuchli (hajm ${(volRatio * 100).toFixed(0)}%)` };

  // Last closed candle: green, holding above the pullback low.
  const last = candles[n - 1]!;
  if (!(last.c > last.o)) return { ok: false, reason: "oxirgi sham yashil emas" };
  if (!(last.l > pullbackLow)) return { ok: false, reason: "higher low yo'q" };
  const room = (peak - last.c) / impulse;
  if (room < c.minRoomToPeak) return { ok: false, reason: "narx cho'qqiga juda yaqin" };

  const migrated = p.dexId === "pumpswap";
  const ageMs = p.pairCreatedAt === null ? 0 : nowMs - p.pairCreatedAt;
  return {
    ok: true,
    detection: {
      strategy: "first_pullback",
      timeStopH: c.timeStopH,
      maxTop10Pct: c.maxTop10Pct,
      score: (impulsePct / 100) * (1 / Math.max(volRatio, 0.1)) * (migrated ? c.migratedBonus : 1),
      // The 50% retrace is a support candidate when price still sits above it.
      breakoutLevel: peak - 0.5 * impulse,
      reasons: [
        `Yoshi ${fmtAge(ageMs)}${migrated ? " · pump.fun'dan migratsiya (PumpSwap)" : ""}`,
        `Impuls +${impulsePct.toFixed(0)}%, pullback ${(retrace * 100).toFixed(0)}% (38–70% oralig'ida)`,
        `Pullbackda hajm impulsning ${(volRatio * 100).toFixed(0)}% — sotuvchilar susaygan`,
        `Higher low + yashil sham: xaridorlar qaytdi`,
      ],
    },
  };
}
