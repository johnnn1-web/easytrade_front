import { ENGINE_CONFIG, type EngineConfig } from "../signal-engine/config";
import { dataFactors } from "../signal-engine/data-factors";
import { computeIndicators, resetIndicatorMemo } from "../signal-engine/indicators";
import { cvd, cvdChangeRatio, deltaDivergence, detectAbsorption } from "../signal-engine/orderflow";
import { factorStats, type TradeRow } from "../signal-engine/stats";
import { ProviderRun, RateLimitError, resetProviderRuntime, safeMessage } from "../signal-engine/providers/runtime";
import type { MarketData, Signal } from "../signal-engine/types";
import type { Candle } from "../types/index";

const M5 = 300_000;
const cfg: EngineConfig = ENGINE_CONFIG;
const p = cfg.dataFactors.orderflow;

function c(i: number, o: number, h: number, l: number, cl: number, vol: number, buy: number | undefined, step = M5): Candle {
  return { openTime: i * step, closeTime: i * step + step - 1, open: o, high: h, low: l, close: cl, volume: vol, takerBuyVolume: buy };
}

/** 48 balanced candles then a 3-candle window. */
function withWindow(win: Candle[]): Candle[] {
  const base = Array.from({ length: 48 }, (_, i) => c(i, 100, 100.3, 99.7, 100 + (i % 2 ? 0.1 : -0.1), 100, 50));
  return [...base, ...win.map((x, k) => ({ ...x, openTime: (48 + k) * M5, closeTime: (49 + k) * M5 - 1 }))];
}

describe("order flow (A2)", () => {
  it("computes CVD from taker buy volume and refuses candles without it", () => {
    expect(cvd([c(0, 1, 1, 1, 1, 100, 70), c(1, 1, 1, 1, 1, 100, 20)])).toEqual([40, -20]);
    expect(cvd([c(0, 1, 1, 1, 1, 100, undefined)])).toBeNull();
    expect(cvdChangeRatio([c(0, 1, 1, 1, 1, 100, 75), c(1, 1, 1, 1, 1, 100, 75)], 2)).toBeCloseTo(0.5);
  });

  it("detects buy absorption: heavy aggressive buying, price stuck → bearish", () => {
    const candles = withWindow([c(0, 100, 100.4, 99.9, 100.05, 400, 330), c(0, 100.05, 100.4, 99.9, 100.1, 400, 330), c(0, 100.1, 100.4, 99.9, 100.1, 400, 330)]);
    const a = detectAbsorption(candles, 1, p)!;
    expect(a.side).toBe("buy");
    expect(a.ratio).toBeGreaterThan(3);
  });

  it("no absorption when price follows the aggression", () => {
    const candles = withWindow([c(0, 100, 100.6, 100, 100.5, 400, 330), c(0, 100.5, 101, 100.4, 100.9, 400, 330), c(0, 100.9, 101.3, 100.8, 101.2, 400, 330)]);
    expect(detectAbsorption(candles, 1, p)).toBeNull();
  });

  it("detects bearish delta divergence: new high, CVD lower", () => {
    const base = Array.from({ length: 20 }, (_, i) => c(i, 100, 100 + i * 0.05 + 0.2, 99.8, 100 + i * 0.05, 100, i < 10 ? 80 : 50, 900_000));
    const top = c(20, 101, 102, 100.9, 101.8, 100, 20, 900_000);
    expect(deltaDivergence([...base, top], 20)).toBe("bearish");
  });
});

function md(c5m: Candle[]): MarketData {
  const c15m = Array.from({ length: 120 }, (_, i) => c(i, 100, 100.4, 99.6, 100, 100, 50, 900_000));
  return { symbol: "TESTUSDT", now: 0, price: 100, c4h: c15m, c1h: c15m, c15m, c5m, oi: [], funding: null, volume24hUsd: 1e8, btc1h: c15m };
}

