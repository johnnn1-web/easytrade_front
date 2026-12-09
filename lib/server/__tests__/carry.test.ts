import { CARRY_CONFIG, buildCarryBasket, carryPeriodStart, carryResult, turnoverCost, type CarrySeries } from "../services/carry/engine";

const mk = (i: number, over: Partial<CarrySeries> = {}): CarrySeries => ({
  symbol: `C${String(i).padStart(2, "0")}USDT`,
  price: 10,
  ageDays: 1000,
  avgDollarVolume: 1_000_000 - i,
  fundingSum: i * 0.0001,
  ...over,
});

describe("funding carry engine", () => {
  it("longs the lowest funding, shorts the highest, 50/50 gross", () => {
    const b = buildCarryBasket(Array.from({ length: 40 }, (_, i) => mk(i)));
    expect(b.universe).toBe(40);
    expect(b.longs).toHaveLength(12);
    expect(b.shorts).toHaveLength(12);
    expect(b.longs[0]!.symbol).toBe("C00USDT");
    expect(b.shorts[0]!.symbol).toBe("C39USDT");
    const gross = [...b.longs, ...b.shorts].reduce((a, l) => a + l.weight, 0);
    expect(gross).toBeCloseTo(1);
  });

  it("drops young coins and keeps only topN by volume", () => {
    const series = [...Array.from({ length: 45 }, (_, i) => mk(i)), mk(99, { ageDays: 30, avgDollarVolume: 9e9 })];
    const b = buildCarryBasket(series);
    expect(b.universe).toBe(CARRY_CONFIG.topN);
    expect([...b.longs, ...b.shorts].some((l) => l.symbol === "C99USDT")).toBe(false);
  });

  it("returns empty when the universe is too small", () => {
    expect(buildCarryBasket([mk(1), mk(2)]).longs).toHaveLength(0);
  });

  it("result: price + funding (short receives positive funding)", () => {
    const basket = {
      longs: [{ symbol: "A", price: 100, fundingSum: 0, weight: 0.5 }],
      shorts: [{ symbol: "B", price: 100, fundingSum: 0, weight: 0.5 }],
    };
    const r = carryResult(basket, new Map([["A", 110], ["B", 90]]), new Map([["A", 0.001], ["B", 0.002]]))!;
    expect(r.pricePct).toBeCloseTo(0.1); // +5% long, +5% short
    expect(r.fundingPct).toBeCloseTo(-0.0005 + 0.001);
    expect(r.covered).toBeCloseTo(1);
  });

  it("turnover cost: full open = 1x gross, unchanged = 0", () => {
    const b = { longs: [{ symbol: "A", price: 1, fundingSum: 0, weight: 0.5 }], shorts: [{ symbol: "B", price: 1, fundingSum: 0, weight: 0.5 }] };
    expect(turnoverCost(null, b)).toBeCloseTo(CARRY_CONFIG.costPerSide);
    expect(turnoverCost(b, b)).toBe(0);
  });

  it("period start: 3-day buckets, only after 00:15 UTC", () => {
    const day = 86_400_000;
    const d0 = 20_430 * day; // divisible by 3
    expect(carryPeriodStart(d0 + 20 * 60_000).getTime()).toBe(d0);
    expect(carryPeriodStart(d0 + 2 * day + 23 * 3_600_000).getTime()).toBe(d0);
    expect(carryPeriodStart(d0 + 3 * day + 10 * 60_000).getTime()).toBe(d0); // before 00:15 → still old period
    expect(carryPeriodStart(d0 + 3 * day + 16 * 60_000).getTime()).toBe(d0 + 3 * day);
  });
});
