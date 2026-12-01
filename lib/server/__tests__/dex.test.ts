import { DEX_CONFIG } from "../dex/config";
import { advanceTrade, type LiveTrade } from "../dex/lifecycle";
import { normalizePair } from "../dex/providers/dexscreener";
import { evaluateSafety, type RugReport } from "../dex/safety";
import { evaluateNewLaunch } from "../dex/strategies/new-launch";
import { evaluateTrendMomentum, trendPrefilter } from "../dex/strategies/trend-momentum";
import { analyzeEntry, atr, lastSwingLow, vwap } from "../dex/analysis";
import type { Candle, DexDetection, DexPair } from "../dex/types";

const NOW = Date.UTC(2026, 11, 1, 12);
const MIN = 60_000;

function pair(over: Partial<DexPair> = {}): DexPair {
  return {
    mint: "Mint111",
    symbol: "TEST",
    name: "Test",
    pairAddress: "Pair111",
    dexId: "pumpswap",
    url: "https://dexscreener.com/solana/pair111",
    priceUsd: 0.001,
    liquidityUsd: 60_000,
    fdv: 800_000,
    marketCap: 800_000,
    pairCreatedAt: NOW - 120 * MIN,
    txns: { m5: { buys: 60, sells: 30 }, h1: { buys: 500, sells: 400 } },
    volume: { m5: 30_000, h1: 200_000, h6: 600_000, h24: 900_000 },
    priceChange: { m5: 5, h1: 40, h6: 80, h24: 120 },
    boosts: 0,
    ...over,
  };
}

describe("normalizePair", () => {
  it("parses strings and fills missing windows with 0", () => {
    const p = normalizePair({
      chainId: "solana",
      dexId: "raydium",
      url: "u",
      pairAddress: "P",
      baseToken: { address: "M", name: "N", symbol: "S" },
      priceUsd: "0.00005385",
      txns: { m5: { buys: 8, sells: 4 } },
      volume: { h24: 88081 },
      liquidity: { usd: 19687 },
    });
    expect(p.priceUsd).toBeCloseTo(0.00005385);
    expect(p.txns.h1).toEqual({ buys: 0, sells: 0 });
    expect(p.volume.m5).toBe(0);
    expect(p.pairCreatedAt).toBeNull();
  });
});

describe("new launch", () => {
  it("detects a fresh pair with flow (levels come from the chart analysis)", () => {
    const r = evaluateNewLaunch(pair(), NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.detection.strategy).toBe("new_launch");
    expect(r.detection.timeStopH).toBe(DEX_CONFIG.newLaunch.timeStopH);
    expect(r.detection.reasons.length).toBeGreaterThan(0);
  });

  it.each([
    ["juda yangi", { pairCreatedAt: NOW - 5 * MIN }],
    ["yoshi > 24h", { pairCreatedAt: NOW - 25 * 60 * MIN }],
    ["likvidlik past", { liquidityUsd: 5_000 }],
    ["FDV diapazondan tashqari", { fdv: 20_000_000 }],
    ["5m hajm past", { volume: { m5: 2_000, h1: 1, h6: 1, h24: 1 } }],
    ["B/S past", { txns: { m5: { buys: 30, sells: 30 }, h1: { buys: 1, sells: 1 } } }],
    ["1h juda vertikal (chase)", { priceChange: { m5: 5, h1: 450, h6: 0, h24: 0 } }],
    ["5m narx tushyapti", { priceChange: { m5: -1, h1: 20, h6: 0, h24: 0 } }],
  ] as [string, Partial<DexPair>][])("rejects: %s", (reason, over) => {
    expect(evaluateNewLaunch(pair(over), NOW)).toEqual({ ok: false, reason });
  });
});

function candles(n: number, breakout: { c: number; l: number; v: number } | null): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < n; i++) out.push({ t: i * 300, o: 1, h: 1.02, l: 0.98, c: 1, v: 1_000 });
  if (breakout) out.push({ t: n * 300, o: 1, h: breakout.c, l: breakout.l, c: breakout.c, v: breakout.v });
  return out;
}

describe("trend momentum", () => {
  const old = pair({ pairCreatedAt: NOW - 72 * 60 * MIN, liquidityUsd: 300_000, priceUsd: 1.06, volume: { m5: 20_000, h1: 60_000, h6: 0, h24: 2_000_000 } });

  it("prefilter passes an old liquid pair with 5m volume above its hourly pace", () => {
    expect(trendPrefilter(old, NOW)).toEqual({ ok: true });
    expect(trendPrefilter({ ...old, liquidityUsd: 50_000 }, NOW)).toEqual({ ok: false, reason: "likvidlik past" });
  });

  it("detects a 4h-high close on 3x volume and hands over the broken level", () => {
    const r = evaluateTrendMomentum(candles(48, { c: 1.05, l: 0.99, v: 4_000 }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.detection.breakoutLevel).toBeCloseTo(1.02);
    expect(r.detection.score).toBeCloseTo(4);
  });

  it("rejects without breakout, on weak volume or too few candles", () => {
    expect(evaluateTrendMomentum(candles(48, { c: 1.01, l: 0.99, v: 9_000 }))).toEqual({ ok: false, reason: "4h cho'qqi yorilmagan" });
    expect(evaluateTrendMomentum(candles(48, { c: 1.05, l: 0.99, v: 2_000 }))).toEqual({ ok: false, reason: "breakout hajmi past" });
    expect(evaluateTrendMomentum(candles(10, null))).toEqual({ ok: false, reason: "shamlar yetarli emas" });
  });
});

/**
 * 30 flat candles around 1.00 (TR 0.02 → ATR 0.02, VWAP ≈ 1.002), a previous top at `top`
 * (candle 10) and a swing low at 0.97 (candle 25).
 */
function chart(top = 1.2, lastCandle?: Partial<Candle>): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < 30; i++) out.push({ t: i * 60, o: 1, h: 1.01, l: 0.99, c: 1, v: 1_000 });
  out[10] = { ...out[10]!, h: top };
  out[25] = { ...out[25]!, l: 0.97 };
  if (lastCandle) out[29] = { ...out[29]!, ...lastCandle };
  return out;
}

