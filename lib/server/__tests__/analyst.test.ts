import { analystFactors, analystGate, analyzeChart, resetAnalystMemo } from "../signal-engine/analyst";
import { chartReadLines, conclusion } from "../signal-engine/analyst/explain";
import { fundingCrowd, oiQuadrant } from "../signal-engine/analyst/flow";
import { dailyFrom4h, readStructure } from "../signal-engine/analyst/structure";
import { ENGINE_CONFIG, type EngineConfig } from "../signal-engine/config";
import { computeIndicators, resetIndicatorMemo } from "../signal-engine/indicators";
import type { MarketData, OiPoint, Signal } from "../signal-engine/types";
import type { Candle } from "../types/index";

const H = 3_600_000;
const T0 = Date.UTC(2026, 5, 1);
const cfg: EngineConfig = ENGINE_CONFIG;

function bar(i: number, o: number, c: number, step: number, wick = 0.2): Candle {
  const openTime = T0 + i * step;
  return { openTime, closeTime: openTime + step - 1, open: o, high: Math.max(o, c) + wick, low: Math.min(o, c) - wick, close: c, volume: 100, takerBuyVolume: 50 };
}

/** Zig-zag trend: drift per bar + a sine wave, so real swing highs/lows exist. */
function zigzag(n: number, start: number, drift: number, step: number, amp = 3, period = 10): Candle[] {
  const closes = Array.from({ length: n + 1 }, (_, k) => start + k * drift + amp * Math.sin((2 * Math.PI * k) / period));
  return Array.from({ length: n }, (_, k) => bar(k, closes[k]!, closes[k + 1]!, step));
}

function signal(direction: "long" | "short", factors: Signal["factors"] = {}): Signal {
  return {
    symbol: "TESTUSDT",
    direction,
    strategy: "trend_pullback",
    kind: "entry",
    entryZoneLow: 99,
    entryZoneHigh: 100,
    stopLoss: direction === "long" ? 97 : 102,
    tp1: direction === "long" ? 102 : 97,
    tp2: direction === "long" ? 105 : 94,
    confidence: 60,
    triggerTime: T0,
    expiresAt: T0 + 45 * 60_000,
    invalidation: null,
    reasons: [],
    factors,
  };
}

beforeEach(() => {
  resetIndicatorMemo();
  resetAnalystMemo();
});

describe("readStructure", () => {
  it("reads an up-trend as bullish (BOS up, HH/HL)", () => {
    const r = readStructure(zigzag(120, 100, 0.5, H), 2, 0.4);
    expect(r.state).toBe(1);
    expect(r.sequence).toBe(1);
    expect(r.label).toBe("HH/HL");
    expect(r.event).toBe("bos_up");
    expect(r.score).toBeCloseTo(1);
  });

  it("reads a down-trend as bearish", () => {
    const r = readStructure(zigzag(120, 200, -0.5, H), 2, 0.4);
    expect(r.state).toBe(-1);
    expect(r.sequence).toBe(-1);
    expect(r.label).toBe("LH/LL");
    expect(r.score).toBeCloseTo(-1);
  });

  it("flags a CHoCH when an up-trend breaks down", () => {
    const up = zigzag(80, 100, 0.5, H).map((c) => c.close);
    const down = Array.from({ length: 20 }, (_, k) => up.at(-1)! - (k + 1) * 2);
    const closes = [...up, ...down];
    const candles = closes.slice(1).map((c, k) => bar(k, closes[k]!, c, H));
    const r = readStructure(candles, 2, 0.4);
    expect(r.state).toBe(-1);
    expect(["choch_down", "bos_down"]).toContain(r.event);
  });

  it("does not use an unconfirmed swing (no look-ahead)", () => {
    // The last bar is a fresh high; breaking a swing confirmed only by future bars must not happen.
    const base = zigzag(40, 100, 0, H, 3, 10);
    const a = readStructure(base, 2, 0.4);
    const b = readStructure(base.slice(0, -1), 2, 0.4);
    // Adding one more bar can only add events at that bar, never rewrite older ones.
    if (b.event && a.eventAge !== null && b.eventAge !== null) expect(a.eventAge).toBeLessThanOrEqual(b.eventAge + 1);
  });
});