const sig = (direction: "long" | "short"): Signal => ({
  symbol: "TESTUSDT", direction, strategy: "trend_pullback", kind: "entry", entryZoneLow: 99, entryZoneHigh: 100, stopLoss: 98, tp1: 102, tp2: 104,
  confidence: 60, triggerTime: 0, expiresAt: 1, invalidation: null, reasons: [], factors: {},
});

describe("data factors", () => {
  beforeEach(() => resetIndicatorMemo());
  const absorbed = withWindow([c(0, 100, 100.4, 99.9, 100.05, 400, 330), c(0, 100.05, 100.4, 99.9, 100.1, 400, 330), c(0, 100.1, 100.4, 99.9, 100.1, 400, 330)]);

  it("adds points when the factor supports the trade and subtracts when it opposes", () => {
    const d = md(absorbed);
    const ind = computeIndicators(d, cfg);
    const short = dataFactors(sig("short"), d, ind, cfg);
    const long = dataFactors(sig("long"), d, ind, cfg);
    expect(short.factors.df_absorption_aligned).toBe(true);
    expect(short.points).toBe(p.absorptionAlignedPts);
    expect(long.factors.df_absorption_opposed).toBe(true);
    expect(long.points).toBe(p.absorptionOpposedPts);
    expect(short.reasons[0]).toMatch(/Buyers absorbed/);
  });

  it("skips silently without taker data or with the provider disabled", () => {
    const noTaker = md(absorbed.map((x) => ({ ...x, takerBuyVolume: undefined })));
    noTaker.c15m = noTaker.c15m.map((x) => ({ ...x, takerBuyVolume: undefined }));
    const r = dataFactors(sig("short"), noTaker, computeIndicators(noTaker, cfg), cfg);
    expect(r).toEqual({ points: 0, reasons: [], factors: {} });
    const off = { ...cfg, providers: { ...cfg.providers, orderflow: { enabled: false } } };
    const d = md(absorbed);
    expect(dataFactors(sig("short"), d, computeIndicators(d, off), off).points).toBe(0);
  });
});

describe("provider runtime", () => {
  beforeEach(() => resetProviderRuntime());
  const fast = { ...cfg, providers: { ...cfg.providers, backoffMs: 1 } };

  it("caches, retries and serves stale data on failure (degraded, never throws)", async () => {
    const run = new ProviderRun(fast, 1_000);
    let n = 0;
    expect(await run.call("orderflow", "k", 10, async () => ++n)).toBe(1);
    expect(await run.call("orderflow", "k", 10, async () => ++n)).toBe(1); // cached
    const later = new ProviderRun(fast, 2_000);
    expect(await later.call("orderflow", "k", 10, async () => { throw new Error("boom https://x.io/a?apikey=SECRET"); })).toBe(1);
    const st = later.statuses()[0]!;
    expect(st.health).toBe("degraded");
    expect(st.lastError).not.toContain("SECRET");
  });

  it("goes down after consecutive failed runs and backs off on rate limits", async () => {
    let prev = new ProviderRun(fast, 0).statuses();
    for (let i = 0; i < cfg.providers.downAfterFailures; i++) {
      const run = new ProviderRun(fast, i * 60_000);
      run.report("orderflow", false, "no data");
      prev = run.statuses(prev);
    }
    expect(prev[0]!.health).toBe("down");

    const rl = new ProviderRun(fast, 10_000_000);
    let calls = 0;
    await rl.call("orderflow", "x", 1, async () => { calls++; throw new RateLimitError("HTTP 429", null); });
    await new ProviderRun(fast, 10_000_100).call("orderflow", "x", 1, async () => { calls++; return 1; });
    expect(calls).toBe(1); // second call skipped during cooldown
  });

  it("strips query strings from error text", () => {
    expect(safeMessage(new Error("GET https://api.x/v1?key=abc failed"))).toBe("GET https://api.x/v1?… failed");
  });
});

