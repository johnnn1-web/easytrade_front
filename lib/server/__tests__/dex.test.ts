import { DEX_CONFIG } from "../dex/config";
import { advanceTrade, type LiveTrade } from "../dex/lifecycle";
import { normalizePair } from "../dex/providers/dexscreener";
import { evaluateSafety, type RugReport } from "../dex/safety";
import { evaluateNewLaunch } from "../dex/strategies/new-launch";
import { evaluateTrendMomentum, trendPrefilter } from "../dex/strategies/trend-momentum";
import type { Candle, DexPair } from "../dex/types";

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
  it("accepts a fresh pair with flow and sets -25% / +40% / +100%", () => {
    const r = evaluateNewLaunch(pair(), NOW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.setup.stopLoss).toBeCloseTo(0.00075);
    expect(r.setup.tp1).toBeCloseTo(0.0014);
    expect(r.setup.tp2).toBeCloseTo(0.002);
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

  it("enters on a 4h-high close with 3x volume, stop under the candle", () => {
    const r = evaluateTrendMomentum(old, candles(48, { c: 1.05, l: 0.99, v: 4_000 }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.setup.stopLoss).toBeCloseTo(0.99);
    const risk = 1.06 - 0.99;
    expect(r.setup.tp1).toBeCloseTo(1.06 + 1.5 * risk);
    expect(r.setup.tp2).toBeCloseTo(1.06 + 3 * risk);
  });

  it("clamps a too-tight stop to minRiskPct", () => {
    const r = evaluateTrendMomentum({ ...old, priceUsd: 1.05 }, candles(48, { c: 1.05, l: 1.04, v: 4_000 }));
    expect(r.ok && r.setup.stopLoss).toBeCloseTo(1.05 * (1 - DEX_CONFIG.trendMomentum.minRiskPct / 100));
  });

  it("rejects without breakout, weak volume or a chased price", () => {
    expect(evaluateTrendMomentum(old, candles(48, { c: 1.01, l: 0.99, v: 9_000 }))).toEqual({ ok: false, reason: "4h cho'qqi yorilmagan" });
    expect(evaluateTrendMomentum(old, candles(48, { c: 1.05, l: 0.99, v: 2_000 }))).toEqual({ ok: false, reason: "breakout hajmi past" });
    expect(evaluateTrendMomentum({ ...old, priceUsd: 1.2 }, candles(48, { c: 1.05, l: 0.99, v: 4_000 }))).toEqual({ ok: false, reason: "narx breakoutdan uzoqlashgan" });
    expect(evaluateTrendMomentum(old, candles(10, null))).toEqual({ ok: false, reason: "shamlar yetarli emas" });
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

  it("ignores closed trades", () => {
    expect(advanceTrade(trade({ status: "sl" }), 3, 1, t0).events).toEqual([]);
  });
});
