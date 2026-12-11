/** Manba hujjatlari → TopCandidate, va ularning natija holati (sof; mongoose'siz — test/replay uchun). */
import type { TopSource } from "./config";
import type { TopCandidate } from "./score";

export interface FqLike {
  _id: unknown;
  strategy: string;
  symbol: string;
  marketType?: string;
  side: string;
  setup?: string | null;
  entry: number;
  stopLoss: number;
  tp1?: number | null;
  tp2?: number | null;
  score?: number | null;
  status: string;
  resultR?: number | null;
  closedAt?: Date | null;
  sentAt?: Date | null;
  createdAt?: Date;
}

export interface EngineLike {
  _id: unknown;
  symbol: string;
  direction: string;
  grade: "A" | "B" | "C";
  confidence?: number | null;
  primaryStrategy: string;
  strategies?: string[];
  entryZoneLow: number;
  entryZoneHigh: number;
  stopLoss: number;
  tp1: number;
  tp2?: number | null;
  reasons?: string[];
  status: string;
  netR?: number | null;
  closedAt?: Date | null;
  createdAt: Date;
}

export interface SwingLike {
  _id: unknown;
  symbol: string;
  side: string;
  level: number;
  entry: number;
  initialStop: number;
  tp1: number;
  tp1Hit?: boolean;
  status: string;
  resultR?: number | null;
  closedAt?: Date | null;
  createdAt?: Date;
  barTime: Date;
}

const SETUP: Record<string, string> = {
  pullback: "Trendda pullback: narx o'rtacha chiziqqa qaytib, trend yo'nalishida yopildi",
  breakout: "Trend yo'nalishida breakout: narx qarshilik/supportni hajm bilan yorib yopildi",
};

export function fromFq(d: FqLike): TopCandidate | null {
  if (d.strategy !== "fq_v3" && d.strategy !== "fq_4h" && d.strategy !== "smc_4h") return null;
  const tp = d.tp1 ?? d.tp2;
  if (!tp) return null;
  const smc = d.strategy === "smc_4h";
  return {
    source: d.strategy as TopSource,
    sourceId: String(d._id),
    symbol: d.symbol,
    market: d.marketType === "spot" ? "spot" : "futures",
    side: d.side === "short" ? "short" : "long",
    at: (d.sentAt ?? d.createdAt ?? new Date()).getTime(),
    timeframe: d.strategy === "fq_v3" ? "1h" : "4h",
    entryLow: d.entry,
    entryHigh: d.entry,
    stop: d.stopLoss,
    tp,
    tp2: d.tp1 && d.tp2 ? d.tp2 : null,
    setup: d.setup ?? null,
    reasons: smc
      ? ["4H struktura buzildi (BOS), narx Fib 0.618 zonasiga qaytishini kutish — limit order"]
      : [SETUP[d.setup ?? ""] ?? "Trend yo'nalishida signal"],
  };
}

export function fromEngine(d: EngineLike): TopCandidate {
  return {
    source: "engine",
    sourceId: String(d._id),
    symbol: d.symbol,
    market: "futures",
    side: d.direction === "short" ? "short" : "long",
    at: d.createdAt.getTime(),
    timeframe: "15m",
    entryLow: d.entryZoneLow,
    entryHigh: d.entryZoneHigh,
    stop: d.stopLoss,
    tp: d.tp1,
    tp2: d.tp2 ?? null,
    setup: null,
    reasons: (d.reasons ?? []).slice(0, 3),
  };
}

export function fromSwing(d: SwingLike): TopCandidate {
  const long = d.side === "LONG";
  return {
    source: "swing4h",
    sourceId: String(d._id),
    symbol: d.symbol,
    market: "futures",
    side: long ? "long" : "short",
    at: (d.createdAt ?? new Date(d.barTime.getTime() + 4 * 3_600_000)).getTime(),
    timeframe: "4h",
    entryLow: d.entry,
    entryHigh: d.entry,
    stop: d.initialStop,
    tp: d.tp1,
    tp2: null,
    setup: null,
    reasons: [`14 kunlik eng ${long ? "yuqori" : "past"} narx yorildi — yangi trend boshlanishi mumkin`],
  };
}

/** Manba hujjatining holati — Top javoblari uchun yagona ko'rinish. */
export type TopProgress = "waiting" | "open" | "tp1" | "closed" | "cancelled";

export interface TopOutcome {
  progress: TopProgress;
  /** Yakuniy R (closed bo'lsa). */
  resultR: number | null;
}

export function fqOutcome(d: Pick<FqLike, "status" | "resultR">): TopOutcome {
  switch (d.status) {
    case "pending":
      return { progress: "waiting", resultR: null };
    case "open":
      return { progress: "open", resultR: null };
    case "tp1":
      return { progress: "tp1", resultR: null };
    case "cancelled":
    case "expired":
      return { progress: d.resultR != null ? "closed" : "cancelled", resultR: d.resultR ?? null };
    default: // tp2, be, sl, exit
      return { progress: "closed", resultR: d.resultR ?? null };
  }
}

export function engineOutcome(d: Pick<EngineLike, "status" | "netR">): TopOutcome {
  switch (d.status) {
    case "pending":
      return { progress: "waiting", resultR: null };
    case "open":
      return { progress: "open", resultR: null };
    case "tp1":
      return { progress: "tp1", resultR: null };
    case "expired":
    case "invalidated":
    case "replaced":
      return d.netR != null ? { progress: "closed", resultR: d.netR } : { progress: "cancelled", resultR: null };
    default: // tp2, be, trail, sl, timeout
      return { progress: "closed", resultR: d.netR ?? null };
  }
}

export function swingOutcome(d: Pick<SwingLike, "status" | "tp1Hit" | "resultR">): TopOutcome {
  if (d.status === "closed") return { progress: "closed", resultR: d.resultR ?? null };
  return { progress: d.tp1Hit ? "tp1" : "open", resultR: null };
}
