/** FQ / SMC / MTF → "✅ Natijalar" topic post (pure formatter). */
import { buildResultPost } from "../services/fq-strategy/result-post";

describe("results topic — FQ / SMC / MTF", () => {
  const doc = { side: "short", symbol: "LINKUSDT", marketType: "futures" };

  it("TP1 / TP2 always, BE / expired only in profit, stop never", () => {
    expect(buildResultPost(doc, "FQ 1H", "tp1", 1, null)).toContain("TP1");
    expect(buildResultPost(doc, "FQ 1H", "tp2", 2.4, null)).toContain("+2.40R");
    expect(buildResultPost(doc, "FQ 1H", "be", 0.5, null)).toContain("Foyda bilan yopildi");
    expect(buildResultPost(doc, "FQ 1H", "expired", -0.3, null)).toBeNull();
    expect(buildResultPost(doc, "FQ 1H", "sl", -1, null)).toBeNull();
    expect(buildResultPost(doc, "FQ 1H", "cancelled", 0, null)).toBeNull();
  });

  it("names the coin, side, market, strategy and links the signal", () => {
    const post = buildResultPost(doc, "SMC 4H", "tp2", 3, "https://t.me/c/1/59")!;
    expect(post).toContain("LINK/USDT");
    expect(post).toContain("SHORT · Futures");
    expect(post).toContain("SMC 4H");
    expect(post).toContain("https://t.me/c/1/59");
  });
});
