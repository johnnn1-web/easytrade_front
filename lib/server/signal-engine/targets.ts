/**
 * Structural targets + "is the path clear?" check. Runs after a strategy built its signal; it never
 * touches the entry zone or the stop, only TP1/TP2 (mode "structure") and adds factors.
 *
 *   levels   PWH/PWL, PDH/PDL, equal highs/lows (liquidity-sweep definition), unbroken 4H and 1H
 *            swings, unmitigated 1H order blocks, round numbers, live order-book walls
 *   cluster  levels within mergeAtr1h × ATR(1H) merge; strength = max source points, +1 when 2+
 *            independent kinds agree (max 3); cluster price = the edge price reaches first
 *   TP1      first cluster ≥ tp1MinStrength between tp1MinR and tp1MaxR (front-run by frontRunAtr)
 *   TP2      first cluster ≥ tp2MinStrength beyond TP1 up to tp2MaxR; none → the strategy's TP2
 *   path     first cluster ≥ pathFilter.minStrength beyond the zone: its distance in R is
 *            `tgt_room_r`; closer than pathFilter.minRoomR → `tgt_path_blocked`; none at all →
 *            `tgt_open_sky` (+openSkyPts confidence, added in pipeline.ts)
 *
 * Factors are recorded in every mode, so a "fixed" backtest already shows how room-to-level relates
 * to outcome.
 */
import type { Candle } from "../types/index";
import type { EngineConfig } from "./config";
import { findSwings, last, type Indicators, type SwingPoint } from "./indicators";
import { liquidityLevels } from "./strategies/liquidity-sweep";
import { round, sign } from "./strategies/helpers";
import type { Direction, FactorValue, MarketData, Signal } from "./types";

export interface RawLevel {
  price: number;
  source: string;
}

export interface LevelCluster {
  /** Edge price reaches first (nearest to the entry). */
  price: number;
  strength: number;
  sources: string[];
}

export interface TargetResult {
  signal: Signal;
  factors: Record<string, FactorValue>;
  /** Non-null → reject: "PDH at 0.62R". */
  blocked: string | null;
  reasons: string[];
}

/** Unbroken swings in the trade direction: highs above `from` (long) / lows below (short) no later candle traded through. */
function unbrokenSwings(candles: Candle[], points: SwingPoint[], lookback: number, d: Direction, from: number): number[] {
  const n = candles.length;
  const minIndex = n - lookback;
  // Suffix extreme after each index.
  const ext = new Array<number>(n + 1);
  ext[n] = d === "long" ? -Infinity : Infinity;
  for (let i = n - 1; i >= 0; i--) ext[i] = d === "long" ? Math.max(ext[i + 1]!, candles[i]!.high) : Math.min(ext[i + 1]!, candles[i]!.low);
  const out: number[] = [];
  for (const p of points) {
    if (p.index < minIndex) continue;
    const later = ext[p.index + 1]!;
    const unbroken = d === "long" ? later < p.price : later > p.price;
    const ahead = d === "long" ? p.price > from : p.price < from;
    if (unbroken && ahead) out.push(p.price);
  }
  return out;
}

/**
 * Unmitigated 1H order blocks in the trade's way. Long → supply: the last bullish candle before a bearish
 * impulse (body ≥ impulseAtr × ATR) that price never came back into; target = its low. Short → mirror.
 */
export function orderBlocks(c: Candle[], atr: number[], lookback: number, impulseAtr: number, d: Direction, from: number): number[] {
  const n = c.length;
  const out: number[] = [];
  for (let j = Math.max(1, n - lookback); j < n - 1; j++) {
    const ob = c[j]!;
    const imp = c[j + 1]!;
    const a = atr[j + 1]!;
    if (!(a > 0)) continue;
    const body = imp.close - imp.open;
    if (d === "long") {
      if (!(ob.close > ob.open && -body >= impulseAtr * a)) continue;
      let mitigated = false;
      for (let k = j + 2; k < n && !mitigated; k++) if (c[k]!.high >= ob.low) mitigated = true;
      if (!mitigated && ob.low > from) out.push(ob.low);
    } else {
      if (!(ob.close < ob.open && body >= impulseAtr * a)) continue;
      let mitigated = false;
      for (let k = j + 2; k < n && !mitigated; k++) if (c[k]!.low <= ob.high) mitigated = true;
      if (!mitigated && ob.high < from) out.push(ob.high);
    }
  }
  return out;
}

