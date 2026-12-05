import { ENGINE_CONFIG, type EngineConfig } from "../signal-engine/config";
import { computeIndicators, resetIndicatorMemo } from "../signal-engine/indicators";
import { momentumContinuation } from "../signal-engine/strategies/momentum-continuation";
import type { MarketData, StrategyInput } from "../signal-engine/types";
import type { Candle } from "../types/index";

const M15 = 900_000;
const H1 = 3_600_000;
const T0 = Date.UTC(2026, 5, 1);

function bar(i: number, o: number, h: number, l: number, c: number, v = 100, step = M15): Candle {
  const openTime = T0 + i * step;
  return { openTime, closeTime: openTime + step - 1, open: o, high: h, low: l, close: c, volume: v, takerBuyVolume: v / 2 };
}

function flat(n: number, price: number, step: number, wiggle: number, start: number): Candle[] {
  return Array.from({ length: n }, (_, k) => {
    const c = price + ((start + k) % 2 ? wiggle : -wiggle);
    return bar(start + k, price, Math.max(price, c) + wiggle * 0.2, Math.min(price, c) - wiggle * 0.2, c, 100, step);
  });
}

/** BTC 1H: flat, then the last `trend` bars drift by `drift` per bar. */
function btc(drift: number, trend = 6): Candle[] {
  const base = flat(260 - trend, 50_000, H1, 10, -260);
  let p = 50_000;
  const tail = Array.from({ length: trend }, (_, k) => {
    const o = p;
    p += drift;
    return bar(-trend + k, o, Math.max(o, p) + 5, Math.min(o, p) - 5, p, 100, H1);
  });
  return [...base, ...tail];
}

/** 150 quiet bars at 100 → 8-bar impulse down to 92 → 5-bar flag up to `flagHigh` → trigger bar closing at `trig`. */
function dumpFlag(flagHigh = 94, trig = 91.5, trigVol = 250): Candle[] {
  const pre = flat(150, 100, M15, 0.3, 0);
  const imp: Candle[] = [];
  let p = 100;
  for (let k = 0; k < 8; k++) {
    const o = p;
    p -= 1;
    imp.push(bar(150 + k, o, o + 0.1, p - 0.1, p, 300));
  }
  // impulse low = 91.9 (last impulse bar low)
  const flag = [92.4, 93.2, flagHigh - 0.2, 93.5, 92.6].map((c, k) => bar(158 + k, c - 0.3, Math.min(flagHigh, c + 0.2), Math.max(92.0, c - 0.5), c, 90));
  const t = bar(163, 92.6, 92.7, trig - 0.2, trig, trigVol);
  return [...pre, ...imp, ...flag, t];
}

function data(c15m: Candle[], btcDrift: number): MarketData {
  return {
    symbol: "TESTUSDT",
    now: c15m.at(-1)!.closeTime + 1,
    price: c15m.at(-1)!.close,
    c4h: flat(260, 100, 4 * H1, 0.6, -260),
    c1h: flat(260, 100, H1, 0.6, -260),
    c15m,
    c5m: [],
    oi: [],
    funding: 0,
    volume24hUsd: 50_000_000,
    btc1h: btc(btcDrift),
  };
}

const input = (d: MarketData, cfg: EngineConfig = ENGINE_CONFIG): StrategyInput => ({ data: d, ind: computeIndicators(d, cfg), regime: "HIGH_VOL", cfg });

describe("momentum continuation", () => {
  beforeEach(() => resetIndicatorMemo());

  it("shorts the break of the impulse low after a shallow, quiet flag", () => {
    const sig = momentumContinuation.evaluate("TESTUSDT", input(data(dumpFlag(), -100)));
    expect(sig).not.toBeNull();
    expect(sig!.direction).toBe("short");
    expect(sig!.stopLoss!).toBeGreaterThan(94); // above the flag high
    expect(sig!.tp1!).toBeLessThan(sig!.entryZoneLow);
    expect(sig!.tp2!).toBeLessThan(sig!.tp1!);
    expect(sig!.factors.mc_depth as number).toBeLessThanOrEqual(ENGINE_CONFIG.strategies.momentum_continuation.maxDepth);
  });

  it("stays silent when the flag retraces too deep", () => {
    expect(momentumContinuation.evaluate("TESTUSDT", input(data(dumpFlag(97), -100)))).toBeNull();
  });

  it("needs volume on the break", () => {
    expect(momentumContinuation.evaluate("TESTUSDT", input(data(dumpFlag(94, 91.5, 60), -100)))).toBeNull();
  });

  it("is blocked by the BTC filter when BTC is rising", () => {
    expect(momentumContinuation.evaluate("TESTUSDT", input(data(dumpFlag(), +100)))).toBeNull();
    const off: EngineConfig = {
      ...ENGINE_CONFIG,
      strategies: { ...ENGINE_CONFIG.strategies, momentum_continuation: { ...ENGINE_CONFIG.strategies.momentum_continuation, btcFilter: false } },
    };
    expect(momentumContinuation.evaluate("TESTUSDT", input(data(dumpFlag(), +100), off))).not.toBeNull();
  });
});