describe("factor stats", () => {
  it("compares signals with vs without a boolean data factor", () => {
    const row = (win: boolean, flag: boolean | undefined): TradeRow => ({
      strategies: ["trend_pullback"], primaryStrategy: "trend_pullback", regime: "TREND", grade: "C", kind: "entry", status: win ? "tp2" : "sl",
      resultR: win ? 2 : -1, netR: win ? 2 : -1, createdAt: 0, filledAt: 1, tp1At: null, closedAt: 2, features: flag === undefined ? {} : { df_x: flag },
    });
    const rows = [...Array(10).fill(0).map(() => row(true, true)), ...Array(10).fill(0).map(() => row(false, false)), row(true, undefined)];
    const [s] = factorStats(rows, ["df_"], 10);
    expect(s!.factor).toBe("df_x");
    expect(s!.with.signals).toBe(10);
    expect(s!.without.signals).toBe(10);
    expect(s!.edgeR).toBeCloseTo(3);
  });
});

// ───────────── A1 order book ─────────────
import { analyzeBook, pickBookSymbols, wallBetween, type DepthSnapshot } from "../signal-engine/orderbook";

const ob = cfg.dataFactors.orderbook;

/** Mid 100, 0.01 ticks, 200 levels per side of 1 000 USD notional (10 qty), plus optional walls. */
function depth(walls: { side: "bid" | "ask"; price: number; usd: number }[] = [], tilt = 1): DepthSnapshot {
  const bids: [number, number][] = Array.from({ length: 200 }, (_, i) => [Number((99.99 - i * 0.01).toFixed(2)), (10 * tilt)]);
  const asks: [number, number][] = Array.from({ length: 200 }, (_, i) => [Number((100.01 + i * 0.01).toFixed(2)), 10]);
  for (const w of walls) {
    const list = w.side === "bid" ? bids : asks;
    const lv = list.find((l) => l[0] === w.price)!;
    lv[1] += w.usd / w.price;
  }
  return { time: 1_000_000, bids, asks };
}

describe("order book (A1)", () => {
  const traded = { low: 99.95, high: 100.05 };

  it("measures imbalance over the covered range and flags partial coverage", () => {
    const a = analyzeBook(depth([], 3), [], traded, ob)!;
    expect(a.imbalance[0]!.value).toBeCloseTo(0.5, 1); // bids 3× asks (price-weighted notional)
    expect(a.imbalance[1]!.partial).toBe(false); // 200 ticks of 0.01 reach ±2%
    const short = depth([], 3);
    const thin = analyzeBook({ ...short, bids: short.bids.slice(0, 30), asks: short.asks.slice(0, 30) }, [], traded, ob)!;
    expect(thin.imbalance[0]!.partial).toBe(true); // only ±0.3% covered
    expect(thin.imbalance[0]!.usedPct).toBeCloseTo(0.3, 1);
  });

  it("finds walls and tracks persists / eaten / pulled", () => {
    const first = analyzeBook(depth([{ side: "ask", price: 100.5, usd: 300_000 }, { side: "bid", price: 99.6, usd: 300_000 }]), [], traded, ob)!;
    expect(first.walls.map((w) => `${w.side}@${w.price}:${w.status}`).sort()).toEqual(["ask@100.5:new", "bid@99.6:new"]);
    const second = analyzeBook({ ...depth([{ side: "ask", price: 100.5, usd: 280_000 }]), time: 1_060_000 }, first.walls, traded, ob)!;
    expect(second.walls.find((w) => w.side === "ask")!.status).toBe("persists");
    expect(second.walls.find((w) => w.side === "ask")!.since).toBe(1_000_000);
    expect(second.gone.map((w) => `${w.side}:${w.status}`)).toEqual(["bid:pulled"]); // price never reached 99.6
    const eaten = analyzeBook(depth(), second.walls, { low: 99.9, high: 100.6 }, ob)!;
    expect(eaten.gone.map((w) => w.status)).toEqual(["eaten"]);
    expect(wallBetween(first, "ask", 100.2, 100.8)?.price).toBe(100.5);
  });

  it("picks the watch set: fresh signals, active, then top volume, capped", () => {
    const top = Array.from({ length: 20 }, (_, i) => `S${i}USDT`);
    const out = pickBookSymbols(["XUSDT"], ["S3USDT", "YUSDT"], top, cfg);
    expect(out.slice(0, 3)).toEqual(["XUSDT", "S3USDT", "YUSDT"]);
    expect(out.length).toBeLessThanOrEqual(cfg.providers.orderbook.maxSymbols);
    expect(out).toContain("S0USDT");
  });
});

