/**
 * "📊 Chart tahlili" — the analyst's read rendered in Uzbek from the signal's own `an_*` factors
 * (so the website, Telegram and a DB row all show the same thing; no AI, no invented numbers).
 */
import type { Direction, FactorValue } from "../types";

type F = Record<string, FactorValue>;
const num = (x: FactorValue | undefined): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const str = (x: FactorValue | undefined): string | null => (typeof x === "string" ? x : null);
const signed = (x: number, d = 1) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;

const PHASE_UZ: Record<string, string> = {
  range: "range (aniq yo'nalish yo'q)",
  impulse: "impuls (trend harakatda)",
  pullback: "pullback (trend ichida orqaga qaytish)",
  extended: "kuchli momentum (narx o'rtachadan ancha uzoqda)",
  reversal: "burilish (4H da yangi CHoCH)",
};

const QUAD_UZ: Record<string, string> = {
  new_longs: "yangi longlar ochilmoqda",
  short_covering: "shortlar yopilmoqda (short covering)",
  new_shorts: "yangi shortlar ochilmoqda",
  long_liquidation: "longlar yopilmoqda / likvidatsiya",
  oi_build: "narx joyida, pozitsiyalar yig'ilmoqda",
  oi_flush: "narx joyida, pozitsiyalar chiqib ketmoqda",
  flat: "sezilarli o'zgarish yo'q",
};

const EVENT_UZ: Record<string, string> = { bos_up: "BOS↑", bos_down: "BOS↓", choch_up: "CHoCH↑", choch_down: "CHoCH↓" };

export function biasLabel(bias: number): string {
  if (bias >= 60) return "kuchli bullish";
  if (bias >= 25) return "bullish";
  if (bias <= -60) return "kuchli bearish";
  if (bias <= -25) return "bearish";
  return "neytral";
}

function tf(f: F, prefix: string, name: string): string | null {
  const state = num(f[`${prefix}_state`]);
  if (state === null) return null;
  const arrow = state > 0 ? "↑" : state < 0 ? "↓" : "→";
  const label = str(f[`${prefix}_label`]);
  const ev = str(f[`${prefix}_event`]);
  const age = num(f[`${prefix}_event_age`]);
  const evText = ev ? ` ${EVENT_UZ[ev] ?? ev}${age !== null ? ` (${age} sham oldin)` : ""}` : "";
  return `${name} ${arrow}${label && label !== "—" ? ` ${label}` : ""}${evText}`;
}

