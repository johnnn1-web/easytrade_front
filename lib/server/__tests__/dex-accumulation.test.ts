import { analyzeEntry } from "../dex/analysis";
import { evaluateAccumulation, newWatch, observe, watchPrefilter, type WatchState } from "../dex/strategies/accumulation";
import { formatDexSignal } from "../dex/telegram-format";
import type { Candle, DexPair, DexSafety } from "../dex/types";

const NOW = Date.UTC(2026, 11, 2, 12);
const MIN = 60_000;
const H = 60 * MIN;

/** A coin 2 days old, flat over 6h with buyers ahead of sellers — a basing / accumulation profile. */
function basing(over: Partial<DexPair> = {}): DexPair {
  return {
    mint: "AccMint",
    symbol: "ACC",
    name: "Acc",
    pairAddress: "AccPair",
    dexId: "pumpswap",
    url: "https://dexscreener.com/solana/accpair",
    priceUsd: 0.001,
    liquidityUsd: 80_000,
    fdv: 900_000,
    marketCap: 900_000,
    pairCreatedAt: NOW - 48 * H,
    txns: { m5: { buys: 20, sells: 15 }, h1: { buys: 300, sells: 240 }, h6: { buys: 1_500, sells: 1_200 }, h24: { buys: 5_000, sells: 4_800 } },
    volume: { m5: 3_000, h1: 36_000, h6: 200_000, h24: 800_000 },
    priceChange: { m5: 0.5, h1: 2, h6: -5, h24: -20 },
    boosts: 0,
    ...over,
  };
}

/** Watched since `addedMinAgo` with an observed range 0.00095–0.00105 (≈10.5%). */
function watched(addedMinAgo = 120, over: Partial<WatchState> = {}): WatchState {
  return {
    ...newWatch(basing(), NOW - addedMinAgo * MIN, 1_000),
    rangeHigh: 0.00105,
    rangeLow: 0.00095,
    obs: 100,
    buyObs: 70,
    ...over,
  };
}

/** Breakout pair: price above the range, 5m volume spike, buyers in control. */
const breakout = (over: Partial<DexPair> = {}) =>
  basing({
    priceUsd: 0.00112,
    volume: { m5: 15_000, h1: 40_000, h6: 210_000, h24: 820_000 },
    txns: { ...basing().txns, m5: { buys: 90, sells: 40 } },
    priceChange: { m5: 8, h1: 9, h6: 6, h24: -12 },
    ...over,
  });

/** 5m candles: a flat base (0.00095–0.00105) for `baseN` candles, then one green breakout candle on volume. */
function chart(opts: { baseN?: number; baseHigh?: number; breakoutClose?: number; breakoutVol?: number; green?: boolean } = {}): Candle[] {
  const { baseN = 40, baseHigh = 0.00105, breakoutClose = 0.00112, breakoutVol = 20_000, green = true } = opts;
  const start = (NOW - (baseN + 1) * 5 * MIN) / 1000;
  const out: Candle[] = [];
  for (let i = 0; i < baseN; i++) {
    const mid = 0.001 + (i % 2 ? 0.00002 : -0.00002);
    out.push({ t: start + i * 300, o: mid, h: i === baseN - 5 ? baseHigh : mid + 0.00003, l: i === 7 ? 0.00095 : mid - 0.00003, c: mid, v: 3_000 });
  }
  const o = 0.00104;
  out.push({ t: start + baseN * 300, o: green ? o : breakoutClose + 0.00001, h: breakoutClose + 0.000005, l: o - 0.000005, c: breakoutClose, v: breakoutVol });
  return out;
}

describe("accumulation — watch prefilter", () => {
  it("accepts an older, flat coin with buyers absorbing", () => {
    expect(watchPrefilter(basing(), NOW)).toEqual({ ok: true });
  });

  it("rejects young, moving, sold-into or dead coins", () => {
    expect(watchPrefilter(basing({ pairCreatedAt: NOW - 1 * H }), NOW)).toEqual({ ok: false, reason: "juda yangi (baza yo'q)" });
    expect(watchPrefilter(basing({ priceChange: { ...basing().priceChange, h6: 60 } }), NOW)).toEqual({ ok: false, reason: "6h yonboshlamayapti" });
    expect(watchPrefilter(basing({ txns: { ...basing().txns, h6: { buys: 1_000, sells: 1_200 } } }), NOW)).toEqual({ ok: false, reason: "6h xaridorlar ustun emas" });
    expect(watchPrefilter(basing({ txns: { ...basing().txns, h6: { buys: 60, sells: 40 } } }), NOW)).toEqual({ ok: false, reason: "6h savdo kam (o'lik)" });
    expect(watchPrefilter(basing({ liquidityUsd: 5_000 }), NOW)).toEqual({ ok: false, reason: "likvidlik past" });
  });
});

