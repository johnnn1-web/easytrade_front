import { ENGINE_CONFIG, type EngineConfig } from "../signal-engine/config";
import { advanceLifecycle, initialState, type TradePlan } from "../signal-engine/lifecycle";
import { applyRisk, type RiskContext } from "../signal-engine/risk/manager";
import { correlation, detectSharpMoves, hourlyReturns } from "../signal-engine/risk/market";
import { parseCalendarFeed } from "../signal-engine/risk/news";
import { emptyRiskState, stepRiskState, type Pause, type RiskFilters } from "../signal-engine/risk/state";
import { formatUpdate } from "../signal-engine/telegram-format";
import type { BookEntry, Decision, Grade, GroupedSignal } from "../signal-engine/types";
import type { Candle } from "../types/index";

const cfg: EngineConfig = ENGINE_CONFIG;
const M5 = 300_000;
const M1 = 60_000;
const H1 = 3_600_000;
const T0 = Date.UTC(2026, 5, 1, 0, 0);
const ALL_ON = { ...cfg.risk.filters } as RiskFilters;

function c(i: number, o: number, h: number, l: number, cl: number, step = M5, t0 = T0): Candle {
  const openTime = t0 + i * step;
  return { openTime, closeTime: openTime + step - 1, open: o, high: h, low: l, close: cl, volume: 100, takerBuyVolume: 50 };
}

// ───────────── trade management ─────────────

describe("lifecycle trade management", () => {
  const plan: TradePlan = {
    direction: "long",
    entryZoneLow: 99,
    entryZoneHigh: 100,
    stopLoss: 98,
    tp1: 102,
    tp2: 106,
    createdAt: T0,
    expiresAt: T0 + 45 * 60_000,
    invalidation: null,
    atr15m: 1,
  };
  const run = (candles: Candle[]) => advanceLifecycle(plan, initialState(plan), candles, [], cfg);

  it("fills, hits TP1, moves stop to entry, closes at breakeven with the TP1 part only", () => {
    // Wide ATR → trailing level (102.1 − 4.5) stays below entry, so the stop is the entry.
    const wide = { ...plan, atr15m: 3 };
    const { state, events } = advanceLifecycle(wide, initialState(wide), [c(0, 101, 101, 99.8, 100.2), c(1, 100.2, 102.1, 100, 101.5), c(2, 101.5, 101.6, 99.9, 100)], [], cfg);
    expect(events).toEqual(["filled", "tp1", "be"]);
    expect(state.fillPrice).toBe(100);
    // risk 2, TP1 = +1R; 50% at +1R, 50% at 0R
    expect(state.resultR).toBeCloseTo(0.5, 6);
  });

  it("trails the stop at highest high − 1.5 ATR and exits by trailing stop", () => {
    const { state, events } = run([
      c(0, 101, 101, 99.8, 100.2),
      c(1, 100.2, 102.1, 100.5, 102),
      c(2, 102, 104.5, 102, 104), // extreme 104.5 → trail 103
      c(3, 104, 104.2, 102.9, 103.1), // hits 103
    ]);
    expect(events).toEqual(["filled", "tp1", "trail"]);
    // 0.5 × 1R + 0.5 × (103 − 100)/2 = 0.5 + 0.75
    expect(state.resultR).toBeCloseTo(1.25, 6);
  });

  it("never loosens the trailing stop", () => {
    const { state } = run([c(0, 101, 101, 99.8, 100.2), c(1, 100.2, 102.1, 100.5, 102), c(2, 102, 104.5, 102.2, 104), c(3, 104, 104.1, 103.2, 103.5)]);
    expect(state.status).toBe("tp1");
    expect(state.stop).toBeCloseTo(103, 6);
  });

  it("TP2 result accounts for the partial close", () => {
    const { state } = run([c(0, 101, 101, 99.8, 100.2), c(1, 100.2, 102.1, 100.5, 102), c(2, 102, 106.2, 102, 106)]);
    expect(state.status).toBe("tp2");
    expect(state.resultR).toBeCloseTo(0.5 * 1 + 0.5 * 3, 6);
  });

  it("SL is −1R", () => {
    const { state } = run([c(0, 101, 101, 99.8, 100.2), c(1, 100, 100.1, 97.5, 98)]);
    expect(state.status).toBe("sl");
    expect(state.resultR).toBe(-1);
  });

  it("formats the requested Telegram replies", () => {
    const { state } = run([c(0, 101, 101, 99.8, 100.2), c(1, 100.2, 102.1, 100.5, 102)]);
    const ctx = { symbol: "SOLUSDT", direction: "long", plan, state, tp1ClosePct: 0.5 };
    expect(formatUpdate("filled", ctx)).toContain("Entry filled</b> at <code>100");
    expect(formatUpdate("tp1", ctx)).toContain("TP1 hit</b> (+1.00 R). Close 50%, move stop to breakeven");
    expect(formatUpdate("sl", ctx)).toContain("Stop loss");
    expect(formatUpdate("expired", ctx)).toContain("Expired</b>, not filled");
  });
});

