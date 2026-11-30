/**
 * RISK MANAGER — sits between the pipeline (strategies → confluence → anti-late → cap) and
 * Telegram/DB. Pure: live and backtest call it with the same inputs shape.
 *
 * It reviews every "send" decision (best grade first) and sets `decision.risk`:
 *   allow      — unchanged
 *   downgrade  — grade lowered one step (correlated with one active same-direction signal)
 *   replace    — allowed; the weakest NOT-yet-filled active signal is cancelled to make room
 *   block      — decision.status becomes "risk_blocked" (saved to DB with the reason)
 *
 * Check order:
 *   1. pauses that block the side (kill-switch, loss streak, news)
 *   2. correlation (block at ≥ blockAtCount, downgrade at ≥ downgradeAtCount)
 *   3. grade-restricted pauses (BTC extreme volatility → only Grade A)
 *   4. exposure: max per direction / total / sector, with replacement of a weaker pending signal
 * WATCH messages only go through step 1 and 3 (they are not trades).
 * Confluence upgrades of already-sent signals are not reviewed (not new signals).
 */
import { isSilentGroup, type EngineConfig } from "../config";
import type { BookEntry, Decision, Grade } from "../types";
import { correlation } from "./market";
import { blockingPause, PAUSE_LABEL, type Pause, type RiskFilters } from "./state";

const GRADE_RANK: Record<string, number> = { A: 3, B: 2, C: 1 };
const DOWNGRADE: Record<Grade, Grade> = { A: "B", B: "C", C: "C" };

export interface RiskContext {
  now: number;
  pauses: Pause[];
  filters: RiskFilters;
  /** Active ENTRY signals (pending / open / tp1). Mutated: allowed signals are added, replaced ones removed. */
  active: BookEntry[];
  sectorOf: (symbol: string) => string;
  /** 1H returns by openTime for a symbol (null when unknown). */
  returns: (symbol: string) => Map<number, number> | null;
}

export interface RiskSummary {
  reviewed: number;
  allowed: number;
  blocked: Record<string, number>;
  downgraded: number;
  replaced: BookEntry[];
}

function block(d: Decision, reason: string, note: string): void {
  d.risk = { action: "block", reason, note, originalGrade: d.risk?.originalGrade };
  d.status = "risk_blocked";
  d.note = `risk: ${note}`;
}

function weaker(a: BookEntry, b: BookEntry): number {
  return (GRADE_RANK[a.grade] ?? 0) - (GRADE_RANK[b.grade] ?? 0) || (a.confidence ?? 0) - (b.confidence ?? 0) || b.createdAt - a.createdAt;
}

