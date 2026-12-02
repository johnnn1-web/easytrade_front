/**
 * E. Accumulation breakout ("yig'ilish → pump") — the setup DEX traders describe as "it loaded for hours,
 * then it ran". Two stages, all pure here (the runner persists the watch list in Mongo):
 *
 *   1. watchPrefilter / newWatch — an older coin trades sideways (small h1/h6 change) while buyers
 *      outnumber sellers over 6h (absorption: someone keeps buying without moving the price), liquidity is
 *      real and RugCheck is clean → it goes on the watch list with its liquidity and holder count.
 *   2. observe — every cycle the coin is re-priced. The watch builds its own range from the observed prices.
 *      It is dropped when the base breaks down, liquidity drains or it is watched too long. It triggers when
 *      price leaves the range upward on a 5m volume spike with buyers in control.
 *   3. evaluateAccumulation — 5m candles confirm: a tight base since the watch started, and the last closed
 *      candle closes above the base high on a volume multiple. Holders may not have shrunk.
 *
 * Entry, stop and targets come from analysis.ts; the base high is passed as the breakout (retest) level.
 */
import { DEX_CONFIG } from "../config";
import { fmtAge, fmtUsdShort } from "../telegram-format";
import type { Candle, DexPair, StrategyResult } from "../types";

export interface WatchState {
  mint: string;
  pairAddress: string;
  symbol: string;
  url: string;
  /** ms epoch */
  addedAt: number;
  lastSeenAt: number;
  priceAtAdd: number;
  /** Highest / lowest observed price while watched (one observation per cycle). */
  rangeHigh: number;
  rangeLow: number;
  obs: number;
  /** Observations where 1h buys > 1h sells. */
  buyObs: number;
  liqAtAdd: number;
  liqLast: number;
  mcAtAdd: number;
  holdersAtAdd: number | null;
}

type Check = { ok: true } | { ok: false; reason: string };

const ratio = (buys: number, sells: number) => (sells === 0 ? buys : buys / sells);
const mcOf = (p: DexPair) => p.marketCap || p.fdv;

/** Stage 1 — DexScreener data only. */
export function watchPrefilter(p: DexPair, nowMs: number): Check {
  const c = DEX_CONFIG.accumulation;
  if (p.pairCreatedAt === null) return { ok: false, reason: "yoshi noma'lum" };
  const ageH = (nowMs - p.pairCreatedAt) / 3_600_000;
  if (ageH < c.minAgeH) return { ok: false, reason: "juda yangi (baza yo'q)" };
  if (ageH > c.maxAgeH) return { ok: false, reason: "juda eski" };
  if (p.liquidityUsd < c.minLiquidityUsd) return { ok: false, reason: "likvidlik past" };
  const mc = mcOf(p);
  if (mc < c.minMarketCap || mc > c.maxMarketCap) return { ok: false, reason: "MC diapazondan tashqari" };
  if (Math.abs(p.priceChange.h6) > c.maxAbsChange6hPct) return { ok: false, reason: "6h yonboshlamayapti" };
  if (Math.abs(p.priceChange.h1) > c.maxAbsChange1hPct) return { ok: false, reason: "1h yonboshlamayapti" };
  const { buys, sells } = p.txns.h6;
  if (buys + sells < c.minTxns6h) return { ok: false, reason: "6h savdo kam (o'lik)" };
  if (ratio(buys, sells) < c.minBuySell6h) return { ok: false, reason: "6h xaridorlar ustun emas" };
  return { ok: true };
}

export function newWatch(p: DexPair, nowMs: number, holders: number | null): WatchState {
  return {
    mint: p.mint,
    pairAddress: p.pairAddress,
    symbol: p.symbol,
    url: p.url,
    addedAt: nowMs,
    lastSeenAt: nowMs,
    priceAtAdd: p.priceUsd,
    rangeHigh: p.priceUsd,
    rangeLow: p.priceUsd,
    obs: 1,
    buyObs: p.txns.h1.buys > p.txns.h1.sells ? 1 : 0,
    liqAtAdd: p.liquidityUsd,
    liqLast: p.liquidityUsd,
    mcAtAdd: mcOf(p),
    holdersAtAdd: holders,
  };
}

export interface Observation {
  /** Updated state (range extended by this price unless it triggered). */
  state: WatchState;
  /** Non-null = remove from the watch list (reason). */
  drop: string | null;
  trigger: Check;
}

