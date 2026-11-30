/**
 * Paper-trade lifecycle, pure. Polled once a minute with the latest DexScreener price,
 * so exits use the observed price (memecoins gap; a limit at SL would flatter results),
 * except TP levels, which are treated as resting limit orders.
 */
import { DEX_CONFIG } from "./config";
import type { DexStatus } from "./types";

export interface LiveTrade {
  status: DexStatus;
  entry: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  entryLiquidityUsd: number;
  createdAt: Date;
  timeStopAt: Date;
  /** % already banked by the TP1 partial (of the whole position). */
  realizedPct: number;
  maxUpPct: number;
  maxDownPct: number;
}

export interface TradeUpdate {
  status: DexStatus;
  realizedPct: number;
  maxUpPct: number;
  maxDownPct: number;
  /** Set when the trade closed. */
  resultPct: number | null;
  resultR: number | null;
  exitPrice: number | null;
  /** Lifecycle events this tick, in order (e.g. ["tp1", "tp2"]). */
  events: DexStatus[];
}

const pct = (from: number, to: number) => ((to - from) / from) * 100;

export function riskPct(t: Pick<LiveTrade, "entry" | "stopLoss">): number {
  return ((t.entry - t.stopLoss) / t.entry) * 100;
}

export function advanceTrade(t: LiveTrade, price: number, liquidityUsd: number | null, now: Date): TradeUpdate {
  const part = DEX_CONFIG.lifecycle.tp1ClosePart;
  const move = pct(t.entry, price);
  const u: TradeUpdate = {
    status: t.status,
    realizedPct: t.realizedPct,
    maxUpPct: Math.max(t.maxUpPct, move),
    maxDownPct: Math.min(t.maxDownPct, move),
    resultPct: null,
    resultR: null,
    exitPrice: null,
    events: [],
  };
  if (t.status !== "open" && t.status !== "tp1") return u;

  const closeWith = (remaining: number) => (status: DexStatus, exit: number) => {
    u.status = status;
    u.exitPrice = exit;
    u.resultPct = u.realizedPct + remaining * pct(t.entry, exit);
    const r = riskPct(t);
    u.resultR = r > 0 ? u.resultPct / r : null;
    u.events.push(status);
    return u;
  };
  const close = closeWith(t.status === "tp1" ? 1 - part : 1);
  const closeRest = closeWith(1 - part);

  if (liquidityUsd !== null && t.entryLiquidityUsd > 0 && liquidityUsd < t.entryLiquidityUsd * DEX_CONFIG.lifecycle.rugLiquidityRatio) {
    return close("rug", price);
  }

  if (t.status === "open") {
    if (price <= t.stopLoss) return close("sl", price);
    if (price >= t.tp1) {
      u.status = "tp1";
      u.realizedPct = part * pct(t.entry, t.tp1);
      u.events.push("tp1");
      if (price < t.tp2) return u;
      // Both levels in one tick: the rest exits at TP2.
      return closeRest("tp2", t.tp2);
    }
  } else {
    if (price >= t.tp2) return close("tp2", t.tp2);
    if (price <= t.entry) return close("be", price);
  }

  if (now >= t.timeStopAt) return close("timeout", price);
  return u;
}
