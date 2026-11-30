/**
 * Market breadth — a backtestable proxy for USDT dominance (USDT.D falls when coins rise broadly).
 * Built once per cycle from every symbol's closed candles (live and backtest identical):
 *
 *   up1h / up4h   % of coins whose return over 1h / 4h is positive
 *   med1h/4h/24h  median return (%) across coins
 *   aboveEma      % of coins whose last 1H close is above EMA(emaPeriod) on 1H
 *   score         −1 … +1: mean of (up4h − 50)/50 and (aboveEma − 50)/50  (+1 = everything rising)
 *
 * Per signal: `mkt_align` = score × direction (+ = the market is moving with the trade). Signals are never
 * blocked: `market.points` only adjust confidence, and the Telegram message shows the market line.
 * Real USDT.D (CoinGecko live + our backfilled history): its 4h change aligned with the trade gets
 * `market.usdtd` points (backtested on our 90-day history).
 */
import type { Candle } from "../types/index";
import type { EngineConfig } from "./config";
import { returnAt } from "./context";
import { round, sign } from "./strategies/helpers";
import type { FactorValue, MarketContext, MarketData, Signal } from "./types";

export interface UsdtD {
  /** USDT dominance, % of total crypto market cap. */
  value: number;
  /** Change in percentage points over 1h / 4h (null until enough samples). */
  chg1hPp: number | null;
  chg4hPp: number | null;
  time: number;
}

export interface Breadth {
  coins: number;
  up1hPct: number;
  up4hPct: number;
  med1hPct: number;
  med4hPct: number;
  med24hPct: number;
  aboveEmaPct: number;
  score: number;
}

function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** EMA of the last `period × 3` closes (enough to converge), last value only. */
function lastEma(candles: Candle[], period: number): number {
  const n = candles.length;
  if (n < period) return NaN;
  const from = Math.max(0, n - period * 3);
  const k = 2 / (period + 1);
  let ema = candles[from]!.close;
  for (let i = from + 1; i < n; i++) ema = candles[i]!.close * k + ema * (1 - k);
  return ema;
}

export function computeBreadth(data: MarketData[], cfg: EngineConfig): Breadth | null {
  const p = cfg.market;
  const r1: number[] = [];
  const r4: number[] = [];
  const r24: number[] = [];
  let above = 0;
  let aboveN = 0;
  for (const d of data) {
    const t = d.c15m.at(-1)?.closeTime;
    if (!t) continue;
    const a = returnAt(d.c15m, t, 1);
    const b = returnAt(d.c15m, t, 4);
    const c = returnAt(d.c1h, t, 24);
    if (Number.isFinite(a)) r1.push(a);
    if (Number.isFinite(b)) r4.push(b);
    if (Number.isFinite(c)) r24.push(c);
    const ema = lastEma(d.c1h, p.emaPeriod);
    const close = d.c1h.at(-1)?.close;
    if (Number.isFinite(ema) && close !== undefined) {
      aboveN += 1;
      if (close > ema) above += 1;
    }
  }
  if (r4.length < p.minCoins || aboveN < p.minCoins) return null;
  const up = (xs: number[]) => (100 * xs.filter((x) => x > 0).length) / xs.length;
  const up4hPct = up(r4);
  const aboveEmaPct = (100 * above) / aboveN;
  return {
    coins: r4.length,
    up1hPct: r1.length ? up(r1) : NaN,
    up4hPct,
    med1hPct: median(r1),
    med4hPct: median(r4),
    med24hPct: median(r24),
    aboveEmaPct,
    score: ((up4hPct - 50) / 50 + (aboveEmaPct - 50) / 50) / 2,
  };
}

export interface MarketView {
  factors: Record<string, FactorValue>;
  points: number;
  reasons: string[];
}

/**
 * Factors + confidence points for one signal. `mkt_with` / `mkt_against` / `mkt_late_long` are the booleans
 * the with/without table uses; `mkt_state` ("with" | "against" | "late_long" | "neutral") drives the message.
 */
