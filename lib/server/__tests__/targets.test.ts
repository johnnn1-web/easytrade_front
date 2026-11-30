import { ENGINE_CONFIG, isSilentGroup, type EngineConfig } from "../signal-engine/config";
import { applyTelegramToggles } from "../signal-engine/strategy-toggles";
import type { Indicators } from "../signal-engine/indicators";
import { applyTargets, clusterLevels, orderBlocks, roundLevels } from "../signal-engine/targets";
import type { MarketData, Signal } from "../signal-engine/types";
import type { Candle } from "../types/index";

const H1 = 3_600_000;
const T0 = Date.UTC(2026, 5, 1);

function bar(i: number, o: number, h: number, l: number, c: number, step = H1): Candle {
  const openTime = T0 + i * step;
  return { openTime, closeTime: openTime + step - 1, open: o, high: h, low: l, close: c, volume: 100, takerBuyVolume: 50 };
}

describe("roundLevels", () => {
  it("uses half-decade steps", () => {
    expect(roundLevels(183, 0.5, "long")).toEqual([200, 250, 300]);
    expect(roundLevels(183, 0.5, "short")).toEqual([150, 100, 50]);
    expect(roundLevels(95_000, 0.5, "long")[0]).toBe(100_000);
  });
});

describe("clusterLevels", () => {
  const strength = ENGINE_CONFIG.targets.strength;
  it("merges neighbours, keeps the nearest edge, sorts by distance", () => {
    const c = clusterLevels(
      [
        { price: 110, source: "swing1h" },
        { price: 105.1, source: "pd" },
        { price: 105, source: "swing1h" },
      ],
      "long",
      100,
      0.5,
      strength,
    );
    expect(c.map((x) => x.price)).toEqual([105, 110]);
    // pd (2) + swing1h → same family, no bonus
    expect(c[0]!.strength).toBe(2);
  });
  it("adds +1 for independent evidence (round number on a daily high)", () => {
    const c = clusterLevels([{ price: 105, source: "pd" }, { price: 105, source: "round" }], "long", 100, 0.5, strength);
    expect(c[0]!.strength).toBe(3);
  });
  it("short side sorts downward", () => {
    const c = clusterLevels([{ price: 90, source: "pd" }, { price: 95, source: "swing1h" }], "short", 100, 0.5, strength);
    expect(c.map((x) => x.price)).toEqual([95, 90]);
  });
});

describe("orderBlocks", () => {
  it("finds an unmitigated supply block above price for a long", () => {
    const c: Candle[] = [bar(0, 100, 101, 99, 100), bar(1, 100, 103, 100, 102.5), bar(2, 102.5, 102.6, 96, 96.5), bar(3, 96.5, 97, 95, 96)];
    const atr = [2, 2, 2, 2];
    expect(orderBlocks(c, atr, 10, 1.5, "long", 97)).toEqual([100]);
    // Price came back into the block → mitigated.
    const back = [...c, bar(4, 96, 100.5, 95.5, 98)];
    expect(orderBlocks(back, [...atr, 2], 10, 1.5, "long", 97)).toEqual([]);
  });
});

describe("applyTargets", () => {
  // 1H candles drifting in 99..101, one swing high at 104 (strength 1) and a PDH-like weekly level is absent.
  const c1h: Candle[] = Array.from({ length: 60 }, (_, i) => bar(i, 100, 101, 99, 100));
  c1h[50] = bar(50, 100, 104, 99, 100);
  const ind = {
    h1: { atr: c1h.map(() => 2), swingHighs: [{ index: 50, price: 104 }], swingLows: [], emaBandFast: [], emaBandSlow: [] },
    m15: { atr: [1], swingHighs: [], swingLows: [] },
    h4: {},
  } as unknown as Indicators;
  const data = { symbol: "T", now: T0 + 60 * H1, price: 100, c4h: [], c1h, c15m: [bar(0, 100, 100, 100, 100, 900_000)], c5m: [], oi: [], funding: null, volume24hUsd: 0, btc1h: [] } as unknown as MarketData;
  const sig: Signal = {
    symbol: "T",
    direction: "long",
    strategy: "trend_pullback",
    kind: "entry",
    entryZoneLow: 99.5,
    entryZoneHigh: 100.5,
    stopLoss: 98,
    tp1: 102,
    tp2: 104.5,
    confidence: 50,
    triggerTime: 0,
    expiresAt: 0,
    invalidation: null,
    reasons: [],
    factors: {},
  };
  const cfg = (mode: "fixed" | "structure", path = false, minStrength = 1): EngineConfig => ({
    ...ENGINE_CONFIG,
    targets: { ...ENGINE_CONFIG.targets, mode, byStrategy: {}, roundStepFrac: 0, pathFilter: { enabled: path, minRoomR: 1, minStrength } },
  });

  it("fixed mode leaves levels alone but records room", () => {
    const r = applyTargets(sig, data, ind, cfg("fixed", false, 1));
    expect(r.signal.tp1).toBe(102);
    expect(r.factors.tgt_room_r).toBeCloseTo(2, 3); // (104 − 100) / 2
    expect(r.factors.tgt_open_sky).toBe(false);
    expect(r.blocked).toBeNull();
  });

  it("open sky when no strong level is ahead", () => {
    const r = applyTargets(sig, data, ind, cfg("fixed", false, 2)); // the 1H swing is only strength 1
    expect(r.factors.tgt_open_sky).toBe(true);
    expect(r.factors.tgt_room_r).toBeNull();
  });

  it("structure mode moves TP1 just before the swing high", () => {
    const r = applyTargets(sig, data, ind, cfg("structure"));
    expect(r.signal.tp1).toBeCloseTo(104 - 0.1 * 1, 6);
    expect(r.signal.stopLoss).toBe(98);
    expect(r.signal.tp2).toBeGreaterThan(r.signal.tp1!);
  });

  it("path filter blocks when a strong level sits closer than minRoomR", () => {
    const tight = { ...sig, stopLoss: 92 }; // risk 8 → swing at 0.5R
    const r = applyTargets(tight, data, ind, cfg("fixed", true, 1));
    expect(r.blocked).toMatch(/0\.50R/);
    expect(r.factors.tgt_path_blocked).toBe(true);
  });
});

describe("silent strategies", () => {
  it("liquidity sweep is silent by default; a group with another strategy is not", () => {
    expect(isSilentGroup(ENGINE_CONFIG, ["liquidity_sweep"])).toBe(true);
    expect(isSilentGroup(ENGINE_CONFIG, ["liquidity_sweep", "trend_pullback"])).toBe(false);
    expect(isSilentGroup(ENGINE_CONFIG, [])).toBe(false);
  });
  it("website override flips it", () => {
    const on = applyTelegramToggles(ENGINE_CONFIG, { liquidity_sweep: true, bogus: false });
    expect(isSilentGroup(on, ["liquidity_sweep"])).toBe(false);
    const off = applyTelegramToggles(ENGINE_CONFIG, { trend_pullback: false });
    expect(isSilentGroup(off, ["trend_pullback"])).toBe(true);
    expect(applyTelegramToggles(ENGINE_CONFIG, { liquidity_sweep: false })).toBe(ENGINE_CONFIG);
  });
});
