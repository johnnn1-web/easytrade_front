/**
 * Live glue for the risk manager: loads inputs (BTC 1m, closed trades, events, correlation
 * returns) from Binance / MongoDB, runs the pure state machine + manager, sends notices
 * and persists the state. Called once per engine cycle from runner.ts.
 */
import { EngineSignal, type EngineSignalDoc } from "../../models/EngineSignal";
import { MacroEventModel } from "../../models/MacroEvent";
import { RiskStateModel, type RiskStateDoc } from "../../models/RiskState";
import { getKlines } from "../../services/binance.service";
import { sendTelegramMessage } from "../../services/telegram.service";
import type { Candle } from "../../types/index";
import type { SignalBook } from "../book";
import { isSilentGroup, type EngineConfig, type StrategyName } from "../config";
import type { Decision, Direction, MarketData } from "../types";
import { activeEntries, applyRisk, type RiskSummary } from "./manager";
import { hourlyReturns } from "./market";
import { fetchCalendarFeed, manualFileEvents } from "./news";
import { sectorOf } from "./sectors";
import { emptyRiskState, stepRiskState, type ClosedTrade, type MacroEvent, type Pause, type RiskFilters, type RiskState } from "./state";

const STATE_KEY = "engine";
const CLOSED_FINAL = ["tp2", "be", "trail", "sl", "timeout"] as const;

export async function getRiskStateDoc(): Promise<RiskStateDoc> {
  const doc = await RiskStateModel.findOneAndUpdate(
    { key: STATE_KEY },
    { $setOnInsert: { key: STATE_KEY } },
    { upsert: true, new: true },
  ).lean<RiskStateDoc>();
  return doc!;
}

export function mergeFilters(cfg: EngineConfig, overrides: unknown): RiskFilters {
  const out = { ...cfg.risk.filters } as RiskFilters;
  if (overrides && typeof overrides === "object") {
    for (const [k, v] of Object.entries(overrides)) if (k in out && typeof v === "boolean") out[k as keyof RiskFilters] = v;
  }
  return out;
}

function closedOnly(candles: Candle[], now: number): Candle[] {
  return candles.filter((c) => c.closeTime <= now);
}

/** Manual (file + website) and feed events within ±2 days. Refreshes the feed when stale. */
export async function loadEvents(cfg: EngineConfig, now: number, stateDoc: RiskStateDoc, errors: string[]): Promise<MacroEvent[]> {
  const N = cfg.risk.news;
  const fetchedAt = stateDoc.feedFetchedAt?.getTime() ?? 0;
  if (N.feedEnabled && now - fetchedAt > N.feedRefreshHours * 3_600_000) {
    let feedError: string | null = null;
    try {
      const items = await fetchCalendarFeed(cfg);
      for (const e of items) {
        await MacroEventModel.updateOne(
          { key: e.key },
          { $set: { title: e.title, time: new Date(e.time), source: "feed", country: e.country } },
          { upsert: true },
        );
      }
    } catch (error) {
      feedError = error instanceof Error ? error.message : String(error);
      errors.push(`calendar feed: ${feedError}`);
    }
    await RiskStateModel.updateOne({ key: STATE_KEY }, { feedFetchedAt: new Date(now), feedError });
  }

  const from = new Date(now - 2 * 86_400_000);
  const to = new Date(now + 2 * 86_400_000);
  const db = await MacroEventModel.find({ time: { $gte: from, $lte: to } }).lean();
  const events: MacroEvent[] = db
    .filter((e) => N.feedEnabled || e.source === "manual")
    .map((e) => ({ id: String(e._id), title: e.title, time: e.time.getTime() }));
  for (const e of manualFileEvents()) if (e.time >= from.getTime() && e.time <= to.getTime()) events.push(e);
  return events;
}

export interface LiveRiskResult {
  summary: RiskSummary | null;
  pauses: Pause[];
  notices: number;
  btcAtrRatio: number | null;
}