export function roundLevels(price: number, frac: number, d: Direction, count = 3): number[] {
  if (!(price > 0) || !(frac > 0)) return [];
  const step = 10 ** Math.floor(Math.log10(price)) * frac;
  const out: number[] = [];
  let k = d === "long" ? Math.floor(price / step) + 1 : Math.ceil(price / step) - 1;
  while (out.length < count && k > 0) {
    out.push(k * step);
    k += d === "long" ? 1 : -1;
  }
  return out;
}

/** Every level ahead of `from` in the trade direction. */
export function collectLevels(data: MarketData, ind: Indicators, cfg: EngineConfig, d: Direction, from: number): RawLevel[] {
  const t = cfg.targets;
  const s = sign(d);
  const ahead = (p: number) => s * (p - from) > 0;
  const levels: RawLevel[] = [];

  for (const l of liquidityLevels({ data, ind, regime: "RANGE" as never, cfg })) {
    if (!ahead(l.price)) continue;
    levels.push({ price: l.price, source: l.name.startsWith("Equal") ? "equal" : l.weekly ? "pw" : "pd" });
  }
  const sw4 = findSwings(data.c4h, t.swing4hPivot);
  for (const p of unbrokenSwings(data.c4h, d === "long" ? sw4.highs : sw4.lows, t.swing4hLookback, d, from)) levels.push({ price: p, source: "swing4h" });
  for (const p of unbrokenSwings(data.c1h, d === "long" ? ind.h1.swingHighs : ind.h1.swingLows, t.swing1hLookback, d, from)) levels.push({ price: p, source: "swing1h" });
  for (const p of orderBlocks(data.c1h, ind.h1.atr, t.ob1hLookback, t.obImpulseAtr, d, from)) levels.push({ price: p, source: "ob1h" });
  for (const p of roundLevels(from, t.roundStepFrac, d)) levels.push({ price: p, source: "round" });
  for (const w of data.extra?.book?.walls ?? []) {
    if ((d === "long" ? w.side === "ask" : w.side === "bid") && ahead(w.price)) levels.push({ price: w.price, source: "wall" });
  }
  return levels;
}

/**
 * Independent kinds of evidence in a cluster. A 4H swing high is also a 1H swing high, and PDH/PWH/equal
 * highs are usually 1H swings too — those count once; an OB, round number or book wall is a separate kind.
 */
function independentFamilies(sources: Set<string>): number {
  const fam = new Set<string>();
  for (const x of sources) fam.add(x === "pw" || x === "pd" || x === "equal" ? "liq" : x === "swing4h" || x === "swing1h" ? "swing" : x);
  if (fam.has("liq")) fam.delete("swing");
  return fam.size;
}

/** Sort by distance in the trade direction and merge neighbours. */
export function clusterLevels(levels: RawLevel[], d: Direction, from: number, mergeDist: number, strength: Record<string, number>): LevelCluster[] {
  const s = sign(d);
  const sorted = [...levels].sort((a, b) => s * (a.price - from) - s * (b.price - from));
  const out: LevelCluster[] = [];
  let cur: { price: number; anchor: number; sources: Set<string> } | null = null;
  const flush = () => {
    if (!cur) return;
    const pts = [...cur.sources].map((x) => strength[x] ?? 1);
    const str = Math.min(3, Math.max(...pts) + (independentFamilies(cur.sources) >= 2 ? 1 : 0));
    out.push({ price: cur.price, strength: str, sources: [...cur.sources] });
  };
  for (const l of sorted) {
    if (cur && Math.abs(l.price - cur.anchor) <= mergeDist) {
      cur.sources.add(l.source);
      cur.anchor = l.price;
    } else {
      flush();
      cur = { price: l.price, anchor: l.price, sources: new Set([l.source]) };
    }
  }
  flush();
  return out;
}

