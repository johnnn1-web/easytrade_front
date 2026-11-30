import { SignalBook, gradeForGroup } from "../signal-engine/book";
import { ENGINE_CONFIG, type EngineConfig } from "../signal-engine/config";
import { computeIndicators, resetIndicatorMemo } from "../signal-engine/indicators";
import { decide, type SymbolEvaluation } from "../signal-engine/pipeline";
import { isEuDst, isUsDst, sessionBreakout, sessionTimes } from "../signal-engine/strategies/session-breakout";
import { applyStrategyToggles } from "../signal-engine/strategy-toggles";
import { strategyList } from "../signal-engine/telegram-format";
import type { MarketData, Signal, StrategyInput } from "../signal-engine/types";
import type { Candle } from "../types/index";

const M15 = 900_000;
const H1 = 3_600_000;
const T0 = Date.UTC(2026, 5, 1); // Monday 00:00 UTC
const cfg: EngineConfig = ENGINE_CONFIG;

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

function data(c15m: Candle[]): MarketData {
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
    btc1h: flat(260, 50_000, H1, 10, -260),
  };
}

const input = (d: MarketData): StrategyInput => ({ data: d, ind: computeIndicators(d, cfg), regime: "RANGE", cfg });

/** Previous day + Asia session (00:00–07:00, range ≈ 99.4–100.6) + `after` bars from 07:00. */
function day(after: { o: number; h: number; l: number; c: number; v?: number }[], startHour = 7): Candle[] {
  const pre = flat(96, 100, M15, 0.5, -96);
  const asia = flat(28, 100, M15, 0.5, 0);
  const gapBars = (startHour - 7) * 4;
  const gap = gapBars ? flat(gapBars, 100, M15, 0.5, 28) : [];
  const post = after.map((x, k) => bar(28 + gapBars + k, x.o, x.h, x.l, x.c, x.v ?? 100));
  return [...pre, ...asia, ...gap, ...post];
}