describe("order book factors", () => {
  beforeEach(() => resetIndicatorMemo());
  const base = withWindow(Array.from({ length: 3 }, () => c(0, 100, 100.2, 99.8, 100, 100, 50)));

  it("penalises a breakout with an opposing wall right ahead and rewards bid imbalance", () => {
    const book = analyzeBook(depth([{ side: "ask", price: 100.7, usd: 500_000 }], 3), [], { low: 99.9, high: 100.1 }, ob)!;
    const d = { ...md(base), extra: { book } };
    const s = { ...sig("long"), strategy: "breakout_retest" as const, entryZoneLow: 99.9, entryZoneHigh: 100.1 };
    const r = dataFactors(s, d, computeIndicators(d, cfg), cfg);
    expect(r.factors.df_wall_ahead).toBe(true);
    expect(r.factors.df_book_imbalance_aligned).toBe(true);
    expect(r.points).toBe(ob.wallAheadPts + ob.imbalanceAlignedPts);
  });

  it("no book → no book factors", () => {
    const d = md(base);
    const r = dataFactors(sig("long"), d, computeIndicators(d, cfg), cfg);
    expect(r.factors.df_book_imbalance).toBeUndefined();
  });
});

// ───────────── A5 positioning ─────────────
import { crowdRelation, summarizePositioning, windowFromSeries, type PositioningPoint } from "../signal-engine/positioning";

const pp = cfg.dataFactors.positioning;

describe("positioning (A5)", () => {
  const hist: PositioningPoint[] = Array.from({ length: 360 }, (_, i) => ({ time: i * 7_200_000, topPos: 1 + (i % 100) / 100, globalAcc: 1 + (i % 100) / 100, taker: 1 }));

  it("ranks the current value in the 30-day window and flags top/bottom 10%", () => {
    const high = summarizePositioning(hist, { time: 1, topPos: 1.995, globalAcc: 1.995, taker: 1 }, pp);
    expect(high.globalAcc!.extreme).toBe("high");
    expect(crowdRelation(high, "short")).toBe("against");
    expect(crowdRelation(high, "long")).toBe("with");
    const mid = summarizePositioning(hist, { time: 1, topPos: 1.5, globalAcc: 1.5, taker: 1 }, pp);
    expect(mid.globalAcc!.extreme).toBeNull();
    const low = summarizePositioning(hist, { time: 1, topPos: 1.0, globalAcc: 1.0, taker: null }, pp);
    expect(low.globalAcc!.extreme).toBe("low");
    expect(low.taker).toBeNull();
  });

  it("needs enough history and builds 2h buckets from a 5m series", () => {
    expect(summarizePositioning(hist.slice(0, 50), { time: 1, topPos: 2, globalAcc: 2, taker: 1 }, pp).globalAcc).toBeNull();
    const fine: PositioningPoint[] = Array.from({ length: 24 * 12 * 3 }, (_, i) => ({ time: i * 300_000, topPos: 1, globalAcc: 1, taker: 1 }));
    const { history, current } = windowFromSeries(fine, fine.at(-1)!.time, pp);
    expect(history.length).toBe(36); // 3 days of 2h buckets
    expect(current!.time).toBe(fine.at(-1)!.time);
  });

  it("gives contrarian points to Funding Squeeze and a crowd penalty to everyone", () => {
    resetIndicatorMemo();
    const crowdedLong = summarizePositioning(hist, { time: 1, topPos: 1.5, globalAcc: 1.995, taker: 1 }, pp);
    const d = { ...md(withWindow([])), extra: { positioning: crowdedLong } };
    const ind = computeIndicators(d, cfg);
    const shortSqueeze = dataFactors({ ...sig("short"), strategy: "funding_squeeze" }, d, ind, cfg);
    expect(shortSqueeze.factors.df_crowd_against).toBe(true);
    expect(shortSqueeze.points).toBe(pp.crowdAgainstPts);
    const longPullback = dataFactors(sig("long"), d, ind, cfg);
    expect(longPullback.factors.df_crowd_with).toBe(true);
    expect(longPullback.points).toBe(pp.crowdWithPts);
  });
});

