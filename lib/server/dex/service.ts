import { env } from "../config/env";
import { DexSignal } from "../models/DexSignal";
import { isTelegramConfigured } from "../services/telegram.service";
import { DEX_ACTIVE_STATUSES, DEX_STRATEGIES, type DexStrategyId } from "./types";

export interface DexStrategyStats {
  signals: number;
  open: number;
  closed: number;
  wins: number;
  losses: number;
  rugs: number;
  winRate: number;
  avgPct: number;
  totalPct: number;
  avgR: number;
  totalR: number;
  bestPct: number | null;
  worstPct: number | null;
}

function summarize(rows: { status: string; resultPct?: number | null; resultR?: number | null }[]): DexStrategyStats {
  const closed = rows.filter((r) => r.resultPct !== null && r.resultPct !== undefined);
  const pcts = closed.map((r) => r.resultPct as number);
  const rs = closed.map((r) => r.resultR ?? 0);
  const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
  const wins = pcts.filter((x) => x > 0).length;
  return {
    signals: rows.length,
    open: rows.filter((r) => DEX_ACTIVE_STATUSES.includes(r.status as (typeof DEX_ACTIVE_STATUSES)[number])).length,
    closed: closed.length,
    wins,
    losses: closed.length - wins,
    rugs: rows.filter((r) => r.status === "rug").length,
    winRate: closed.length ? (wins / closed.length) * 100 : 0,
    avgPct: closed.length ? sum(pcts) / closed.length : 0,
    totalPct: sum(pcts),
    avgR: closed.length ? sum(rs) / closed.length : 0,
    totalR: sum(rs),
    bestPct: pcts.length ? Math.max(...pcts) : null,
    worstPct: pcts.length ? Math.min(...pcts) : null,
  };
}

export async function getDexStats(days: number) {
  const since = new Date(Date.now() - days * 86_400_000);
  const rows = await DexSignal.find({ createdAt: { $gte: since } }, { strategy: 1, status: 1, resultPct: 1, resultR: 1 }).lean();
  const byStrategy = Object.fromEntries(
    DEX_STRATEGIES.map((id) => [id, summarize(rows.filter((r) => r.strategy === id))]),
  ) as Record<DexStrategyId, DexStrategyStats>;
  return {
    days,
    overall: summarize(rows),
    byStrategy,
    enabled: env.DEX_SIGNALS_ENABLED,
    telegram: { enabled: env.DEX_TELEGRAM_ENABLED, configured: isTelegramConfigured({ chatId: env.DEX_TELEGRAM_CHAT_ID }) },
  };
}

export async function getDexSignals(limit: number) {
  const rows = await DexSignal.find({}, { features: 0, history: 0 }).sort({ createdAt: -1 }).limit(limit).lean();
  return rows.map((r) => ({ ...r, _id: String(r._id) }));
}