describe("session breakout", () => {
  beforeEach(() => resetIndicatorMemo());

  it("signals a London breakout of the Asia high after 2 closes outside", () => {
    const c = day([
      { o: 100.4, h: 102, l: 100.3, c: 101.8, v: 400 },
      { o: 101.8, h: 102.1, l: 101.3, c: 101.6 },
      { o: 101.6, h: 102.2, l: 101.4, c: 101.9 },
    ]);
    const sig = sessionBreakout.evaluate("TESTUSDT", input(data(c)));
    expect(sig).not.toBeNull();
    expect(sig!.direction).toBe("long");
    const asiaHigh = sig!.factors.sb_asia_high as number;
    expect((sig!.entryZoneLow + sig!.entryZoneHigh) / 2).toBeCloseTo(asiaHigh, 6);
    expect(sig!.stopLoss!).toBeLessThan(sig!.entryZoneLow);
    expect(sig!.tp2!).toBeCloseTo(asiaHigh + (asiaHigh - (sig!.factors.sb_asia_low as number)), 6);
    expect(sig!.factors.sb_session).toBe("London");
    expect(sig!.expiresAt - sig!.triggerTime).toBe(cfg.strategies.session_breakout.validMin * 60_000);
  });

  it("treats a close back inside within 2 candles as a sweep (no signal)", () => {
    const c = day([
      { o: 100.4, h: 102, l: 100.3, c: 101.8, v: 400 },
      { o: 101.8, h: 101.9, l: 100.2, c: 100.4 },
      { o: 100.4, h: 101.9, l: 100.3, c: 101.7 },
    ]);
    expect(sessionBreakout.evaluate("TESTUSDT", input(data(c)))).toBeNull();
  });

  it("needs breakout volume", () => {
    const c = day([
      { o: 100.4, h: 102, l: 100.3, c: 101.8, v: 150 },
      { o: 101.8, h: 102.1, l: 101.3, c: 101.6 },
      { o: 101.6, h: 102.2, l: 101.4, c: 101.9 },
    ]);
    expect(sessionBreakout.evaluate("TESTUSDT", input(data(c)))).toBeNull();
  });

  it("ignores breakouts outside the London / NY windows", () => {
    const c = day(
      [
        { o: 100.4, h: 102, l: 100.3, c: 101.8, v: 400 },
        { o: 101.8, h: 102.1, l: 101.3, c: 101.6 },
        { o: 101.6, h: 102.2, l: 101.4, c: 101.9 },
      ],
      10,
    );
    expect(sessionBreakout.evaluate("TESTUSDT", input(data(c)))).toBeNull();
  });

  it("mirrors for shorts below the Asia low", () => {
    const c = day([
      { o: 99.6, h: 99.7, l: 98, c: 98.2, v: 400 },
      { o: 98.2, h: 98.7, l: 97.9, c: 98.4 },
      { o: 98.4, h: 98.6, l: 97.8, c: 98.1 },
    ]);
    const sig = sessionBreakout.evaluate("TESTUSDT", input(data(c)));
    expect(sig?.direction).toBe("short");
    expect(sig!.stopLoss!).toBeGreaterThan(sig!.entryZoneHigh);
  });

  it("knows EU / US daylight saving and shifts windows only when dstAdjust is on", () => {
    expect(isEuDst(Date.UTC(2026, 6, 1))).toBe(true);
    expect(isEuDst(Date.UTC(2026, 11, 1))).toBe(false);
    expect(isUsDst(Date.UTC(2026, 2, 20))).toBe(true); // US DST starts 2nd Sunday of March, EU later
    expect(isEuDst(Date.UTC(2026, 2, 20))).toBe(false);
    const p = cfg.strategies.session_breakout;
    const winter = Date.UTC(2026, 11, 1, 12);
    expect(sessionTimes(winter, p).windows[0]!.start).toBe(Date.UTC(2026, 11, 1, 7));
    const adj = sessionTimes(winter, { ...p, dstAdjust: true });
    expect(adj.windows[0]!.start).toBe(Date.UTC(2026, 11, 1, 8));
    expect(adj.windows[1]!.start).toBe(Date.UTC(2026, 11, 1, 14));
    expect(sessionTimes(Date.UTC(2026, 6, 1, 12), { ...p, dstAdjust: true }).windows[0]!.start).toBe(Date.UTC(2026, 6, 1, 7));
  });
});

describe("new-strategy rules", () => {
  it("caps a signal from only new strategies at grade C", () => {
    expect(gradeForGroup(["session_breakout"], cfg)).toBe("C");
    expect(gradeForGroup(["session_breakout", "trend_pullback"], cfg)).toBe("B");
    const off = { ...cfg, newStrategies: { ...cfg.newStrategies, capOnlyNewAtC: false } };
    expect(gradeForGroup(["session_breakout"], off)).toBe("C"); // 1 strategy is C anyway
  });

  it("tags new strategies in Telegram", () => {
    expect(strategyList(["trend_pullback", "session_breakout"])).toBe("Trend Pullback + 🆕 Session Breakout");
  });

  it("allows max 1 session signal per symbol per UTC day", () => {
    const now = T0 + 14 * H1;
    const sig: Signal = {
      symbol: "TESTUSDT",
      direction: "long",
      strategy: "session_breakout",
      kind: "entry",
      entryZoneLow: 99.8,
      entryZoneHigh: 100.2,
      stopLoss: 99,
      tp1: 101,
      tp2: 103,
      confidence: 60,
      triggerTime: now - 1,
      expiresAt: now + H1,
      invalidation: null,
      reasons: [],
      factors: {},
    };
    const ev: SymbolEvaluation = {
      symbol: "TESTUSDT",
      now,
      price: 100,
      atr15m: 0.5,
      regime: { regime: "RANGE", adx: 15, atrRatio: 1, trendDir: 0 },
      ran: ["session_breakout"],
      signals: [sig],
      common: {},
      errors: [],
    };
    const fresh = new SignalBook(cfg);
    expect(decide([ev], fresh, now, cfg).map((d) => d.status)).toEqual(["send"]);

    const used = new SignalBook(cfg);
    used.entries.push({ id: "1", symbol: "TESTUSDT", direction: "short", kind: "entry", strategies: ["session_breakout"], grade: "C", createdAt: T0 + 8 * H1, expiresAt: T0 + 9 * H1, status: "sl" });
    expect(decide([ev], used, now, cfg)).toEqual([]);

    const yesterday = new SignalBook(cfg);
    yesterday.entries.push({ id: "1", symbol: "TESTUSDT", direction: "short", kind: "entry", strategies: ["session_breakout"], grade: "C", createdAt: T0 - 2 * H1, expiresAt: T0 - H1, status: "sl" });
    expect(decide([ev], yesterday, now, cfg).map((d) => d.status)).toEqual(["send"]);
  });
});

