/**
 * Live engine cycle (called every minute by cron-job.org → /api/engine/run):
 *
 *   for each symbol in universe:
 *     1. detect regime   2. run strategies for the regime   3. collect + group
 *     4. confluence grade   5. anti-late   6. dedup / cooldown / hourly cap
 *     7. Telegram + MongoDB
 *   then advance the lifecycle of every active signal (fill / TP / SL / expiry / invalidation)
 *
 * All decisions come from `pipeline.ts` + `book.ts` — the same code the backtest runs.
 */
import mongoose from "mongoose";
import { env } from "../config/env";
import { EngineSignal, type EngineSignalDoc } from "../models/EngineSignal";
import { getKlinesRange } from "../services/binance.service";
import { isTelegramConfigured, messageLink, sendResultPost, sendTelegramMessage, sendTelegramPhoto, targetChatId } from "../services/telegram.service";
import { buildEngineSignalChart } from "./chart";
import { SignalBook, applyDecisions, rawKey } from "./book";
import { claimSlot, cpuMs } from "../utils/cron-slot";
import { ENGINE_CONFIG, isSilentGroup, type EngineConfig, type StrategyName } from "./config";
import { loadLiveMarketData, loadUniverse } from "./data/live";
import { advanceLifecycle, initialState, isFinal, netR, type TradePlan, type TradeState } from "./lifecycle";
import { buildMarketContext } from "./context";
import { loadUsdtD } from "./providers/usdtd-live";
import { loadProviderStatuses, saveMarketPositioning, saveMarketSpotflow, saveMarketState, saveProviderStatuses } from "./market-state";
import type { Positioning } from "./positioning";
import { loadBooks, pickBookSymbols } from "./providers/orderbook-live";
import { loadPositioning } from "./providers/positioning-live";
import { loadSpotflow } from "./providers/spotflow-live";
import type { SpotFlow } from "./spotflow";
import { ProviderRun } from "./providers/runtime";
import { decide, evaluateSymbol } from "./pipeline";
import { runRiskLive, type LiveRiskResult } from "./risk/live";
import { liveConfig } from "./settings";
import { formatEntryCore, formatEntryWhy, formatGroup, formatResultPost, formatUpdate, formatUpgrade, strategyList, visibleLength } from "./telegram-format";
import type { BookEntry, Decision, Direction, Grade, Invalidation, SignalKind } from "./types";

export interface EngineRunResult {
  universe: number;
  evaluated: number;
  regimes: Record<string, number>;
  rawSignals: number;
  decisions: Record<string, number>;
  sent: number;
  telegram: boolean;
  updated: number;
  /** Risk manager: reviewed / allowed / blocked by reason / downgraded / replaced, active pauses. */
  risk: {
    enabled: boolean;
    reviewed: number;
    allowed: number;
    blocked: Record<string, number>;
    downgraded: number;
    replaced: number;
    pauses: string[];
    notices: number;
  } | null;
  shadowUpdated: number;
  errors: string[];
  ranAt: string;
  tookMs: number;
  /** "scan" = full strategy run; "light" = only open trades + shadows (scan already ran this slot). */
  mode: "scan" | "light";
  /** CPU ms spent in this run (Vercel budget). */
  cpuMs: number;
}

export function engineTelegramActive(): boolean {
  return env.ENGINE_TELEGRAM_ENABLED && isTelegramConfigured();
}

let indexesSynced = false;

// ───────────── book hydration ─────────────

function toBookEntry(doc: EngineSignalDoc): BookEntry {
  return {
    id: String(doc._id),
    symbol: doc.symbol,
    direction: doc.direction as Direction,
    kind: doc.kind as SignalKind,
    strategies: doc.strategies as StrategyName[],
    grade: doc.grade as Grade,
    createdAt: doc.createdAt.getTime(),
    expiresAt: doc.expiresAt.getTime(),
    status: doc.status,
    telegramMessageId: doc.telegramMessageId,
    confidence: doc.confidence ?? 0,
  };
}

