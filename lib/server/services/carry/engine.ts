/**
 * Funding carry savati (kesimli, market-neutral) — PAPER trade.
 *
 * Har `holdDays` kunda (00:15 UTC dan keyin, kunlik sham yopilib 00:00 funding to'langach):
 * 1. Universe: 30 kunlik o'rtacha USDT hajmi bo'yicha top `topN` kripto perpetual, ≥ `minAgeDays` kun savdoda.
 * 2. Score = oxirgi `lookbackDays` kundagi funding yig'indisi.
 * 3. Eng PAST funding `quantile` ulushi — LONG, eng YUQORI — SHORT; har tomon 50% kapital, teng vazn.
 *
 * Tadqiqot (2026-12-09, Binance USDT perp, 37 coin, kunlik, haqiqiy funding, 0.08%/tomon xarajat):
 *   IS 2022-01..2024-06, OOS 2024-07..2026-12. L7 hold3 q0.3: IS Sharpe 0.84, OOS 1.86, 2022–2026 har yili +.
 *   36 ta sozlamadan 35 tasi OOS'da plyus; 2× xarajatda ham Sharpe ~1.7. Foydaning ~75% NARXdan (yuqori funding =
 *   olomon long → keyin sustroq), ~25% funding'dan. Momentum/TSMOM bilan korrelyatsiya ~0.05.
 *   Ogohlantirish: faqat hozir savdoda bo'lgan coinlar (survivorship), internetdagi bitta audit 2025–26 da edge
 *   so'nganini ko'rsatgan — shuning uchun avval paper.
 */
export interface CarryConfig {
  lookbackDays: number;
  holdDays: number;
  quantile: number;
  topN: number;
  minAgeDays: number;
  /** Rebalans kun boshidan shuncha daqiqa keyin (00:00 funding + kunlik sham yopilishi). */
  startOffsetMin: number;
  /** Bir tomon savdo xarajati (taker + slippage), kasr. */
  costPerSide: number;
}

export const CARRY_CONFIG: CarryConfig = {
  lookbackDays: 7,
  holdDays: 3,
  quantile: 0.3,
  topN: 40,
  minAgeDays: 730,
  startOffsetMin: 15,
  costPerSide: 0.0008,
};

export interface CarrySeries {
  symbol: string;
  /** Oxirgi yopilgan kunlik close. */
  price: number;
  /** Kunlik sham soni (yosh). */
  ageDays: number;
  /** Oxirgi 30 kunlik o'rtacha kunlik USDT hajmi. */
  avgDollarVolume: number;
  /** Oxirgi `lookbackDays` kundagi funding yig'indisi (kasr). */
  fundingSum: number;
}

export interface CarryLeg {
  symbol: string;
  price: number;
  fundingSum: number;
  weight: number;
}

export interface CarryBasketPlan {
  longs: CarryLeg[];
  shorts: CarryLeg[];
  universe: number;
}

export function buildCarryBasket(series: CarrySeries[], config: CarryConfig = CARRY_CONFIG): CarryBasketPlan {
  const eligible = series
    .filter((s) => s.ageDays >= config.minAgeDays && s.price > 0 && Number.isFinite(s.fundingSum))
    .sort((a, b) => b.avgDollarVolume - a.avgDollarVolume)
    .slice(0, config.topN)
    .sort((a, b) => a.fundingSum - b.fundingSum || a.symbol.localeCompare(b.symbol));
  if (eligible.length < 10) return { longs: [], shorts: [], universe: eligible.length };
  const k = Math.max(1, Math.floor(eligible.length * config.quantile));
  const leg = (s: CarrySeries): CarryLeg => ({ symbol: s.symbol, price: s.price, fundingSum: s.fundingSum, weight: 0.5 / k });
  return {
    longs: eligible.slice(0, k).map(leg),
    shorts: eligible.slice(-k).reverse().map(leg),
    universe: eligible.length,
  };
}

/** Rebalans davri boshi (UTC 00:00, epoch'dan `holdDays` kunlik bo'laklar). */
export function carryPeriodStart(now: number, config: CarryConfig = CARRY_CONFIG): Date {
  const day = 86_400_000;
  const shifted = now - config.startOffsetMin * 60_000;
  const d = Math.floor(shifted / day);
  return new Date((d - (d % config.holdDays)) * day);
}

/** Savat bo'yicha signed vaznlar (long +, short −). */
function signedWeights(b: Pick<CarryBasketPlan, "longs" | "shorts">): Map<string, number> {
  const m = new Map<string, number>();
  for (const l of b.longs) m.set(l.symbol, (m.get(l.symbol) ?? 0) + l.weight);
  for (const l of b.shorts) m.set(l.symbol, (m.get(l.symbol) ?? 0) - l.weight);
  return m;
}

/** Eski savatdan yangisiga o'tish xarajati (kapitalga nisbatan, kasr): costPerSide × Σ|Δw|. */
export function turnoverCost(
  prev: Pick<CarryBasketPlan, "longs" | "shorts"> | null,
  next: Pick<CarryBasketPlan, "longs" | "shorts">,
  config: CarryConfig = CARRY_CONFIG,
): number {
  const a = prev ? signedWeights(prev) : new Map<string, number>();
  const b = signedWeights(next);
  let turnover = 0;
  for (const s of new Set([...a.keys(), ...b.keys()])) turnover += Math.abs((b.get(s) ?? 0) - (a.get(s) ?? 0));
  return config.costPerSide * turnover;
}

export interface CarryResult {
  /** Narx daromadi (kasr, kapitalga nisbatan). */
  pricePct: number;
  /** Funding: long to'laydi, short oladi (kasr). */
  fundingPct: number;
  /** Narxi topilgan oyoqlar vazni (delisting bo'lsa < 1). */
  covered: number;
}

/** `prices` = yopilish narxlari, `fundings` = ochilgandan beri har coin funding yig'indisi. */
export function carryResult(
  basket: Pick<CarryBasketPlan, "longs" | "shorts">,
  prices: Map<string, number>,
  fundings: Map<string, number>,
): CarryResult | null {
  let pricePct = 0;
  let fundingPct = 0;
  let covered = 0;
  for (const [legs, sign] of [
    [basket.longs, 1],
    [basket.shorts, -1],
  ] as const) {
    for (const l of legs) {
      const p = prices.get(l.symbol);
      if (!p || !(l.price > 0)) continue;
      pricePct += sign * l.weight * (p / l.price - 1);
      fundingPct -= sign * l.weight * (fundings.get(l.symbol) ?? 0);
      covered += l.weight;
    }
  }
  return covered > 0 ? { pricePct, fundingPct, covered } : null;
}