const SOURCE_NAMES: Record<string, string> = {
  pw: "weekly H/L",
  pd: "daily H/L",
  equal: "equal H/L",
  swing4h: "4H swing",
  swing1h: "1H swing",
  ob1h: "1H OB",
  round: "round number",
  wall: "book wall",
};
const label = (c: LevelCluster) => c.sources.map((x) => SOURCE_NAMES[x] ?? x).join(" + ");

export function applyTargets(sig: Signal, data: MarketData, ind: Indicators, cfg: EngineConfig): TargetResult {
  const none: TargetResult = { signal: sig, factors: {}, blocked: null, reasons: [] };
  if (sig.kind !== "entry" || sig.stopLoss === null || sig.tp1 === null || sig.tp2 === null) return none;
  const t = cfg.targets;
  const d = sig.direction;
  const s = sign(d);
  const mid = (sig.entryZoneLow + sig.entryZoneHigh) / 2;
  const risk = Math.abs(mid - sig.stopLoss);
  const atr15 = last(ind.m15.atr);
  const atr1h = last(ind.h1.atr);
  if (!(risk > 0) || !(atr15 > 0) || !(atr1h > 0)) return none;

  const zoneEdge = d === "long" ? sig.entryZoneHigh : sig.entryZoneLow;
  const clusters = clusterLevels(collectLevels(data, ind, cfg, d, zoneEdge), d, zoneEdge, t.mergeAtr1h * atr1h, t.strength);
  const rOf = (price: number) => (s * (price - mid)) / risk;
  const front = (c: LevelCluster) => c.price - s * t.frontRunAtr * atr15;

  const factors: Record<string, FactorValue> = {};
  const reasons: string[] = [];

  // Path: first strong level ahead.
  const pf = t.pathFilter;
  const firstStrong = clusters.find((c) => c.strength >= pf.minStrength);
  const room = firstStrong ? rOf(firstStrong.price) : null;
  factors.tgt_room_r = room === null ? null : round(room, 3);
  factors.tgt_room_src = firstStrong ? firstStrong.sources.join("+") : null;
  factors.tgt_room_lt1 = room !== null && room < 1;
  factors.tgt_open_sky = firstStrong === undefined;
  if (firstStrong === undefined) reasons.push("Open sky: no strong level ahead");
  const blocked = pf.enabled && firstStrong && room !== null && room < pf.minRoomR ? `${label(firstStrong)} at ${room.toFixed(2)}R` : null;
  factors.tgt_path_blocked = blocked !== null;

  const mode = t.byStrategy[sig.strategy] ?? t.mode;
  factors.tgt_mode = mode;
  if (mode !== "structure") return { signal: sig, factors, blocked, reasons };

  // TP1
  let tp1 = sig.tp1;
  let tp1Src = "fixed";
  const c1 = clusters.find((c) => c.strength >= t.tp1MinStrength && rOf(front(c)) >= t.tp1MinR && rOf(front(c)) <= t.tp1MaxR);
  if (c1) {
    tp1 = front(c1);
    tp1Src = c1.sources.join("+");
  }
  const tp1R = rOf(tp1);

  // TP2
  let tp2 = sig.tp2;
  let tp2Src = "fixed";
  // First strong level beyond TP1 — even a close one: then the real R:R is small and decide() rejects it.
  const c2 = clusters.find((c) => c !== c1 && c.strength >= t.tp2MinStrength && rOf(front(c)) > tp1R && rOf(front(c)) <= t.tp2MaxR);
  if (c2) {
    tp2 = front(c2);
    tp2Src = c2.sources.join("+");
  } else if (s * (tp2 - tp1) < t.tp2MinGapR * risk) {
    tp2 = tp1 + s * Math.max(t.tp2MinGapR * risk, Math.abs(sig.tp2 - sig.tp1));
  }

  factors.tgt_tp1_src = tp1Src;
  factors.tgt_tp2_src = tp2Src;
  factors.tgt_tp1_r = round(rOf(tp1), 3);
  factors.tgt_tp2_r = round(rOf(tp2), 3);
  if (c1) reasons.push(`TP1 at ${label(c1)}`);
  if (c2) reasons.push(`TP2 at ${label(c2)}`);
  return { signal: { ...sig, tp1, tp2 }, factors, blocked, reasons };
}
