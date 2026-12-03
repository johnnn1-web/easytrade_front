/** FQ / SMC / MTF → "✅ Natijalar" topic post (pure). */
import type { SignalStatus } from "../../types/index";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const pair = (symbol: string) => (symbol.endsWith("USDT") ? `${symbol.slice(0, -4)}/USDT` : symbol);

/**
 * TP1 / TP2 always; BE / exit / expired only when the result is positive; null for anything else
 * (stops, cancellations). `link` = the original signal message.
 */
export function buildResultPost(
  doc: { side: string; symbol: string; marketType?: string | null },
  strategyLabel: string,
  status: SignalStatus,
  resultR: number | null,
  link: string | null,
): string | null {
  const r = resultR ?? 0;
  const head =
    status === "tp1"
      ? "🎯 <b>TP1</b> · +1.00R — 50% yopildi, stop BE"
      : status === "tp2"
        ? `🎯🎯 <b>TP2</b> — to'liq yopildi · <b>+${r.toFixed(2)}R</b>`
        : (status === "be" || status === "exit" || status === "expired") && r > 0
          ? `🏁 <b>Foyda bilan yopildi</b> · <b>+${r.toFixed(2)}R</b>`
          : null;
  if (!head) return null;
  const market = doc.marketType === "spot" ? "Spot" : "Futures";
  const lines = [`✅ <b>${esc(pair(doc.symbol))}</b> ${doc.side === "long" ? "LONG" : "SHORT"} · ${market}`, head, `<i>${esc(strategyLabel)}</i>`];
  if (link) lines.push(`<a href="${link}">Signalni ko'rish →</a>`);
  return lines.join("\n");
}