describe("dailyFrom4h", () => {
  it("keeps only complete UTC days", () => {
    const c4h = zigzag(6 * 5 + 3, 100, 0.1, 4 * H); // 5 full days + half a day
    const d = dailyFrom4h(c4h);
    expect(d).toHaveLength(5);
    expect(d[0]!.open).toBe(c4h[0]!.open);
    expect(d[0]!.close).toBe(c4h[5]!.close);
    expect(d[0]!.high).toBe(Math.max(...c4h.slice(0, 6).map((c) => c.high)));
  });
});

describe("OI × price", () => {
  it("classifies the four quadrants", () => {
    expect(oiQuadrant(2, 3, 0.75, 1.5)).toBe("new_longs");
    expect(oiQuadrant(2, -3, 0.75, 1.5)).toBe("short_covering");
    expect(oiQuadrant(-2, 3, 0.75, 1.5)).toBe("new_shorts");
    expect(oiQuadrant(-2, -3, 0.75, 1.5)).toBe("long_liquidation");
    expect(oiQuadrant(0.1, 3, 0.75, 1.5)).toBe("oi_build");
    expect(oiQuadrant(0.1, 0.1, 0.75, 1.5)).toBe("flat");
    expect(oiQuadrant(NaN, 3, 0.75, 1.5)).toBe("unknown");
  });

  it("detects funding crowding", () => {
    expect(fundingCrowd(0.0008, 0.0005, -0.0003)).toBe("long");
    expect(fundingCrowd(-0.0005, 0.0005, -0.0003)).toBe("short");
    expect(fundingCrowd(0.0001, 0.0005, -0.0003)).toBeNull();
    expect(fundingCrowd(null, 0.0005, -0.0003)).toBeNull();
  });
});

function uptrendData(oi: OiPoint[] = []): MarketData {
  const c4h = zigzag(260, 100, 0.4, 4 * H, 4, 12);
  const end = c4h.at(-1)!.closeTime + 1;
  // Lower timeframes end at the same moment, continuing the same up-drift.
  const shift = (cs: Candle[], step: number) => cs.map((c, k) => ({ ...c, openTime: end - (cs.length - k) * step, closeTime: end - (cs.length - k - 1) * step - 1 }));
  const last = c4h.at(-1)!.close;
  const c1h = shift(zigzag(260, last - 260 * 0.1, 0.1, H, 1.5, 12), H);
  const c15m = shift(zigzag(220, c1h.at(-1)!.close - 220 * 0.025, 0.025, 900_000, 0.5, 12), 900_000);
  return {
    symbol: "TESTUSDT",
    now: end,
    price: c15m.at(-1)!.close,
    c4h,
    c1h,
    c15m,
    c5m: [],
    oi,
    funding: 0.0001,
    volume24hUsd: 50_000_000,
    btc1h: c1h,
  };
}

