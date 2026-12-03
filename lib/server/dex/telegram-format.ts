import { DEX_CONFIG } from "./config";
import type { DexDetection, DexPair, DexSafety, DexStatus, EntryPlan } from "./types";

const optPct = (x: number | null | undefined) => (x === null || x === undefined ? "?" : `${x.toFixed(0)}%`);

const STRATEGY_TITLE: Record<DexDetection["strategy"], string> = {
  new_launch: "NEW LAUNCH",
  trend_momentum: "TREND MOMENTUM",
  first_pullback: "FIRST PULLBACK",
  migration: "MIGRATION FLUSH",
  accumulation: "ACCUMULATION BREAKOUT",
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function fmtUsdShort(x: number): string {
  if (x >= 1e9) return `$${(x / 1e9).toFixed(2)}B`;
  if (x >= 1e6) return `$${(x / 1e6).toFixed(2)}M`;
  if (x >= 1e3) return `$${(x / 1e3).toFixed(0)}k`;
  return `$${x.toFixed(0)}`;
}

/** Small memecoin prices: keep 4 significant digits. */
export function fmtTokenPrice(x: number): string {
  if (!Number.isFinite(x) || x <= 0) return "—";
  if (x >= 1) return `$${x.toFixed(4)}`;
  return `$${x.toPrecision(4)}`;
}

const signedPct = (x: number, d = 1) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(d)}%`;

export function fmtAge(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min} daq`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} soat ${min % 60} daq`;
  return `${Math.floor(h / 24)} kun`;
}

const LEVEL_ICON: Record<DexSafety["level"], string> = { green: "🟢", yellow: "🟡", red: "🔴" };

/** Signal text (HTML). Kept under Telegram's 1024-char photo caption limit where possible. */
export function formatDexSignal(p: DexPair, d: DexDetection, plan: EntryPlan, safety: DexSafety, nowMs: number): string {
  const fromEntry = (x: number) => signedPct(((x - plan.entry) / plan.entry) * 100, 0);
  const lp = safety.lpLockedPct === null ? "?" : `${safety.lpLockedPct.toFixed(0)}%`;
  const top10 = safety.top10Pct === null ? "?" : `${safety.top10Pct.toFixed(0)}%`;
  const entryLine =
    plan.mode === "market"
      ? `🟢 <b>Kirish: hozir</b> ${fmtTokenPrice(plan.entry)}`
      : `⏳ <b>Kirish zonasi:</b> ${fmtTokenPrice(plan.zoneLow)} – ${fmtTokenPrice(plan.zoneHigh)} (${plan.validMin} daq ichida, hozir ${fmtTokenPrice(p.priceUsd)})`;
  const lines = [
    `🟣 <b>DEX · SOL · ${STRATEGY_TITLE[d.strategy]}</b>`,
    `<b>$${esc(p.symbol)}</b>${p.pairCreatedAt ? ` · yoshi ${fmtAge(nowMs - p.pairCreatedAt)}` : ""} · MC ${fmtUsdShort(p.marketCap || p.fdv)} · Liq ${fmtUsdShort(p.liquidityUsd)}`,
    "",
    entryLine,
    `🛑 SL ${fmtTokenPrice(plan.stopLoss)} (${fromEntry(plan.stopLoss)})`,
    `🎯 TP1 ${fmtTokenPrice(plan.tp1)} (${fromEntry(plan.tp1)}) — yarmini yop, stop BE`,
    `🏃 Qolgani trailing (−${DEX_CONFIG.lifecycle.trailPct[d.strategy]}% cho'qqidan) · TP2 ${fmtTokenPrice(plan.tp2)} (${fromEntry(plan.tp2)}) dan keyin trail 2x tor`,
    "",
    "<b>Grafik:</b>",
    ...plan.notes.map((n) => `• ${esc(n)}`),
    "<b>Oqim:</b>",
    ...d.reasons.map((r) => `• ${esc(r)}`),
    `Xavfsizlik ${LEVEL_ICON[safety.level]} mint${safety.mintAuthority ? "✖" : "✔"} freeze${safety.freezeAuthority ? "✖" : "✔"} LP ${lp} · top10 ${top10}`,
    `Holder max ${optPct(safety.maxHolderPct)} · insiderlar ${optPct(safety.insiderPct)} · dev ${optPct(safety.creatorPct)}`,
    "",
    `<a href="${p.url}">DexScreener</a> · <code>${p.mint}</code>`,
    `<i>Paper trade · ${d.timeStopH}h · memecoin — yuqori xavf</i>`,
  ];
  return lines.join("\n");
}

const EVENT_TEXT: Partial<Record<DexStatus | "filled", string>> = {
  filled: "📥 Zonaga tushdi — kirildi",
  expired: "⌛ Zona kelmadi — signal bekor (savdo yo'q)",
  tp1: "✅ TP1 — yarmi yopildi, stop BE, qolgani trailing",
  trail: "🏁 Trailing stop — runner yopildi",
  tp2: "🎯 TP2 — to'liq yopildi",
  sl: "🛑 Stop",
  be: "⚪ BE — qolgan qism kirish narxida yopildi",
  timeout: "⏱ Vaqt tugadi — yopildi",
  rug: "☠️ RUG — likvidlik keskin tushdi, chiqildi",
};

export function formatDexUpdate(
  symbol: string,
  event: DexStatus | "filled",
  price: number,
  result: { resultPct: number | null; resultR: number | null },
): string {
  const head = `${EVENT_TEXT[event] ?? event} · <b>$${esc(symbol)}</b> @ ${fmtTokenPrice(price)}`;
  if (result.resultPct === null) return head;
  const r = result.resultR === null ? "" : ` (${result.resultR >= 0 ? "+" : "−"}${Math.abs(result.resultR).toFixed(2)}R)`;
  return `${head}\nNatija: <b>${signedPct(result.resultPct)}</b>${r}`;
}

/** DEX events that count as a success: TP hit, or a final close in profit. */
export function isDexSuccess(event: DexStatus | "filled", resultPct: number | null): boolean {
  if (event === "tp1" || event === "tp2") return true;
  return (event === "trail" || event === "be" || event === "timeout") && resultPct !== null && resultPct > 0;
}

/** Post for the "✅ Natijalar" topic. `link` = the original DEX signal message. */
export function formatDexResultPost(
  symbol: string,
  strategy: DexDetection["strategy"],
  event: DexStatus | "filled",
  price: number,
  result: { resultPct: number | null; resultR: number | null },
  tp1MovePct: number | null,
  link: string | null,
): string | null {
  if (!isDexSuccess(event, result.resultPct)) return null;
  const r = result.resultR === null ? "" : ` (${result.resultR >= 0 ? "+" : "−"}${Math.abs(result.resultR).toFixed(2)}R)`;
  const head =
    event === "tp1"
      ? `🎯 <b>TP1</b>${tp1MovePct !== null ? ` · ${signedPct(tp1MovePct)}` : ""} — yarmi yopildi, qolgani trailing`
      : event === "tp2"
        ? `🎯🎯 <b>TP2</b> — to'liq yopildi · <b>${signedPct(result.resultPct ?? 0)}</b>${r}`
        : `🏁 <b>Foyda bilan yopildi</b> · <b>${signedPct(result.resultPct ?? 0)}</b>${r}`;
  const lines = [`✅ <b>$${esc(symbol)}</b> · DEX (Solana)`, `${head} @ ${fmtTokenPrice(price)}`, `<i>${STRATEGY_TITLE[strategy] ?? strategy}</i>`];
  if (link) lines.push(`<a href="${link}">Signalni ko'rish →</a>`);
  return lines.join("\n");
}