describe("website strategy toggles", () => {
  it("overrides enabled flags without touching the base config", () => {
    const next = applyStrategyToggles(cfg, { session_breakout: false, trend_pullback: false, bogus: false, pre_pump: "no" });
    expect(next.strategies.session_breakout.enabled).toBe(false);
    expect(next.strategies.trend_pullback.enabled).toBe(false);
    expect(next.strategies.pre_pump.enabled).toBe(true);
    expect(cfg.strategies.session_breakout.enabled).toBe(true);
    expect(applyStrategyToggles(cfg, {})).toBe(cfg);
  });
});

// ───────────── Relative Strength ─────────────
import { btcTriggerState, buildMarketContext, rsWatchlist } from "../signal-engine/context";
import { relativeStrength } from "../signal-engine/strategies/relative-strength";
import type { MarketContext } from "../signal-engine/types";

/** 15m candles from closes (high/low hug the body ± w). */
function fromCloses(closes: number[], start = 0, w = 0.05, vol = 100): Candle[] {
  return closes.map((c, k) => {
    const o = k ? closes[k - 1]! : c;
    return bar(start + k, o, Math.max(o, c) + w, Math.min(o, c) - w, c, vol);
  });
}

/** 200 bars: flat, then BTC −3% over the 16 bars ending `dropEnd` bars before the end, then `tail`. */
function btcPath(tail: number[]): number[] {
  const flatPart = Array.from({ length: 200 - 16 - tail.length }, () => 100);
  const drop = Array.from({ length: 16 }, (_, k) => 100 - (3 * (k + 1)) / 16);
  return [...flatPart, ...drop, ...tail];
}

describe("relative strength context", () => {
  // V-bottom: lower prices, bounce, higher low, then reclaim of EMA20 on the last bar.
  const tail = [96.6, 96.4, 96.3, 96.8, 97.3, 97.7, 97.5, 97.2, 97.0, 97.1, 97.3, 97.35, 97.9];

  it("detects BTC stabilisation (higher low + EMA20 reclaim)", () => {
    const btc = fromCloses(btcPath(tail));
    const st = btcTriggerState(btc, cfg)!;
    expect(st.long).toBe(true);
    expect(st.short).toBe(false);
  });

  it("puts a symbol that held up while BTC dumped on the long watchlist and ranks top N", () => {
    const btcCloses = btcPath(tail);
    const btc = fromCloses(btcCloses);
    const mk = (symbol: string, gain: number): MarketData => {
      const closes = btcCloses.map((_, k) => (k < 200 - 16 - tail.length ? 50 : 50 * (1 + gain / 100)));
      return { ...data(fromCloses(closes)), symbol };
    };
    const follower: MarketData = { ...data(fromCloses(btcCloses.map((x) => x / 2))), symbol: "EEEUSDT" }; // moves with BTC: RS ≈ 0
    const syms = [mk("AAAUSDT", 2), mk("BBBUSDT", 1.5), mk("CCCUSDT", 1), mk("DDDUSDT", 0.5), follower];
    const list = rsWatchlist(syms, btc, cfg);
    const longs = list.filter((e) => e.side === "long");
    expect(longs.map((e) => e.symbol)).toEqual(["AAAUSDT", "BBBUSDT", "CCCUSDT", "DDDUSDT"]);
    expect(longs.filter((e) => e.eligible).map((e) => e.symbol)).toEqual(["AAAUSDT", "BBBUSDT", "CCCUSDT"]);
    expect(longs[0]!.expiresAt - longs[0]!.lastSeenAt).toBe(cfg.strategies.relative_strength.watchHours * H1);

    const ctx = buildMarketContext([{ ...data(btc), symbol: "BTCUSDT" }, ...syms], cfg, btc.at(-1)!.closeTime + 1);
    expect(ctx.btcTrigger?.long).toBe(true);
    expect(ctx.rsWatchlist.length).toBe(4);
  });
});

