/**
 * Engine v2 backtest — replays history through the SAME code path as live:
 *   evaluateSymbol → decide → applyDecisions (book) → advanceLifecycle
 * The only difference is the data provider: at each 15m close `t` the snapshot holds
 * candles with closeTime < t (closed only) and OI / funding known at t — no look-ahead.
 * Lifecycle outcomes are simulated on the 5m candles AFTER t.
 */
import { SignalBook, applyDecisions } from "../signal-engine/book";
import { isSilentGroup, type EngineConfig } from "../signal-engine/config";
import { usdtdAt, type UsdtdSample } from "../signal-engine/usdtd";
import { advanceLifecycle, initialState, isFinal, netR, type TradePlan, type TradeState } from "../signal-engine/lifecycle";
import { buildMarketContext } from "../signal-engine/context";
import { decide, evaluateSymbol } from "../signal-engine/pipeline";
import { summarizePositioning, windowFromSeries, type PositioningPoint } from "../signal-engine/positioning";
import { baselineRatio, computeSpotFlow, type SpotFlow } from "../signal-engine/spotflow";
import type { TradeRow } from "../signal-engine/stats";
import type { BookEntry, Decision, MarketData, OiPoint } from "../signal-engine/types";
import { activeEntries, applyRisk } from "../signal-engine/risk/manager";
import { hourlyReturns } from "../signal-engine/risk/market";
import { manualFileEvents } from "../signal-engine/risk/news";
import { sectorOf } from "../signal-engine/risk/sectors";
import { emptyRiskState, stepRiskState, type ClosedTrade, type RiskFilters } from "../signal-engine/risk/state";
import type { Candle } from "../types/index";
import type { SymbolHistory } from "./engine-data";

const M15 = 900_000;
const M5 = 300_000;

