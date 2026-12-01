import { DEX_CONFIG } from "../dex/config";
import { advanceTrade, type LiveTrade } from "../dex/lifecycle";
import { normalizePair } from "../dex/providers/dexscreener";
import { evaluateSafety, type RugReport } from "../dex/safety";
import { evaluateFirstPullback, pullbackPrefilter } from "../dex/strategies/first-pullback";
import { flowCheck } from "../dex/strategies/flow";
import { evaluateMigrationFlush, migrationPrefilter } from "../dex/strategies/migration";
import { parseGraduates } from "../dex/providers/pumpfun";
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
    txns: { m5: { buys: 60, sells: 30 }, h1: { buys: 500, sells: 400 }, h6: { buys: 2_000, sells: 1_600 }, h24: { buys: 3_000, sells: 2_500 } },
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
    expect(s.failReasons).toEqual(["mint authority bor", "LP lock 20%", "top10 45%", "bitta holder 45%"]);
  });

  it("is yellow when ok but with warnings", () => {
    const s = evaluateSafety({ ...clean, risks: [{ name: "Mutable metadata", level: "warn" }] }, 30);
    expect(s.ok).toBe(true);
    expect(s.level).toBe("yellow");
  });

  it("judges insider networks by the supply they still hold, not by their count", () => {
    const supply = 1_000_000;
    const few = evaluateSafety({ ...clean, token: { supply }, insiderNetworks: [{ size: 48, currentHolding: 30_000 }] }, 30);
    expect(few.ok).toBe(true);
    expect(few.insiderPct).toBeCloseTo(3);
    const warn = evaluateSafety({ ...clean, token: { supply }, insiderNetworks: [{ size: 5, currentHolding: 150_000 }] }, 30);
    expect(warn.ok).toBe(true);
    expect(warn.level).toBe("yellow");
    expect(warn.warnings).toContain("insiderlar 15%");
    const bundled = evaluateSafety({ ...clean, token: { supply }, insiderNetworks: [{ size: 3, currentHolding: 150_000 }, { size: 9, currentHolding: 100_000 }] }, 30);
    expect(bundled.ok).toBe(false);
    expect(bundled.failReasons).toEqual(["insiderlar 25%"]);
  });

  it("fails a single large holder and transfer-tax tokens; warns on a large dev bag", () => {
    const whale = evaluateSafety({ ...clean, topHolders: [...clean.topHolders!, { address: "w", owner: "whale", pct: 12 }] }, 60);
    expect(whale.failReasons).toEqual(["bitta holder 12%"]);
    expect(evaluateSafety({ ...clean, transferFee: { pct: 5 } }, 30).failReasons).toEqual(["transfer solig'i 5%"]);
    const dev = evaluateSafety({ ...clean, token: { supply: 100 }, creatorBalance: 8 }, 30);
    expect(dev.ok).toBe(true);
    expect(dev.creatorPct).toBeCloseTo(8);
    expect(dev.warnings).toContain("dev 8%");
  });

  it("old cached reports without the new fields still evaluate (unknowns are null)", () => {
    const s = evaluateSafety(clean, 30);
    expect(s.insiderPct).toBeNull();
    expect(s.creatorPct).toBeNull();
    expect(s.transferFeePct).toBe(0);
  });
});

describe("organic flow", () => {
  it("passes normal flow", () => {
    expect(flowCheck(pair(), NOW)).toEqual({ ok: true });
  });

  it("rejects too few trades, bot dust and a few whales", () => {
    expect(flowCheck(pair({ txns: { ...pair().txns, h1: { buys: 20, sells: 10 } } }), NOW)).toEqual({ ok: false, reason: "1h savdolar kam" });
    expect(flowCheck(pair({ volume: { ...pair().volume, h1: 9_000 } }), NOW)).toEqual({ ok: false, reason: "o'rtacha savdo juda kichik (bot)" });
    // 80 trades averaging $5k.
    const whales = pair({ txns: { ...pair().txns, h1: { buys: 50, sells: 30 } }, volume: { ...pair().volume, h1: 400_000 } });
    expect(flowCheck(whales, NOW)).toEqual({ ok: false, reason: "bir nechta kit savdosi" });
  });

  it("flags circular volume only on pairs with 24h of history", () => {
    const washy = { liquidityUsd: 10_000, volume: { ...pair().volume, h24: 1_000_000 } };
    expect(flowCheck(pair(washy), NOW)).toEqual({ ok: true });
    expect(flowCheck(pair({ ...washy, pairCreatedAt: NOW - 30 * 60 * MIN }), NOW)).toEqual({ ok: false, reason: "hajm/likvidlik juda yuqori (wash?)" });
  });
});

