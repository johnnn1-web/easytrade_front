/**
 * A1 — Order book analysis (pure). Input: a REST depth snapshot (Binance futures, up to 1000 levels
 * per side) plus the walls seen in the previous snapshot of the same symbol.
 *
 *   imbalance  (bid − ask) / (bid + ask) notional within ±x% of mid. A REST snapshot only covers
 *              part of the book for big coins (BTC 1000 levels ≈ ±0.2%), so the range actually used is
 *              min(x, coverage) and `partial` says so.
 *   walls      levels grouped into price buckets of `bucketPct`; a wall = bucket notional >
 *              wallMult × average bucket notional on that side (within wallMaxDistPct of mid)
 *   behaviour  vs the previous snapshot: "new" | "persists" (≥ persistMinFrac of its size) |
 *              "eaten" (gone and price traded through it) | "pulled" (gone, price never reached it →
 *              possible spoof). Minute resolution, so fast spoofs are invisible.
 */
import type { EngineConfig } from "./config";

export type OrderbookCfg = EngineConfig["dataFactors"]["orderbook"];

export interface DepthSnapshot {
  time: number;
  /** [price, quantity] best first. */
  bids: [number, number][];
  asks: [number, number][];
}

export type WallStatus = "new" | "persists" | "eaten" | "pulled";

export interface Wall {
  side: "bid" | "ask";
  price: number;
  notionalUsd: number;
  /** Bucket notional ÷ average bucket notional of that side. */
  mult: number;
  distPct: number;
  status: WallStatus;
  /** First time this wall was seen (persisting walls keep it). */
  since: number;
}

export interface ImbalanceAt {
  rangePct: number;
  /** Range actually used (≤ rangePct when the snapshot does not reach that far). */
  usedPct: number;
  partial: boolean;
  /** −1 (all asks) … +1 (all bids). */
  value: number;
}

export interface BookAnalysis {
  time: number;
  mid: number;
  coverageBidPct: number;
  coverageAskPct: number;
  imbalance: ImbalanceAt[];
  /** Current walls (new / persists), strongest first. */
  walls: Wall[];
  /** Walls from the previous snapshot that disappeared this time (eaten / pulled). */
  gone: Wall[];
}

const notional = ([p, q]: [number, number]) => p * q;

function bucketize(levels: [number, number][], mid: number, p: OrderbookCfg): { price: number; notional: number }[] {
  const size = (mid * p.bucketPct) / 100;
  const maxDist = (mid * p.wallMaxDistPct) / 100;
  const map = new Map<number, { price: number; notional: number; top: number }>();
  for (const lv of levels) {
    if (Math.abs(lv[0] - mid) > maxDist) continue;
    const key = Math.floor(lv[0] / size);
    const b = map.get(key) ?? { price: lv[0], notional: 0, top: 0 };
    const n = notional(lv);
    // Bucket price = the level holding most of the size (where the wall really sits).
    if (n > b.top) {
      b.top = n;
      b.price = lv[0];
    }
    b.notional += n;
    map.set(key, b);
  }
  return [...map.values()];
}

export function analyzeBook(
  snap: DepthSnapshot,
  previous: Wall[],
  /** Price range traded since the previous snapshot (for eaten vs pulled). */
  traded: { low: number; high: number },
  p: OrderbookCfg,
): BookAnalysis | null {
  const bestBid = snap.bids[0]?.[0];
  const bestAsk = snap.asks[0]?.[0];
  if (!bestBid || !bestAsk) return null;
  const mid = (bestBid + bestAsk) / 2;
  const coverageBidPct = ((mid - snap.bids.at(-1)![0]) / mid) * 100;
  const coverageAskPct = ((snap.asks.at(-1)![0] - mid) / mid) * 100;

  const imbalance = p.imbalanceRangesPct.map((rangePct): ImbalanceAt => {
    const usedPct = Math.min(rangePct, coverageBidPct, coverageAskPct);
    const lo = mid * (1 - usedPct / 100);
    const hi = mid * (1 + usedPct / 100);
    const b = snap.bids.filter((l) => l[0] >= lo).reduce((s, l) => s + notional(l), 0);
    const a = snap.asks.filter((l) => l[0] <= hi).reduce((s, l) => s + notional(l), 0);
    return { rangePct, usedPct, partial: usedPct < rangePct, value: b + a > 0 ? (b - a) / (b + a) : 0 };
  });

  const walls: Wall[] = [];
  for (const side of ["bid", "ask"] as const) {
    const buckets = bucketize(side === "bid" ? snap.bids : snap.asks, mid, p);
    if (buckets.length < 3) continue;
    const avg = buckets.reduce((s, b) => s + b.notional, 0) / buckets.length;
    const found = buckets
      .filter((b) => b.notional > p.wallMult * avg && b.notional >= p.minWallUsd)
      .sort((a, b) => b.notional - a.notional)
      .slice(0, p.maxWallsPerSide);
    for (const b of found) {
      const tol = (mid * p.bucketPct) / 100;
      const prev = previous.find((w) => w.side === side && Math.abs(w.price - b.price) <= tol);
      const persists = prev && b.notional >= p.persistMinFrac * prev.notionalUsd;
      walls.push({
        side,
        price: b.price,
        notionalUsd: Math.round(b.notional),
        mult: Number((b.notional / avg).toFixed(2)),
        distPct: Number(((Math.abs(b.price - mid) / mid) * 100).toFixed(3)),
        status: persists ? "persists" : "new",
        since: persists ? prev.since : snap.time,
      });
    }
  }

  const gone: Wall[] = [];
  for (const w of previous) {
    if (w.status === "eaten" || w.status === "pulled") continue;
    const tol = (mid * p.bucketPct) / 100;
    if (walls.some((x) => x.side === w.side && Math.abs(x.price - w.price) <= tol && x.status === "persists")) continue;
    const reached = w.side === "bid" ? traded.low <= w.price : traded.high >= w.price;
    gone.push({ ...w, status: reached ? "eaten" : "pulled" });
  }

  return { time: snap.time, mid, coverageBidPct, coverageAskPct, imbalance, walls: walls.sort((a, b) => b.notionalUsd - a.notionalUsd), gone };
}

/** Strongest current wall on `side` between `from` and `to` (inclusive, any order). */
export function wallBetween(book: BookAnalysis, side: "bid" | "ask", from: number, to: number): Wall | null {
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  return book.walls.filter((w) => w.side === side && w.price >= lo && w.price <= hi).sort((a, b) => b.notionalUsd - a.notionalUsd)[0] ?? null;
}

/** Watch set: fresh raw signals first, then active signals, then the top N by volume. */
export function pickBookSymbols(signalSymbols: string[], activeSymbols: string[], byVolume: string[], cfg: EngineConfig): string[] {
  const P = cfg.providers.orderbook;
  const out: string[] = [];
  for (const s of [...signalSymbols, ...activeSymbols, ...byVolume.slice(0, P.alwaysWatchTop)]) {
    if (!out.includes(s)) out.push(s);
    if (out.length >= P.maxSymbols) break;
  }
  return out;
}
