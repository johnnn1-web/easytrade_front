/**
 * Market structure on one timeframe — pure, closed candles only.
 *
 *   state     BOS/CHoCH state machine: a close above the last confirmed swing high → +1, a close below the
 *             last confirmed swing low → −1. A break against the current state is a CHoCH, with it a BOS.
 *             A swing counts only once it is confirmed (`pivot` closed bars on its right), so no look-ahead.
 *   sequence  the last two swing highs and lows: HH+HL → +1, LH+LL → −1, anything else 0.
 *   score     (1 − seqWeight) × state + seqWeight × sequence, −1 … +1.
 */
import type { Candle } from "../../types/index";
import { findSwings, type SwingPoint } from "../indicators";

export type Trend = 1 | -1 | 0;
export type BreakEvent = "bos_up" | "bos_down" | "choch_up" | "choch_down";

export interface StructureRead {
  state: Trend;
  sequence: Trend;
  /** "HH/HL", "LH/LL", "HH/LL", "LH/HL" or "—" (fewer than two highs or lows). */
  label: string;
  event: BreakEvent | null;
  /** Closed bars since the last break (0 = the last bar broke). null without a break. */
  eventAge: number | null;
  /** Last confirmed swing high / low. */
  lastHigh: number | null;
  lastLow: number | null;
  score: number;
}

export function readStructure(c: Candle[], pivot: number, seqWeight: number): StructureRead {
  const { highs, lows } = findSwings(c, pivot);
  let hi = 0;
  let lo = 0;
  let curHigh: SwingPoint | null = null;
  let curLow: SwingPoint | null = null;
  let highBroken = false;
  let lowBroken = false;
  let state: Trend = 0;
  let event: BreakEvent | null = null;
  let eventAt = -1;

  for (let i = 0; i < c.length; i++) {
    // A swing at index j is confirmed once bar j + pivot has closed → usable from bar j + pivot + 1.
    while (hi < highs.length && highs[hi]!.index + pivot < i) {
      curHigh = highs[hi]!;
      highBroken = false;
      hi += 1;
    }
    while (lo < lows.length && lows[lo]!.index + pivot < i) {
      curLow = lows[lo]!;
      lowBroken = false;
      lo += 1;
    }
    const close = c[i]!.close;
    if (curHigh && !highBroken && close > curHigh.price) {
      event = state === -1 ? "choch_up" : "bos_up";
      state = 1;
      eventAt = i;
      highBroken = true;
    }
    if (curLow && !lowBroken && close < curLow.price) {
      event = state === 1 ? "choch_down" : "bos_down";
      state = -1;
      eventAt = i;
      lowBroken = true;
    }
  }

  let sequence: Trend = 0;
  let label = "—";
  if (highs.length >= 2 && lows.length >= 2) {
    const hh = highs.at(-1)!.price > highs.at(-2)!.price;
    const hl = lows.at(-1)!.price > lows.at(-2)!.price;
    label = `${hh ? "HH" : "LH"}/${hl ? "HL" : "LL"}`;
    sequence = hh && hl ? 1 : !hh && !hl ? -1 : 0;
  }

  const w = Math.min(1, Math.max(0, seqWeight));
  return {
    state,
    sequence,
    label,
    event,
    eventAge: eventAt >= 0 ? c.length - 1 - eventAt : null,
    lastHigh: highs.at(-1)?.price ?? null,
    lastLow: lows.at(-1)?.price ?? null,
    score: (1 - w) * state + w * sequence,
  };
}

/**
 * Daily candles from 4H candles (UTC days). Only complete days (all six 4H bars closed) are kept,
 * so the last daily candle is always a closed one.
 */
export function dailyFrom4h(c4h: Candle[]): Candle[] {
  const out: Candle[] = [];
  let cur: Candle | null = null;
  let count = 0;
  let day = -1;
  for (const c of c4h) {
    const d = Math.floor(c.openTime / 86_400_000);
    if (d !== day || cur === null) {
      if (cur !== null && count === 6) out.push(cur);
      day = d;
      count = 1;
      cur = { ...c, openTime: d * 86_400_000 };
      continue;
    }
    cur = {
      ...cur,
      high: Math.max(cur.high, c.high),
      low: Math.min(cur.low, c.low),
      close: c.close,
      closeTime: c.closeTime,
      volume: cur.volume + c.volume,
      takerBuyVolume: cur.takerBuyVolume !== undefined && c.takerBuyVolume !== undefined ? cur.takerBuyVolume + c.takerBuyVolume : undefined,
    };
    count += 1;
  }
  if (cur !== null && count === 6) out.push(cur);
  return out;
}