/**
 * Pump from 1.0 to 2.0 over 10 candles on heavy volume, then a pullback to `pbLow` on light volume,
 * then a green higher-low candle closing at `lastClose`.
 */
function pumpChart(opts: { pbLow?: number; pbVol?: number; lastClose?: number; lastLow?: number } = {}): Candle[] {
  const { pbLow = 1.5, pbVol = 2_000, lastClose = 1.6, lastLow = 1.55 } = opts;
  const out: Candle[] = [];
  for (let i = 0; i < 10; i++) out.push({ t: i * 60, o: 1, h: 1.02, l: 0.98, c: 1, v: 1_000 });
  out[5] = { ...out[5]!, l: 1 }; // impulse low stays 0.98 elsewhere
  for (let i = 0; i < 10; i++) {
    const p = 1 + (i + 1) * 0.1;
    out.push({ t: (10 + i) * 60, o: p - 0.1, h: p, l: p - 0.1, c: p, v: 10_000 });
  }
  // Pullback: 2.0 → pbLow over 5 candles.
  for (let i = 0; i < 5; i++) {
    const hi = 2 - i * ((2 - pbLow) / 5);
    const lo = 2 - (i + 1) * ((2 - pbLow) / 5);
    out.push({ t: (20 + i) * 60, o: hi, h: hi - 0.001, l: lo, c: lo, v: pbVol });
  }
  out.push({ t: 25 * 60, o: lastLow + 0.01, h: lastClose + 0.01, l: lastLow, c: lastClose, v: 3_000 });
  return out;
}

