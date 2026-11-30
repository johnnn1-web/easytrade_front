/**
 * Factors from the new data sources (Part A). Confidence points + stored values only, never hard
 * filters. Each source is computed in its own try block and needs its provider enabled; missing
 * data means the factor is simply absent (null values, no points).
 * Feature keys start with "df_" so the factor-stats table picks up the boolean ones.
 */
import type { EngineConfig } from "./config";
import { last, type Indicators } from "./indicators";
import { absorptionSupports, cvdChangeRatio, deltaDivergence, detectAbsorption, divergenceSupports } from "./orderflow";
import { wallBetween } from "./orderbook";
import { crowdRelation, takerExtremeWith, topTradersWith } from "./positioning";
import { moveWithTrade } from "./spotflow";
import { providerEnabled } from "./providers/runtime";
import { round } from "./strategies/helpers";
import type { FactorValue, MarketData, Signal } from "./types";

export interface FactorResult {
  points: number;
  reasons: string[];
  factors: Record<string, FactorValue>;
}

function orderflowFactors(sig: Signal, data: MarketData, ind: Indicators, cfg: EngineConfig, out: FactorResult): void {
  const p = cfg.dataFactors.orderflow;
  const atr = last(ind.m15.atr);
  const candles = p.absTf === "5m" ? data.c5m : data.c15m;
  const abs = detectAbsorption(candles, atr, p);
  const div = deltaDivergence(data.c15m, p.divLookback);
  const trend = cvdChangeRatio(data.c15m, p.cvdTrendBars);
  if (abs === null && div === null && trend === null && !candles.some((c) => c.takerBuyVolume !== undefined)) return; // no taker data
  const absAligned = abs ? absorptionSupports(abs, sig.direction) : false;
  const divAligned = div ? divergenceSupports(div, sig.direction) : false;
  out.factors.df_absorption = abs?.side ?? null;
  out.factors.df_absorption_ratio = abs ? round(abs.ratio, 2) : null;
  out.factors.df_absorption_aligned = absAligned;
  out.factors.df_absorption_opposed = Boolean(abs) && !absAligned;
  out.factors.df_delta_div = div;
  out.factors.df_delta_div_aligned = divAligned;
  out.factors.df_delta_div_opposed = Boolean(div) && !divAligned;
  out.factors.df_cvd_trend_15m = trend === null ? null : round(trend, 3);
  if (abs) {
    out.points += absAligned ? p.absorptionAlignedPts : p.absorptionOpposedPts;
    const who = abs.side === "sell" ? "Sellers" : "Buyers";
    out.reasons.push(absAligned ? `${who} absorbed (${abs.ratio.toFixed(1)}x)` : `⚠ ${who.toLowerCase()} absorbed against trade`);
  }
  if (div) {
    out.points += divAligned ? p.divergenceAlignedPts : p.divergenceOpposedPts;
    out.reasons.push(divAligned ? `${div === "bullish" ? "Bullish" : "Bearish"} delta divergence` : `⚠ delta divergence against trade`);
  }
}

function fmtUsd(x: number): string {
  return x >= 1e6 ? `$${(x / 1e6).toFixed(1)}M` : `$${Math.round(x / 1e3)}k`;
}

function orderbookFactors(sig: Signal, data: MarketData, ind: Indicators, cfg: EngineConfig, out: FactorResult): void {
  const book = data.extra?.book;
  if (!book) return; // not in the watch set this run, or provider failed
  const p = cfg.dataFactors.orderbook;
  const atr = last(ind.m15.atr);
  const long = sig.direction === "long";
  const imb = book.imbalance[0];
  if (imb) {
    const aligned = long ? imb.value > p.imbalanceThreshold : imb.value < -p.imbalanceThreshold;
    const opposed = long ? imb.value < -p.imbalanceThreshold : imb.value > p.imbalanceThreshold;
    out.factors.df_book_imbalance = round(imb.value, 3);
    out.factors.df_book_imbalance_range_pct = round(imb.usedPct, 3);
    out.factors.df_book_imbalance_aligned = aligned;
    out.factors.df_book_imbalance_opposed = opposed;
    if (aligned) {
      out.points += p.imbalanceAlignedPts + (sig.strategy === "pre_pump" ? p.prePumpImbalancePts : 0);
      out.reasons.push(`${long ? "Bid" : "Ask"} imbalance ${(Math.abs(imb.value) * 100).toFixed(0)}%`);
    } else if (opposed) {
      out.points += p.imbalanceOpposedPts;
      out.reasons.push(`⚠ ${long ? "ask" : "bid"} imbalance`);
    }
  }
  if (!(atr > 0)) return;
  const edge = long ? sig.entryZoneHigh : sig.entryZoneLow;
  // Opposing wall right ahead (breakout-type strategies).
  const ahead = wallBetween(book, long ? "ask" : "bid", edge, edge + (long ? 1 : -1) * p.wallAheadAtr * atr);
  out.factors.df_wall_ahead = Boolean(ahead);
  out.factors.df_wall_ahead_usd = ahead?.notionalUsd ?? null;
  if (ahead && p.breakoutStrategies.includes(sig.strategy)) {
    out.points += p.wallAheadPts;
    out.reasons.push(`⚠ ${long ? "ask" : "bid"} wall ${fmtUsd(ahead.notionalUsd)} ahead`);
  }
  // Supporting persisting wall just behind the zone.
  const far = long ? sig.entryZoneLow : sig.entryZoneHigh;
  const behind = wallBetween(book, long ? "bid" : "ask", far, far - (long ? 1 : -1) * p.wallBehindAtr * atr);
  const holding = behind?.status === "persists" ? behind : null;
  out.factors.df_wall_behind = Boolean(holding);
  if (holding) {
    out.points += p.wallBehindPts;
    out.reasons.push(`${long ? "Bid" : "Ask"} wall ${fmtUsd(holding.notionalUsd)} holding`);
  }
  // Liquidity Sweep: the swept level sits on a wall (liquidity was really there).
  if (sig.strategy === "liquidity_sweep" && sig.stopLoss !== null) {
    const level = sig.stopLoss;
    const wall = wallBetween(book, long ? "bid" : "ask", level - p.sweepWallAtr * atr, level + p.sweepWallAtr * atr);
    out.factors.df_sweep_at_wall = Boolean(wall);
    if (wall) {
      out.points += p.sweepWallPts;
      out.reasons.push(`Sweep into ${fmtUsd(wall.notionalUsd)} wall`);
    }
  }
}

