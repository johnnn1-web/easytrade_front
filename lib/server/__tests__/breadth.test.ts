import { breadthFactors, computeBreadth, marketLine, marketView } from "../signal-engine/breadth";
import { approxDominance, hourly, usdtdAt } from "../signal-engine/usdtd";
import { ENGINE_CONFIG } from "../signal-engine/config";
import type { MarketContext, MarketData, Signal } from "../signal-engine/types";
import type { Candle } from "../types/index";

const H1 = 3_600_000;
const M15 = 900_000;
const T0 = Date.UTC(2026, 5, 1);

function series(n: number, step: number, start: number, slope: number): Candle[] {
  return Array.from({ length: n }, (_, i) => {
    const p = start + slope * i;
    const openTime = T0 + i * step;
    return { openTime, closeTime: openTime + step - 1, open: p, high: p, low: p, close: p, volume: 1, takerBuyVolume: 0.5 };
  });
}

function coin(symbol: string, slope: number): MarketData {
  // 1H and 15m end at the same time.
  const c1h = series(200, H1, 100, slope);
  const c15m = series(800, M15, 100, slope / 4);
  return { symbol, c1h, c15m } as unknown as MarketData;
}

describe("computeBreadth", () => {
  it("scores a broadly rising market near +1 and a falling one near −1", () => {
    const up = Array.from({ length: 12 }, (_, i) => coin(`U${i}`, 0.1));
    const b = computeBreadth(up, ENGINE_CONFIG)!;
    expect(b.up4hPct).toBe(100);
    expect(b.aboveEmaPct).toBe(100);
    expect(b.score).toBeCloseTo(1, 6);
    const down = Array.from({ length: 12 }, (_, i) => coin(`D${i}`, -0.1));
    expect(computeBreadth(down, ENGINE_CONFIG)!.score).toBeCloseTo(-1, 6);
  });

  it("needs minCoins", () => {
    expect(computeBreadth([coin("A", 0.1)], ENGINE_CONFIG)).toBeNull();
  });

  it("aligns factors with the trade direction", () => {
    const ctx = { breadth: { score: 0.7, up4hPct: 90, aboveEmaPct: 80, med4hPct: 1.2 } } as unknown as MarketContext;
    const short = breadthFactors({ direction: "short" } as Signal, ctx, ENGINE_CONFIG);
    expect(short.mkt_align).toBeCloseTo(-0.7, 6);
    expect(short.mkt_against).toBe(true);
    expect(breadthFactors({ direction: "long" } as Signal, ctx, ENGINE_CONFIG).mkt_with).toBe(true);
    expect(breadthFactors({ direction: "long" } as Signal, undefined, ENGINE_CONFIG)).toEqual({});
  });
});

describe("marketView + marketLine", () => {
  const pumped = {
    breadth: { score: 0.7, up4hPct: 85, aboveEmaPct: 85, med4hPct: 2 },
    usdtd: { value: 8.4, chg1hPp: -0.03, chg4hPp: -0.12, time: 0 },
  } as unknown as MarketContext;

  it("never blocks, only weights: late long loses points, counter-market short gains", () => {
    const long = marketView({ direction: "long" } as Signal, pumped, ENGINE_CONFIG);
    expect(long.factors.mkt_state).toBe("late_long");
    // USDT.D −0.12pp/4h: favours the long (+5), against the short (−5).
    expect(long.points).toBe(ENGINE_CONFIG.market.points.lateLong + ENGINE_CONFIG.market.usdtd.withPts);
    const short = marketView({ direction: "short" } as Signal, pumped, ENGINE_CONFIG);
    expect(short.points).toBe(ENGINE_CONFIG.market.points.against + ENGINE_CONFIG.market.usdtd.againstPts);
    expect(short.factors.usdtd_against).toBe(true);
    expect(short.factors.usdtd).toBeCloseTo(8.4, 6);
  });

  it("renders the Telegram market line", () => {
    const line = marketLine(marketView({ direction: "short" } as Signal, pumped, ENGINE_CONFIG).factors, ENGINE_CONFIG)!;
    expect(line).toContain("USDT.D 8.40% ↓ (4h -0.12) ⚠️");
    expect(line).toContain("85% coins up 4h");
    expect(line).toContain("counter-market");
    expect(marketLine({}, ENGINE_CONFIG)).toBeNull();
  });

});

describe("usdtd helpers", () => {
  const H = 3_600_000;
  it("approximates dominance only on hours every coin has", () => {
    const usdt = hourly([[0, 10], [H + 5, 10], [2 * H, 10]]);
    const btc = hourly([[0, 90], [H, 40]]);
    const s = approxDominance(usdt, [usdt, btc]);
    expect(s).toEqual([{ t: 0, v: 10 }, { t: H, v: 20 }]);
  });
  it("usdtdAt gives value and 1h / 4h change", () => {
    const s = Array.from({ length: 6 }, (_, i) => ({ t: i * H, v: 8.5 - i * 0.02 }));
    const u = usdtdAt(s, 5 * H)!;
    expect(u.value).toBeCloseTo(8.4, 6);
    expect(u.chg1hPp).toBeCloseTo(-0.02, 6);
    expect(u.chg4hPp).toBeCloseTo(-0.08, 6);
    expect(usdtdAt(s, 20 * H)).toBeNull();
  });
});