// ───────────── market helpers ─────────────

describe("market helpers", () => {
  it("detects a BTC drop of ≥2.5% within 15 minutes on 1m candles", () => {
    const candles = Array.from({ length: 20 }, (_, i) => {
      const p = i < 10 ? 100 : 100 - (i - 9) * 0.4; // falls 0.4/min after minute 10
      return c(i, p, p + 0.05, p - 0.05, p, M1);
    });
    const { drop, pump } = detectSharpMoves(candles, 15, 0, 2.5, 2.5);
    expect(pump).toBeNull();
    expect(drop).not.toBeNull();
    expect(drop!.pct).toBeGreaterThanOrEqual(2.5);
  });

  it("correlation: identical series ≈ 1, opposite ≈ −1, too few points = NaN", () => {
    const up = Array.from({ length: 50 }, (_, i) => c(i, 0, 0, 0, 100 + Math.sin(i) * 3, H1));
    const down = up.map((x) => ({ ...x, close: 200 - x.close }));
    const a = hourlyReturns(up, 48);
    expect(correlation(a, hourlyReturns(up, 48), 10)).toBeCloseTo(1, 6);
    expect(correlation(a, hourlyReturns(down, 48), 10)).toBeLessThan(-0.9);
    expect(correlation(a, a, 100)).toBeNaN();
  });

  it("parses the calendar feed: high-impact USD keyword events only", () => {
    const events = parseCalendarFeed(
      [
        { title: "CPI m/m", country: "USD", date: "2026-12-10T08:30:00-05:00", impact: "High" },
        { title: "CPI m/m", country: "EUR", date: "2026-12-10T08:30:00-05:00", impact: "High" },
        { title: "Retail Sales", country: "USD", date: "2026-12-10T08:30:00-05:00", impact: "High" },
        { title: "PPI m/m", country: "USD", date: "2026-12-11T08:30:00-05:00", impact: "Medium" },
      ],
      cfg,
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.time).toBe(Date.UTC(2026, 11, 10, 13, 30));
  });
});

// ───────────── pause state machine ─────────────