async function hydrateBook(cfg: EngineConfig, now: number): Promise<SignalBook> {
  const book = new SignalBook(cfg);
  const since = new Date(now - Math.max(cfg.cooldown.sameSetupHours, 8) * 3_600_000);
  const docs = await EngineSignal.find({
    $or: [{ createdAt: { $gte: since } }, { sent: true, status: { $in: ["pending", "open", "tp1", "watch"] as const } }],
  }).lean<EngineSignalDoc[]>();
  for (const doc of docs) {
    for (const key of doc.rawKeys ?? []) book.seen.set(key, doc.decision);
    if (doc.sent) book.entries.push(toBookEntry(doc));
  }
  return book;
}

// ───────────── persistence ─────────────

function docFromDecision(d: Decision, id: string | null): Record<string, unknown> {
  const g = d.group;
  const p = g.primary;
  const sent = d.status === "send";
  return {
    ...(id ? { _id: new mongoose.Types.ObjectId(id) } : {}),
    key: `${d.status}:${g.key}`,
    symbol: g.symbol,
    direction: g.direction,
    kind: g.kind,
    regime: g.regime,
    strategies: g.strategies,
    primaryStrategy: p.strategy,
    grade: g.grade,
    confidence: g.confidence,
    decision: d.status,
    note: d.note ?? null,
    sent,
    entryZoneLow: p.entryZoneLow,
    entryZoneHigh: p.entryZoneHigh,
    stopLoss: p.stopLoss,
    tp1: p.tp1,
    tp2: p.tp2,
    invalidation: p.invalidation,
    priceAtSignal: g.price,
    atr15m: g.atr15m,
    reasons: g.reasons,
    features: g.factors,
    components: g.components.map((c) => ({
      strategy: c.strategy,
      confidence: c.confidence,
      entryZoneLow: c.entryZoneLow,
      entryZoneHigh: c.entryZoneHigh,
      stopLoss: c.stopLoss,
      tp1: c.tp1,
      tp2: c.tp2,
      triggerTime: new Date(c.triggerTime),
      rawKey: rawKey(c),
      reasons: c.reasons,
    })),
    rawKeys: g.components.map(rawKey),
    createdAt: new Date(g.createdAt),
    expiresAt: new Date(g.expiresAt),
    status: sent ? (g.kind === "watch" ? "watch" : "pending") : d.status,
    lastProcessed: new Date(g.createdAt),
    parentId: d.target && d.target.kind === "watch" ? new mongoose.Types.ObjectId(d.target.id) : null,
    currentStop: p.stopLoss,
    riskAction: d.risk?.action ?? null,
    riskReason: d.risk?.reason ?? null,
    riskNote: d.risk?.note ?? null,
    originalGrade: d.risk?.originalGrade ?? null,
    replacedId: d.risk?.replaced ? new mongoose.Types.ObjectId(d.risk.replaced.id) : null,
    history: [
      { status: d.status, at: new Date(g.createdAt), note: d.note ?? null },
      ...(d.risk && d.risk.action !== "allow" && d.status === "send"
        ? [{ status: `risk_${d.risk.action}`, at: new Date(g.createdAt), note: d.risk.note }]
        : []),
    ],
  };
}

function isDuplicateKey(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: number }).code === 11000;
}

