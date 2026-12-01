/**
 * Per-strategy statistics — one pure summary used by the website and the backtest report.
 * A confluence signal counts toward EVERY strategy that agreed on it (attribution by participation),
 * plus a "primary" view where only the highest-confidence strategy is credited.
 */
import type { StrategyName } from "./config";

export interface TradeRow {
  strategies: StrategyName[];
  primaryStrategy: StrategyName;
  regime: string;
  grade: string;
  kind: string;
  status: string;
  resultR: number | null;
  netR: number | null;
  createdAt: number;
  filledAt: number | null;
  tp1At: number | null;
  closedAt: number | null;
  /** Factor values at signal time (for the factor with/without table). */
  features?: Record<string, unknown>;
  /** Max favorable excursion in R (for the loss-type breakdown). */
  mfeR?: number;
}

export interface StrategySummary {
  signals: number;
  filled: number;
  closed: number;
  open: number;
  expired: number;
  invalidated: number;
  wins: number;
  losses: number;
  winRate: number;
  avgR: number;
  totalR: number;
  profitFactor: number;
  maxDrawdownR: number;
  avgMinutesToTp1: number | null;
}

const FINAL_FILLED = new Set(["tp2", "be", "trail", "sl", "timeout"]);

export function summarize(rows: TradeRow[]): StrategySummary {
  const filled = rows.filter((r) => r.filledAt !== null);
  const closed = filled.filter((r) => FINAL_FILLED.has(r.status) && r.netR !== null).sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0));
  const results = closed.map((r) => r.netR!);
  const wins = results.filter((r) => r > 0).length;
  const gains = results.filter((r) => r > 0).reduce((a, b) => a + b, 0);
  const pains = results.filter((r) => r < 0).reduce((a, b) => a + b, 0);
  const totalR = gains + pains;

  let equity = 0;
  let peak = 0;
  let maxDD = 0;
  for (const r of results) {
    equity += r;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, peak - equity);
  }

  const tpTimes = filled.filter((r) => r.tp1At !== null).map((r) => (r.tp1At! - r.filledAt!) / 60_000);

  return {
    signals: rows.length,
    filled: filled.length,
    closed: closed.length,
    open: rows.filter((r) => ["pending", "open", "tp1"].includes(r.status)).length,
    expired: rows.filter((r) => r.status === "expired").length,
    invalidated: rows.filter((r) => r.status === "invalidated").length,
    wins,
    losses: closed.length - wins,
    winRate: closed.length ? (wins / closed.length) * 100 : 0,
    avgR: closed.length ? totalR / closed.length : 0,
    totalR,
    profitFactor: pains < 0 ? gains / -pains : gains > 0 ? Infinity : 0,
    maxDrawdownR: maxDD,
    avgMinutesToTp1: tpTimes.length ? tpTimes.reduce((a, b) => a + b, 0) / tpTimes.length : null,
  };
}

export interface StatsBreakdown {
  overall: StrategySummary;
  byStrategy: Record<string, StrategySummary>;
  byPrimaryStrategy: Record<string, StrategySummary>;
  byStrategyRegime: Record<string, Record<string, StrategySummary>>;
  byGrade: Record<string, StrategySummary>;
}

function groupBy(rows: TradeRow[], keys: (r: TradeRow) => string[]): Record<string, TradeRow[]> {
  const out: Record<string, TradeRow[]> = {};
  for (const r of rows) for (const k of keys(r)) (out[k] ??= []).push(r);
  return out;
}

const mapValues = <T, U>(obj: Record<string, T>, fn: (v: T) => U): Record<string, U> =>
  Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, fn(v)]));

/** Only ENTRY rows are trades; WATCH rows are excluded from performance numbers. */
export function breakdown(allRows: TradeRow[]): StatsBreakdown {
  const rows = allRows.filter((r) => r.kind === "entry");
  return {
    overall: summarize(rows),
    byStrategy: mapValues(groupBy(rows, (r) => r.strategies), summarize),
    byPrimaryStrategy: mapValues(groupBy(rows, (r) => [r.primaryStrategy]), summarize),
    byStrategyRegime: mapValues(groupBy(rows, (r) => r.strategies), (list) => mapValues(groupBy(list, (r) => [r.regime]), summarize)),
    byGrade: mapValues(groupBy(rows, (r) => [r.grade]), summarize),
  };
}

export interface AgreementSummary {
  /** Signals where the strategy took part. */
  total: number;
  /** % of them where at least one OLD strategy agreed. */
  agreeRatePct: number;
  /** Performance with an old strategy agreeing vs without. */
  withOld: StrategySummary;
  withoutOld: StrategySummary;
}

/**
 * For each new strategy: how often an old strategy agreed with it (same confluence group)
 * and how those signals performed compared with the ones it sent without old support.
 */
