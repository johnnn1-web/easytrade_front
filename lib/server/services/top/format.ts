/** Top signallar: Telegram matnlari (sof — testlanadi). */
import { TOP_CONFIG, SOURCE_LABEL, type TopSource } from "./config";
import { confidenceLabel, type Scored } from "./score";

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function fmtPrice(price: number): string {
  const digits = price >= 1000 ? 1 : price >= 1 ? 4 : price >= 0.01 ? 5 : 8;
  return Number(price.toFixed(digits)).toLocaleString("en-US", { maximumFractionDigits: digits });
}

export const coinName = (symbol: string) => (symbol.endsWith("USDT") ? symbol.slice(0, -4) : symbol);

const pct = (from: number, to: number) => {
  const v = ((to - from) / from) * 100;
  return `${v >= 0 ? "+" : ""}${v.toFixed(1)}%`;
};

export const entryMid = (s: Pick<Scored, "entryLow" | "entryHigh">) => (s.entryLow + s.entryHigh) / 2;

/** Maqsad R:R (asosiy TP bo'yicha). */
export function rewardRisk(s: Pick<Scored, "entryLow" | "entryHigh" | "stop" | "tp">): number {
  const e = entryMid(s);
  const risk = Math.abs(e - s.stop);
  return risk > 0 ? Math.abs(s.tp - e) / risk : 0;
}

/** Kapitalning riskPct% riski uchun pozitsiya hajmi (% kapital). */
export function positionPct(s: Pick<Scored, "entryLow" | "entryHigh" | "stop">, riskPct: number = TOP_CONFIG.riskPct): number {
  const e = entryMid(s);
  const slPct = (Math.abs(e - s.stop) / e) * 100;
  return slPct > 0 ? riskPct / slPct * 100 : 0;
}

/** Limit kutadigan manbalar (narx zonaga qaytishi kerak). */
const LIMIT_SOURCES: TopSource[] = ["smc_4h"];

/** Rasm ostidagi caption (HTML, ≤1024 ko'rinadigan belgi). */
export function buildTopCaption(s: Scored): string {
  const long = s.side === "long";
  const e = entryMid(s);
  const conf = confidenceLabel(s.score);
  const limit = LIMIT_SOURCES.includes(s.source);
  const entry =
    s.entryLow === s.entryHigh ? fmtPrice(s.entryLow) : `${fmtPrice(Math.min(s.entryLow, s.entryHigh))} – ${fmtPrice(Math.max(s.entryLow, s.entryHigh))}`;
  const reasons = [...s.reasons];
  if (s.confirmedBy.length) reasons.push(`Boshqa strategiya ham tasdiqladi: ${s.confirmedBy.map((x) => SOURCE_LABEL[x]).join(", ")}`);
  const lines = [
    `${long ? "🟢 LONG" : "🔴 SHORT"} <b>#${esc(coinName(s.symbol))}</b> · Ishonch: <b>${conf}</b> · ${s.timeframe.toUpperCase()}`,
    "",
    `${limit ? "Limit kirish" : "Kirish"}: <code>${entry}</code>${limit ? " (narx qaytishini kuting)" : ""}`,
    `SL: <code>${fmtPrice(s.stop)}</code> (${pct(e, s.stop)})`,
    `TP: <code>${fmtPrice(s.tp)}</code> (${pct(e, s.tp)}) · R:R 1:${rewardRisk(s).toFixed(1)}`,
  ];
  if (s.tp2) lines.push(`TP2: <code>${fmtPrice(s.tp2)}</code> (${pct(e, s.tp2)}) — TP1 da yarmini yoping`);
  lines.push("", "<b>Nega:</b>", ...reasons.slice(0, 3).map((r) => `• ${esc(r)}`));
  lines.push("", `Risk: kapitalning ${TOP_CONFIG.riskPct}% → pozitsiya ~${Math.round(positionPct(s))}% · ${esc(SOURCE_LABEL[s.source])}`);
  return trimCaption(lines.join("\n"));
}

/** Telegram caption chegarasi: sig'masa — "Nega" qatorlari qisqartiriladi. */
function trimCaption(text: string, max = 1024): string {
  if (visible(text) <= max) return text;
  const lines = text.split("\n");
  while (visible(lines.join("\n")) > max) {
    const i = lines.findLastIndex((l) => l.startsWith("• "));
    if (i < 0) break;
    lines.splice(i, 1);
  }
  return lines.join("\n");
}

export const visible = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&(amp|lt|gt);/g, "x").length;

export type TopEvent = "filled" | "tp1" | "closed" | "cancelled";

/** Signalga javob: holat o'zgardi. */
export function buildTopEventText(event: TopEvent, symbol: string, resultR: number | null): string {
  const c = `#${esc(coinName(symbol))}`;
  const r = resultR == null ? "" : ` ${resultR >= 0 ? "+" : ""}${resultR.toFixed(2)}R`;
  switch (event) {
    case "filled":
      return `▶️ ${c}: limit to'ldi — pozitsiya ochildi.`;
    case "tp1":
      return `✅ ${c}: TP1 urildi — yarmini yoping, stopni kirishga (BE) suring.`;
    case "cancelled":
      return `⚪️ ${c}: narx kirishga qaytmadi — signal bekor.`;
    case "closed":
      if (resultR == null) return `🏁 ${c}: savdo yopildi.`;
      return resultR > 0.05 ? `🏁 ${c}: yopildi, foyda${r}` : resultR < -0.05 ? `❌ ${c}: SL — zarar${r}` : `➖ ${c}: yopildi ~0R (BE)`;
  }
}
