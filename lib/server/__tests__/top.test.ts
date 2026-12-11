import { fromFq, fqOutcome, swingOutcome } from "../services/top/candidates";
import { TOP_CONFIG } from "../services/top/config";
import { buildTopCaption, buildTopEventText, positionPct, rewardRisk, visible } from "../services/top/format";
import { pickTop, rejectReason, scoreCandidate, type TopCandidate, type TopState } from "../services/top/score";

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 11, 18); // 18:00 UTC — zaxira soatidan keyin

function cand(p: Partial<TopCandidate> = {}): TopCandidate {
  return {
    source: "fq_v3",
    sourceId: Math.random().toString(36).slice(2),
    symbol: "SOLUSDT",
    market: "futures",
    side: "long",
    at: T0,
    timeframe: "1h",
    entryLow: 100,
    entryHigh: 100,
    stop: 95,
    tp: 110,
    tp2: null,
    setup: "pullback",
    reasons: ["Trendda pullback"],
    ...p,
  };
}

const state = (p: Partial<TopState> = {}): TopState => ({ now: T0, sentToday: 0, recentSymbols: new Set(), openSides: [], ...p });

describe("top score", () => {
  it("fq_v3 pullback passes, breakout and engine never do", () => {
    expect(scoreCandidate(cand(), []).score).toBeCloseTo(TOP_CONFIG.prior.fq_v3);
    expect(scoreCandidate(cand({ setup: "breakout" }), []).score).toBe(0);
    const engine = cand({ source: "engine", setup: null });
    const confirm = cand({ source: "fq_v3", at: T0 - H });
    expect(scoreCandidate(engine, [confirm]).score).toBe(0);
  });

  it("fq_4h alone is below the bar, with confluence it passes", () => {
    const c = cand({ source: "fq_4h", timeframe: "4h" });
    expect(rejectReason(scoreCandidate(c, []), state())).toBe("low_score");
    const other = cand({ source: "engine", at: T0 - 2 * H });
    const s = scoreCandidate(c, [other]);
    expect(s.confirmedBy).toEqual(["engine"]);
    expect(rejectReason(s, state())).toBeNull();
  });

  it("confluence ignores other side, other coin, future and >24h old signals", () => {
    const c = cand();
    const others = [
      cand({ source: "engine", side: "short" }),
      cand({ source: "engine", symbol: "BTCUSDT" }),
      cand({ source: "engine", at: T0 + H }),
      cand({ source: "engine", at: T0 - 25 * H }),
    ];
    expect(scoreCandidate(c, others).confirmedBy).toEqual([]);
  });
});

describe("top pick", () => {
  it("caps per day and per symbol, best score first", () => {
    const a = scoreCandidate(cand({ symbol: "AUSDT" }), []);
    const b = scoreCandidate(cand({ symbol: "BUSDT" }), [cand({ source: "smc_4h", symbol: "BUSDT", at: T0 - H })]);
    const dup = scoreCandidate(cand({ symbol: "BUSDT", source: "swing4h" }), []);
    const c = scoreCandidate(cand({ symbol: "CUSDT" }), []);
    const d = scoreCandidate(cand({ symbol: "DUSDT" }), []);
    const picked = pickTop([a, dup, c, d, b], state());
    expect(picked).toHaveLength(TOP_CONFIG.perDay);
    expect(picked[0]!.symbol).toBe("BUSDT");
    expect(picked.filter((x) => x.symbol === "BUSDT")).toHaveLength(1);
  });

  it("keeps the last slot for strong signals before 16:00 UTC", () => {
    const morning = T0 - 10 * H;
    const plain = scoreCandidate(cand({ at: morning }), []);
    expect(rejectReason(plain, state({ now: morning, sentToday: 2 }))).toBe("reserved");
    const strong = scoreCandidate(cand({ at: morning }), [cand({ source: "engine", at: morning - H })]);
    expect(rejectReason(strong, state({ now: morning, sentToday: 2 }))).toBeNull();
  });

  it("rejects stale, cooled-down and max-open", () => {
    const s = scoreCandidate(cand(), []);
    expect(rejectReason(s, state({ now: T0 + H }))).toBe("stale");
    expect(rejectReason(s, state({ recentSymbols: new Set(["SOLUSDT"]) }))).toBe("symbol_cooldown");
    expect(rejectReason(s, state({ openSides: ["long", "long", "short", "short"] }))).toBe("max_open");
  });
});

describe("top format", () => {
  it("caption has levels, R:R, size and fits 1024", () => {
    const s = scoreCandidate(cand({ reasons: ["x".repeat(400), "y".repeat(400), "z".repeat(400)] }), []);
    const text = buildTopCaption(s);
    expect(text).toContain("🟢 LONG <b>#SOL</b>");
    expect(text).toContain("R:R 1:2.0");
    expect(rewardRisk(s)).toBeCloseTo(2);
    expect(positionPct(s, 1)).toBeCloseTo(20);
    expect(visible(text)).toBeLessThanOrEqual(1024);
  });

  it("event texts", () => {
    expect(buildTopEventText("closed", "SOLUSDT", 1.75)).toContain("+1.75R");
    expect(buildTopEventText("closed", "SOLUSDT", -1)).toContain("SL");
    expect(buildTopEventText("tp1", "SOLUSDT", null)).toContain("TP1");
  });
});

describe("top candidates", () => {
  it("maps fq docs and outcomes", () => {
    const c = fromFq({ _id: "1", strategy: "fq_v3", symbol: "SOLUSDT", side: "short", setup: "pullback", entry: 100, stopLoss: 105, tp1: 95, tp2: 90, status: "open", sentAt: new Date(T0) });
    expect(c).toMatchObject({ side: "short", timeframe: "1h", tp: 95, tp2: 90, at: T0 });
    expect(fromFq({ _id: "2", strategy: "smc_5m", symbol: "X", side: "long", entry: 1, stopLoss: 0.9, tp1: 1.2, status: "open" })).toBeNull();
    expect(fqOutcome({ status: "sl", resultR: -1 })).toEqual({ progress: "closed", resultR: -1 });
    expect(fqOutcome({ status: "cancelled", resultR: null }).progress).toBe("cancelled");
    expect(swingOutcome({ status: "open", tp1Hit: true, resultR: null }).progress).toBe("tp1");
  });
});
