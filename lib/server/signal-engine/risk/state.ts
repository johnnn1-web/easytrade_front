/**
 * Risk pause state machine — pure, shared by live (state persisted in MongoDB) and backtest
 * (state kept in memory).
 *
 * Every run `stepRiskState` rebuilds the set of active pauses from the inputs:
 *   btc_dump / btc_pump  — stateful: detected sharp BTC move, lasts `pauseMin` after the last detection
 *   extreme_vol          — while BTC 1H ATR > atrMult × its average (only allowed grades pass)
 *   loss_streak          — N SL closes in a row, until last SL + pauseMin
 *   dir_streak           — N SL closes in ONE direction within windowMin → that direction, until last SL + pauseMin
 *   news                 — inside [event − beforeMin, event + afterMin]
 * Pauses that appear → "paused" notice; pauses that disappear → "resumed" notice.
 */
import type { Candle } from "../../types/index";
import type { EngineConfig } from "../config";
import type { Direction } from "../types";
import { atrRatio, detectSharpMoves } from "./market";

export type PauseKind = "btc_dump" | "btc_pump" | "extreme_vol" | "loss_streak" | "dir_streak" | "news";
export type RiskFilterName = keyof EngineConfig["risk"]["filters"];
export type RiskFilters = Record<RiskFilterName, boolean>;

export interface Pause {
  /** Stable identity: same key on consecutive runs = same pause (no new notice). */
  key: string;
  kind: PauseKind;
  /** Which new signals it blocks. */
  side: Direction | "all";
  /** When set, the pause only blocks signals whose grade is NOT in this list. */
  allowGrades?: string[];
  since: number;
  /** null = lasts while its condition holds. */
  until: number | null;
  reason: string;
}

export interface RiskState {
  pauses: Pause[];
  /** One-off notices already sent (key → time), e.g. "news_pre:<eventId>". */
  announced: Record<string, number>;
  /** closeTime of the last BTC candle scanned by the kill-switch. */
  lastBtcCheck: number;
}

export const emptyRiskState = (): RiskState => ({ pauses: [], announced: {}, lastBtcCheck: 0 });

export interface ClosedTrade {
  closedAt: number;
  netR: number;
  status: string;
  /** Needed by the direction brake; trades without it are ignored there. */
  direction?: Direction;
}

export interface MacroEvent {
  id: string;
  title: string;
  time: number;
}

export interface ActiveRef {
  id: string;
  symbol: string;
  direction: Direction;
  telegramMessageId?: number | null;
}

export interface RiskInputs {
  /** BTC candles for the kill-switch (live 1m, backtest 5m), closed only. */
  btcFast: Candle[];
  /** BTC 1H closed candles (extreme volatility). */
  btc1h: Candle[];
  /** Recently CLOSED filled trades (any order) — enough for the loss streak. */
  closed: ClosedTrade[];
  events: MacroEvent[];
  /** Active signals — targets of the warning replies. */
  active: ActiveRef[];
}

export type RiskNotice =
  | { kind: "broadcast"; text: string }
  | { kind: "thread"; entryId: string; telegramMessageId?: number | null; text: string };

const DAY = 86_400_000;
const MIN = 60_000;

export const PAUSE_LABEL: Record<PauseKind, string> = {
  btc_dump: "BTC sharp drop",
  btc_pump: "BTC sharp pump",
  extreme_vol: "BTC extreme volatility",
  loss_streak: "Loss streak",
  dir_streak: "Direction brake",
  news: "Macro event",
};

export function hhmm(t: number): string {
  return new Date(t).toISOString().slice(11, 16);
}

