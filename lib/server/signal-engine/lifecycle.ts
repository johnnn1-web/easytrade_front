/**
 * Signal lifecycle on 5m candles — pure, shared by live updates and the backtest.
 *
 *   pending ──zone touched──▶ open ──TP1──▶ tp1 ──TP2──────────▶ tp2
 *      │                        │             ├──stop at entry──▶ be
 *      ├─expiry─▶ expired       ├──SL──▶ sl   └──trailing stop──▶ trail
 *      └─invalidation─▶ invalidated   (open/tp1 past maxHoldHours → timeout)
 *
 * After TP1: `tp1ClosePct` of the position is closed, the stop moves to entry (+beOffsetR),
 * then trails at (best extreme since TP1) ∓ trailAtrMult × ATR(15m), only in the profit direction.
 * Results are for the WHOLE position: pct × TP1 R + (1 − pct) × exit R.
 * 1R = PLANNED risk: |limit price − stop| (the zone edge the limit order sits at). For a normal fill
 * that equals the fill-based risk. A candle that opens through the zone fills at the open (better
 * price) but keeps the planned R unit, so a fill right next to the stop cannot turn fees or a stop
 * into −100R (it loses at most −1R; the costs are also measured against the planned risk).
 *
 * Time stop (cfg.lifecycle.timeStop, off by default): an OPEN trade (before TP1) whose MFE is still below
 * `minMfeR` `afterMin` minutes after the fill is closed at that candle's close (status "timeout").
 *
 * Conservative intrabar rules: when SL and TP are both inside one candle, SL wins; the trailing
 * stop is checked with the level known BEFORE the candle, then moved using that candle's extreme.
 */
import type { Candle } from "../types/index";
import type { EngineConfig } from "./config";
import type { Direction, Invalidation } from "./types";

export type TradeStatus = "pending" | "open" | "tp1" | "tp2" | "be" | "trail" | "sl" | "expired" | "invalidated" | "timeout";
export type LifecycleEvent = Exclude<TradeStatus, "pending"> | "filled";

export interface TradePlan {
  direction: Direction;
  entryZoneLow: number;
  entryZoneHigh: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  createdAt: number;
  expiresAt: number;
  invalidation: Invalidation | null;
  /** ATR(15m) at signal time — trailing-stop distance unit. null/0 disables trailing for this trade. */
  atr15m?: number | null;
  /** Primary strategy (for strategy-scoped lifecycle rules such as the time stop). */
  strategy?: string;
}

export interface TradeState {
  status: TradeStatus;
  fillPrice: number | null;
  filledAt: number | null;
  tp1At: number | null;
  closedAt: number | null;
  /** Gross result in R (relative to the actual fill). */
  resultR: number | null;
  /** Round-trip cost in R for this trade (cost% × fill / risk). */
  costR: number | null;
  /** Max favorable / adverse excursion in R since fill. */
  mfeR: number;
  maeR: number;
  /** Current protective stop (initial SL → entry after TP1 → trailing). */
  stop: number | null;
  /** Best price (high for long, low for short) since TP1. */
  extreme: number | null;
  /** closeTime of the last processed 5m candle. */
  lastProcessed: number;
}

export function initialState(plan: TradePlan): TradeState {
  return {
    status: "pending",
    fillPrice: null,
    filledAt: null,
    tp1At: null,
    closedAt: null,
    resultR: null,
    costR: null,
    mfeR: 0,
    maeR: 0,
    stop: plan.stopLoss,
    extreme: null,
    lastProcessed: plan.createdAt,
  };
}

/** 1R in price: distance from the limit price (long: zone high, short: zone low) to the stop. */
export function plannedRisk(plan: Pick<TradePlan, "direction" | "entryZoneLow" | "entryZoneHigh" | "stopLoss">): number {
  const s = plan.direction === "long" ? 1 : -1;
  const limit = s === 1 ? plan.entryZoneHigh : plan.entryZoneLow;
  return s * (limit - plan.stopLoss);
}

export const isFinal = (s: TradeStatus) => !["pending", "open", "tp1"].includes(s);

/**
 * Advances `state` through closed 5m candles after `state.lastProcessed`.
 * `invCandles` are closed candles of the invalidation timeframe (only used while pending).
 */