export function agreementStats(allRows: TradeRow[], isNew: (s: StrategyName) => boolean): Record<string, AgreementSummary> {
  const rows = allRows.filter((r) => r.kind === "entry");
  const out: Record<string, AgreementSummary> = {};
  const names = [...new Set(rows.flatMap((r) => r.strategies))].filter(isNew);
  for (const name of names) {
    const mine = rows.filter((r) => r.strategies.includes(name));
    const withOld = mine.filter((r) => r.strategies.some((s) => !isNew(s)));
    const withoutOld = mine.filter((r) => !r.strategies.some((s) => !isNew(s)));
    out[name] = {
      total: mine.length,
      agreeRatePct: mine.length ? (withOld.length / mine.length) * 100 : 0,
      withOld: summarize(withOld),
      withoutOld: summarize(withoutOld),
    };
  }
  return out;
}

export interface FactorStat {
  factor: string;
  with: StrategySummary;
  without: StrategySummary;
  /** avg R with − avg R without (null when either side has < minSignals closed trades). */
  edgeR: number | null;
}

/**
 * "Does this data source help?" — for every BOOLEAN feature whose key starts with one of `prefixes`:
 * performance of ENTRY signals where it was true vs false. Rows without the feature (data missing,
 * provider off) are left out of both sides.
 */
export function factorStats(allRows: TradeRow[], prefixes: string[], minSignals = 10): FactorStat[] {
  const rows = allRows.filter((r) => r.kind === "entry" && r.features);
  const keys = new Set<string>();
  for (const r of rows) for (const [k, v] of Object.entries(r.features!)) if (typeof v === "boolean" && prefixes.some((p) => k.startsWith(p))) keys.add(k);
  return [...keys].sort().map((factor) => {
    const yes = summarize(rows.filter((r) => r.features![factor] === true));
    const no = summarize(rows.filter((r) => r.features![factor] === false));
    return { factor, with: yes, without: no, edgeR: yes.closed >= minSignals && no.closed >= minSignals ? yes.avgR - no.avgR : null };
  });
}

// ───────────── Loss types: HOW a trade lost ─────────────

export type LossType = "instant" | "gave_back" | "slow";

export interface LossTypeThresholds {
  /** Loss whose MFE stayed below this = "instant": price never went our way (false break / reversal). */
  instantMfeR: number;
  /** Loss whose MFE reached this = "gave_back": it was right, then reversed to the stop. */
  gaveBackMfeR: number;
}

export interface LossBucket {
  n: number;
  sumR: number;
  /** Median minutes from fill to close. */
  medianMinutes: number | null;
}

export interface LossTypeSummary {
  closed: number;
  wins: number;
  winR: number;
  instant: LossBucket;
  gave_back: LossBucket;
  slow: LossBucket;
}

/** null for wins / not-closed trades. */
export function lossType(r: Pick<TradeRow, "netR" | "mfeR">, th: LossTypeThresholds): LossType | null {
  if (r.netR === null || r.netR > 0) return null;
  const mfe = r.mfeR ?? 0;
  if (mfe < th.instantMfeR) return "instant";
  if (mfe >= th.gaveBackMfeR) return "gave_back";
  return "slow";
}

function bucket(rows: TradeRow[]): LossBucket {
  const mins = rows
    .filter((r) => r.filledAt !== null && r.closedAt !== null)
    .map((r) => (r.closedAt! - r.filledAt!) / 60_000)
    .sort((a, b) => a - b);
  return {
    n: rows.length,
    sumR: rows.reduce((a, r) => a + (r.netR ?? 0), 0),
    medianMinutes: mins.length ? mins[Math.floor(mins.length / 2)]! : null,
  };
}

export function summarizeLossTypes(rows: TradeRow[], th: LossTypeThresholds): LossTypeSummary {
  const closed = rows.filter((r) => r.filledAt !== null && FINAL_FILLED.has(r.status) && r.netR !== null);
  const wins = closed.filter((r) => r.netR! > 0);
  const of = (t: LossType) => bucket(closed.filter((r) => lossType(r, th) === t));
  return {
    closed: closed.length,
    wins: wins.length,
    winR: wins.reduce((a, r) => a + r.netR!, 0),
    instant: of("instant"),
    gave_back: of("gave_back"),
    slow: of("slow"),
  };
}

/** ENTRY trades only; "all" + one row per PRIMARY strategy. */
export function lossTypeBreakdown(allRows: TradeRow[], th: LossTypeThresholds): Record<string, LossTypeSummary> {
  const rows = allRows.filter((r) => r.kind === "entry");
  const out: Record<string, LossTypeSummary> = { all: summarizeLossTypes(rows, th) };
  for (const [k, list] of Object.entries(groupBy(rows, (r) => [r.primaryStrategy]))) out[k] = summarizeLossTypes(list, th);
  return out;
}
