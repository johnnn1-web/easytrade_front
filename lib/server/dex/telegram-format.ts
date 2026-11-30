import type { DexPair, DexSafety, DexSetup, DexStatus } from "./types";

const STRATEGY_TITLE: Record<DexSetup["strategy"], string> = {
  new_launch: "NEW LAUNCH",
  trend_momentum: "TREND MOMENTUM",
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

export function formatDexSignal(p: DexPair, s: DexSetup, safety: DexSafety, nowMs: number): string {
  const pctFromEntry = (x: number) => signedPct(((x - s.entry) / s.entry) * 100, 0);
  const lp = safety.lpLockedPct === null ? "?" : `${safety.lpLockedPct.toFixed(0)}%`;
  const top10 = safety.top10Pct === null ? "?" : `${safety.top10Pct.toFixed(0)}%`;
  const bs = p.txns.m5.sells === 0 ? p.txns.m5.buys : p.txns.m5.buys / p.txns.m5.sells;
  const lines = [
    `🟣 <b>DEX · SOL · ${STRATEGY_TITLE[s.strategy]}</b>`,
    `<b>$${esc(p.symbol)}</b> ${esc(p.name)}${p.pairCreatedAt ? ` (yoshi ${fmtAge(nowMs - p.pairCreatedAt)})` : ""}`,
    `Narx: ${fmtTokenPrice(s.entry)} | MC: ${fmtUsdShort(p.marketCap || p.fdv)} | Liq: ${fmtUsdShort(p.liquidityUsd)}`,
    `5m: hajm ${fmtUsdShort(p.volume.m5)} · B/S ${bs.toFixed(1)} · ${signedPct(p.priceChange.m5)} | 1h ${signedPct(p.priceChange.h1, 0)}`,
    `Xavfsizlik ${LEVEL_ICON[safety.level]}: mint${safety.mintAuthority ? "✖" : "✔"} freeze${safety.freezeAuthority ? "✖" : "✔"} LP ${lp} · top10 ${top10}${safety.warnings.length ? ` · ⚠️ ${esc(safety.warnings.slice(0, 2).join(", "))}` : ""}`,
    `SL ${fmtTokenPrice(s.stopLoss)} (${pctFromEntry(s.stopLoss)}) · TP1 ${pctFromEntry(s.tp1)} · TP2 ${pctFromEntry(s.tp2)} · ${s.timeStopH}h`,
    "",
    "<b>Nega:</b>",
    ...s.reasons.map((r) => `• ${esc(r)}`),
    "",
    `<a href="${p.url}">DexScreener</a> · <code>${p.mint}</code>`,
    "<i>Paper trade · memecoin — yuqori xavf</i>",
  ];
  return lines.join("\n");
}

const EVENT_TEXT: Partial<Record<DexStatus, string>> = {
  tp1: "✅ TP1 — yarmi yopildi, stop kirishga (BE)",
  tp2: "🎯 TP2 — to'liq yopildi",
  sl: "🛑 Stop",
  be: "⚪ BE — qolgan qism kirish narxida yopildi",
  timeout: "⏱ Vaqt tugadi — yopildi",
  rug: "☠️ RUG — likvidlik keskin tushdi, chiqildi",
};

export function formatDexUpdate(
  symbol: string,
  event: DexStatus,
  price: number,
  result: { resultPct: number | null; resultR: number | null },
): string {
  const head = `${EVENT_TEXT[event] ?? event} · <b>$${esc(symbol)}</b> @ ${fmtTokenPrice(price)}`;
  if (result.resultPct === null) return head;
  const r = result.resultR === null ? "" : ` (${result.resultR >= 0 ? "+" : "−"}${Math.abs(result.resultR).toFixed(2)}R)`;
  return `${head}\nNatija: <b>${signedPct(result.resultPct)}</b>${r}`;
}
