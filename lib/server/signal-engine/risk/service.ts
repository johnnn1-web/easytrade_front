/**
 * Risk page data + admin actions (website). Reads what the live risk layer persisted.
 */
import mongoose from "mongoose";
import { EngineSignal, type EngineSignalDoc } from "../../models/EngineSignal";
import { MacroEventModel } from "../../models/MacroEvent";
import { RiskStateModel } from "../../models/RiskState";
import { AppError } from "../../utils/AppError";
import { ENGINE_CONFIG, isSilentGroup, type StrategyName } from "../config";
import { liveConfig } from "../settings";
import { getRiskStateDoc, mergeFilters } from "./live";
import { manualFileEvents } from "./news";
import { PAUSE_LABEL, type Pause, type RiskFilters } from "./state";

const DAY = 86_400_000;

export interface RiskFilterStat {
  reason: string;
  blocked: number;
  simulated: number;
  wins: number;
  totalR: number;
  avgR: number;
  /** helps = blocked signals lost R in simulation; hurts = they would have made R. */
  verdict: "helps" | "hurts" | "too few";
}

export async function getRiskOverview(days: number) {
  const cfg = ENGINE_CONFIG;
  const now = Date.now();
  const stateDoc = await getRiskStateDoc();
  const filters = mergeFilters(cfg, stateDoc.filters);
  const pauses = ((stateDoc.pauses as Pause[]) ?? []).filter((p) => p.until === null || p.until > now);
  const dayStart = Math.floor(now / DAY) * DAY;

  const live = await liveConfig(cfg);
  const audible = <T extends { strategies?: unknown }>(d: T) => !isSilentGroup(live, (d.strategies ?? []) as StrategyName[]);
  const [activeAll, blockedToday, blockedRange, closedAll, events] = await Promise.all([
    EngineSignal.find({ sent: true, kind: "entry", status: { $in: ["pending", "open", "tp1"] } })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean<EngineSignalDoc[]>(),
    EngineSignal.find({ decision: "risk_blocked", createdAt: { $gte: new Date(dayStart) } })
      .sort({ createdAt: -1 })
      .limit(200)
      .lean<EngineSignalDoc[]>(),
    EngineSignal.find({ decision: "risk_blocked", kind: "entry", createdAt: { $gte: new Date(now - days * DAY) } })
      .select({ riskReason: 1, shadowStatus: 1, shadowNetR: 1 })
      .lean<Pick<EngineSignalDoc, "riskReason" | "shadowStatus" | "shadowNetR">[]>(),
    EngineSignal.find({ sent: true, kind: "entry", closedAt: { $gte: new Date(dayStart) }, netR: { $ne: null } })
      .select({ netR: 1, strategies: 1 })
      .lean<Pick<EngineSignalDoc, "netR" | "strategies">[]>(),
    listEvents(now - DAY, now + 14 * DAY),
  ]);

  // 🔇 Silent (DB-only) signals are not exposure and not today's Telegram P&L.
  const liveSince = cfg.risk.liveSince ? Date.parse(cfg.risk.liveSince) : -Infinity;
  const active = activeAll.filter((d) => audible(d) && new Date(d.createdAt).getTime() >= liveSince);
  const closedToday = closedAll.filter(audible);
  const byReason = new Map<string, RiskFilterStat>();
  for (const b of blockedRange) {
    const reason = b.riskReason ?? "unknown";
    const s = byReason.get(reason) ?? { reason, blocked: 0, simulated: 0, wins: 0, totalR: 0, avgR: 0, verdict: "too few" as const };
    s.blocked += 1;
    if (b.shadowNetR != null) {
      s.simulated += 1;
      s.totalR += b.shadowNetR;
      if (b.shadowNetR > 0) s.wins += 1;
    }
    byReason.set(reason, s);
  }
  const filterStats = [...byReason.values()]
    .map((s) => ({ ...s, avgR: s.simulated ? s.totalR / s.simulated : 0, verdict: (s.simulated < 10 ? "too few" : s.totalR < 0 ? "helps" : "hurts") as RiskFilterStat["verdict"] }))
    .sort((a, b) => b.blocked - a.blocked);

  const mode = !cfg.risk.enabled ? "disabled" : pauses.some((p) => !p.allowGrades) ? "paused" : pauses.length ? "restricted" : "normal";

  return {
    enabled: cfg.risk.enabled,
    mode,
    pauses: pauses.map((p) => ({ ...p, label: PAUSE_LABEL[p.kind] })),
    filters,
    btcAtrRatio: stateDoc.btcAtrRatio ?? null,
    updatedAt: stateDoc.updatedAt?.toISOString() ?? null,
    feed: { enabled: cfg.risk.news.feedEnabled, fetchedAt: stateDoc.feedFetchedAt?.toISOString() ?? null, error: stateDoc.feedError ?? null },
    todayR: closedToday.reduce((s, d) => s + (d.netR ?? 0), 0),
    active: active.map((d) => ({
      id: String(d._id),
      symbol: d.symbol,
      direction: d.direction,
      grade: d.grade,
      status: d.status,
      entryZoneLow: d.entryZoneLow ?? 0,
      entryZoneHigh: d.entryZoneHigh ?? 0,
      fillPrice: d.fillPrice ?? null,
      stopLoss: d.stopLoss ?? null,
      currentStop: d.currentStop ?? d.stopLoss ?? null,
      tp1: d.tp1 ?? null,
      tp2: d.tp2 ?? null,
      tp1Hit: d.tp1At != null,
      mfeR: d.mfeR ?? 0,
      createdAt: d.createdAt.toISOString(),
    })),
    blockedToday: blockedToday.map((d) => ({
      id: String(d._id),
      symbol: d.symbol,
      direction: d.direction,
      kind: d.kind,
      grade: d.grade,
      reason: d.riskReason ?? "unknown",
      note: d.riskNote ?? d.note ?? null,
      createdAt: d.createdAt.toISOString(),
      shadowStatus: d.shadowStatus ?? null,
      shadowNetR: d.shadowNetR ?? null,
    })),
    filterStats,
    events,
    limits: {
      maxSameDirection: cfg.risk.exposure.maxSameDirection,
      maxTotal: cfg.risk.exposure.maxTotal,
      maxPerSector: cfg.risk.exposure.maxPerSector,
      lossStreak: cfg.risk.lossStreak.count,
      newsBeforeMin: cfg.risk.news.beforeMin,
      newsAfterMin: cfg.risk.news.afterMin,
    },
  };
}