const det = (over: Partial<DexDetection> = {}): DexDetection => ({
  strategy: "new_launch",
  timeStopH: 6,
  maxTop10Pct: 30,
  score: 1,
  reasons: [],
  ...over,
});

describe("chart analysis", () => {
  it("helpers: ATR, VWAP and the last swing low", () => {
    const c = chart();
    expect(atr(c, 14)).toBeCloseTo(0.02);
    expect(vwap(c)).toBeCloseTo(1.002, 3);
    expect(lastSwingLow(c, 2)).toBe(0.97);
  });

  it("enters now near the support, stop under the swing low, TP1 at the previous top", () => {
    const r = analyzeEntry(det({ strategy: "trend_momentum", maxTop10Pct: 40 }), chart(), 1.02, 1);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const p = r.plan;
    expect(p.mode).toBe("market");
    expect(p.entry).toBe(1.02);
    expect(p.levels.supportKind).toBe("vwap");
    expect(p.stopLoss).toBeCloseTo(0.97 - 0.5 * 0.02);
    expect(p.tp1).toBe(1.2);
    expect(p.tp2).toBeCloseTo(1.38);
  });

  it("widens a too-tight stop to the strategy minimum", () => {
    const r = analyzeEntry(det(), chart(), 1.02, 1);
    expect(r.ok && r.plan.stopLoss).toBeCloseTo(1.02 * (1 - DEX_CONFIG.analysis.risk.new_launch.minPct / 100));
  });

  it("waits for a pullback when the price is stretched above the support", () => {
    const r = analyzeEntry(det(), chart(), 1.06, 1);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.mode).toBe("zone");
    expect(r.plan.zoneLow).toBeCloseTo(r.plan.levels.vwap);
    expect(r.plan.zoneHigh).toBeCloseTo(r.plan.levels.vwap + DEX_CONFIG.analysis.zoneWidthAtr * 0.02);
    expect(r.plan.entry).toBeLessThan(1.06);
    expect(r.plan.validMin).toBe(DEX_CONFIG.analysis.zoneValidMin.new_launch);
  });

  it("uses the broken level as support for a retest", () => {
    const r = analyzeEntry(det({ strategy: "trend_momentum", breakoutLevel: 1.01 }), chart(), 1.02, 5);
    expect(r.ok && r.plan.levels.supportKind).toBe("breakout");
  });

  it.each([
    ["narx VWAP ostida (sotuvchilar ustun)", chart(), 0.995],
    ["oxirgi shamda uzun yuqori wick (rad etish)", chart(1.2, { o: 1, h: 1.1, l: 0.99, c: 0.995 }), 1.02],
  ] as [string, Candle[], number][])("rejects: %s", (reason, c, price) => {
    expect(analyzeEntry(det(), c, price, 1)).toEqual({ ok: false, reason });
  });

  it("rejects a chase, a top that is too close and a thin chart", () => {
    const chase = analyzeEntry(det(), chart(), 1.15, 1);
    expect(!chase.ok && chase.reason).toMatch(/supportdan juda uzoq/);
    const close = analyzeEntry(det(), chart(1.04), 1.02, 1);
    expect(!close.ok && close.reason).toMatch(/oldingi cho'qqigacha joy kam/);
    expect(analyzeEntry(det(), chart().slice(0, 10), 1.02, 1)).toEqual({ ok: false, reason: "grafik yetarli emas" });
  });
});