export function applyRisk(decisions: Decision[], ctx: RiskContext, cfg: EngineConfig): RiskSummary {
  const R = cfg.risk;
  const F = ctx.filters;
  const summary: RiskSummary = { reviewed: 0, allowed: 0, blocked: {}, downgraded: 0, replaced: [] };
  // 🔇 Silent groups (DB + stats only) are never reviewed and never count as exposure.
  const candidates = decisions
    .filter((d) => d.status === "send" && !isSilentGroup(cfg, d.group.strategies))
    .sort(
      (a, b) =>
        Number(a.group.kind === "watch") - Number(b.group.kind === "watch") ||
        (GRADE_RANK[b.group.grade] ?? 0) - (GRADE_RANK[a.group.grade] ?? 0) ||
        b.group.confidence - a.group.confidence,
    );

  for (const d of candidates) {
    summary.reviewed += 1;
    const g = d.group;
    d.risk = { action: "allow", reason: null, note: null };

    // 1. Side pauses (no grade exception).
    const sidePause = blockingPause(ctx.pauses.filter((p) => !p.allowGrades), g.direction, g.grade);
    if (sidePause) {
      block(d, sidePause.kind, `${PAUSE_LABEL[sidePause.kind]} — ${sidePause.reason}`);
    } else if (g.kind === "entry") {
      // 2. Correlation with active same-direction signals.
      if (F.correlation) {
        const mine = ctx.returns(g.symbol);
        if (mine) {
          const hits: string[] = [];
          for (const a of ctx.active) {
            if (a.direction !== g.direction || a.symbol === g.symbol) continue;
            const theirs = ctx.returns(a.symbol);
            const rho = theirs ? correlation(mine, theirs, R.correlation.minPoints) : NaN;
            if (rho > R.correlation.threshold) hits.push(`${a.symbol} ${rho.toFixed(2)}`);
          }
          if (hits.length >= R.correlation.blockAtCount) {
            block(d, "correlated", `correlated with ${hits.length} active ${g.direction}s (${hits.join(", ")})`);
          } else if (R.correlation.downgradeAtCount > 0 && hits.length >= R.correlation.downgradeAtCount && g.grade !== "C") {
            d.risk = { action: "downgrade", reason: "correlated", note: `grade ${g.grade}→${DOWNGRADE[g.grade]}: correlated with ${hits.join(", ")}`, originalGrade: g.grade };
            g.grade = DOWNGRADE[g.grade];
            summary.downgraded += 1;
          }
        }
      }
    }

    // 3. Grade-restricted pauses (extreme volatility).
    if (d.status === "send") {
      const gradePause = blockingPause(ctx.pauses.filter((p) => p.allowGrades), g.direction, g.grade);
      if (gradePause) block(d, gradePause.kind, `${PAUSE_LABEL[gradePause.kind]} — only grade ${gradePause.allowGrades!.join("/")} allowed (${gradePause.reason})`);
    }

    // 4. Exposure limits with replacement.
    if (d.status === "send" && g.kind === "entry" && (F.exposure || F.sector)) {
      const E = R.exposure;
      const sector = ctx.sectorOf(g.symbol);
      const sectorLimited = F.sector && (sector !== "other" || E.limitUnknownSector);
      const sameDir = ctx.active.filter((a) => a.direction === g.direction).length;
      const sameSector = ctx.active.filter((a) => ctx.sectorOf(a.symbol) === sector).length;
      const violated: { code: string; note: string; fits: (e: BookEntry) => boolean }[] = [];
      if (F.exposure && ctx.active.length >= E.maxTotal) violated.push({ code: "max_total", note: `${ctx.active.length}/${E.maxTotal} active signals`, fits: () => true });
      if (F.exposure && sameDir >= E.maxSameDirection) violated.push({ code: "max_direction", note: `${sameDir}/${E.maxSameDirection} active ${g.direction}s`, fits: (e) => e.direction === g.direction });
      if (sectorLimited && sameSector >= E.maxPerSector) violated.push({ code: "max_sector", note: `${sameSector}/${E.maxPerSector} active in sector ${sector}`, fits: (e) => ctx.sectorOf(e.symbol) === sector });

      if (violated.length) {
        const victim = E.replaceWeaker
          ? ctx.active
              .filter((e) => e.status === "pending" && violated.every((v) => v.fits(e)) && (GRADE_RANK[e.grade] ?? 0) < (GRADE_RANK[g.grade] ?? 0))
              .sort(weaker)[0]
          : undefined;
        if (victim) {
          d.risk = { ...d.risk, action: "replace", reason: violated[0]!.code, note: `replaces ${victim.symbol} ${victim.direction} (grade ${victim.grade}, not filled) — ${violated.map((v) => v.note).join("; ")}`, replaced: victim };
          ctx.active.splice(ctx.active.indexOf(victim), 1);
          summary.replaced.push(victim);
        } else {
          block(d, violated[0]!.code, violated.map((v) => v.note).join("; "));
        }
      }
    }

    if (d.status === "send") {
      summary.allowed += 1;
      if (g.kind === "entry") {
        ctx.active.push({
          id: `pending:${g.key}`,
          symbol: g.symbol,
          direction: g.direction,
          kind: "entry",
          strategies: [...g.strategies],
          grade: g.grade,
          confidence: g.confidence,
          createdAt: g.createdAt,
          expiresAt: g.expiresAt,
          status: "pending",
        });
      }
    } else {
      const code = d.risk.reason ?? "unknown";
      summary.blocked[code] = (summary.blocked[code] ?? 0) + 1;
    }
  }
  return summary;
}

/** Active ENTRY signals in a book (what the exposure limits count). With `cfg`, silent groups are left out. */
export function activeEntries(entries: BookEntry[], cfg?: EngineConfig): BookEntry[] {
  return entries.filter((e) => e.kind === "entry" && ["pending", "open", "tp1"].includes(e.status) && !(cfg && isSilentGroup(cfg, e.strategies)));
}