// ───────────── A4 spot vs futures ─────────────
import { baselineRatio, computeSpotFlow, spotSymbol } from "../signal-engine/spotflow";

const sp = cfg.dataFactors.spotflow;
const H = 3_600_000;
const k = (i: number, step: number, close: number, vol: number, open = close): Candle => ({ openTime: i * step, closeTime: i * step + step - 1, open, high: Math.max(open, close), low: Math.min(open, close), close, volume: vol });

describe("spot vs futures (A4)", () => {
  it("maps futures symbols to spot pairs", () => {
    expect(spotSymbol("1000PEPEUSDT")).toBe("PEPEUSDT");
    expect(spotSymbol("1MBABYDOGEUSDT")).toBe("BABYDOGEUSDT");
    expect(spotSymbol("1INCHUSDT")).toBe("1INCHUSDT");
    expect(spotSymbol("BTCUSDT")).toBe("BTCUSDT");
  });

  // Baseline: futures 3× spot every hour.
  const fut1h = Array.from({ length: 170 }, (_, i) => k(i, H, 100, 300));
  const spot1h = Array.from({ length: 170 }, (_, i) => k(i, H, 100, 100));
  const base = baselineRatio(fut1h, spot1h, sp);

  it("flags a futures-only move (ratio spike) and a spot-driven move", () => {
    expect(base).toBeCloseTo(3);
    const t0 = 170 * 4;
    const fut = Array.from({ length: 4 }, (_, i) => k(t0 + i, 900_000, 100 + i, 900, 100 + i - 1)); // fut 9× spot now
    const spot = Array.from({ length: 4 }, (_, i) => k(t0 + i, 900_000, 100 + i, 100));
    const futuresDriven = computeSpotFlow(fut, spot, base, sp)!;
    expect(futuresDriven.driver).toBe("futures");
    expect(futuresDriven.spike).toBeCloseTo(3);
    expect(futuresDriven.movePct).toBeGreaterThan(0.5);
    const spotHeavy = computeSpotFlow(fut, spot.map((c) => ({ ...c, volume: 600 })), base, sp)!;
    expect(spotHeavy.driver).toBe("spot");
  });

  it("no spot candles aligned → null; no baseline → null", () => {
    expect(computeSpotFlow([k(1, 900_000, 1, 1)], [], base, sp)).toBeNull();
    expect(computeSpotFlow([k(1, 900_000, 1, 1)], [k(1, 900_000, 1, 1)], NaN, sp)).toBeNull();
  });

  it("gives Pre-Pump a bonus for a spot-driven move and penalises futures-only moves", () => {
    resetIndicatorMemo();
    const flow = { ratioNow: 1.5, baseline: 3, spike: 0.5, driver: "spot" as const, movePct: 1.2 };
    const d = { ...md(withWindow([])), extra: { spotflow: flow } };
    const ind = computeIndicators(d, cfg);
    expect(dataFactors({ ...sig("long"), strategy: "pre_pump" }, d, ind, cfg).points).toBe(sp.spotDrivenPts + sp.prePumpSpotPts);
    const fut = { ...d, extra: { spotflow: { ...flow, spike: 2, driver: "futures" as const } } };
    expect(dataFactors(sig("long"), fut, ind, cfg).factors.df_futures_driven).toBe(true);
    // Move against the trade → not judged.
    expect(dataFactors(sig("short"), d, ind, cfg).points).toBe(0);
    // No spot pair → nothing.
    expect(dataFactors(sig("long"), { ...d, extra: { spotflow: null } }, ind, cfg).factors.df_spot_driven).toBeUndefined();
  });
});
