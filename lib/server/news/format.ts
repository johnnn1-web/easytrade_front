/** Telegram text for the "📰 Yangiliklar" topic (pure). */
import type { Bias, Impact, NewsRead } from "./classify";
import type { RawNews } from "./sources";

export interface MarketSnapshot {
  btcPrice: number | null;
  btc24hPct: number | null;
  /** 4H regime (null = unknown). */
  btcUp: boolean | null;
  altUp: boolean | null;
  domUp: boolean | null;
  /** 24h % change of the coins the story names (futures tickers that exist). */
  coins: { symbol: string; pct24h: number }[];
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const signed = (x: number, d = 1) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(d)}%`;
const arrow = (f: boolean | null) => (f === null ? "—" : f ? "▲" : "▼");

const IMPACT_TEXT: Record<Impact, string> = { high: "🔴 Muhim", medium: "🟠 O'rtacha", low: "⚪ Past" };
const BIAS_TEXT: Record<Bias, string> = { bullish: "📈 Ijobiy", bearish: "📉 Salbiy", neutral: "↔️ Noaniq" };

export function ago(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min} daqiqa oldin`;
  return `${Math.floor(min / 60)} soat ${min % 60} daqiqa oldin`;
}

/** What the story may mean for price, given the 4H trend. A hint for reading, not a forecast. */
export function likelyEffect(read: NewsRead, m: Pick<MarketSnapshot, "btcUp">): string {
  const coins = read.coins.filter((c) => c !== "USDT" && c !== "USDC");
  if (read.topic === "Binance listing") {
    return `Listing xabarida ${coins.join(", ") || "coin"} odatda tez ko'tariladi, keyin ko'pincha qaytadi ("sell the news").`;
  }
  if (read.topic === "Binance delisting") return `Delistingda ${coins.join(", ") || "coin"} odatda keskin tushadi, likvidlik kamayadi.`;
  const scope = coins.length && !coins.includes("BTC") && !coins.includes("ETH") ? ` Ta'sir asosan ${coins.join(", ")} ga.` : "";
  const trend = m.btcUp === null ? null : m.btcUp ? "yuqoriga" : "pastga";
  if (read.bias === "bullish") {
    if (trend === null) return `Ijobiy yangilik — o'sish bosimi bo'lishi mumkin.${scope}`;
    return m.btcUp
      ? `Ijobiy yangilik 4H trend (${trend}) bilan bir tomonda — o'sish davom etishi mumkin.${scope}`
      : `Ijobiy yangilik, lekin 4H trend ${trend} — qisqa sakrash bo'lishi mumkin, trend hali tasdiqlanmagan.${scope}`;
  }
  if (read.bias === "bearish") {
    if (trend === null) return `Salbiy yangilik — sotuv bosimi bo'lishi mumkin.${scope}`;
    return m.btcUp
      ? `Salbiy yangilik, lekin 4H trend ${trend} — qisqa tushish / volatillik bo'lishi mumkin, trend buzilmaguncha.${scope}`
      : `Salbiy yangilik pasayish trendi bilan bir tomonda — bosim kuchayishi mumkin.${scope}`;
  }
  if (/FED|Makro/.test(read.topic)) return "Natija chiqqanda keskin harakat bo'lishi mumkin — ikki tomonga ham. Spread va slippage oshadi.";
  return `Yo'nalish noaniq — volatillik oshishi mumkin.${scope}`;
}

export function marketLine(m: MarketSnapshot): string | null {
  const parts: string[] = [];
  if (m.btcPrice !== null) parts.push(`BTC $${Math.round(m.btcPrice).toLocaleString("en-US")}${m.btc24hPct !== null ? ` (24s ${signed(m.btc24hPct)})` : ""}`);
  if (m.btcUp !== null || m.altUp !== null) parts.push(`4H: BTC ${arrow(m.btcUp)} · TOTAL3 ${arrow(m.altUp)} · BTC.D ${arrow(m.domUp)}`);
  for (const c of m.coins) parts.push(`${c.symbol} 24s ${signed(c.pct24h)}`);
  return parts.length ? parts.join(" · ") : null;
}

export function formatNews(n: RawNews, read: NewsRead, m: MarketSnapshot, nowMs: number): string {
  const lines = [
    `📰 <b>${esc(read.topic)}</b> · ${IMPACT_TEXT[read.impact]} · ${BIAS_TEXT[read.bias]}`,
    "",
    `<b>${esc(n.title)}</b>`,
    `<i>${esc(n.source)} · ${ago(nowMs - n.publishedAt)}${read.coins.length ? ` · ${read.coins.map(esc).join(", ")}` : ""}</i>`,
  ];
  const market = marketLine(m);
  if (market) lines.push("", `📊 ${market}`);
  lines.push(`🧭 ${esc(likelyEffect(read, m))}`, "", `<a href="${esc(n.url)}">O'qish →</a> · <i>ma'lumot uchun, signal emas</i>`);
  return lines.join("\n");
}

export function formatMacroReminder(title: string, timeMs: number, nowMs: number, m: MarketSnapshot): string {
  const min = Math.max(0, Math.round((timeMs - nowMs) / 60_000));
  const hhmm = new Date(timeMs).toISOString().slice(11, 16);
  const lines = [
    `⏰ <b>Makro voqea ${min} daqiqadan keyin</b> · 🔴 Muhim`,
    "",
    `<b>${esc(title)}</b> — ${hhmm} UTC`,
  ];
  const market = marketLine(m);
  if (market) lines.push("", `📊 ${market}`);
  lines.push("🧭 Chiqish paytida keskin harakat va slippage bo'lishi mumkin. Yangi pozitsiya ochishdan oldin natijani kuting.", "", "<i>ma'lumot uchun, signal emas</i>");
  return lines.join("\n");
}