describe("first pullback", () => {
  const pumped = pair({
    dexId: "pumpswap",
    pairCreatedAt: NOW - 3 * 60 * MIN,
    priceChange: { m5: 2, h1: 30, h6: 150, h24: 150 },
    txns: { ...pair().txns, m5: { buys: 50, sells: 30 } },
  });

  it("prefilter wants a past impulse, a calm 5m and buyers back", () => {
    expect(pullbackPrefilter(pumped, NOW)).toEqual({ ok: true });
    expect(pullbackPrefilter({ ...pumped, priceChange: { ...pumped.priceChange, h6: 40 } }, NOW)).toEqual({ ok: false, reason: "impuls yo'q" });
    expect(pullbackPrefilter({ ...pumped, priceChange: { ...pumped.priceChange, m5: 12 } }, NOW)).toEqual({ ok: false, reason: "5m yashil — pullback emas" });
    expect(pullbackPrefilter({ ...pumped, pairCreatedAt: NOW - 10 * MIN }, NOW)).toEqual({ ok: false, reason: "yoshi diapazondan tashqari" });
  });

  it("detects impulse → 50% pullback on light volume → green higher low", () => {
    const r = evaluateFirstPullback(pumped, pumpChart(), NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.detection.strategy).toBe("first_pullback");
    expect(r.detection.breakoutLevel).toBeCloseTo(2 - 0.5 * (2 - 0.98));
    expect(r.detection.reasons[0]).toContain("PumpSwap");
  });

  it("rejects a too-deep pullback, a shallow one, heavy selling and no higher low", () => {
    expect(evaluateFirstPullback(pumped, pumpChart({ pbLow: 1.15, lastLow: 1.2, lastClose: 1.25 }), NOW)).toMatchObject({ ok: false, reason: expect.stringContaining("juda chuqur") });
    expect(evaluateFirstPullback(pumped, pumpChart({ pbLow: 1.8, lastLow: 1.82, lastClose: 1.7 }), NOW)).toMatchObject({ ok: false, reason: expect.stringContaining("sayoz") });
    expect(evaluateFirstPullback(pumped, pumpChart({ pbVol: 9_000 }), NOW)).toMatchObject({ ok: false, reason: expect.stringContaining("sotuv kuchli") });
    expect(evaluateFirstPullback(pumped, pumpChart({ lastLow: 1.45 }), NOW)).toMatchObject({ ok: false, reason: "higher low hali yo'q" });
  });

  it("chart analysis accepts it below VWAP with TP1 at the impulse peak", () => {
    const candles = pumpChart();
    const r = evaluateFirstPullback(pumped, candles, NOW);
    if (!r.ok) throw new Error(r.reason);
    const a = analyzeEntry(r.detection, candles, 1.6, 1);
    if (!a.ok) throw new Error(a.reason);
    expect(a.plan.tp1).toBeCloseTo(2);
    expect(a.plan.stopLoss).toBeLessThan(1.5);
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
    trailPeak: null,
    trailPct: 25,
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

  it("takes half at TP1 and starts trailing the runner from the peak", () => {
    const a = advanceTrade(trade(), 1.5, 100_000, t0);
    expect(a.status).toBe("tp1");
    expect(a.events).toEqual(["tp1"]);
    expect(a.realizedPct).toBeCloseTo(20);
    expect(a.trailPeak).toBe(1.5);
  });

  it("BE closes the runner at entry when the trailing stop is still at entry", () => {
    // Peak 1.3 (below TP1 default) → 1.3 × 0.75 < entry → stop = entry.
    const u = advanceTrade(trade({ status: "tp1", realizedPct: 20, trailPeak: 1.3, tp1: 1.2 }), 0.98, 100_000, t0);
    expect(u.status).toBe("be");
    expect(u.resultPct).toBeCloseTo(20 - 1);
  });

  it("runner rides a big move and exits on the trailing stop (peak −25%, half above TP2)", () => {
    const base = trade({ status: "tp1", realizedPct: 20, trailPeak: 1.5 });
    const up = advanceTrade(base, 1.8, 100_000, t0);
    expect(up.status).toBe("tp1");
    expect(up.trailPeak).toBe(1.8);
    // Below TP2: stop = 1.8 × 0.75 = 1.35.
    expect(advanceTrade({ ...base, trailPeak: 1.8 }, 1.4, 100_000, t0).status).toBe("tp1");
    const out = advanceTrade({ ...base, trailPeak: 1.8 }, 1.34, 100_000, t0);
    expect(out.status).toBe("trail");
    expect(out.resultPct).toBeCloseTo(20 + 17);
    expect(out.resultR).toBeCloseTo(37 / 25);
    // Above TP2 (2): stop = 3 × 0.875 = 2.625.
    expect(advanceTrade({ ...base, trailPeak: 3 }, 2.7, 100_000, t0).status).toBe("tp1");
    expect(advanceTrade({ ...base, trailPeak: 3 }, 2.6, 100_000, t0).status).toBe("trail");
  });

  it("legacy TP1 trades without a peak trail from TP1", () => {
    const u = advanceTrade(trade({ status: "tp1", realizedPct: 20, trailPeak: null }), 1.06, 100_000, t0);
    expect(u.status).toBe("tp1");
    expect(u.trailPeak).toBe(1.4);
    expect(advanceTrade(trade({ status: "tp1", realizedPct: 20, trailPeak: null }), 1.04, 100_000, t0).status).toBe("trail");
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

describe("pump.fun graduates", () => {
  it("keeps completed coins with a PumpSwap pool only", () => {
    const g = parseGraduates([
      { mint: "A", symbol: "AAA", complete: true, pump_swap_pool: "PoolA", created_timestamp: 1, creator: "dev" },
      { mint: "B", symbol: "BBB", complete: false, pump_swap_pool: "PoolB" },
      { mint: "C", symbol: "CCC", complete: true, pump_swap_pool: null },
    ]);
    expect(g).toEqual([{ mint: "A", symbol: "AAA", pool: "PoolA", createdAt: 1, creator: "dev" }]);
    expect(parseGraduates({ error: "x" })).toEqual([]);
  });
});

/**
 * 1m candles since migration: run-up to a 2.0 peak on heavy volume (candles 0–3),
 * flush to `low` on light volume (4–10), then a green higher-low candle closing at `lastClose`.
 */
function migrationChart(opts: { low?: number; flushVol?: number; lastLow?: number; lastClose?: number } = {}): Candle[] {
  const { low = 1.2, flushVol = 2_000, lastLow = 1.25, lastClose = 1.35 } = opts;
  const out: Candle[] = [];
  [1.4, 1.6, 1.8, 2.0].forEach((h, i) => out.push({ t: i * 60, o: h - 0.2, h, l: h - 0.2, c: h - 0.02, v: 5_000 }));
  for (let i = 0; i < 7; i++) {
    const hi = 1.98 - i * ((1.98 - low) / 7);
    const lo = 1.98 - (i + 1) * ((1.98 - low) / 7);
    out.push({ t: (4 + i) * 60, o: hi, h: hi, l: lo, c: lo, v: flushVol });
  }
  out.push({ t: 11 * 60, o: lastLow + 0.01, h: lastClose + 0.01, l: lastLow, c: lastClose, v: 3_000 });
  return out;
}

describe("migration flush", () => {
  const migrated = pair({
    dexId: "pumpswap",
    pairCreatedAt: NOW - 20 * MIN,
    liquidityUsd: 20_000,
    marketCap: 100_000,
    fdv: 100_000,
    priceChange: { m5: 3, h1: -30, h6: -30, h24: -30 },
    txns: { ...pair().txns, m5: { buys: 30, sells: 20 } },
  });

  it("prefilter: PumpSwap only, waits out the first minutes, skips dead and still-dumping pools", () => {
    expect(migrationPrefilter(migrated, NOW)).toEqual({ ok: true });
    expect(migrationPrefilter({ ...migrated, dexId: "raydium" }, NOW).ok).toBe(false);
    expect(migrationPrefilter({ ...migrated, pairCreatedAt: NOW - 4 * MIN }, NOW)).toEqual({ ok: false, reason: "migratsiyaga juda yaqin (kutamiz)" });
    expect(migrationPrefilter({ ...migrated, liquidityUsd: 1_400 }, NOW)).toEqual({ ok: false, reason: "o'lik (likvidlik past)" });
    expect(migrationPrefilter({ ...migrated, priceChange: { ...migrated.priceChange, m5: -30 } }, NOW)).toEqual({ ok: false, reason: "hali dump davom etyapti" });
  });

  it("detects peak → flush on fading volume → green higher low", () => {
    const r = evaluateMigrationFlush(migrated, migrationChart(), NOW);
    if (!r.ok) throw new Error(r.reason);
    expect(r.detection.strategy).toBe("migration");
    expect(r.detection.reasons[1]).toContain("−40%");
  });

  it("rejects a shallow or a crash flush, heavy selling and a missing higher low", () => {
    expect(evaluateMigrationFlush(migrated, migrationChart({ low: 1.7, lastLow: 1.72, lastClose: 1.74 }), NOW)).toMatchObject({ ok: false, reason: expect.stringContaining("sayoz") });
    expect(evaluateMigrationFlush(migrated, migrationChart({ low: 0.5, lastLow: 0.55, lastClose: 0.6 }), NOW)).toMatchObject({ ok: false, reason: expect.stringContaining("juda chuqur") });
    expect(evaluateMigrationFlush(migrated, migrationChart({ flushVol: 6_000 }), NOW)).toMatchObject({ ok: false, reason: expect.stringContaining("sotuv kuchli") });
    expect(evaluateMigrationFlush(migrated, migrationChart({ lastLow: 1.1 }), NOW)).toMatchObject({ ok: false, reason: "higher low hali yo'q" });
  });

  it("chart analysis works on a young pool (few candles, below VWAP) with TP1 at the peak", () => {
    const candles = migrationChart();
    const r = evaluateMigrationFlush(migrated, candles, NOW);
    if (!r.ok) throw new Error(r.reason);
    const a = analyzeEntry(r.detection, candles, 1.35, 1);
    if (!a.ok) throw new Error(a.reason);
    expect(a.plan.tp1).toBeCloseTo(2);
    expect(a.plan.stopLoss).toBeLessThan(1.2);
  });
});