/** Lines of the chart read (no header). `fmt` formats prices. */
export function chartReadLines(f: F, direction: Direction, fmt: (p: number) => string): string[] {
  const bias = num(f.an_bias);
  if (bias === null) return [];
  const long = direction === "long";
  const lines: string[] = [];

  const phase = str(f.an_phase);
  lines.push(`Bias ${signed(bias, 0)} (${biasLabel(bias)})${phase ? ` · faza: ${PHASE_UZ[phase] ?? phase}` : ""}`);

  const st = [tf(f, "an_s1d", "1D"), tf(f, "an_s4h", "4H"), tf(f, "an_s1h", "1H")].filter((x): x is string => x !== null);
  if (st.length) lines.push(`Struktura: ${st.join(" · ")}`);

  const pd = num(f.an_pd4h);
  const ext = num(f.an_ext4h);
  const loc: string[] = [];
  if (pd !== null) {
    const zone = pd >= 0.75 ? "premium — qimmat zona" : pd <= 0.25 ? "discount — arzon zona" : pd >= 0.5 ? "range'ning yuqori yarmi" : "range'ning pastki yarmi";
    loc.push(`4H range'ning ${Math.round(pd * 100)}% ida (${zone})`);
  }
  if (ext !== null) loc.push(`4H EMA50 dan ${signed(ext)} ATR${Math.abs(ext) >= 3 ? " (cho'zilgan)" : ""}`);
  if (loc.length) lines.push(`Joylashuv: ${loc.join(" · ")}`);

  const quad = str(f.an_oi_quad_4h);
  const p4 = num(f.an_price4h_pct);
  const o4 = num(f.an_oi4h_pct);
  if (quad && quad !== "unknown" && p4 !== null && o4 !== null) {
    const q24 = str(f.an_oi_quad_24h);
    lines.push(
      `OI × narx (4h): narx ${signed(p4)}%, OI ${signed(o4)}% → ${QUAD_UZ[quad] ?? quad}${q24 && q24 !== "unknown" && q24 !== quad ? ` · 24h: ${QUAD_UZ[q24] ?? q24}` : ""}`,
    );
  }
  const crowd = str(f.an_crowd);
  if (crowd) lines.push(`Funding: ${crowd === "long" ? "longlar" : "shortlar"} gavjum — teskari tomonga squeeze xavfi`);

  // Scenarios from the nearest strong levels.
  const res1 = num(f.an_res1);
  const res2 = num(f.an_res2);
  const sup1 = num(f.an_sup1);
  const sup2 = num(f.an_sup2);
  if (res1 !== null) lines.push(`Ssenariy ↑: ${fmt(res1)} ustida yopilish → ${res2 !== null ? fmt(res2) : "yangi yuqorilar"}`);
  if (sup1 !== null) lines.push(`Ssenariy ↓: ${fmt(sup1)} ostida yopilish → ${sup2 !== null ? fmt(sup2) : "yangi pastlar"}`);
  const inval = num(f.an_inval);
  if (inval !== null) lines.push(`Bias bekor bo'ladi: 4H ${bias > 0 ? "yopilish " + fmt(inval) + " ostida" : "yopilish " + fmt(inval) + " ustida"}`);

  lines.push(`Xulosa: ${conclusion(f, long)}`);
  return lines;
}

/** One sentence: how the signal fits the big picture. Descriptive only — weights are set by backtests. */
export function conclusion(f: F, long: boolean): string {
  const side = long ? "LONG" : "SHORT";
  if (f.an_with === true) {
    if (f.an_extended === true || f.an_overextended === true)
      return `${side} kuchli momentum bilan: narx o'rtachadan ancha uzoqda. Backtestda bunday signallar o'rtachadan yaxshi ishlagan, lekin keskin qaytishda stop tez urilishi mumkin.`;
    if (f.an_premium_long === true || f.an_discount_short === true) return `${side} trend bilan mos, narx range'ning ${long ? "yuqori (premium)" : "pastki (discount)"} chetida — harakat davomiga tayanadi.`;
    if (f.an_oi_weak === true) return `${side} trend bilan mos, lekin harakatni yangi pul emas, ${long ? "short yopilishi" : "long yopilishi"} haydayapti.`;
    return `${side} katta rasm bilan mos: struktura${f.an_good_location === true ? ", joylashuv" : ""}${f.an_oi_with === true ? " va OI oqimi" : ""} foydasiga.`;
  }
  if (f.an_against === true) {
    if (f.an_htf_against === true) return `${side} 1D va 4H trendiga qarshi (counter-trend) — lokal setupga tayanadi, TP1 ni tez oling.`;
    return `${side} umumiy biasga qarshi — signal lokal setupga tayanadi.`;
  }
  if (f.an_choch_against === true) return `Katta rasm neytral, lekin yaqinda ${long ? "pastga" : "yuqoriga"} CHoCH bo'ldi — tasdiqni kuting.`;
  return "Katta rasm neytral — signal asosan lokal setupga tayanadi.";
}

/** Telegram HTML block. `esc` escapes HTML, `fmt` formats prices. Empty string when no read. */
export function formatChartRead(f: F, direction: Direction, esc: (s: string) => string, fmt: (p: number) => string): string {
  const lines = chartReadLines(f, direction, fmt);
  if (!lines.length) return "";
  const [head, ...rest] = lines;
  return [`📊 <b>Chart tahlili:</b> ${esc(head!)}`, ...rest.map((l) => (l.startsWith("Xulosa:") ? `🧭 <b>${esc(l)}</b>` : `• ${esc(l)}`))].join("\n");
}