describe("stepRiskState", () => {
  const noInputs = { btcFast: [] as Candle[], btc1h: [] as Candle[], closed: [], events: [], active: [] };

  it("BTC sharp drop → long pause + notice + thread warning; resumes after pauseMin", () => {
    const now = T0 + 20 * M1;
    const btcFast = Array.from({ length: 20 }, (_, i) => {
      const p = i < 10 ? 100 : 100 - (i - 9) * 0.4;
      return c(i, p, p, p, p, M1);
    });
    const active = [{ id: "x", symbol: "ETHUSDT", direction: "long" as const, telegramMessageId: 5 }];
    const first = stepRiskState(emptyRiskState(), { ...noInputs, btcFast, active }, now, cfg, ALL_ON);
    const pause = first.state.pauses.find((p) => p.kind === "btc_dump")!;
    expect(pause.side).toBe("long");
    expect(first.notices.some((n) => n.kind === "broadcast" && n.text.includes("BTC sharp drop — long signals paused"))).toBe(true);
    expect(first.notices.some((n) => n.kind === "thread" && n.telegramMessageId === 5)).toBe(true);

    const later = stepRiskState(first.state, noInputs, pause.until! + 1, cfg, ALL_ON);
    expect(later.state.pauses).toHaveLength(0);
    expect(later.notices.some((n) => n.kind === "broadcast" && n.text.includes("resumed"))).toBe(true);
  });

  it("4 SL in a row → 2h pause from the last SL; a win in between breaks the streak", () => {
    const sl = (i: number) => ({ closedAt: T0 + i * H1, netR: -0.2, status: "sl" });
    const now = T0 + 3 * H1 + 30 * M1;
    const streak = stepRiskState(emptyRiskState(), { ...noInputs, closed: [sl(0), sl(1), sl(2), sl(3)] }, now, cfg, ALL_ON);
    expect(streak.state.pauses.find((p) => p.kind === "loss_streak")?.until).toBe(T0 + 3 * H1 + 120 * M1);
    const broken = stepRiskState(
      emptyRiskState(),
      { ...noInputs, closed: [sl(0), { closedAt: T0 + 1 * H1, netR: 1, status: "tp2" }, sl(2), sl(3)] },
      now,
      cfg,
      ALL_ON,
    );
    expect(broken.state.pauses).toHaveLength(0);
  });

  it("direction brake: N SL in one direction within the window → pause only that side", () => {
    const brake: EngineConfig = { ...cfg, risk: { ...cfg.risk, dirStreak: { enabled: true, count: 3, windowMin: 240, pauseMin: 120 } } };
    const sl = (i: number, direction: "long" | "short") => ({ closedAt: T0 + i * 30 * M1, netR: -1, status: "sl", direction });
    const closed = [sl(0, "short"), sl(1, "long"), sl(2, "short"), sl(3, "short")];
    const now = T0 + 100 * M1;
    const off = stepRiskState(emptyRiskState(), { ...noInputs, closed }, now, cfg, { ...ALL_ON, lossStreak: false });
    expect(off.state.pauses.some((p) => p.kind === "dir_streak")).toBe(false);

    const on = stepRiskState(emptyRiskState(), { ...noInputs, closed }, now, brake, { ...ALL_ON, lossStreak: false });
    const pauses = on.state.pauses.filter((p) => p.kind === "dir_streak");
    expect(pauses).toHaveLength(1);
    expect(pauses[0]!.side).toBe("short");
    expect(pauses[0]!.until).toBe(T0 + 90 * M1 + 120 * M1);
    expect(on.notices.some((n) => n.kind === "broadcast" && n.text.includes("Direction brake — short"))).toBe(true);

    // SLs older than the window don't count; the pause ends at until.
    const late = stepRiskState(on.state, { ...noInputs, closed }, T0 + 90 * M1 + 120 * M1 + 1, brake, { ...ALL_ON, lossStreak: false });
    expect(late.state.pauses.some((p) => p.kind === "dir_streak")).toBe(false);
  });

  it("news: notice 1h before, pause ±30 min, nothing when the filter is off", () => {
    const ev = { id: "cpi", title: "US CPI", time: T0 + 13 * H1 + 30 * M1 };
    const pre = stepRiskState(emptyRiskState(), { ...noInputs, events: [ev] }, ev.time - 55 * M1, cfg, ALL_ON);
    expect(pre.notices[0]).toEqual({ kind: "broadcast", text: "📅 <b>US CPI at 13:30 UTC</b> — signals will pause 13:00–14:00" });
    const again = stepRiskState(pre.state, { ...noInputs, events: [ev] }, ev.time - 50 * M1, cfg, ALL_ON);
    expect(again.notices).toHaveLength(0);
    const during = stepRiskState(again.state, { ...noInputs, events: [ev] }, ev.time - 10 * M1, cfg, ALL_ON);
    expect(during.state.pauses[0]?.kind).toBe("news");
    const off = stepRiskState(emptyRiskState(), { ...noInputs, events: [ev] }, ev.time, cfg, { ...ALL_ON, news: false });
    expect(off.state.pauses).toHaveLength(0);
  });
});

// ───────────── risk manager ─────────────

function group(symbol: string, direction: "long" | "short", grade: Grade, confidence = 60): GroupedSignal {
  return {
    key: `${symbol}:${direction}:${grade}:${confidence}`,
    symbol,
    direction,
    kind: "entry",
    regime: "TREND",
    strategies: ["trend_pullback"],
    grade,
    confidence,
    primary: {} as GroupedSignal["primary"],
    components: [],
    createdAt: T0,
    expiresAt: T0 + 45 * M1,
    price: 100,
    atr15m: 1,
    reasons: [],
    factors: {},
  };
}

const send = (g: GroupedSignal): Decision => ({ status: "send", group: g });

function entry(symbol: string, direction: "long" | "short", grade: Grade, status = "open"): BookEntry {
  return { id: `${symbol}-${direction}`, symbol, direction, kind: "entry", strategies: ["trend_pullback"], grade, createdAt: T0 - H1, expiresAt: T0, status, confidence: 50 };
}

function ctx(over: Partial<RiskContext> = {}): RiskContext {
  return { now: T0, pauses: [], filters: { ...ALL_ON }, active: [], sectorOf: () => "other", returns: () => null, ...over };
}