/** Stage 2 — one cycle. The trigger is judged against the range BEFORE this price. */
export function observe(w: WatchState, p: DexPair, nowMs: number): Observation {
  const c = DEX_CONFIG.accumulation;
  const price = p.priceUsd;
  const watchedMin = (nowMs - w.addedAt) / 60_000;
  const next: WatchState = {
    ...w,
    lastSeenAt: nowMs,
    obs: w.obs + 1,
    buyObs: w.buyObs + (p.txns.h1.buys > p.txns.h1.sells ? 1 : 0),
    liqLast: p.liquidityUsd,
  };
  const keep = (trigger: Check, extend = true): Observation => ({
    state: extend ? { ...next, rangeHigh: Math.max(next.rangeHigh, price), rangeLow: Math.min(next.rangeLow, price) } : next,
    drop: null,
    trigger,
  });

  if (!(price > 0)) return { state: next, drop: "narx yo'q", trigger: { ok: false, reason: "narx yo'q" } };
  if (watchedMin > c.maxWatchH * 60) return { state: next, drop: "kuzatuv muddati tugadi", trigger: { ok: false, reason: "muddat" } };
  if (p.liquidityUsd < w.liqAtAdd * 0.5) return { state: next, drop: "likvidlik ketdi", trigger: { ok: false, reason: "likvidlik" } };
  if (watchedMin >= c.minWatchMin && price < w.rangeLow * (1 - c.breakdownPct / 100)) {
    return { state: next, drop: "baza pastga yorildi", trigger: { ok: false, reason: "breakdown" } };
  }

  if (watchedMin < c.minWatchMin) return keep({ ok: false, reason: "hali kuzatilmoqda" });
  const rangePct = ((w.rangeHigh - w.rangeLow) / w.rangeLow) * 100;
  if (rangePct > c.maxRangePct) return keep({ ok: false, reason: "diapazon keng (yig'ilish emas)" });
  if (price < w.rangeHigh * (1 + c.breakoutPct / 100)) return keep({ ok: false, reason: "diapazon ichida" });
  if (next.buyObs / next.obs < c.minBuyObsShare) return keep({ ok: false, reason: "kuzatuvda xaridorlar ustun emas" });
  if (p.liquidityUsd < w.liqAtAdd * c.minLiqKeep) return keep({ ok: false, reason: "likvidlik kamaygan" });
  const avg5m = p.volume.h1 / 12;
  if (!(avg5m > 0) || p.volume.m5 < c.minVolSpike * avg5m) return keep({ ok: false, reason: "breakoutda hajm yo'q" });
  if (ratio(p.txns.m5.buys, p.txns.m5.sells) < c.minBuySellRatio5m) return keep({ ok: false, reason: "breakoutda xaridorlar kam" });
  // Triggered: keep the pre-breakout range for the candle check.
  return keep({ ok: true }, false);
}

/** Stage 3 — candle confirmation (5m, closed, ascending). */
export function evaluateAccumulation(w: WatchState, p: DexPair, candles: Candle[], nowMs: number, holdersNow: number | null): StrategyResult {
  const c = DEX_CONFIG.accumulation;
  const n = candles.length;
  if (n < c.minBaseCandles + 1) return { ok: false, reason: "shamlar yetarli emas" };
  const last = candles[n - 1]!;
  // Base: from 2h before the watch started (the prefilter already saw a flat 6h) up to the breakout candle.
  const baseFromSec = (w.addedAt - 2 * 3_600_000) / 1000;
  const base = candles.slice(0, -1).filter((k) => k.t >= baseFromSec);
  if (base.length < c.minBaseCandles) return { ok: false, reason: "baza qisqa" };
  const baseHigh = Math.max(...base.map((k) => k.h));
  const baseLow = Math.min(...base.map((k) => k.l));
  const baseRangePct = ((baseHigh - baseLow) / baseLow) * 100;
  if (!(baseLow > 0) || baseRangePct > c.maxBaseRangePct) return { ok: false, reason: `baza keng (${baseRangePct.toFixed(0)}%)` };
  if (!(last.c > baseHigh)) return { ok: false, reason: "sham baza tepasidan yuqorida yopilmadi" };
  if (!(last.c > last.o)) return { ok: false, reason: "breakout shami yashil emas" };
  const baseVol = base.reduce((s, k) => s + k.v, 0) / base.length;
  const volMult = baseVol > 0 ? last.v / baseVol : 0;
  if (volMult < c.minBreakoutVolMult) return { ok: false, reason: `breakout hajmi kichik (${volMult.toFixed(1)}x)` };

  let holderGrowth: number | null = null;
  if (holdersNow !== null && w.holdersAtAdd !== null && w.holdersAtAdd > 0) {
    holderGrowth = ((holdersNow - w.holdersAtAdd) / w.holdersAtAdd) * 100;
    if (holderGrowth < c.minHolderGrowthPct) return { ok: false, reason: `holderlar kamaydi (${holderGrowth.toFixed(1)}%)` };
  }

  const buyShare = w.obs > 0 ? w.buyObs / w.obs : 0;
  const watchedMs = nowMs - w.addedAt;
  const reasons = [
    `Yig'ilish: ${fmtAge(watchedMs)} kuzatildi, baza ${baseRangePct.toFixed(0)}% oralig'ida (${base.length} ta 5m sham)`,
    `Kuzatuvda xaridorlar ustun: tekshiruvlarning ${(buyShare * 100).toFixed(0)}% ida 1h xarid > sotuv`,
    `Breakout: 5m sham baza tepasidan yuqorida yopildi, hajm ${volMult.toFixed(1)}x · 5m B/S ${ratio(p.txns.m5.buys, p.txns.m5.sells).toFixed(1)}x`,
    `Likvidlik ${fmtUsdShort(w.liqAtAdd)} → ${fmtUsdShort(p.liquidityUsd)}`,
  ];
  if (holderGrowth !== null) reasons.push(`Holderlar ${w.holdersAtAdd} → ${holdersNow} (${holderGrowth >= 0 ? "+" : ""}${holderGrowth.toFixed(1)}%)`);

  return {
    ok: true,
    detection: {
      strategy: "accumulation",
      timeStopH: c.timeStopH,
      maxTop10Pct: c.maxTop10Pct,
      score: volMult * (1 + buyShare) * (holderGrowth === null ? 1 : 1 + Math.min(Math.max(holderGrowth, 0), 50) / 50),
      breakoutLevel: baseHigh,
      reasons,
    },
  };
}
