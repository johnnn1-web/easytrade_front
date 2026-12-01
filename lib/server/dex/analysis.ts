/**
 * Chart analysis for a DEX detection (pure). Reads the candles and decides WHERE to enter:
 *
 * - Levels: VWAP of the window, last swing low, previous top, ATR, and the breakout level (trend).
 * - Support = the highest of those below the price. The entry zone sits on it.
 * - Price close to the support → enter now (market). Stretched above it → wait for a pullback
 *   into the zone (limit order that expires). Too stretched → no trade (chase).
 * - Stop under the swing low (− buffer); targets at the previous top and R multiples.
 * - Rejects: price under VWAP (sellers in control), a fresh upper-wick rejection candle,
 *   a stop outside the strategy's risk band, or TP1 closer than minTp1R.
 */
import { DEX_CONFIG } from "./config";
import type { AnalysisResult, Candle, ChartLevels, DexDetection } from "./types";

export function atr(candles: Candle[], period: number): number {
  const n = Math.min(period, candles.length - 1);
  if (n <= 0) return candles.length ? candles[0]!.h - candles[0]!.l : 0;
  let sum = 0;
  for (let i = candles.length - n; i < candles.length; i++) {
    const k = candles[i]!;
    const prevClose = candles[i - 1]!.c;
    sum += Math.max(k.h - k.l, Math.abs(k.h - prevClose), Math.abs(k.l - prevClose));
  }
  return sum / n;
}

export function vwap(candles: Candle[]): number {
  let pv = 0;
  let v = 0;
  for (const k of candles) {
    pv += ((k.h + k.l + k.c) / 3) * k.v;
    v += k.v;
  }
  return v > 0 ? pv / v : candles.length ? candles[candles.length - 1]!.c : 0;
}

/** Most recent pivot low (lower than `pivot` candles on each side); falls back to the lowest low of the last 12. */
export function lastSwingLow(candles: Candle[], pivot: number): number {
  for (let i = candles.length - 1 - pivot; i >= pivot; i--) {
    const l = candles[i]!.l;
    let isPivot = true;
    for (let j = 1; j <= pivot && isPivot; j++) {
      if (candles[i - j]!.l <= l || candles[i + j]!.l < l) isPivot = false;
    }
    if (isPivot) return l;
  }
  return Math.min(...candles.slice(-12).map((k) => k.l));
}

const pctOf = (from: number, to: number) => ((to - from) / from) * 100;

export function analyzeEntry(det: DexDetection, candles: Candle[], price: number, intervalMin: number): AnalysisResult {
  const a = DEX_CONFIG.analysis;
  // A fresh PumpSwap pool only has candles since its migration.
  const minCandles = det.strategy === "migration" ? DEX_CONFIG.migration.minCandles : a.minCandles;
  if (candles.length < minCandles) return { ok: false, reason: "grafik yetarli emas" };

  const last = candles[candles.length - 1]!;
  const a14 = atr(candles, a.atrPeriod);
  if (!(a14 > 0)) return { ok: false, reason: "ATR yo'q" };
  const vw = vwap(candles);
  const swingLow = lastSwingLow(candles, a.swingPivot);
  // Previous top: exclude the last 2 candles so a fresh breakout candle is not its own target.
  const recentHigh = Math.max(...candles.slice(0, -2).map((k) => k.h));

  // Pullback / flush entries often sit below the pump's VWAP; their own checks (higher low, fading volume) replace this rule.
  const dipEntry = det.strategy === "first_pullback" || det.strategy === "migration";
  if (!dipEntry && price < vw) return { ok: false, reason: "narx VWAP ostida (sotuvchilar ustun)" };

  const range = last.h - last.l;
  const upperWick = last.h - Math.max(last.o, last.c);
  if (range > 0 && last.c < last.o && upperWick / range >= a.rejectionWickRatio) {
    return { ok: false, reason: "oxirgi shamda uzun yuqori wick (rad etish)" };
  }

  // Support: the highest candidate level that is below the price.
  const candidates: { level: number; kind: ChartLevels["supportKind"] }[] = [
    { level: vw, kind: "vwap" },
    { level: swingLow, kind: "swing_low" },
  ];
  if (det.breakoutLevel) candidates.push({ level: det.breakoutLevel, kind: "breakout" });
  const below = candidates.filter((c) => c.level < price).sort((x, y) => y.level - x.level);
  if (!below.length) return { ok: false, reason: "narx ostida support yo'q" };
  const support = below[0]!;
  const extensionAtr = (price - support.level) / a14;
  if (extensionAtr > a.maxExtensionAtr) return { ok: false, reason: `narx supportdan juda uzoq (${extensionAtr.toFixed(1)} ATR)` };

  const levels: ChartLevels = {
    vwap: vw,
    atr: a14,
    atrPct: (a14 / price) * 100,
    swingLow,
    recentHigh,
    support: support.level,
    supportKind: support.kind,
    extensionAtr,
  };

  const zoneLow = support.level;
  const zoneHigh = support.level + a.zoneWidthAtr * a14;
  const mode = extensionAtr <= a.maxMarketExtensionAtr ? "market" : "zone";
  const entry = mode === "market" ? price : (zoneLow + zoneHigh) / 2;

  // Stop under the structure that protects the zone.
  const structureLow = Math.min(swingLow, zoneLow);
  let stopLoss = structureLow - a.slBufferAtr * a14;
  const band = a.risk[det.strategy];
  let riskPct = pctOf(stopLoss, entry);
  if (riskPct > band.maxPct) return { ok: false, reason: `stop juda uzoq (−${riskPct.toFixed(0)}%)` };
  let stopNote = `SL swing low ostida (${a.slBufferAtr} ATR bufer)`;
  if (riskPct < band.minPct) {
    stopLoss = entry * (1 - band.minPct / 100);
    riskPct = band.minPct;
    stopNote = `SL minimal −${band.minPct}% (swing low juda yaqin)`;
  }
  const risk = entry - stopLoss;

  let tp1 = entry + a.fallbackTp1R * risk;
  let tp1Note = `TP1 ${a.fallbackTp1R}R (oldingi cho'qqi yorilgan yoki juda yaqin)`;
  if (recentHigh > entry) {
    const highR = (recentHigh - entry) / risk;
    if (highR < a.minTp1R) return { ok: false, reason: `oldingi cho'qqigacha joy kam (${highR.toFixed(1)}R)` };
    tp1 = recentHigh;
    tp1Note = `TP1 oldingi cho'qqida (${highR.toFixed(1)}R)`;
  }
  const tp2 = Math.max(entry + a.tp2R * risk, tp1 + (tp1 - entry));

  const supportName = { vwap: "VWAP", swing_low: "swing low", breakout: "breakout darajasi (retest)" }[support.kind];
  const notes = [
    mode === "market"
      ? `Kirish hozir: narx ${supportName}dan ${extensionAtr.toFixed(1)} ATR yuqorida`
      : `Narx ${supportName}dan ${extensionAtr.toFixed(1)} ATR uzoqlashgan, pullback kutiladi`,
    stopNote,
    tp1Note,
    `Narx VWAP'dan +${pctOf(vw, price).toFixed(0)}% yuqorida · ATR ${levels.atrPct.toFixed(1)}% (${intervalMin}m)`,
  ];

  return {
    ok: true,
    plan: {
      mode,
      zoneLow,
      zoneHigh,
      entry,
      stopLoss,
      tp1,
      tp2,
      validMin: a.zoneValidMin[det.strategy],
      intervalMin,
      levels,
      notes,
    },
  };
}