describe("applyRisk", () => {
  it("blocks longs during a BTC dump pause but lets shorts through", () => {
    const pause: Pause = { key: "d", kind: "btc_dump", side: "long", since: T0, until: T0 + H1, reason: "BTC −3%" };
    const long = send(group("SOLUSDT", "long", "A"));
    const short = send(group("ETHUSDT", "short", "B"));
    applyRisk([long, short], ctx({ pauses: [pause] }), cfg);
    expect(long.status).toBe("risk_blocked");
    expect(long.risk?.reason).toBe("btc_dump");
    expect(short.status).toBe("send");
  });

  it("extreme volatility: only grade A passes", () => {
    const pause: Pause = { key: "v", kind: "extreme_vol", side: "all", allowGrades: ["A"], since: T0, until: null, reason: "ATR 2.3×" };
    const a = send(group("SOLUSDT", "long", "A"));
    const b = send(group("ETHUSDT", "long", "B"));
    applyRisk([a, b], ctx({ pauses: [pause] }), cfg);
    expect(a.status).toBe("send");
    expect(b.risk?.reason).toBe("extreme_vol");
  });

  it("max same direction: blocks a weaker newcomer, replaces a weaker unfilled signal", () => {
    const active = [entry("A1USDT", "long", "A"), entry("A2USDT", "long", "A"), entry("A3USDT", "long", "B"), entry("C1USDT", "long", "C", "pending")];
    const weak = send(group("NEWUSDT", "long", "C"));
    applyRisk([weak], ctx({ active: [...active] }), cfg);
    expect(weak.risk?.reason).toBe("max_direction");
    expect(weak.status).toBe("risk_blocked");

    const strong = send(group("NEW2USDT", "long", "A"));
    applyRisk([strong], ctx({ active: [...active] }), cfg);
    expect(strong.status).toBe("send");
    expect(strong.risk?.action).toBe("replace");
    expect(strong.risk?.replaced?.symbol).toBe("C1USDT");
  });

  it("does not replace a FILLED signal", () => {
    const active = [entry("A1USDT", "long", "C"), entry("A2USDT", "long", "C"), entry("A3USDT", "long", "C"), entry("A4USDT", "long", "C")];
    const strong = send(group("NEWUSDT", "long", "A"));
    applyRisk([strong], ctx({ active }), cfg);
    expect(strong.status).toBe("risk_blocked");
  });

  it("counts signals allowed earlier in the same cycle", () => {
    const ds = ["AUSDT", "BUSDT", "CUSDT", "DUSDT", "EUSDT"].map((s) => send(group(s, "short", "B")));
    applyRisk(ds, ctx(), cfg);
    expect(ds.filter((d) => d.status === "send")).toHaveLength(cfg.risk.exposure.maxSameDirection);
  });

  it("sector limit", () => {
    const sectorOf = (s: string) => (s.startsWith("MEME") ? "Meme" : "other");
    const d = send(group("MEME3USDT", "long", "B"));
    applyRisk([d], ctx({ sectorOf, active: [entry("MEME1USDT", "long", "B"), entry("MEME2USDT", "short", "B")] }), cfg);
    expect(d.risk?.reason).toBe("max_sector");
  });

  it("correlation: blocks with 2 correlated actives, downgrades with 1", () => {
    const series = hourlyReturns(Array.from({ length: 170 }, (_, i) => c(i, 0, 0, 0, 100 + Math.sin(i / 3) * 5, H1)), 168);
    const returns = () => series;
    const two = send(group("NEWUSDT", "long", "A"));
    applyRisk([two], ctx({ returns, active: [entry("X1USDT", "long", "B"), entry("X2USDT", "long", "B")] }), cfg);
    expect(two.risk?.reason).toBe("correlated");
    expect(two.status).toBe("risk_blocked");

    const one = send(group("NEWUSDT", "long", "A"));
    applyRisk([one], ctx({ returns, active: [entry("X1USDT", "long", "B")] }), cfg);
    expect(one.status).toBe("send");
    expect(one.risk?.action).toBe("downgrade");
    expect(one.group.grade).toBe("B");
    expect(one.risk?.originalGrade).toBe("A");
  });

  it("disabled filters do nothing", () => {
    const active = Array.from({ length: 8 }, (_, i) => entry(`S${i}USDT`, i % 2 ? "long" : "short", "A"));
    const d = send(group("NEWUSDT", "long", "C"));
    applyRisk([d], ctx({ active, filters: { ...ALL_ON, exposure: false, sector: false } }), cfg);
    expect(d.status).toBe("send");
  });
});
