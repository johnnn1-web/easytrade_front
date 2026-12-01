/**
 * Chart analyst — reads the whole chart of one symbol ONCE per cycle, before the strategies run, and
 * turns it into a conclusion every strategy and every signal can use:
 *
 *   structure  1D (built from closed 4H bars), 4H and 1H: BOS/CHoCH state + HH/HL sequence (structure.ts)
 *   location   where price sits in its 4H / 1D dealing range (premium / discount) and how far it is
 *              stretched from the mean (ATR distance to 4H EMA50 and 1H EMA20)
 *   flow       open interest × price over 4h and 24h (new longs, short covering, …) + funding crowding
 *   market     breadth score of the whole universe (ctx.breadth)
 *   levels     nearest strong resistance / support (the same level model as targets.ts)
 *
 *   bias  = 100 × weighted mean of the structure / flow / market scores (−100 bearish … +100 bullish)
 *   phase = range | impulse | pullback | extended | reversal
 *
 * Pure and closed-candle based (the last CLOSED 15m close is the reference price), so live and the
 * backtest compute the identical read. Per signal, `analystFactors` stores the `an_*` features and adds
 * `analyst.points` — all 0 by default: the layer only measures until a backtest proves a weight
 * (`npm run backtest:analyst`). `analyst.gate` rejects ENTRY signals taken while the 1H structure still
 * points against the trade (on: proven on two coin sets, both halves — see config).
 */
import type { EngineConfig } from "../config";
import { returnAt } from "../context";
import { last, oiAt, pctChange, type Indicators } from "../indicators";
import { round, sign } from "../strategies/helpers";
import { clusterLevels, collectLevels, type LevelCluster } from "../targets";
import type { FactorValue, MarketContext, MarketData, Signal } from "../types";
import { fundingCrowd, oiQuadrant, QUAD_SCORE, type OiQuad } from "./flow";
import { dailyFrom4h, readStructure, type StructureRead } from "./structure";

export type Phase = "range" | "impulse" | "pullback" | "extended" | "reversal";

export interface ChartLevel {
  price: number;
  strength: number;
  sources: string[];
  /** Distance from the reference price in ATR(1H). */
  distAtr: number;
}

export interface ChartRead {
  symbol: string;
  /** Close time of the last closed 15m candle the read is based on. */
  time: number;
  /** Reference price = last closed 15m close. */
  price: number;
  bias: number;
  phase: Phase;
  structure: { d1: StructureRead | null; h4: StructureRead | null; h1: StructureRead | null };
  location: {
    /** 0 = range low, 1 = range high. */
    pd4h: number;
    pd1d: number;
    /** (price − EMA) / ATR on the timeframe. */
    ext4h: number;
    ext1h: number;
  };
  flow: {
    price4hPct: number;
    oi4hPct: number;
    price24hPct: number;
    oi24hPct: number;
    quad4h: OiQuad;
    quad24h: OiQuad;
    funding: number | null;
    crowd: "long" | "short" | null;
    score: number;
  };
  /** Breadth score −1…+1 (null without market context). */
  market: number | null;
  /** Component scores −1…+1 that make up the bias (null = unavailable, weight re-normalised). */
  components: { d1: number | null; h4: number | null; h1: number | null; flow: number | null; market: number | null };
  /** Nearest strong levels: above (resistance) and below (support), nearest first. */
  resistance: ChartLevel[];
  support: ChartLevel[];
  /** Where the bias is wrong: last 4H swing low (bullish bias) / high (bearish). null when neutral. */
  invalidation: number | null;
}

const clamp = (x: number, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, x));

function rangePosition(highs: number[], lows: number[], price: number): number {
  if (!highs.length || !lows.length) return NaN;
  const hi = Math.max(...highs);
  const lo = Math.min(...lows);
  return hi > lo ? clamp((price - lo) / (hi - lo), 0, 1) : NaN;
}