export async function runRiskLive(
  decisions: Decision[],
  book: SignalBook,
  data: MarketData[],
  cfg: EngineConfig,
  now: number,
  telegram: boolean,
  errors: string[],
): Promise<LiveRiskResult> {
  const R = cfg.risk;
  const stateDoc = await getRiskStateDoc();
  const filters = mergeFilters(cfg, stateDoc.filters);
  const prev: RiskState = {
    ...emptyRiskState(),
    pauses: (stateDoc.pauses as Pause[]) ?? [],
    announced: (stateDoc.announced as Record<string, number>) ?? {},
    lastBtcCheck: stateDoc.lastBtcCheck ?? 0,
  };

  const [btcFast, btc1h, closedDocs, events] = await Promise.all([
    filters.btcKillSwitch
      ? getKlines(R.btc.symbol, R.btc.liveInterval, R.btc.liveCandles, "futures").then((c) => closedOnly(c, now)).catch((e: unknown) => {
          errors.push(`risk btc ${R.btc.liveInterval}: ${e instanceof Error ? e.message : String(e)}`);
          return [] as Candle[];
        })
      : Promise.resolve([] as Candle[]),
    data[0]?.btc1h ?? getKlines(R.btc.symbol, "1h", cfg.history["1h"] + 1, "futures").then((c) => closedOnly(c, now)),
    EngineSignal.find({ sent: true, kind: "entry", status: { $in: CLOSED_FINAL }, netR: { $ne: null }, closedAt: { $ne: null } })
      .sort({ closedAt: -1 })
      .limit(200)
      .select({ closedAt: 1, netR: 1, status: 1, strategies: 1, createdAt: 1, direction: 1 })
      .lean<Pick<EngineSignalDoc, "closedAt" | "netR" | "status" | "strategies" | "createdAt" | "direction">[]>(),
    loadEvents(cfg, now, stateDoc, errors),
  ]);
  // Silent (DB-only) trades and trades from before the risk layer went live don't feed the loss streak or the exposure limits.
  const liveSince = R.liveSince ? Date.parse(R.liveSince) : -Infinity;
  const closed: ClosedTrade[] = closedDocs
    .filter((d) => !isSilentGroup(cfg, (d.strategies ?? []) as StrategyName[]) && new Date(d.createdAt as Date).getTime() >= liveSince)
    .map((d) => ({ closedAt: d.closedAt!.getTime(), netR: d.netR!, status: d.status, direction: d.direction as Direction }));
  const audible = activeEntries(book.entries, cfg);
  const active = audible.filter((e) => e.createdAt >= liveSince);

  const { state, notices, btc } = stepRiskState(
    prev,
    {
      btcFast,
      btc1h,
      closed,
      events,
      // Every posted active signal (old ones too) gets news / pause warnings in its thread.
      active: audible.map((a) => ({ id: a.id, symbol: a.symbol, direction: a.direction, telegramMessageId: a.telegramMessageId })),
    },
    now,
    cfg,
    filters,
  );

  // Correlation returns for candidates + active symbols (reuse loaded 1H candles, fetch the rest).
  const returnsMap = new Map<string, Map<number, number> | null>();
  const candidates = decisions.filter((d) => d.status === "send" && d.group.kind === "entry");
  if (filters.correlation && candidates.length && active.length) {
    const c1hBySymbol = new Map(data.map((d) => [d.symbol, d.c1h]));
    const needed = new Set([...candidates.map((d) => d.group.symbol), ...active.map((a) => a.symbol)]);
    for (const symbol of needed) {
      let c1h = c1hBySymbol.get(symbol);
      if (!c1h || c1h.length < R.correlation.lookbackHours + 1) {
        c1h = await getKlines(symbol, "1h", R.correlation.lookbackHours + 2, "futures").then((c) => closedOnly(c, now)).catch(() => undefined);
      }
      returnsMap.set(symbol, c1h ? hourlyReturns(c1h, R.correlation.lookbackHours) : null);
    }
  }

  const summary = applyRisk(decisions, { now, pauses: state.pauses, filters, active, sectorOf, returns: (s) => returnsMap.get(s) ?? null }, cfg);

  let sentNotices = 0;
  if (telegram) {
    for (const n of notices) {
      try {
        if (n.kind === "broadcast") await sendTelegramMessage(n.text, { topic: "futures" });
        else if (n.telegramMessageId) await sendTelegramMessage(n.text, { replyTo: n.telegramMessageId, topic: "futures" });
        else continue;
        sentNotices += 1;
      } catch (error) {
        errors.push(`risk notice: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  await RiskStateModel.updateOne(
    { key: STATE_KEY },
    {
      pauses: state.pauses,
      announced: state.announced,
      lastBtcCheck: state.lastBtcCheck,
      btcAtrRatio: Number.isFinite(btc.atrRatio) ? btc.atrRatio : null,
      updatedAt: new Date(now),
    },
  );

  return { summary, pauses: state.pauses, notices: sentNotices, btcAtrRatio: Number.isFinite(btc.atrRatio) ? btc.atrRatio : null };
}