describe("relative strength strategy", () => {
  beforeEach(() => resetIndicatorMemo());

  const closes = [...Array.from({ length: 199 }, (_, k) => 100 + (k % 2 ? 0.3 : -0.3)), 101.5];
  const c = fromCloses(closes, 0, 0.2);
  const t = c.at(-1)!.closeTime;
  const entry = { symbol: "TESTUSDT", side: "long" as const, addedAt: t - 2 * H1, lastSeenAt: t - H1, expiresAt: t + 11 * H1, rs4h: 5, rs24h: 4, btc4hAtSeen: -2.5, score: 7, eligible: true };
  const ctx = (over: Partial<MarketContext> = {}): MarketContext => ({
    now: t + 1,
    btc15m: c,
    btcTrigger: { long: true, short: false, btc4hPct: -2.4, closeVsEma20Pct: 0.1 },
    rsWatchlist: [entry],
    ...over,
  });

  it("signals when an eligible watchlist symbol breaks its range high and BTC stabilised", () => {
    const sig = relativeStrength.evaluate("TESTUSDT", { ...input(data(c)), ctx: ctx() });
    expect(sig?.direction).toBe("long");
    expect(sig!.stopLoss!).toBeLessThan(sig!.entryZoneLow);
    expect(sig!.factors.rs_rs4h).toBe(5);
  });

  it("stays silent without BTC trigger, outside top N, or without context", () => {
    const base = input(data(c));
    expect(relativeStrength.evaluate("TESTUSDT", { ...base, ctx: ctx({ btcTrigger: { long: false, short: false, btc4hPct: 0, closeVsEma20Pct: 0 } }) })).toBeNull();
    expect(relativeStrength.evaluate("TESTUSDT", { ...base, ctx: ctx({ rsWatchlist: [{ ...entry, eligible: false }] }) })).toBeNull();
    expect(relativeStrength.evaluate("TESTUSDT", base)).toBeNull();
  });
});

// ───────────── lifecycle: planned-risk R ─────────────
import { advanceLifecycle, initialState, netR, type TradePlan } from "../signal-engine/lifecycle";

describe("lifecycle R uses the planned risk", () => {
  const M5 = 300_000;
  const plan: TradePlan = { direction: "long", entryZoneLow: 99, entryZoneHigh: 100, stopLoss: 98, tp1: 102, tp2: 104, createdAt: T0, expiresAt: T0 + H1, invalidation: null, atr15m: 1 };
  const k = (i: number, o: number, h: number, l: number, c: number) => bar(i, o, h, l, c, 100, M5);

  it("a normal fill at the limit still loses exactly −1R at the stop", () => {
    const { state } = advanceLifecycle(plan, initialState(plan), [k(0, 100.5, 100.6, 99.8, 99.9), k(1, 99.9, 100, 97.5, 97.8)], [], cfg);
    expect(state.fillPrice).toBe(100);
    expect(state.resultR).toBeCloseTo(-1, 9);
    expect(state.costR).toBeCloseTo((cfg.backtest.roundTripCostPct / 100) * 100 / 2, 9);
  });

  it("a gapped fill right next to the stop can no longer blow up to −100R", () => {
    // Opens at 98.01 (through the whole zone), then hits the stop.
    const { state } = advanceLifecycle(plan, initialState(plan), [k(0, 98.01, 98.2, 97.5, 97.7)], [], cfg);
    expect(state.fillPrice).toBe(98.01);
    expect(state.status).toBe("sl");
    expect(state.resultR!).toBeGreaterThan(-0.01);
    expect(netR(state)!).toBeGreaterThan(-0.1);
  });
});
