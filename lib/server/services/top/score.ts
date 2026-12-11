/** Top signallar: ball va tanlash (sof funksiyalar — test va replay bilan bir xil). */
import { TOP_CONFIG, type TopSource } from "./config";

export type TopSide = "long" | "short";

/** Har qanday manbadan kelgan signalning yagona shakli. */
export interface TopCandidate {
  source: TopSource;
  sourceId: string;
  symbol: string;
  /** Binance bozori (grafik uchun). */
  market: "spot" | "futures";
  side: TopSide;
  /** Signal vaqti (ms). */
  at: number;
  timeframe: "15m" | "1h" | "4h";
  entryLow: number;
  entryHigh: number;
  stop: number;
  /** Asosiy maqsad (TP1 yoki yagona TP). */
  tp: number;
  tp2: number | null;
  /** FQ setup turi (pullback / breakout); boshqalarda null. */
  setup: string | null;
  /** Manbaning o'z izohlari (qisqa). */
  reasons: string[];
}

export interface Scored extends TopCandidate {
  score: number;
  /** Shu coin + yo'nalishni tasdiqlagan boshqa manbalar. */
  confirmedBy: TopSource[];
}

const cfg = TOP_CONFIG;

export function priorOf(c: Pick<TopCandidate, "source" | "setup">): number {
  if (c.source === "fq_v3" && c.setup === "breakout") return cfg.prior.fq_v3_breakout;
  return cfg.prior[c.source];
}

/** `others` — shu paytgacha (24 soat ichida) boshqa manbalardan kelgan signallar. */
export function scoreCandidate(c: TopCandidate, others: TopCandidate[]): Scored {
  const confirmedBy = [
    ...new Set(
      others
        .filter(
          (o) =>
            o.source !== c.source &&
            o.symbol === c.symbol &&
            o.side === c.side &&
            o.at <= c.at &&
            c.at - o.at <= cfg.confluenceMs,
        )
        .map((o) => o.source),
    ),
  ];
  const prior = priorOf(c);
  // Isbotlanmagan manba (prior 0) konfluens bilan ham o'tmaydi.
  const score = prior > 0 ? prior + (confirmedBy.length ? cfg.confluenceBonus : 0) : 0;
  return { ...c, score: Math.round(score * 1000) / 1000, confirmedBy };
}

export const confidenceLabel = (score: number) => (score >= cfg.highScore ? "YUQORI" : "O'RTA");

/** Hozirgi Top holati (tanlash cheklovlari uchun). */
export interface TopState {
  now: number;
  /** Bugun (UTC) yuborilganlar soni. */
  sentToday: number;
  /** Oxirgi 24 soatda yuborilgan coinlar. */
  recentSymbols: Set<string>;
  /** Hozir ochiq Top pozitsiyalari yo'nalishlari. */
  openSides: TopSide[];
}

export type RejectReason = "low_score" | "stale" | "daily_cap" | "reserved" | "symbol_cooldown" | "max_open";

/** Bitta nomzod hozir yuborilishi mumkinmi (null — ha). */
export function rejectReason(s: Scored, st: TopState): RejectReason | null {
  if (s.score < cfg.minScore) return "low_score";
  if (st.now - s.at > cfg.freshMs) return "stale";
  if (st.sentToday >= cfg.perDay) return "daily_cap";
  const hour = new Date(st.now).getUTCHours();
  if (st.sentToday === cfg.perDay - 1 && hour < cfg.reserveUntilHour && s.score < cfg.highScore) return "reserved";
  if (st.recentSymbols.has(s.symbol)) return "symbol_cooldown";
  if (st.openSides.length >= cfg.maxOpen) return "max_open";
  return null;
}

/**
 * Bir siklda: nomzodlarni ball bo'yicha saralab, cheklovlarga sig'adiganlarini tanlaydi (holatni yangilab boradi).
 * Bir coin bir siklda faqat bir marta (eng yuqori balli manba).
 */
export function pickTop(fresh: Scored[], st: TopState): Scored[] {
  const picked: Scored[] = [];
  const state: TopState = { ...st, recentSymbols: new Set(st.recentSymbols), openSides: [...st.openSides] };
  for (const s of [...fresh].sort((a, b) => b.score - a.score || a.at - b.at)) {
    if (rejectReason(s, state)) continue;
    picked.push(s);
    state.sentToday += 1;
    state.recentSymbols.add(s.symbol);
    state.openSides.push(s.side);
  }
  return picked;
}