/** Index of the first element with key ≥ value (arrays ascending). */
function lowerBound<T>(arr: T[], value: number, key: (x: T) => number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(arr[mid]!) < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Closed candles at time t: closeTime < t, last `count`. */
function closedAt(candles: Candle[], t: number, count: number): Candle[] {
  const end = lowerBound(candles, t, (c) => c.closeTime + 1);
  return candles.slice(Math.max(0, end - count), end);
}

function quoteVolume24h(c1h: Candle[]): number {
  return c1h.slice(-24).reduce((sum, c) => sum + c.close * c.volume, 0);
}

export function snapshotAt(h: SymbolHistory, btc1hAll: Candle[], t: number, cfg: EngineConfig): MarketData | null {
  const H = cfg.history;
  const c15m = closedAt(h.c15m, t, H["15m"]);
  const c5m = closedAt(h.c5m, t, H["5m"]);
  if (c15m.length < 120 || !c5m.length) return null;
  const c1h = closedAt(h.c1h, t, H["1h"]);
  const oiEnd = lowerBound(h.oi, t + 1, (p) => p.time);
  const oi: OiPoint[] = h.oi.slice(lowerBound(h.oi, t - 25 * 3_600_000, (p) => p.time), oiEnd);
  const fEnd = lowerBound(h.funding, t + 1, (p) => p.time);
  return {
    symbol: h.symbol,
    now: t,
    price: c5m.at(-1)!.close,
    c4h: closedAt(h.c4h, t, H["4h"]),
    c1h,
    c15m,
    c5m,
    oi,
    funding: fEnd > 0 ? h.funding[fEnd - 1]!.rate : null,
    volume24hUsd: quoteVolume24h(c1h),
    btc1h: closedAt(btc1hAll, t, H["1h"]),
    extra: extraAt(h, t, cfg),
  };
}

function extraAt(h: SymbolHistory, t: number, cfg: EngineConfig): MarketData["extra"] {
  const extra: NonNullable<MarketData["extra"]> = {};
  if (h.positioning) Object.assign(extra, positioningAt(h.positioning, t, cfg));
  if (h.spot1h) extra.spotflow = spotflowAt(h, t, cfg);
  return Object.keys(extra).length ? extra : undefined;
}

const spotBaselineMemo = new Map<string, number>();

/** A4 as the live provider would have seen it at t (closed candles only). */
function spotflowAt(h: SymbolHistory, t: number, cfg: EngineConfig): SpotFlow | null {
  if (!h.spot1h?.length || !h.spot15m?.length) return null;
  const p = cfg.dataFactors.spotflow;
  const key = `${h.symbol}:${Math.floor(t / 3_600_000)}`;
  let baseline = spotBaselineMemo.get(key);
  if (baseline === undefined) {
    if (spotBaselineMemo.size > 50_000) spotBaselineMemo.clear();
    baseline = baselineRatio(closedAt(h.c1h, t, p.baselineHours), closedAt(h.spot1h, t, p.baselineHours + 2), p);
    spotBaselineMemo.set(key, baseline);
  }
  return computeSpotFlow(closedAt(h.c15m, t, p.windowBars), closedAt(h.spot15m, t, p.windowBars + 2), baseline, p);
}

/** A5 from the metrics archive, as the live provider would have seen it at t (points with time < t). */
const bucketMemo = new WeakMap<PositioningPoint[], PositioningPoint[]>();

function positioningAt(series: PositioningPoint[], t: number, cfg: EngineConfig): MarketData["extra"] {
  const p = cfg.dataFactors.positioning;
  // 2h-spaced series built once per symbol (same spacing as the live 30-day history).
  let buckets = bucketMemo.get(series);
  if (!buckets) {
    buckets = windowFromSeries(series, Infinity, { ...p, windowDays: Infinity }).history;
    bucketMemo.set(series, buckets);
  }
  const end = lowerBound(series, t, (x) => x.time);
  const current = end > 0 ? series[end - 1]! : null;
  if (!current) return undefined;
  const history = buckets.slice(lowerBound(buckets, t - p.windowDays * 86_400_000, (x) => x.time), lowerBound(buckets, t, (x) => x.time));
  return { positioning: summarizePositioning(history, current, p) };
}

export interface BacktestSignal extends TradeRow {
  symbol: string;
  direction: string;
  confidence: number;
  mfeR: number;
  maeR: number;
  features: Record<string, unknown>;
  /** Risk manager outcome (risk-enabled runs only). */
  riskAction?: string | null;
  riskReason?: string | null;
  /** The simulated plan (entries only) — lets a study replay the lifecycle with other rules. */
  plan?: TradePlan;
}

export interface BacktestRiskOptions {
  /** BTC 5m candles for the kill-switch. */
  btc5m: Candle[];
  /** Filter on/off (defaults to cfg.risk.filters). */
  filters?: RiskFilters;
}

export interface EngineBacktestResult {
  trades: BacktestSignal[];
  decisions: Record<string, number>;
  regimeBars: Record<string, number>;
  steps: number;
  /** Risk-blocked signals, each simulated anyway (what it WOULD have done). */
  blocked: BacktestSignal[];
  /** Signals cancelled by a risk replacement. */
  replaced: number;
  /** Steps (15m) spent under each pause kind. */
  pauseSteps: Record<string, number>;
}

const FINAL_FILLED = new Set(["tp2", "be", "trail", "sl", "timeout"]);

export function runEngineBacktest(
  histories: SymbolHistory[],
  btc1h: Candle[],
  start: number,
  end: number,
  cfg: EngineConfig,
  onProgress?: (pct: number) => void,
  riskOpts?: BacktestRiskOptions,
  /** Our USDT.D history (usdtd.json); gives ctx.usdtd at each step like live. Absent → no usdtd_* factors. */
  usdtd?: UsdtdSample[],
): EngineBacktestResult {
  const blocked: BacktestSignal[] = [];
  const pauseSteps: Record<string, number> = {};
  let replacedCount = 0;
  let riskState = emptyRiskState();
  const filters = riskOpts?.filters ?? (cfg.risk.filters as RiskFilters);
  const events = riskOpts ? manualFileEvents() : [];
  const bySymbol = new Map(histories.map((h) => [h.symbol, h]));
  const returnsMemo = new Map<string, Map<number, number> | null>();
  const returnsAt = (symbol: string, t: number) => {
    const key = `${symbol}:${Math.floor(t / 3_600_000)}`;
    if (!returnsMemo.has(key)) {
      if (returnsMemo.size > 20_000) returnsMemo.clear();
      const h = bySymbol.get(symbol);
      const c1h = h ? closedAt(h.c1h, t, cfg.risk.correlation.lookbackHours + 1) : [];
      returnsMemo.set(key, c1h.length > 1 ? hourlyReturns(c1h, cfg.risk.correlation.lookbackHours) : null);
    }
    return returnsMemo.get(key)!;
  };
  const book = new SignalBook(cfg);
  const trades: BacktestSignal[] = [];
  const decisionsCount: Record<string, number> = {};
  const regimeBars: Record<string, number> = {};
  /** book entry → when its simulated status changes (so book rules see live-like statuses). */
  const timeline = new Map<BookEntry, { state: TradeState }>();
  const rows = new Map<BookEntry, BacktestSignal>();
  let id = 0;
  let steps = 0;
  const first = Math.ceil(start / M15) * M15;

  for (let t = first; t <= end; t += M15) {
    steps += 1;
    if (steps % 500 === 0) onProgress?.((t - first) / (end - first));

    // Statuses as they would be in the DB at time t.
    for (const [entry, { state }] of timeline) {
      if (state.filledAt !== null && state.filledAt <= t && entry.status === "pending") entry.status = "open";
      if (isFinal(state.status) && (state.closedAt ?? Infinity) <= t) {
        entry.status = state.status;
        timeline.delete(entry);
      }
    }
    if (steps % 96 === 0) book.prune(t);

    const snaps: MarketData[] = [];
    for (const h of histories) {
      const snap = snapshotAt(h, btc1h, t, cfg);
      if (snap && snap.volume24hUsd >= cfg.universe.minQuoteVolumeUsd) snaps.push(snap);
    }
    // Cross-symbol context from the same closed-candle snapshots (live builds it identically).
    const ctx = buildMarketContext(snaps, cfg, t);
    if (usdtd?.length) ctx.usdtd = usdtdAt(usdtd, t);
    const evals = [];
    for (const snap of snaps) {
      const ev = evaluateSymbol(snap, cfg, ctx);
      regimeBars[ev.regime.regime] = (regimeBars[ev.regime.regime] ?? 0) + 1;
      evals.push(ev);
    }

    const decisions = decide(evals, book, t, cfg);

    // Risk layer — the same pure functions live uses.
    let replaced: BookEntry[] = [];
    if (riskOpts) {
      const closed: ClosedTrade[] = trades
        .slice(-400)
        .filter((x) => x.filledAt !== null && x.closedAt !== null && x.closedAt <= t && x.netR !== null && FINAL_FILLED.has(x.status) && !isSilentGroup(cfg, x.strategies))
        .map((x) => ({ closedAt: x.closedAt!, netR: x.netR!, status: x.status, direction: x.direction as "long" | "short" }));
      const step = stepRiskState(
        riskState,
        { btcFast: closedAt(riskOpts.btc5m, t, 12), btc1h: closedAt(btc1h, t, cfg.history["1h"]), closed, events, active: [] },
        t,
        cfg,
        filters,
      );
      riskState = step.state;
      for (const p of riskState.pauses) pauseSteps[p.kind] = (pauseSteps[p.kind] ?? 0) + 1;
      const summary = applyRisk(
        decisions,
        { now: t, pauses: riskState.pauses, filters, active: activeEntries(book.entries, cfg), sectorOf, returns: (sym) => returnsAt(sym, t) },
        cfg,
      );
      replaced = summary.replaced;
    }

    const created = applyDecisions(book, decisions, () => String(++id));
    for (const d of decisions) decisionsCount[d.status] = (decisionsCount[d.status] ?? 0) + 1;

    for (const [d, entry] of created) {
      const trade = simulate(d, entry, histories, t, cfg, timeline);
      trade.riskAction = d.risk?.action ?? null;
      trade.riskReason = d.risk?.reason ?? null;
      trades.push(trade);
      rows.set(entry, trade);
    }
    // Replaced (cancelled before fill) signals never trade.
    for (const victim of replaced) {
      const row = rows.get(victim);
      timeline.delete(victim);
      if (!row) continue;
      replacedCount += 1;
      Object.assign(row, { status: "replaced", resultR: null, netR: null, filledAt: null, tp1At: null, closedAt: t });
    }
    // Blocked signals: simulate the counterfactual (not added to the book or the trade list).
    for (const d of decisions) {
      if (d.status !== "risk_blocked") continue;
      const ghost: BookEntry = { id: "ghost", symbol: d.group.symbol, direction: d.group.direction, kind: d.group.kind, strategies: d.group.strategies, grade: d.group.grade, createdAt: t, expiresAt: d.group.expiresAt, status: "pending" };
      const trade = simulate(d, ghost, histories, t, cfg, new Map());
      trade.riskAction = "block";
      trade.riskReason = d.risk?.reason ?? null;
      blocked.push(trade);
    }
    // Confluence upgrades re-grade the original row (live updates the DB row the same way).
    for (const d of decisions) {
      const row = d.status === "upgrade" && d.target ? rows.get(d.target) : undefined;
      if (row) {
        row.strategies = [...d.group.strategies];
        row.grade = d.group.grade;
      }
    }
  }

  return { trades, decisions: decisionsCount, regimeBars, steps, blocked, replaced: replacedCount, pauseSteps };
}

function simulate(
  d: Decision,
  entry: BookEntry,
  histories: SymbolHistory[],
  t: number,
  cfg: EngineConfig,
  timeline: Map<BookEntry, { state: TradeState }>,
): BacktestSignal {
  const g = d.group;
  const p = g.primary;
  const base = {
    symbol: g.symbol,
    direction: g.direction,
    strategies: g.strategies,
    primaryStrategy: p.strategy,
    regime: g.regime,
    grade: g.grade,
    kind: g.kind,
    confidence: g.confidence,
    createdAt: t,
    features: g.factors,
  };
  if (g.kind === "watch" || p.stopLoss === null || p.tp1 === null || p.tp2 === null) {
    return { ...base, status: "watch", resultR: null, netR: null, filledAt: null, tp1At: null, closedAt: null, mfeR: 0, maeR: 0 };
  }

  const h = histories.find((x) => x.symbol === g.symbol)!;
  const plan: TradePlan = {
    direction: g.direction,
    entryZoneLow: p.entryZoneLow,
    entryZoneHigh: p.entryZoneHigh,
    stopLoss: p.stopLoss,
    tp1: p.tp1,
    tp2: p.tp2,
    createdAt: t,
    expiresAt: g.expiresAt,
    invalidation: p.invalidation,
    atr15m: g.atr15m,
    strategy: p.strategy,
  };
  const state = replayPlan(plan, h, cfg);
  timeline.set(entry, { state });

  return {
    ...base,
    status: state.status,
    resultR: state.resultR,
    netR: isFinal(state.status) ? netR(state) : null,
    filledAt: state.filledAt,
    tp1At: state.tp1At,
    closedAt: state.closedAt,
    mfeR: state.mfeR,
    maeR: state.maeR,
    plan,
  };
}

/** Runs one plan through the lifecycle on the symbol's 5m candles after `plan.createdAt`. */
export function replayPlan(plan: TradePlan, h: SymbolHistory, cfg: EngineConfig): TradeState {
  const t = plan.createdAt;
  const holdBars = Math.ceil((cfg.lifecycle.maxHoldHours * 3_600_000 + cfg.antiLate.expiryMin * 60_000) / M5) + 2;
  const i5 = lowerBound(h.c5m, t, (c) => c.openTime);
  const future5m = h.c5m.slice(i5, i5 + holdBars);
  const invSource = plan.invalidation?.timeframe === "1h" ? h.c1h : h.c15m;
  const iInv = lowerBound(invSource, t, (c) => c.openTime);
  const futureInv = invSource.slice(iInv, iInv + 200);
  return advanceLifecycle(plan, initialState(plan), future5m, futureInv, cfg).state;
}