describe("accumulation — observe", () => {
  it("extends the range while price stays inside, no trigger", () => {
    const o = observe(watched(), basing({ priceUsd: 0.00106 }), NOW);
    expect(o.drop).toBeNull();
    expect(o.trigger.ok).toBe(false);
    expect(o.state.rangeHigh).toBeCloseTo(0.00106);
    expect(o.state.obs).toBe(101);
  });

  it("waits out the minimum watch time", () => {
    const o = observe(watched(20), breakout(), NOW);
    expect(o.trigger).toEqual({ ok: false, reason: "hali kuzatilmoqda" });
  });

  it("triggers on a break above the range with a volume spike and buyers, keeping the pre-break range", () => {
    const o = observe(watched(), breakout(), NOW);
    expect(o.trigger).toEqual({ ok: true });
    expect(o.state.rangeHigh).toBeCloseTo(0.00105);
  });

  it("does not trigger without volume or buyers, or when the range was not tight", () => {
    expect(observe(watched(), breakout({ volume: { ...breakout().volume, m5: 2_000 } }), NOW).trigger).toEqual({ ok: false, reason: "breakoutda hajm yo'q" });
    expect(observe(watched(), breakout({ txns: { ...breakout().txns, m5: { buys: 40, sells: 50 } } }), NOW).trigger).toEqual({ ok: false, reason: "breakoutda xaridorlar kam" });
    expect(observe(watched(120, { rangeHigh: 0.0015 }), breakout({ priceUsd: 0.0016 }), NOW).trigger).toEqual({ ok: false, reason: "diapazon keng (yig'ilish emas)" });
    expect(observe(watched(120, { buyObs: 30 }), breakout(), NOW).trigger).toEqual({ ok: false, reason: "kuzatuvda xaridorlar ustun emas" });
  });

  it("drops on breakdown, drained liquidity and timeout", () => {
    expect(observe(watched(), basing({ priceUsd: 0.0009 }), NOW).drop).toBe("baza pastga yorildi");
    expect(observe(watched(), basing({ liquidityUsd: 30_000 }), NOW).drop).toBe("likvidlik ketdi");
    expect(observe(watched(49 * 60), basing(), NOW).drop).toBe("kuzatuv muddati tugadi");
  });
});

describe("accumulation — candle confirmation", () => {
  it("confirms a tight base and a breakout close on volume; reports holder growth", () => {
    const r = evaluateAccumulation(watched(), breakout(), chart(), NOW, 1_150);
    if (!r.ok) throw new Error(r.reason);
    expect(r.detection.strategy).toBe("accumulation");
    expect(r.detection.breakoutLevel).toBeCloseTo(0.00105);
    expect(r.detection.reasons.join(" ")).toContain("Holderlar 1000 → 1150");
  });

  it("rejects a wide base, a weak or red breakout candle, and shrinking holders", () => {
    expect(evaluateAccumulation(watched(), breakout(), chart({ baseHigh: 0.0016 }), NOW, null)).toMatchObject({ ok: false, reason: expect.stringContaining("baza keng") });
    expect(evaluateAccumulation(watched(), breakout(), chart({ breakoutVol: 4_000 }), NOW, null)).toMatchObject({ ok: false, reason: expect.stringContaining("hajmi kichik") });
    expect(evaluateAccumulation(watched(), breakout(), chart({ green: false }), NOW, null)).toMatchObject({ ok: false, reason: "breakout shami yashil emas" });
    expect(evaluateAccumulation(watched(), breakout(), chart({ breakoutClose: 0.00104 }), NOW, null)).toMatchObject({ ok: false, reason: expect.stringContaining("yopilmadi") });
    expect(evaluateAccumulation(watched(), breakout(), chart(), NOW, 900)).toMatchObject({ ok: false, reason: expect.stringContaining("holderlar kamaydi") });
  });

  it("feeds the chart analysis (base high = retest support) and the Telegram text", () => {
    const candles = chart();
    const r = evaluateAccumulation(watched(), breakout(), candles, NOW, 1_150);
    if (!r.ok) throw new Error(r.reason);
    const a = analyzeEntry(r.detection, candles, 0.00112, 5);
    if (!a.ok) throw new Error(a.reason);
    expect(a.plan.stopLoss).toBeLessThan(0.00105);
    const safety = { ok: true, level: "green", mintAuthority: false, freezeAuthority: false, lpLockedPct: 100, top10Pct: 20, maxHolderPct: 3, insiderPct: 2, creatorPct: 0, transferFeePct: 0, rugged: false, holders: 1_150, launchpad: null, dangers: [], warnings: [], failReasons: [] } as DexSafety;
    const text = formatDexSignal(breakout(), r.detection, a.plan, safety, NOW);
    expect(text).toContain("ACCUMULATION BREAKOUT");
    expect(text).toContain("Yig'ilish:");
  });
});