function pausedText(p: Pause): string {
  const until = p.until !== null ? ` until ${hhmm(p.until)} UTC` : "";
  switch (p.kind) {
    case "btc_dump":
      return `⛔ <b>BTC sharp drop — long signals paused</b>\n${p.reason}${until}`;
    case "btc_pump":
      return `⛔ <b>BTC sharp pump — short signals paused</b>\n${p.reason}${until}`;
    case "extreme_vol":
      return `⚠️ <b>BTC extreme volatility — only Grade ${p.allowGrades?.join("/") ?? "A"} signals</b>\n${p.reason}`;
    case "loss_streak":
      return `🛑 <b>Loss streak — signals paused${until}</b>\n${p.reason}`;
    case "dir_streak":
      return `🛑 <b>Direction brake — ${p.side === "all" ? "all" : p.side} signals paused${until}</b>\n${p.reason}`;
    case "news":
      return `⏸ <b>Signals paused — ${p.reason}</b>${until}`;
  }
}

function resumedText(p: Pause): string {
  if (p.kind === "extreme_vol") return "✅ <b>Volatility normal — all grades resumed</b>";
  const which = p.side === "long" ? "Long signals" : p.side === "short" ? "Short signals" : "Signals";
  return `✅ <b>${which} resumed</b>\n<i>${PAUSE_LABEL[p.kind]} pause ended</i>`;
}