export function marketView(sig: Signal, ctx: MarketContext | undefined, cfg: EngineConfig): MarketView {
  const out: MarketView = { factors: {}, points: 0, reasons: [] };
  const M = cfg.market;
  const u = ctx?.usdtd;
  if (u) {
    out.factors.usdtd = round(u.value, 3);
    out.factors.usdtd_chg_1h_pp = u.chg1hPp === null ? null : round(u.chg1hPp, 3);
    out.factors.usdtd_chg_4h_pp = u.chg4hPp === null ? null : round(u.chg4hPp, 3);
    if (u.chg4hPp !== null) {
      // + = USDT.D moving in the trade's favour (falling for a long, rising for a short).
      const al = -sign(sig.direction) * u.chg4hPp;
      out.factors.usdtd_align_4h = round(al, 3);
      out.factors.usdtd_with = al >= M.usdtd.withPp;
      out.factors.usdtd_against = al <= M.usdtd.againstPp;
      if (al >= M.usdtd.withPp) {
        out.points += M.usdtd.withPts;
        out.reasons.push(`USDT.D ${u.chg4hPp < 0 ? "falling" : "rising"} in favour (4h ${u.chg4hPp >= 0 ? "+" : ""}${u.chg4hPp.toFixed(2)}pp)`);
      } else if (al <= M.usdtd.againstPp) {
        out.points += M.usdtd.againstPts;
        out.reasons.push(`USDT.D ${u.chg4hPp < 0 ? "falling" : "rising"} against (4h ${u.chg4hPp >= 0 ? "+" : ""}${u.chg4hPp.toFixed(2)}pp)`);
      }
    }
  }
  const b = ctx?.breadth;
  if (!b) return out;
  const align = sign(sig.direction) * b.score;
  const withM = align >= M.alignThreshold;
  const against = align <= -M.alignThreshold;
  const lateLong = withM && sig.direction === "long";
  const state = lateLong ? "late_long" : withM ? "with" : against ? "against" : "neutral";
  Object.assign(out.factors, {
    mkt_score: round(b.score, 3),
    mkt_up4h_pct: round(b.up4hPct, 1),
    mkt_above_ema_pct: round(b.aboveEmaPct, 1),
    mkt_med4h_pct: round(b.med4hPct, 3),
    mkt_align: round(align, 3),
    mkt_with: withM,
    mkt_against: against,
    mkt_late_long: lateLong,
    mkt_state: state,
  });
  out.points += lateLong ? M.points.lateLong : withM ? M.points.with : against ? M.points.against : 0;
  if (lateLong) out.reasons.push(`Late long: ${b.up4hPct.toFixed(0)}% of coins already up 4h`);
  else if (withM) out.reasons.push("Market moving with the trade");
  else if (against) out.reasons.push("Counter-market setup");
  return out;
}

/** Back-compat: factors only. */
export function breadthFactors(sig: Signal, ctx: MarketContext | undefined, cfg: EngineConfig): Record<string, FactorValue> {
  return marketView(sig, ctx, cfg).factors;
}

/** One Telegram line from a signal's factors (null when no market data). */
export function marketLine(f: Record<string, FactorValue>, cfg: EngineConfig): string | null {
  const parts: string[] = [];
  if (typeof f.usdtd === "number") {
    const c4 = typeof f.usdtd_chg_4h_pp === "number" ? f.usdtd_chg_4h_pp : null;
    const arrow = c4 === null ? "" : c4 <= -cfg.market.usdtdMovePp ? " ↓" : c4 >= cfg.market.usdtdMovePp ? " ↑" : " →";
    const verdict = f.usdtd_with === true ? " ✅" : f.usdtd_against === true ? " ⚠️" : "";
    parts.push(`USDT.D ${f.usdtd.toFixed(2)}%${arrow}${c4 === null ? "" : ` (4h ${c4 >= 0 ? "+" : ""}${c4.toFixed(2)})`}${verdict}`);
  }
  if (typeof f.mkt_up4h_pct === "number") parts.push(`${f.mkt_up4h_pct.toFixed(0)}% coins up 4h`);
  const STATE: Record<string, string> = {
    with: "✅ with market",
    against: "🔄 counter-market",
    late_long: "⚠️ late long (market already pumped)",
    neutral: "➖ market neutral",
  };
  if (typeof f.mkt_state === "string" && STATE[f.mkt_state]) parts.push(STATE[f.mkt_state]!);
  return parts.length ? `Market: ${parts.join(" · ")}` : null;
}