/** Chart image + caption like Swing 1H; plain text if the chart or sendPhoto fails. */
async function sendSignal(group: Decision["group"], replyTo: number | null | undefined): Promise<number> {
  const text = formatGroup(group);
  // Photo captions are capped at 1024 visible chars: then the caption carries the levels and
  // the "Nega kirildi" block follows as a reply.
  const split = group.kind === "entry" && visibleLength(text) > 1024;
  let image: Buffer | null = null;
  let messageId: number;
  try {
    image = await buildEngineSignalChart(group);
    messageId = await sendTelegramPhoto(image, split ? formatEntryCore(group) : text, { replyTo, topic: "futures" });
    if (split) await sendTelegramMessage(formatEntryWhy(group), { replyTo: messageId, topic: "futures" }).catch((e: unknown) => console.error("why reply:", e));
  } catch (error) {
    console.error(`Engine chart ${group.symbol}:`, error instanceof Error ? error.message : error);
    messageId = await sendTelegramMessage(text, { replyTo, topic: "futures" });
  }
  return messageId;
}

async function persistDecisions(decisions: Decision[], created: Map<Decision, BookEntry>, cfg: EngineConfig, errors: string[]): Promise<number> {
  const telegram = engineTelegramActive();
  let sent = 0;

  for (const d of decisions) {
    try {
      if (d.status === "upgrade" && d.target) {
        const added = d.group.components.map((c) => c.strategy);
        const doc = await EngineSignal.findByIdAndUpdate(
          d.target.id,
          {
            $set: { strategies: d.group.strategies, grade: d.group.grade, "features.strategy_count": d.group.strategies.length },
            $push: { components: { $each: docFromDecision(d, null).components as unknown[] } },
            $addToSet: { rawKeys: { $each: d.group.components.map(rawKey) } },
          },
          { new: true },
        );
        if (doc?.telegramMessageId && telegram) {
          await sendTelegramMessage(formatUpgrade(d.group, added), { replyTo: doc.telegramMessageId, topic: "futures" });
        } else if (doc && !doc.telegramMessageId && telegram && !isSilentGroup(cfg, d.group.strategies)) {
          // A silent group just got a Telegram strategy → first message for it, with the levels being tracked.
          const tracked = { entryZoneLow: doc.entryZoneLow, entryZoneHigh: doc.entryZoneHigh, stopLoss: doc.stopLoss, tp1: doc.tp1, tp2: doc.tp2 };
          const group = { ...d.group, primary: { ...d.group.primary, ...(tracked as Partial<typeof d.group.primary>) } };
          const messageId = await sendSignal(group, null);
          await EngineSignal.updateOne({ _id: d.target.id }, { telegramMessageId: messageId });
        }
        continue;
      }

      const entry = created.get(d);
      await EngineSignal.create(docFromDecision(d, entry?.id ?? null));
      if (d.target?.kind === "watch" && d.status === "send") {
        await EngineSignal.updateOne({ _id: d.target.id }, { status: "upgraded" });
      }
      if (d.status === "send" && d.risk?.replaced) await markReplaced(d, entry!, telegram);
      if (d.status !== "send") continue;
      if (isSilentGroup(cfg, d.group.strategies)) continue; // 🔇 DB + stats only
      sent += 1;
      if (!telegram) continue;
      const messageId = await sendSignal(d.group, d.target?.kind === "watch" ? d.target.telegramMessageId : null);
      await EngineSignal.updateOne({ _id: entry!.id }, { telegramMessageId: messageId });
    } catch (error) {
      if (isDuplicateKey(error)) continue;
      errors.push(`persist ${d.group.symbol}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return sent;
}

/** Risk-manager replacement: cancel the weaker pending signal and reply in its thread. */
async function markReplaced(d: Decision, entry: BookEntry, telegram: boolean): Promise<void> {
  const victim = d.risk!.replaced!;
  const old = await EngineSignal.findOneAndUpdate(
    { _id: victim.id, status: "pending" },
    {
      status: "replaced",
      closedAt: new Date(d.group.createdAt),
      replacedId: new mongoose.Types.ObjectId(entry.id),
      riskAction: "replaced",
      riskNote: `replaced by ${d.group.symbol} ${d.group.direction} grade ${d.group.grade}`,
      $push: { history: { status: "replaced", at: new Date(d.group.createdAt), note: `by ${d.group.symbol} grade ${d.group.grade}` } },
    },
    { new: true },
  );
  if (telegram && old?.telegramMessageId) {
    const g = d.group;
    await sendTelegramMessage(
      `🔁 <b>Replaced by better setup</b> — ${g.direction === "long" ? "LONG" : "SHORT"} ${g.symbol} (Grade ${g.grade}: ${strategyList(g.strategies)})\nThis signal is cancelled (was not filled).`,
      { replyTo: old.telegramMessageId, topic: "futures" },
    );
  }
}

// ───────────── lifecycle updates ─────────────

const TF_MS = { "1h": 3_600_000, "15m": 900_000 } as const;

export function planFromDoc(doc: EngineSignalDoc): TradePlan {
  return {
    direction: doc.direction as Direction,
    entryZoneLow: doc.entryZoneLow!,
    entryZoneHigh: doc.entryZoneHigh!,
    stopLoss: doc.stopLoss!,
    tp1: doc.tp1!,
    tp2: doc.tp2!,
    createdAt: doc.createdAt.getTime(),
    expiresAt: doc.expiresAt.getTime(),
    invalidation: (doc.invalidation as Invalidation | null) ?? null,
    atr15m: doc.atr15m ?? null,
    strategy: doc.primaryStrategy,
  };
}

function stateFromDoc(doc: EngineSignalDoc): TradeState {
  return {
    status: doc.status as TradeState["status"],
    fillPrice: doc.fillPrice ?? null,
    filledAt: doc.filledAt?.getTime() ?? null,
    tp1At: doc.tp1At?.getTime() ?? null,
    closedAt: doc.closedAt?.getTime() ?? null,
    resultR: doc.resultR ?? null,
    costR: doc.costR ?? null,
    mfeR: doc.mfeR ?? 0,
    maeR: doc.maeR ?? 0,
    // Rows from before trade management: stop is the SL, or entry once TP1 was hit.
    stop: doc.currentStop ?? (doc.status === "tp1" && doc.fillPrice != null ? doc.fillPrice : doc.stopLoss ?? null),
    extreme: doc.extremeSinceTp1 ?? null,
    lastProcessed: (doc.lastProcessed ?? doc.createdAt).getTime(),
  };
}

function stateUpdate(state: TradeState): Record<string, unknown> {
  return {
    status: state.status,
    fillPrice: state.fillPrice,
    filledAt: state.filledAt ? new Date(state.filledAt) : null,
    tp1At: state.tp1At ? new Date(state.tp1At) : null,
    closedAt: state.closedAt ? new Date(state.closedAt) : null,
    resultR: state.resultR,
    netR: isFinal(state.status) ? netR(state) : null,
    costR: state.costR,
    mfeR: state.mfeR,
    maeR: state.maeR,
    hitTp1: state.tp1At !== null,
    currentStop: state.stop,
    extremeSinceTp1: state.extreme,
    lastProcessed: new Date(state.lastProcessed),
  };
}

async function candlesFor(doc: EngineSignalDoc, plan: TradePlan, prev: TradeState, now: number) {
  const candles = (await getKlinesRange(doc.symbol, "5m", prev.lastProcessed + 1, now, "futures")).filter((c) => c.closeTime <= now);
  let inv: Awaited<ReturnType<typeof getKlinesRange>> = [];
  if (prev.status === "pending" && plan.invalidation) {
    const tf = plan.invalidation.timeframe;
    inv = (await getKlinesRange(doc.symbol, tf, prev.lastProcessed - TF_MS[tf], now, "futures")).filter((c) => c.closeTime <= now);
  }
  return { candles, inv };
}

/**
 * Background simulation of risk-blocked ENTRY signals — same lifecycle, no Telegram.
 * Stored in shadowState / shadowStatus / shadowNetR so the Risk page can show what each filter cost or saved.
 */
async function updateShadows(cfg: EngineConfig, now: number, errors: string[]): Promise<number> {
  if (!cfg.risk.shadow.enabled) return 0;
  const docs = await EngineSignal.find({
    $and: [{ $or: [{ decision: "risk_blocked" }, { decision: "rejected_rr", note: /^quality:/ }] }],
    kind: "entry",
    stopLoss: { $ne: null },
    $or: [{ shadowStatus: null }, { shadowStatus: { $in: ["pending", "open", "tp1"] } }],
  })
    .sort({ "shadowState.lastProcessed": 1, createdAt: 1 })
    .limit(cfg.risk.shadow.maxUpdatesPerRun);
  let updated = 0;
  for (const doc of docs) {
    try {
      const plan = planFromDoc(doc);
      const prev: TradeState = (doc.shadowState as TradeState | null) ?? initialState(plan);
      const { candles, inv } = await candlesFor(doc, plan, prev, now);
      const { state } = advanceLifecycle(plan, prev, candles, inv, cfg);
      await EngineSignal.updateOne(
        { _id: doc._id },
        { shadowState: state, shadowStatus: state.status, shadowNetR: isFinal(state.status) ? netR(state) : null },
      );
      updated += 1;
    } catch (error) {
      errors.push(`shadow ${doc.symbol}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return updated;
}

async function updateActive(cfg: EngineConfig, now: number, errors: string[]): Promise<number> {
  const telegram = engineTelegramActive();
  let updated = 0;

  // WATCH rows simply expire (no message — the spec's EXPIRED update is for entries).
  const expired = await EngineSignal.updateMany(
    { sent: true, status: "watch", expiresAt: { $lte: new Date(now) } },
    { status: "watch_expired" },
  );
  updated += expired.modifiedCount;

  const active = await EngineSignal.find({ sent: true, kind: "entry", status: { $in: ["pending", "open", "tp1"] } })
    .sort({ createdAt: 1 })
    .limit(cfg.lifecycle.maxUpdatesPerRun);

  for (const doc of active) {
    try {
      const plan = planFromDoc(doc);
      const prev = stateFromDoc(doc);
      const { candles, inv } = await candlesFor(doc, plan, prev, now);
      const { state, events } = advanceLifecycle(plan, prev, candles, inv, cfg);
      if (state.lastProcessed === prev.lastProcessed && !events.length) continue;

      const at = new Date(Math.min(now, state.closedAt ?? state.lastProcessed));
      const history: { status: string; at: Date; note: string | null }[] = events.map((event) => ({
        status: event,
        at: event === "filled" && state.filledAt ? new Date(state.filledAt) : event === "tp1" && state.tp1At ? new Date(state.tp1At) : at,
        note: event === "filled" ? `fill ${state.fillPrice}` : isFinal(state.status) && event === state.status ? `${state.resultR?.toFixed(3)} R gross` : null,
      }));
      if (state.status === "tp1" && prev.status === "tp1" && state.stop !== prev.stop && state.stop !== null) {
        history.push({ status: "stop_moved", at, note: `stop ${state.stop}` });
      }
      await EngineSignal.updateOne(
        { _id: doc._id },
        { $set: stateUpdate(state), ...(history.length ? { $push: { history: { $each: history } } } : {}) },
      );
      updated += 1;

      if (telegram && doc.telegramMessageId) {
        for (const event of events) {
          const text = formatUpdate(event, { symbol: doc.symbol, direction: doc.direction, plan, state, tp1ClosePct: cfg.lifecycle.tp1ClosePct });
          if (text) await sendTelegramMessage(text, { replyTo: doc.telegramMessageId, topic: "futures" });
          const post = formatResultPost(event, {
            symbol: doc.symbol,
            direction: doc.direction,
            plan,
            state,
            tp1ClosePct: cfg.lifecycle.tp1ClosePct,
            strategy: doc.primaryStrategy,
            link: messageLink(targetChatId(), doc.telegramMessageId),
          });
          if (post) await sendResultPost(post);
        }
      }
    } catch (error) {
      errors.push(`update ${doc.symbol}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return updated;
}

// ───────────── cycle ─────────────

export async function runEngineCycle(
  baseCfg: EngineConfig = ENGINE_CONFIG,
  now: number = Date.now(),
  opts: { forceScan?: boolean } = {},
): Promise<EngineRunResult> {
  const started = Date.now();
  const cpu0 = cpuMs();
  const errors: string[] = [];

  // Light mode: the full scan already ran in this slot → only advance open trades and shadows.
  const scanDue =
    opts.forceScan ||
    (await claimSlot("engine-scan", baseCfg.cycle.scanEveryMin * 60_000, now, baseCfg.cycle.scanDelaySec * 1000));
  if (!scanDue) {
    const updated = await updateActive(baseCfg, now, errors);
    const shadowUpdated = await updateShadows(baseCfg, now, errors).catch((e: unknown) => {
      errors.push(`shadow: ${e instanceof Error ? e.message : String(e)}`);
      return 0;
    });
    return {
      universe: 0, evaluated: 0, regimes: {}, rawSignals: 0, decisions: {}, sent: 0, telegram: engineTelegramActive(),
      updated, risk: null, shadowUpdated, errors, ranAt: new Date(now).toISOString(), tookMs: Date.now() - started,
      mode: "light", cpuMs: cpuMs() - cpu0,
    };
  }
  // Website strategy toggles (fail open to the config file).
  const cfg = await liveConfig(baseCfg).catch((e: unknown) => {
    errors.push(`settings: ${e instanceof Error ? e.message : String(e)}`);
    return baseCfg;
  });
  if (!indexesSynced) {
    indexesSynced = true;
    await EngineSignal.syncIndexes().catch((e: unknown) => errors.push(`indexes: ${e instanceof Error ? e.message : String(e)}`));
  }

  const universe = await loadUniverse(cfg);
  const { data, errors: dataErrors } = await loadLiveMarketData(universe, cfg, now);
  errors.push(...dataErrors);

  const providers = new ProviderRun(cfg, now);
  // A2 order flow is derived from kline taker volume: healthy when (almost) every symbol has it.
  const withTaker = data.filter((d) => d.c15m.at(-1)?.takerBuyVolume !== undefined).length;
  providers.report("orderflow", data.length > 0 && withTaker >= data.length * 0.9, `${withTaker}/${data.length} symbols with taker volume`);
  const ctx = buildMarketContext(data, cfg, now);
  if (!ctx.btc15m.length) errors.push("context: BTCUSDT missing from universe — cross-symbol strategies silent");
  // Real USDT.D (live only): shown in messages and recorded as a factor. Failure = no USDT.D line.
  ctx.usdtd = await loadUsdtD(providers, cfg, now).catch((e: unknown) => {
    errors.push(`usdtd: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  });
  const evals = data.map((d) => evaluateSymbol(d, cfg, ctx));

  // A1 order book + A5 positioning: second pass for the watch set (fresh signals first).
  // Missing data = those factors are skipped for that symbol.
  let marketPositioning: (Positioning & { symbol: string })[] = [];
  let marketSpotflow: { symbol: string; flow: SpotFlow | null }[] = [];
  try {
    const activeSymbols = (await EngineSignal.distinct("symbol", { sent: true, status: { $in: ["pending", "open", "tp1"] } })) as string[];
    const watch = pickBookSymbols(evals.filter((e) => e.signals.length).map((e) => e.symbol), activeSymbols, data.map((d) => d.symbol), cfg);
    const fail = <T,>(name: string) => (e: unknown) => {
      errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      return new Map<string, T>();
    };
    const [books, positioning, spotflow] = await Promise.all([
      loadBooks(providers, watch, data, cfg, now, errors),
      loadPositioning(providers, watch, cfg).catch(fail<Positioning>("positioning")),
      loadSpotflow(providers, watch, data, cfg, now).catch(fail<SpotFlow | null>("spotflow")),
    ]);
    for (let i = 0; i < data.length; i++) {
      const sym = data[i]!.symbol;
      const book = books.get(sym);
      const pos = positioning.get(sym);
      const hasSpot = spotflow.has(sym);
      if (!book && !pos && !hasSpot) continue;
      data[i] = {
        ...data[i]!,
        extra: { ...data[i]!.extra, ...(book ? { book } : {}), ...(pos ? { positioning: pos } : {}), ...(hasSpot ? { spotflow: spotflow.get(sym)! } : {}) },
      };
      if (evals[i]!.signals.length) evals[i] = evaluateSymbol(data[i]!, cfg, ctx);
    }
    marketSpotflow = [...spotflow.entries()].map(([symbol, f]) => ({ symbol, flow: f }));
    marketPositioning = [...positioning.entries()].map(([symbol, p]) => ({ symbol, ...p }));
  } catch (error) {
    errors.push(`orderbook: ${error instanceof Error ? error.message : String(error)}`);
  }
  await saveMarketState(ctx).catch((e: unknown) => errors.push(`market state: ${e instanceof Error ? e.message : String(e)}`));
  for (const ev of evals) errors.push(...ev.errors);

  const book = await hydrateBook(cfg, now);
  const decisions = decide(evals, book, now, cfg);

  // RISK MANAGER: strategies → confluence → anti-late → risk → Telegram/DB.
  let risk: LiveRiskResult | null = null;
  if (cfg.risk.enabled) {
    try {
      risk = await runRiskLive(decisions, book, data, cfg, now, engineTelegramActive(), errors);
    } catch (error) {
      // Fail open: a broken risk layer must not silence the engine. The error is reported in the run result.
      errors.push(`risk manager: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const created = applyDecisions(book, decisions, () => new mongoose.Types.ObjectId().toString());
  const sent = await persistDecisions(decisions, created, cfg, errors);
  const updated = await updateActive(cfg, now, errors);
  const shadowUpdated = await updateShadows(cfg, now, errors).catch((e: unknown) => {
    errors.push(`shadow: ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  });

  await saveMarketSpotflow(marketSpotflow, now).catch((e: unknown) => errors.push(`spotflow state: ${e instanceof Error ? e.message : String(e)}`));
  await saveMarketPositioning(marketPositioning).catch((e: unknown) => errors.push(`positioning state: ${e instanceof Error ? e.message : String(e)}`));
  await loadProviderStatuses()
    .then((prev) => saveProviderStatuses(providers.statuses(prev)))
    .catch((e: unknown) => errors.push(`provider health: ${e instanceof Error ? e.message : String(e)}`));

  const regimes: Record<string, number> = {};
  for (const ev of evals) regimes[ev.regime.regime] = (regimes[ev.regime.regime] ?? 0) + 1;
  const counts: Record<string, number> = {};
  for (const d of decisions) counts[d.status] = (counts[d.status] ?? 0) + 1;

  return {
    universe: universe.length,
    evaluated: evals.length,
    regimes,
    rawSignals: evals.reduce((n, ev) => n + ev.signals.length, 0),
    decisions: counts,
    sent,
    telegram: engineTelegramActive(),
    updated,
    risk: risk?.summary
      ? {
          enabled: true,
          reviewed: risk.summary.reviewed,
          allowed: risk.summary.allowed,
          blocked: risk.summary.blocked,
          downgraded: risk.summary.downgraded,
          replaced: risk.summary.replaced.length,
          pauses: risk.pauses.map((p) => `${p.kind}: ${p.reason}`),
          notices: risk.notices,
        }
      : null,
    shadowUpdated,
    errors,
    ranAt: new Date(now).toISOString(),
    tookMs: Date.now() - started,
    mode: "scan",
    cpuMs: cpuMs() - cpu0,
  };
}
