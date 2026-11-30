import { explainGroup, strategyWhy } from "../signal-engine/explain";
import { formatEntry, formatEntryCore, visibleLength } from "../signal-engine/telegram-format";
import type { GroupedSignal, Signal } from "../signal-engine/types";

const base: Omit<Signal, "strategy" | "factors" | "reasons"> = {
  symbol: "SOLUSDT",
  direction: "long",
  kind: "entry",
  entryZoneLow: 182.4,
  entryZoneHigh: 183.1,
  stopLoss: 179.8,
  tp1: 186.5,
  tp2: 190.2,
  confidence: 70,
  triggerTime: 0,
  expiresAt: 45 * 60_000,
  invalidation: null,
};

const tp: Signal = { ...base, strategy: "trend_pullback", reasons: [], factors: { tp_adx4h: 31, tp_zone: "ema", tp_engulf: true } };
const fs: Signal = { ...base, strategy: "funding_squeeze", reasons: [], factors: { fs_funding: -0.0006, fs_oi_chg_pct: 4.2 } };

export const group: GroupedSignal = {
  key: "k",
  symbol: "SOLUSDT",
  direction: "long",
  kind: "entry",
  regime: "TREND",
  strategies: ["trend_pullback", "funding_squeeze"],
  grade: "B",
  confidence: 82,
  primary: tp,
  components: [tp, fs],
  createdAt: 0,
  expiresAt: 45 * 60_000,
  price: 183,
  atr15m: 1,
  reasons: [],
  factors: {
    ...tp.factors,
    ...fs.factors,
    tgt_tp1_src: "pd+swing1h",
    tgt_tp2_src: "pw",
    usdtd: 8.4,
    usdtd_chg_4h_pp: -0.12,
    usdtd_with: true,
    mkt_state: "late_long",
    mkt_up4h_pct: 82,
    sf_rs_btc_pct: 1.8,
    sf_vwap_dist_pct: 0.4,
    df_wall_ahead: true,
  },
};

describe("explain", () => {
  it("one Uzbek line per strategy from its own factors", () => {
    expect(strategyWhy(tp)).toContain("4H trend yuqoriga (ADX 31)");
    expect(strategyWhy(tp)).toContain("bullish engulfing");
    expect(strategyWhy(fs)).toContain("funding manfiy (-0.060%)");
  });

  it("confirmations and risks come from group factors", () => {
    const e = explainGroup(group);
    expect(e.why).toHaveLength(2);
    expect(e.confirm.join(" ")).toContain("2 ta strategiya");
    expect(e.confirm.join(" ")).toContain("TP1 — kunlik high/low + 1H swing");
    expect(e.confirm.join(" ")).toContain("USDT.D 4 soatda tushdi (-0.12 pp) — LONG foydasiga");
    expect(e.warn.join(" ")).toContain("kech kirish");
    expect(e.warn.join(" ")).toContain("ask devori");
  });

  it("full message has the why block; core alone fits a caption", () => {
    const full = formatEntry(group);
    expect(full).toContain("📌 <b>Nega kirildi:</b>");
    expect(full).not.toContain("Reasons:");
    expect(visibleLength(formatEntryCore(group))).toBeLessThan(1024);
  });
});