export function stepRiskState(
  prev: RiskState,
  inputs: RiskInputs,
  now: number,
  cfg: EngineConfig,
  filters: RiskFilters,
): { state: RiskState; notices: RiskNotice[]; btc: { atrRatio: number } } {
  const R = cfg.risk;
  const pauses: Pause[] = [];
  const notices: RiskNotice[] = [];
  const announced: Record<string, number> = {};
  for (const [k, t] of Object.entries(prev.announced)) if (t > now - 7 * DAY) announced[k] = t;

  // ── BTC kill-switch (stateful) ──
  let lastBtcCheck = prev.lastBtcCheck;
  if (filters.btcKillSwitch) {
    const since = Math.max(prev.lastBtcCheck, now - 2 * R.btc.windowMin * MIN);
    const moves = detectSharpMoves(inputs.btcFast, R.btc.windowMin, since, R.btc.dropPct, R.btc.pumpPct);
    for (const [kind, side, move] of [
      ["btc_dump", "long", moves.drop],
      ["btc_pump", "short", moves.pump],
    ] as const) {
      const carried = prev.pauses.find((p) => p.kind === kind && p.until !== null && p.until > now);
      const word = kind === "btc_dump" ? "−" : "+";
      if (move && move.at + R.btc.pauseMin * MIN > now) {
        const until = Math.max(carried?.until ?? 0, move.at + R.btc.pauseMin * MIN);
        pauses.push({
          key: carried?.key ?? `${kind}:${move.at}`,
          kind,
          side,
          since: carried?.since ?? move.at,
          until,
          reason: `BTC ${word}${move.pct.toFixed(2)}% within ${R.btc.windowMin} min`,
        });
      } else if (carried) pauses.push(carried);
    }
  }
  const lastCandle = inputs.btcFast.at(-1);
  if (lastCandle) lastBtcCheck = Math.max(lastBtcCheck, lastCandle.closeTime);

  // ── Extreme volatility ──
  const ratio = atrRatio(inputs.btc1h, R.btc.atrPeriod, R.btc.atrAvgPeriod);
  if (filters.extremeVol && ratio > R.btc.atrMult) {
    const carried = prev.pauses.find((p) => p.kind === "extreme_vol");
    pauses.push({
      key: carried?.key ?? `extreme_vol:${now}`,
      kind: "extreme_vol",
      side: "all",
      allowGrades: R.btc.extremeVolAllowedGrades,
      since: carried?.since ?? now,
      until: null,
      reason: `BTC 1H ATR = ${ratio.toFixed(2)}× its ${R.btc.atrAvgPeriod}-bar average`,
    });
  }

  // ── Loss streak ──
  if (filters.lossStreak && R.lossStreak.count > 0) {
    const recent = inputs.closed.filter((c) => c.closedAt <= now).sort((a, b) => b.closedAt - a.closedAt);
    let streak = 0;
    while (streak < recent.length && recent[streak]!.status === "sl") streak += 1;
    if (streak >= R.lossStreak.count) {
      const lastSl = recent[0]!.closedAt;
      const until = lastSl + R.lossStreak.pauseMin * MIN;
      if (until > now) {
        pauses.push({
          key: `loss_streak:${lastSl}`,
          kind: "loss_streak",
          side: "all",
          since: lastSl,
          until,
          reason: `${streak} stop losses in a row`,
        });
      }
    }
  }

  // ── Direction brake ──
  const D = R.dirStreak;
  if (D.enabled && D.count > 0) {
    for (const side of ["long", "short"] as const) {
      const sls = inputs.closed.filter((c) => c.direction === side && c.status === "sl" && c.closedAt <= now && c.closedAt > now - D.windowMin * MIN);
      const carried = prev.pauses.find((p) => p.kind === "dir_streak" && p.side === side);
      if (sls.length >= D.count) {
        const lastSl = Math.max(...sls.map((c) => c.closedAt));
        const until = lastSl + D.pauseMin * MIN;
        if (until > now) {
          pauses.push({
            key: carried?.key ?? `dir_streak:${side}:${lastSl}`,
            kind: "dir_streak",
            side,
            since: carried?.since ?? lastSl,
            until,
            reason: `${sls.length} ${side.toUpperCase()} stop losses within ${D.windowMin} min`,
          });
          continue;
        }
      }
      if (carried && carried.until !== null && carried.until > now) pauses.push(carried);
    }
  }

  // ── News / macro events ──
  if (filters.news) {
    const N = R.news;
    for (const ev of inputs.events) {
      const start = ev.time - N.beforeMin * MIN;
      const end = ev.time + N.afterMin * MIN;
      if (now >= start && now < end) {
        pauses.push({
          key: `news:${ev.id}`,
          kind: "news",
          side: "all",
          since: start,
          until: end,
          reason: `${ev.title} at ${hhmm(ev.time)} UTC`,
        });
      }
      const preKey = `news_pre:${ev.id}`;
      if (now >= ev.time - N.noticeMin * MIN && now < start && !announced[preKey]) {
        announced[preKey] = now;
        notices.push({
          kind: "broadcast",
          text: `📅 <b>${ev.title} at ${hhmm(ev.time)} UTC</b> — signals will pause ${hhmm(start)}–${hhmm(end)}`,
        });
        for (const a of inputs.active) {
          notices.push({
            kind: "thread",
            entryId: a.id,
            telegramMessageId: a.telegramMessageId,
            text: `📅 <b>Heads-up:</b> ${ev.title} at ${hhmm(ev.time)} UTC — expect volatility, consider protecting this position`,
          });
        }
      }
    }
  }

  // ── Diff → notices ──
  const prevKeys = new Set(prev.pauses.map((p) => p.key));
  const nextKeys = new Set(pauses.map((p) => p.key));
  for (const p of pauses) {
    if (prevKeys.has(p.key)) continue;
    notices.push({ kind: "broadcast", text: pausedText(p) });
    if (p.kind === "btc_dump" || p.kind === "btc_pump") {
      for (const a of inputs.active.filter((x) => x.direction === p.side)) {
        notices.push({
          kind: "thread",
          entryId: a.id,
          telegramMessageId: a.telegramMessageId,
          text: `⚠️ <b>${PAUSE_LABEL[p.kind]}</b> (${p.reason}) — this ${a.direction.toUpperCase()} is at risk, consider tightening the stop`,
        });
      }
    }
  }
  for (const p of prev.pauses) if (!nextKeys.has(p.key)) notices.push({ kind: "broadcast", text: resumedText(p) });

  return { state: { pauses, announced, lastBtcCheck }, notices, btc: { atrRatio: ratio } };
}

/** The first pause that blocks this signal, if any. */
export function blockingPause(pauses: Pause[], direction: Direction, grade: string): Pause | undefined {
  return pauses.find((p) => (p.side === "all" || p.side === direction) && (!p.allowGrades || !p.allowGrades.includes(grade)));
}
