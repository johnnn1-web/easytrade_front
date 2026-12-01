/**
 * Paper-trade lifecycle, pure. Polled once a minute with the latest DexScreener price,
 * so exits use the observed price (memecoins gap; a limit at SL would flatter results),
 * except TP levels, which are treated as resting limit orders.
 *
 * pending (zone order) → open when the price trades into the zone (fill = min(price, zoneHigh));
 * expires when the zone is not reached in time or the price breaks the stop first.
 */
import { DEX_CONFIG } from "./config";
import type { DexStatus } from "./types";

export interface LiveTrade {
  status: DexStatus;
  entry: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  /** Zone orders: fill when price ≤ zoneHigh before fillBy. */
  zoneHigh: number | null;
  fillBy: Date | null;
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
  /** Set on the tick a zone order fills (the new entry). */
  fillPrice: number | null;
  realizedPct: number;
  maxUpPct: number;
  maxDownPct: number;
  /** Set when the trade closed. */
  resultPct: number | null;
  resultR: number | null;
  exitPrice: number | null;
  /** Lifecycle events this tick, in order (e.g. ["filled", "tp1"]). */
  events: (DexStatus | "filled")[];
}

const pct = (from: number, to: number) => ((to - from) / from) * 100;

export function riskPct(t: Pick<LiveTrade, "entry" | "stopLoss">): number {
  return ((t.entry - t.stopLoss) / t.entry) * 100;
}

export function advanceTrade(t: LiveTrade, price: number, liquidityUsd: number | null, now: Date): TradeUpdate {
  const u: TradeUpdate = {
    status: t.status,
    fillPrice: null,
    realizedPct: t.realizedPct,
    maxUpPct: t.maxUpPct,
    maxDownPct: t.maxDownPct,
    resultPct: null,
    resultR: null,
    exitPrice: null,
    events: [],
  };

  let trade = t;
  if (t.status === "pending") {
    if (price <= t.stopLoss) {
      u.status = "expired";
      u.events.push("expired");
      return u;
    }
    if (t.zoneHigh !== null && price <= t.zoneHigh) {
      const fill = Math.min(price, t.zoneHigh);
      u.status = "open";
      u.fillPrice = fill;
      u.events.push("filled");
      trade = { ...t, status: "open", entry: fill, maxUpPct: 0, maxDownPct: 0 };
      u.maxUpPct = 0;
      u.maxDownPct = 0;
    } else {
      if (t.fillBy && now >= t.fillBy) {
        u.status = "expired";
        u.events.push("expired");
      }
      return u;
    }
  }
  if (trade.status !== "open" && trade.status !== "tp1") return u;

  const part = DEX_CONFIG.lifecycle.tp1ClosePart;
  const move = pct(trade.entry, price);
  u.maxUpPct = Math.max(u.maxUpPct, move);
  u.maxDownPct = Math.min(u.maxDownPct, move);

  const closeWith = (remaining: number) => (status: DexStatus, exit: number) => {
    u.status = status;
    u.exitPrice = exit;
    u.resultPct = u.realizedPct + remaining * pct(trade.entry, exit);
    const r = riskPct(trade);
    u.resultR = r > 0 ? u.resultPct / r : null;
    u.events.push(status);
    return u;
  };
  const close = closeWith(trade.status === "tp1" ? 1 - part : 1);
  const closeRest = closeWith(1 - part);

  if (liquidityUsd !== null && trade.entryLiquidityUsd > 0 && liquidityUsd < trade.entryLiquidityUsd * DEX_CONFIG.lifecycle.rugLiquidityRatio) {
    return close("rug", price);
  }

  if (trade.status === "open") {
    if (price <= trade.stopLoss) return close("sl", price);
    if (price >= trade.tp1) {
      u.status = "tp1";
      u.realizedPct = part * pct(trade.entry, trade.tp1);
      u.events.push("tp1");
      if (price < trade.tp2) return u;
      // Both levels in one tick: the rest exits at TP2.
      return closeRest("tp2", trade.tp2);
    }
  } else {
    if (price >= trade.tp2) return close("tp2", trade.tp2);
    if (price <= trade.entry) return close("be", price);
  }

  if (now >= trade.timeStopAt) return close("timeout", price);
  return u;
}