export async function setRiskFilters(patch: Partial<RiskFilters>): Promise<RiskFilters> {
  const doc = await getRiskStateDoc();
  const current = mergeFilters(ENGINE_CONFIG, doc.filters);
  const next = mergeFilters(ENGINE_CONFIG, { ...current, ...patch });
  await RiskStateModel.updateOne({ key: "engine" }, { filters: next });
  return next;
}

export interface RiskEventRecord {
  id: string;
  title: string;
  time: string;
  source: "manual" | "feed" | "file";
  note: string | null;
  editable: boolean;
}

export async function listEvents(from: number, to: number): Promise<RiskEventRecord[]> {
  const db = await MacroEventModel.find({ time: { $gte: new Date(from), $lte: new Date(to) } }).sort({ time: 1 }).lean();
  const out: RiskEventRecord[] = db.map((e) => ({
    id: String(e._id),
    title: e.title,
    time: e.time.toISOString(),
    source: e.source as "manual" | "feed",
    note: e.note ?? null,
    editable: e.source === "manual",
  }));
  for (const e of manualFileEvents()) {
    if (e.time >= from && e.time <= to) out.push({ id: e.id, title: e.title, time: new Date(e.time).toISOString(), source: "file", note: e.note ?? null, editable: false });
  }
  return out.sort((a, b) => a.time.localeCompare(b.time));
}

export async function addEvent(input: { title: string; time: string; note?: string | null }): Promise<RiskEventRecord> {
  const time = new Date(input.time);
  if (!Number.isFinite(time.getTime())) throw new AppError("Noto'g'ri vaqt", 400);
  const doc = await MacroEventModel.create({
    key: `manual:${time.toISOString()}:${input.title}`,
    title: input.title,
    time,
    source: "manual",
    note: input.note ?? null,
  });
  return { id: String(doc._id), title: doc.title, time: doc.time.toISOString(), source: "manual", note: doc.note ?? null, editable: true };
}

export async function deleteEvent(id: string): Promise<void> {
  if (!mongoose.isValidObjectId(id)) throw new AppError("Hodisa topilmadi", 404);
  const res = await MacroEventModel.deleteOne({ _id: id, source: "manual" });
  if (!res.deletedCount) throw new AppError("Hodisa topilmadi (faqat qo'lda qo'shilganlarni o'chirish mumkin)", 404);
}
