import type { Candle } from "../types/index";
import { summarize } from "../services/volatility.service";

const D = 86_400_000;
/** Har kuni close ± swing/2 oralig'ida yuradigan sham (TR ≈ swing). */
const series = (n: number, step: number, price: (i: number) => number, swing: (i: number) => number): Candle[] =>
  Array.from({ length: n }, (_, i) => {
    const p = price(i);
    return { openTime: i * step, open: p, high: p + swing(i) / 2, low: p - swing(i) / 2, close: p, volume: 1, closeTime: (i + 1) * step - 1 };
  });

describe("volatility summarize", () => {
  it("daily ATR % = average true range over price", () => {
    const daily = series(40, D, () => 100, () => 10);
    const hourly = series(60, 3_600_000, () => 100, () => 2);
    const c = summarize("XUSDT", daily, hourly, 5e7, 3)!;
    expect(c.atrDaily).toBeCloseTo(10, 0);
    expect(c.atrHour).toBeCloseTo(2, 0);
    expect(c.range24h).toBeCloseTo(2, 1);
    expect(c.positionPct).toBeCloseTo(10, 0); // 1% risk / 10% SL
    expect(c.trend).toBe("flat");
  });

  it("collapsed coin: ATR is relative to each bar, not inflated by the old price", () => {
    // 100 → 10 over 40 days, daily swing 5% of the price at that time
    const price = (i: number) => 100 * Math.pow(0.1, i / 39);
    const daily = series(40, D, price, (i) => price(i) * 0.05);
    const hourly = series(60, 3_600_000, () => 10, () => 0.2);
    const c = summarize("YUSDT", daily, hourly, 5e7, -5)!;
    expect(c.atrDaily).toBeLessThan(12);
    expect(c.trend).toBe("down");
  });

  it("drops coins that crashed more than 70% in a week (delisting / rug risk)", () => {
    const daily = series(40, D, (i) => (i < 33 ? 100 : 5), () => 1);
    const hourly = series(60, 3_600_000, () => 5, () => 0.1);
    expect(summarize("ZUSDT", daily, hourly, 5e7, -10)).toBeNull();
  });

  it("needs enough history", () => {
    expect(summarize("NEWUSDT", series(10, D, () => 1, () => 0.1), series(60, 3_600_000, () => 1, () => 0.01), 5e7, 0)).toBeNull();
  });
});