describe("safety", () => {
  const clean: RugReport = {
    mintAuthority: null,
    freezeAuthority: null,
    rugged: false,
    risks: [],
    totalHolders: 5000,
    topHolders: [
      { address: "vault", owner: "PoolA", pct: 40 },
      ...Array.from({ length: 12 }, (_, i) => ({ address: `h${i}`, owner: `o${i}`, pct: 1.5 })),
    ],
    knownAccounts: { PoolA: { type: "AMM" } },
    markets: [
      { pubkey: "PoolA", lp: { lpLockedPct: 100, quoteUSD: 50_000, baseUSD: 50_000 } },
      { pubkey: "PoolB", lp: { lpLockedPct: 0, quoteUSD: 1_000, baseUSD: 1_000 } },
    ],
  };

  it("passes a clean token, ignoring the AMM pool holder and smaller markets", () => {
    const s = evaluateSafety(clean, 30);
    expect(s.ok).toBe(true);
    expect(s.level).toBe("green");
    expect(s.top10Pct).toBeCloseTo(15);
    expect(s.lpLockedPct).toBe(100);
  });

  it("fails on mint authority, unlocked LP and concentrated holders", () => {
    const s = evaluateSafety(
      {
        ...clean,
        mintAuthority: "abc",
        markets: [{ pubkey: "PoolA", lp: { lpLockedPct: 20, quoteUSD: 1, baseUSD: 1 } }],
        topHolders: [{ address: "x", owner: "whale", pct: 45 }],
        risks: [{ name: "Mint Authority still enabled", level: "danger" }, { name: "Single holder ownership", level: "danger" }],
      },
      30,
    );
    expect(s.ok).toBe(false);
    expect(s.level).toBe("red");
    expect(s.failReasons).toEqual(["mint authority bor", "LP lock 20%", "top10 45%", "Single holder ownership"]);
  });

  it("is yellow when ok but with warnings", () => {
    const s = evaluateSafety({ ...clean, risks: [{ name: "Mutable metadata", level: "warn" }] }, 30);
    expect(s.ok).toBe(true);
    expect(s.level).toBe("yellow");
  });
});

describe("lifecycle", () => {
  const t0 = new Date(NOW);
  const trade = (over: Partial<LiveTrade> = {}): LiveTrade => ({
    status: "open",
    entry: 1,
    stopLoss: 0.75,
    tp1: 1.4,
    tp2: 2,
    zoneHigh: null,
    fillBy: null,
    entryLiquidityUsd: 100_000,
    createdAt: t0,
    timeStopAt: new Date(NOW + 6 * 3_600_000),
    realizedPct: 0,
    maxUpPct: 0,
    maxDownPct: 0,
    ...over,
  });

  it("stays open and tracks excursions", () => {
    const u = advanceTrade(trade(), 1.1, 100_000, t0);
    expect(u.status).toBe("open");
    expect(u.events).toEqual([]);
    expect(u.maxUpPct).toBeCloseTo(10);
  });

  it("stops at the observed price (gap below SL)", () => {
    const u = advanceTrade(trade(), 0.6, 100_000, t0);
    expect(u.status).toBe("sl");
    expect(u.resultPct).toBeCloseTo(-40);
    expect(u.resultR).toBeCloseTo(-40 / 25);
  });

  it("takes half at TP1, then BE closes the rest at entry", () => {
    const a = advanceTrade(trade(), 1.5, 100_000, t0);
    expect(a.status).toBe("tp1");
    expect(a.realizedPct).toBeCloseTo(20);
    const b = advanceTrade(trade({ status: "tp1", realizedPct: a.realizedPct }), 0.95, 100_000, t0);
    expect(b.status).toBe("be");
    expect(b.resultPct).toBeCloseTo(20 - 2.5);
  });

  it("TP1 and TP2 in one tick", () => {
    const u = advanceTrade(trade(), 2.5, 100_000, t0);
    expect(u.events).toEqual(["tp1", "tp2"]);
    expect(u.resultPct).toBeCloseTo(20 + 50);
    expect(u.resultR).toBeCloseTo(70 / 25);
  });

  it("closes as RUG when liquidity halves", () => {
    const u = advanceTrade(trade(), 0.9, 40_000, t0);
    expect(u.status).toBe("rug");
    expect(u.resultPct).toBeCloseTo(-10);
  });

  it("time stop at the current price; unknown liquidity never triggers RUG", () => {
    const u = advanceTrade(trade(), 1.05, null, new Date(NOW + 7 * 3_600_000));
    expect(u.status).toBe("timeout");
    expect(u.resultPct).toBeCloseTo(5);
  });

  it("zone order fills when the price trades into the zone, then manages the trade from the fill", () => {
    const pending = trade({ status: "pending", entry: 1, zoneHigh: 1.02, fillBy: new Date(NOW + 45 * MIN) });
    expect(advanceTrade(pending, 1.1, 100_000, t0).events).toEqual([]);
    const u = advanceTrade(pending, 1.01, 100_000, t0);
    expect(u.status).toBe("open");
    expect(u.fillPrice).toBe(1.01);
    expect(u.events).toEqual(["filled"]);
  });

  it("zone order expires on time or when the stop breaks first", () => {
    const pending = trade({ status: "pending", entry: 1, zoneHigh: 1.02, fillBy: new Date(NOW + 45 * MIN) });
    expect(advanceTrade(pending, 1.2, 100_000, new Date(NOW + 46 * MIN)).status).toBe("expired");
    const gap = advanceTrade(pending, 0.7, 100_000, t0);
    expect(gap.status).toBe("expired");
    expect(gap.resultPct).toBeNull();
  });

  it("ignores closed trades", () => {
    expect(advanceTrade(trade({ status: "sl" }), 3, 1, t0).events).toEqual([]);
  });
});