function positioningFactors(sig: Signal, data: MarketData, cfg: EngineConfig, out: FactorResult): void {
  const pos = data.extra?.positioning;
  if (!pos) return;
  const p = cfg.dataFactors.positioning;
  out.factors.df_ls_global = pos.globalAcc ? round(pos.globalAcc.value, 4) : null;
  out.factors.df_ls_global_pct = pos.globalAcc ? round(pos.globalAcc.pct, 1) : null;
  out.factors.df_ls_top = pos.topPos ? round(pos.topPos.value, 4) : null;
  out.factors.df_ls_top_pct = pos.topPos ? round(pos.topPos.pct, 1) : null;
  out.factors.df_taker_ratio = pos.taker ? round(pos.taker.value, 4) : null;
  out.factors.df_taker_pct = pos.taker ? round(pos.taker.pct, 1) : null;
  if (!pos.globalAcc && !pos.topPos && !pos.taker) return;
  const crowd = crowdRelation(pos, sig.direction);
  const taker = takerExtremeWith(pos, sig.direction);
  out.factors.df_crowd_against = crowd === "against";
  out.factors.df_crowd_with = crowd === "with";
  out.factors.df_taker_extreme_with = taker;
  out.factors.df_top_traders_with = topTradersWith(pos, sig.direction);
  const crowdText = (side: string) => `crowd ${side} (L/S ${pos.globalAcc!.value.toFixed(2)}, ${pos.globalAcc!.pct.toFixed(0)}th pct)`;
  if (crowd === "against" && p.contrarianStrategies.includes(sig.strategy)) {
    out.points += p.crowdAgainstPts;
    out.reasons.push(`Contrarian: ${crowdText(sig.direction === "long" ? "short" : "long")}`);
  } else if (crowd === "with") {
    out.points += p.crowdWithPts;
    out.reasons.push(`⚠ ${crowdText(sig.direction)}`);
  }
  if (taker && p.momentumStrategies.includes(sig.strategy)) {
    out.points += p.takerWithPts;
    out.reasons.push(`Taker ${sig.direction === "long" ? "buy" : "sell"} flow extreme`);
  }
}

function spotflowFactors(sig: Signal, data: MarketData, cfg: EngineConfig, out: FactorResult): void {
  const f = data.extra?.spotflow;
  if (!f) return; // not watched, provider failed, or no spot pair
  const p = cfg.dataFactors.spotflow;
  out.factors.df_fut_spot_ratio = round(f.ratioNow, 3);
  out.factors.df_fut_spot_spike = round(f.spike, 3);
  const judged = moveWithTrade(f, sig.direction, p.minMovePct);
  out.factors.df_spot_driven = judged && f.driver === "spot";
  out.factors.df_futures_driven = judged && f.driver === "futures";
  if (!judged || f.driver === "mixed") return;
  if (f.driver === "spot") {
    out.points += p.spotDrivenPts + (sig.strategy === "pre_pump" ? p.prePumpSpotPts : 0);
    out.reasons.push(`Spot-driven move (fut/spot ${f.spike.toFixed(1)}x normal)`);
  } else {
    out.points += p.futuresDrivenPts;
    out.reasons.push(`⚠ futures-only move (fut/spot ${f.spike.toFixed(1)}x normal)`);
  }
}

export function dataFactors(sig: Signal, data: MarketData, ind: Indicators, cfg: EngineConfig): FactorResult {
  const out: FactorResult = { points: 0, reasons: [], factors: {} };
  const sources: [string, boolean, () => void][] = [
    ["orderflow", providerEnabled(cfg, "orderflow"), () => orderflowFactors(sig, data, ind, cfg, out)],
    ["orderbook", providerEnabled(cfg, "orderbook"), () => orderbookFactors(sig, data, ind, cfg, out)],
    ["positioning", providerEnabled(cfg, "positioning"), () => positioningFactors(sig, data, cfg, out)],
    ["spotflow", providerEnabled(cfg, "spotflow"), () => spotflowFactors(sig, data, cfg, out)],
  ];
  for (const [, enabled, run] of sources) {
    if (!enabled) continue;
    try {
      run();
    } catch {
      // A broken data factor must never block or crash a signal: skip it.
    }
  }
  return out;
}