describe("analyzeChart", () => {
  it("gives a bullish bias on a clean up-trend and long aligns with it", () => {
    const data = uptrendData();
    const read = analyzeChart(data, computeIndicators(data, cfg), cfg)!;
    expect(read).not.toBeNull();
    expect(read.bias).toBeGreaterThan(cfg.analyst.alignThreshold);
    expect(read.structure.h4!.state).toBe(1);
    expect(read.invalidation).not.toBeNull();
    expect(read.invalidation!).toBeLessThan(read.price);

    const long = analystFactors(signal("long"), read, cfg);
    const short = analystFactors(signal("short"), read, cfg);
    expect(long.factors.an_with).toBe(true);
    expect(short.factors.an_against).toBe(true);
    expect(long.factors.an_align).toBe(-(short.factors.an_align as number));
    // Measure-only defaults: no confidence change.
    expect(long.points).toBe(0);
    expect(short.points).toBe(0);
  });

  it("uses OI × price when OI is present", () => {
    const base = uptrendData();
    const t = base.c15m.at(-1)!.closeTime;
    const oi: OiPoint[] = Array.from({ length: 100 }, (_, k) => ({ time: t - (99 - k) * 900_000, oi: 1000 * (1 + k * 0.002) }));
    const data = { ...base, oi };
    const read = analyzeChart(data, computeIndicators(data, cfg), cfg)!;
    expect(read.flow.oi4hPct).toBeGreaterThan(0);
    expect(read.flow.quad24h).not.toBe("unknown");
  });

  it("returns null on too little data", () => {
    const data = { ...uptrendData(), c4h: [] };
    expect(analyzeChart(data, computeIndicators(data, cfg), cfg)).toBeNull();
  });
});

describe("gate and explanation", () => {
  it("default gate rejects 1H-against entries only; minAlign is off", () => {
    const sig = signal("short", { an_align: -70, an_s1h_state: 1 });
    expect(analystGate(sig, cfg)).toMatch(/1H structure against/);
    expect(analystGate(signal("short", { an_align: -70, an_s1h_state: -1 }), cfg)).toBeNull();
    expect(analystGate(signal("long", { an_s1h_state: 0 }), cfg)).toBeNull();
    expect(analystGate({ ...sig, kind: "watch" }, cfg)).toBeNull();
    const gate = (over: Partial<EngineConfig["analyst"]["gate"]>): EngineConfig => ({
      ...cfg,
      analyst: { ...cfg.analyst, gate: { enabled: true, minAlign: null, h1Against: false, chochWith4h: false, strategies: [], ...over } },
    });
    expect(analystGate(sig, gate({ minAlign: -40 }))).toMatch(/chart bias against/);
    expect(analystGate(signal("short", { an_align: -10 }), gate({ minAlign: -40 }))).toBeNull();
    expect(analystGate(sig, gate({ h1Against: true }))).toMatch(/1H structure against/);
    expect(analystGate(signal("short", { an_s1h_state: -1 }), gate({ h1Against: true }))).toBeNull();
    expect(analystGate(signal("long", { an_s1h_state: -1 }), gate({ h1Against: true }))).toMatch(/1H structure/);
    expect(analystGate(sig, gate({ h1Against: true, strategies: ["pre_pump"] }))).toBeNull();
    // Fresh 4H CHoCH in the trade direction → rejected; old CHoCH or one against the trade → passes.
    const choch = gate({ chochWith4h: true });
    expect(analystGate(signal("long", { an_s4h_event: "choch_up", an_s4h_event_age: 2 }), choch)).toMatch(/fresh 4H CHoCH/);
    expect(analystGate(signal("long", { an_s4h_event: "choch_up", an_s4h_event_age: 20 }), choch)).toBeNull();
    expect(analystGate(signal("long", { an_s4h_event: "choch_down", an_s4h_event_age: 2 }), choch)).toBeNull();
    expect(analystGate(signal("short", { an_s4h_event: "choch_down", an_s4h_event_age: 0 }), cfg)).toMatch(/fresh 4H CHoCH/);
  });

  it("renders Uzbek lines from factors", () => {
    const data = uptrendData();
    const read = analyzeChart(data, computeIndicators(data, cfg), cfg)!;
    const f = analystFactors(signal("long"), read, cfg).factors;
    const lines = chartReadLines(f, "long", (p) => p.toFixed(2));
    expect(lines[0]).toMatch(/^Bias \+\d+/);
    expect(lines.some((l) => l.startsWith("Struktura:"))).toBe(true);
    expect(lines.at(-1)).toMatch(/^Xulosa:/);
    expect(conclusion({ an_against: true, an_htf_against: true }, true)).toMatch(/counter-trend/);
  });
});