function levelsFor(data: MarketData, ind: Indicators, cfg: EngineConfig, d: "long" | "short", price: number, atr1h: number): ChartLevel[] {
  if (!(atr1h > 0)) return [];
  const raw = collectLevels(data, ind, cfg, d, price);
  const clusters: LevelCluster[] = clusterLevels(raw, d, price, cfg.targets.mergeAtr1h * atr1h, cfg.targets.strength);
  return clusters
    .filter((c) => c.strength >= cfg.analyst.levels.minStrength)
    .slice(0, 2)
    .map((c) => ({ price: c.price, strength: c.strength, sources: c.sources, distAtr: Math.abs(c.price - price) / atr1h }));
}

const MEMO_LIMIT = 500;
const memo = new Map<string, ChartRead>();

export function analyzeChart(data: MarketData, ind: Indicators, cfg: EngineConfig, ctx?: MarketContext): ChartRead | null {
  const A = cfg.analyst;
  const last15 = data.c15m.at(-1);
  if (!last15 || data.c4h.length < 30 || data.c1h.length < 30) return null;
  const key = `${data.symbol}:${last15.openTime}:${data.c4h.at(-1)!.openTime}:${data.oi.at(-1)?.time ?? 0}:${data.funding}:${ctx?.breadth?.score ?? ""}:${data.extra?.book ? 1 : 0}`;
  const hit = memo.get(key);
  if (hit) return hit;

  const t = last15.closeTime;
  const price = last15.close;

  // ── structure ──
  const c1d = dailyFrom4h(data.c4h);
  const d1 = c1d.length >= 10 ? readStructure(c1d, A.structure.pivot1d, A.structure.seqWeight) : null;
  const h4 = readStructure(data.c4h, A.structure.pivot4h, A.structure.seqWeight);
  const h1 = readStructure(data.c1h, A.structure.pivot1h, A.structure.seqWeight);

  // ── location ──
  const r4 = data.c4h.slice(-A.location.range4hBars);
  const rd = c1d.slice(-A.location.range1dBars);
  const pd4h = rangePosition(r4.map((c) => c.high), r4.map((c) => c.low), price);
  const pd1d = rangePosition(rd.map((c) => c.high), rd.map((c) => c.low), price);
  const atr4h = last(ind.h4.atr);
  const atr1h = last(ind.h1.atr);
  const ext4h = atr4h > 0 ? (price - last(ind.h4.emaFast)) / atr4h : NaN;
  const ext1h = atr1h > 0 ? (price - last(ind.h1.emaBandFast)) / atr1h : NaN;

  // ── flow: OI × price + funding ──
  const F = A.flow;
  const price4hPct = returnAt(data.c15m, t, 4);
  const price24hPct = returnAt(data.c1h, t, 24);
  const oiNow = oiAt(data.oi, t);
  const oi4hPct = pctChange(oiAt(data.oi, t - 4 * 3_600_000), oiNow);
  const oi24hPct = pctChange(oiAt(data.oi, t - 24 * 3_600_000), oiNow);
  const quad4h = oiQuadrant(price4hPct, oi4hPct, F.price4hPct, F.oi4hPct);
  const quad24h = oiQuadrant(price24hPct, oi24hPct, F.price24hPct, F.oi24hPct);
  const crowd = fundingCrowd(data.funding, F.crowdedLong, F.crowdedShort);
  const hasOi = quad4h !== "unknown" || quad24h !== "unknown";
  const flowScore = hasOi || crowd
    ? clamp(F.w4h * QUAD_SCORE[quad4h] + F.w24h * QUAD_SCORE[quad24h] + (crowd === "long" ? -F.crowdPenalty : crowd === "short" ? F.crowdPenalty : 0))
    : null;

  // ── bias ──
  const market = ctx?.breadth ? clamp(ctx.breadth.score) : null;
  const components = { d1: d1?.score ?? null, h4: h4.score, h1: h1.score, flow: flowScore, market };
  let sum = 0;
  let wsum = 0;
  for (const [k, v] of Object.entries(components) as [keyof typeof components, number | null][]) {
    if (v === null || !Number.isFinite(v)) continue;
    sum += A.weights[k] * v;
    wsum += A.weights[k];
  }
  const bias = wsum > 0 ? Math.round((100 * sum) / wsum) : 0;
  const s = bias >= 0 ? 1 : -1;

  // ── phase ──
  let phase: Phase;
  const freshChoch = h4.event !== null && h4.event.startsWith("choch") && h4.eventAge !== null && h4.eventAge <= A.phase.chochFreshBars4h;
  if (freshChoch) phase = "reversal";
  else if (Math.abs(bias) < A.phase.neutralBias) phase = "range";
  else if (s * ext4h >= A.extension.overextAtr4h || (crowd === (s === 1 ? "long" : "short") && s * ext1h >= A.extension.overextAtr1h)) phase = "extended";
  else if (h1.state === -s || s * ext1h < 0) phase = "pullback";
  else phase = "impulse";

  const read: ChartRead = {
    symbol: data.symbol,
    time: t,
    price,
    bias,
    phase,
    structure: { d1, h4, h1 },
    location: { pd4h, pd1d, ext4h, ext1h },
    flow: { price4hPct, oi4hPct, price24hPct, oi24hPct, quad4h, quad24h, funding: data.funding, crowd, score: flowScore ?? 0 },
    market,
    components,
    resistance: levelsFor(data, ind, cfg, "long", price, atr1h),
    support: levelsFor(data, ind, cfg, "short", price, atr1h),
    invalidation: Math.abs(bias) < A.phase.neutralBias ? null : s === 1 ? h4.lastLow : h4.lastHigh,
  };
  if (memo.size >= MEMO_LIMIT) memo.delete(memo.keys().next().value!);
  memo.set(key, read);
  return read;
}