export function advanceLifecycle(
  plan: TradePlan,
  prev: TradeState,
  candles5m: Candle[],
  invCandles: Candle[],
  cfg: EngineConfig,
): { state: TradeState; events: LifecycleEvent[] } {
  const state: TradeState = { ...prev };
  const events: LifecycleEvent[] = [];
  if (isFinal(state.status)) return { state, events };

  const s = plan.direction === "long" ? 1 : -1;
  const L = cfg.lifecycle;
  const maxHoldMs = L.maxHoldHours * 3_600_000;
  const TS = L.timeStop;
  const timeStopOn = TS.enabled && (TS.strategies.length === 0 || (plan.strategy !== undefined && TS.strategies.includes(plan.strategy)));
  const close = (status: TradeStatus, at: number, r: number) => {
    state.status = status;
    state.closedAt = at;
    state.resultR = r;
    events.push(status as LifecycleEvent);
  };

  for (const c of candles5m) {
    if (c.closeTime <= state.lastProcessed) continue;
    if (isFinal(state.status)) break;

    if (state.status === "pending") {
      if (c.openTime >= plan.expiresAt) {
        close("expired", plan.expiresAt, 0);
        break;
      }
      const touched = s === 1 ? c.low <= plan.entryZoneHigh : c.high >= plan.entryZoneLow;
      if (touched) {
        const limit = s === 1 ? plan.entryZoneHigh : plan.entryZoneLow;
        // Opened through the limit → filled at the open (better price), otherwise at the limit.
        state.fillPrice = s === 1 ? Math.min(limit, c.open) : Math.max(limit, c.open);
        state.filledAt = c.openTime;
        state.status = "open";
        const planned = plannedRisk(plan);
        state.costR = planned > 0 ? ((cfg.backtest.roundTripCostPct / 100) * state.fillPrice) / planned : null;
        events.push("filled");
      } else {
        const inv = plan.invalidation;
        const broken =
          inv &&
          invCandles.some(
            (x) => x.closeTime > state.lastProcessed && x.closeTime <= c.closeTime && s * (x.close - inv.level) < 0,
          );
        state.lastProcessed = c.closeTime;
        if (broken) {
          close("invalidated", c.closeTime, 0);
          break;
        }
        continue;
      }
    }

    const fill = state.fillPrice!;
    const risk = plannedRisk(plan);
    // Filled at/beyond the stop (gap through the whole zone and the stop): conservative −1R.
    if (!(risk > 0) || !(s * (fill - plan.stopLoss) > 0)) {
      close("sl", c.closeTime, -1);
      break;
    }
    const r = (price: number) => (s * (price - fill)) / risk;
    const favorable = s === 1 ? c.high : c.low;
    const adverse = s === 1 ? c.low : c.high;
    state.mfeR = Math.max(state.mfeR, r(favorable));
    state.maeR = Math.min(state.maeR, r(adverse));
    const tp1R = r(plan.tp1);
    const tp2R = r(plan.tp2);
    const pct = L.tp1ClosePct;

    const beStop = fill + s * L.beOffsetR * risk;
    const trailDist = L.trailEnabled && plan.atr15m && plan.atr15m > 0 ? L.trailAtrMult * plan.atr15m : null;
    /** Moves the stop toward profit from the extreme since TP1 (never loosens it). */
    const trail = () => {
      if (trailDist === null || state.extreme === null) return;
      const level = state.extreme - s * trailDist;
      if (state.stop === null || s * (level - state.stop) > 0) state.stop = level;
    };

    if (state.status === "open") {
      // Early breakeven armed on an earlier candle → that stop replaces the initial one.
      const early = state.stop !== null && s * (state.stop - plan.stopLoss) > 0 ? state.stop : null;
      if (early !== null && s * (adverse - early) <= 0) {
        close("be", c.closeTime, r(early));
        break;
      }
      if (s * (adverse - plan.stopLoss) <= 0) {
        close("sl", c.closeTime, r(plan.stopLoss)); // −1R for a fill at the limit; less after a better (gapped) fill
        break;
      }
      if (s * (favorable - plan.tp1) >= 0) {
        state.status = "tp1";
        state.tp1At = c.closeTime;
        state.stop = state.stop !== null && s * (state.stop - beStop) > 0 ? state.stop : beStop;
        state.extreme = favorable;
        events.push("tp1");
        if (s * (favorable - plan.tp2) >= 0) {
          close("tp2", c.closeTime, pct * tp1R + (1 - pct) * tp2R);
          break;
        }
        trail();
      } else if (L.earlyBe.enabled && state.mfeR >= L.earlyBe.triggerR) {
        // Arms after this candle's stop check (we don't know the intra-candle order of high and low).
        const lock = fill + s * L.earlyBe.lockR * risk;
        if (state.stop === null || s * (lock - state.stop) > 0) state.stop = lock;
      }
    } else if (state.status === "tp1" && c.closeTime > state.tp1At!) {
      if (state.stop === null || s * (state.stop - beStop) < 0) state.stop = beStop;
      if (state.extreme === null) state.extreme = fill;
      const stop = state.stop;
      if (s * (adverse - stop) <= 0) {
        const trailed = s * (stop - beStop) > 1e-12 * Math.abs(fill);
        close(trailed ? "trail" : "be", c.closeTime, pct * tp1R + (1 - pct) * r(stop));
        break;
      }
      if (s * (favorable - plan.tp2) >= 0) {
        close("tp2", c.closeTime, pct * tp1R + (1 - pct) * tp2R);
        break;
      }
      state.extreme = s === 1 ? Math.max(state.extreme, favorable) : Math.min(state.extreme, favorable);
      trail();
    }

    state.lastProcessed = c.closeTime;
    if (
      timeStopOn &&
      state.status === "open" &&
      state.filledAt !== null &&
      c.closeTime - state.filledAt >= L.timeStop.afterMin * 60_000 &&
      state.mfeR < L.timeStop.minMfeR
    ) {
      close("timeout", c.closeTime, r(c.close));
      break;
    }
    if (state.filledAt !== null && c.closeTime - state.filledAt >= maxHoldMs) {
      const openR = r(c.close);
      close("timeout", c.closeTime, state.status === "tp1" ? pct * tp1R + (1 - pct) * openR : openR);
      break;
    }
  }

  if (isFinal(state.status) && state.closedAt !== null) state.lastProcessed = Math.max(state.lastProcessed, state.closedAt);
  return { state, events };
}

/** Net R after costs (only meaningful for filled trades). */
export function netR(state: TradeState): number | null {
  if (state.resultR === null || state.filledAt === null) return null;
  return state.resultR - (state.costR ?? 0);
}