export function resetAnalystMemo(): void {
  memo.clear();
}

const structFactors = (prefix: string, r: StructureRead | null): Record<string, FactorValue> =>
  r
    ? {
        [`${prefix}`]: round(r.score, 3),
        [`${prefix}_state`]: r.state,
        [`${prefix}_label`]: r.label,
        [`${prefix}_event`]: r.event,
        [`${prefix}_event_age`]: r.eventAge,
      }
    : {};

/**
 * Per-signal `an_*` features (stored on every signal row: website with/without table, backtest, ML),
 * confidence points (`analyst.points`, 0 = measure only) and short English reasons.
 *
 *   an_align  = bias × direction: + = the trade goes with the chart's bias
 *   booleans  an_with / an_against, an_htf_against (1D and 4H both against), an_choch_against (fresh 1H/4H
 *             CHoCH against), an_premium_long / an_discount_short (bad location), an_good_location,
 *             an_overextended, an_oi_with / an_oi_weak (4h OI × price), an_crowded_with, an_extended
 */
export function analystFactors(sig: Signal, read: ChartRead | null, cfg: EngineConfig): { factors: Record<string, FactorValue>; points: number; reasons: string[] } {
  if (!read) return { factors: {}, points: 0, reasons: [] };
  const A = cfg.analyst;
  const P = A.points;
  const s = sign(sig.direction);
  const long = s === 1;
  const align = s * read.bias;
  const { d1, h4, h1 } = read.structure;
  const { pd4h, ext4h } = read.location;
  const fresh = (r: StructureRead | null, bars: number) =>
    r !== null && r.event !== null && r.eventAge !== null && r.eventAge <= bars && r.event === (long ? "choch_down" : "choch_up");

  const flags = {
    an_with: align >= A.alignThreshold,
    an_against: align <= -A.alignThreshold,
    an_htf_against: d1 !== null && h4 !== null && s * d1.state < 0 && s * h4.state < 0,
    an_choch_against: fresh(h4, A.phase.chochFreshBars4h) || fresh(h1, A.phase.chochFreshBars1h),
    an_premium_long: long && Number.isFinite(pd4h) && pd4h >= A.location.premium,
    an_discount_short: !long && Number.isFinite(pd4h) && pd4h <= A.location.discount,
    an_good_location: Number.isFinite(pd4h) && (long ? pd4h <= A.location.goodLong : pd4h >= A.location.goodShort),
    an_overextended: Number.isFinite(ext4h) && s * ext4h >= A.extension.overextAtr4h,
    an_oi_with: read.flow.quad4h === (long ? "new_longs" : "new_shorts"),
    an_oi_weak: read.flow.quad4h === (long ? "short_covering" : "long_liquidation"),
    an_crowded_with: read.flow.crowd === sig.direction,
    an_extended: read.phase === "extended" && s * read.bias > 0,
  };

  const points =
    (flags.an_with ? P.with : 0) +
    (flags.an_against ? P.against : 0) +
    (flags.an_htf_against ? P.htfAgainst : 0) +
    (flags.an_choch_against ? P.chochAgainst : 0) +
    (flags.an_premium_long || flags.an_discount_short ? P.badLocation : 0) +
    (flags.an_good_location ? P.goodLocation : 0) +
    (flags.an_overextended ? P.overextended : 0) +
    (flags.an_oi_with ? P.oiWith : 0) +
    (flags.an_oi_weak ? P.oiWeak : 0) +
    (flags.an_crowded_with ? P.crowdedWith : 0) +
    (flags.an_extended ? P.extended : 0);

  const reasons: string[] = [];
  if (flags.an_with) reasons.push(`Chart bias with trade (${read.bias > 0 ? "+" : ""}${read.bias})`);
  if (flags.an_against) reasons.push(`Chart bias against trade (${read.bias > 0 ? "+" : ""}${read.bias})`);

  const lvl = (l: typeof read.resistance, i: number, field: "price" | "strength" | "distAtr") => {
    const v = l[i]?.[field];
    return v === undefined ? null : field === "price" ? v : round(v, 2);
  };

  return {
    points,
    reasons,
    factors: {
      an_bias: read.bias,
      an_align: align,
      an_phase: read.phase,
      ...structFactors("an_s1d", d1),
      ...structFactors("an_s4h", h4),
      ...structFactors("an_s1h", h1),
      an_flow: round(read.flow.score, 3),
      an_market: read.market === null ? null : round(read.market, 3),
      an_pd4h: round(pd4h, 3),
      an_pd1d: round(read.location.pd1d, 3),
      an_ext4h: round(ext4h, 2),
      an_ext1h: round(read.location.ext1h, 2),
      an_price4h_pct: round(read.flow.price4hPct, 2),
      an_oi4h_pct: round(read.flow.oi4hPct, 2),
      an_price24h_pct: round(read.flow.price24hPct, 2),
      an_oi24h_pct: round(read.flow.oi24hPct, 2),
      an_oi_quad_4h: read.flow.quad4h,
      an_oi_quad_24h: read.flow.quad24h,
      an_crowd: read.flow.crowd,
      an_res1: lvl(read.resistance, 0, "price"),
      an_res1_str: lvl(read.resistance, 0, "strength"),
      an_res1_atr: lvl(read.resistance, 0, "distAtr"),
      an_res2: lvl(read.resistance, 1, "price"),
      an_sup1: lvl(read.support, 0, "price"),
      an_sup1_str: lvl(read.support, 0, "strength"),
      an_sup1_atr: lvl(read.support, 0, "distAtr"),
      an_sup2: lvl(read.support, 1, "price"),
      an_inval: read.invalidation,
      ...flags,
    },
  };
}

/** Gate (off by default): null = pass, otherwise the rejection note. */
export function analystGate(sig: Signal, cfg: EngineConfig): string | null {
  const g = cfg.analyst.gate;
  if (!g.enabled || sig.kind !== "entry") return null;
  if (g.strategies.length && !g.strategies.includes(sig.strategy)) return null;
  const s = sign(sig.direction);
  const h1 = sig.factors.an_s1h_state;
  if (g.h1Against && typeof h1 === "number" && s * h1 < 0) return "1H structure against the trade (pullback not finished)";
  const ev = sig.factors.an_s4h_event;
  const age = sig.factors.an_s4h_event_age;
  if (
    g.chochWith4h &&
    ev === (s === 1 ? "choch_up" : "choch_down") &&
    typeof age === "number" &&
    age <= cfg.analyst.phase.chochFreshBars4h
  )
    return `fresh 4H CHoCH in the trade direction (${age} bars) — reversal not confirmed yet`;
  const align = sig.factors.an_align;
  if (g.minAlign !== null && typeof align === "number" && align < g.minAlign) return `chart bias against (${align} < ${g.minAlign})`;
  return null;
}
