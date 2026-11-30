/** Live persistence of the MarketContext for the website (/engine market panels). */
import { EngineBookState, EngineWallEvent, type EngineBookStateDoc, type EngineWallEventDoc } from "../models/EngineBook";
import { EngineMarketStateModel } from "../models/EngineMarketState";
import type { ImbalanceAt, Wall } from "./orderbook";
import type { Positioning } from "./positioning";
import type { SpotFlow } from "./spotflow";
import type { ProviderStatus } from "./providers/runtime";
import type { Breadth, UsdtD } from "./breadth";
import type { BtcTriggerState, MarketContext, RsWatchEntry } from "./types";

const KEY = "engine";

export async function saveMarketState(ctx: MarketContext): Promise<void> {
  if (!ctx.btc15m.length) return;
  await EngineMarketStateModel.updateOne(
    { key: KEY },
    { $set: { rsWatchlist: ctx.rsWatchlist, btcTrigger: ctx.btcTrigger, breadth: ctx.breadth ?? null, usdtd: ctx.usdtd ?? null, updatedAt: new Date(ctx.now) } },
    { upsert: true },
  );
}

export interface UsdtdSample {
  t: number;
  v: number;
}

export async function loadUsdtdHistory(): Promise<UsdtdSample[]> {
  const doc = await EngineMarketStateModel.findOne({ key: KEY }).select({ usdtdHistory: 1 }).lean();
  return ((doc?.usdtdHistory as UsdtdSample[] | undefined) ?? []).filter((s) => Number.isFinite(s?.t) && Number.isFinite(s?.v)).sort((a, b) => a.t - b.t);
}

export async function saveUsdtdHistory(history: UsdtdSample[]): Promise<void> {
  await EngineMarketStateModel.updateOne({ key: KEY }, { $set: { usdtdHistory: history } }, { upsert: true });
}

export async function loadProviderStatuses(): Promise<ProviderStatus[]> {
  const doc = await EngineMarketStateModel.findOne({ key: KEY }).select({ providers: 1 }).lean();
  return (doc?.providers as ProviderStatus[] | undefined) ?? [];
}

export async function saveProviderStatuses(statuses: ProviderStatus[]): Promise<void> {
  await EngineMarketStateModel.updateOne({ key: KEY }, { $set: { providers: statuses } }, { upsert: true });
}

export type PositioningRecord = Positioning & { symbol: string };

export async function saveMarketPositioning(list: PositioningRecord[]): Promise<void> {
  if (!list.length) return;
  await EngineMarketStateModel.updateOne({ key: KEY }, { $set: { positioning: list } }, { upsert: true });
}

export interface SpotflowRecord {
  symbol: string;
  /** null = no spot pair. */
  flow: SpotFlow | null;
  time: number;
}

export async function saveMarketSpotflow(list: { symbol: string; flow: SpotFlow | null }[], now: number): Promise<void> {
  if (!list.length) return;
  await EngineMarketStateModel.updateOne({ key: KEY }, { $set: { spotflow: list.map((x) => ({ ...x, time: now })) } }, { upsert: true });
}

export interface BookStateRecord {
  symbol: string;
  time: string;
  mid: number;
  coverageBidPct: number;
  coverageAskPct: number;
  imbalance: ImbalanceAt[];
  walls: Wall[];
}

export interface WallEventRecord {
  symbol: string;
  at: string;
  side: string;
  price: number;
  notionalUsd: number;
  status: string;
  livedMin: number | null;
}

export interface MarketStateResponse {
  updatedAt: string | null;
  providers: ProviderStatus[];
  books: BookStateRecord[];
  wallEvents: WallEventRecord[];
  positioning: PositioningRecord[];
  spotflow: SpotflowRecord[];
  btcTrigger: BtcTriggerState | null;
  rsWatchlist: RsWatchEntry[];
  breadth: Breadth | null;
  usdtd: UsdtD | null;
  /** Last 24h of USDT.D samples (for the website sparkline). */
  usdtdHistory: UsdtdSample[];
}

export async function getMarketState(): Promise<MarketStateResponse> {
  const now = Date.now();
  const [doc, books, events] = await Promise.all([
    EngineMarketStateModel.findOne({ key: KEY }).lean(),
    EngineBookState.find({ time: { $gte: new Date(now - 15 * 60_000) } }).lean<EngineBookStateDoc[]>(),
    EngineWallEvent.find({ at: { $gte: new Date(now - 3 * 3_600_000) }, status: { $in: ["eaten", "pulled"] } })
      .sort({ at: -1 })
      .limit(30)
      .lean<EngineWallEventDoc[]>(),
  ]);
  return {
    updatedAt: doc?.updatedAt ? doc.updatedAt.toISOString() : null,
    providers: (doc?.providers as ProviderStatus[] | undefined) ?? [],
    spotflow: ((doc?.spotflow as SpotflowRecord[] | undefined) ?? []).filter((x) => now - x.time < 30 * 60_000),
    positioning: ((doc?.positioning as PositioningRecord[] | undefined) ?? []).filter((x) => now - x.time < 30 * 60_000),
    books: books.map((b) => ({
      symbol: b.symbol,
      time: b.time.toISOString(),
      mid: b.mid ?? 0,
      coverageBidPct: b.coverageBidPct ?? 0,
      coverageAskPct: b.coverageAskPct ?? 0,
      imbalance: (b.imbalance as ImbalanceAt[]) ?? [],
      walls: (b.walls as Wall[]) ?? [],
    })),
    wallEvents: events.map((e) => ({
      symbol: e.symbol,
      at: e.at.toISOString(),
      side: e.side,
      price: e.price ?? 0,
      notionalUsd: e.notionalUsd ?? 0,
      status: e.status,
      livedMin: e.livedMin ?? null,
    })),
    btcTrigger: (doc?.btcTrigger as BtcTriggerState | null) ?? null,
    rsWatchlist: ((doc?.rsWatchlist as RsWatchEntry[] | undefined) ?? []).filter((e) => e.expiresAt > now),
    breadth: (doc?.breadth as Breadth | null | undefined) ?? null,
    usdtd: (doc?.usdtd as UsdtD | null | undefined) ?? null,
    usdtdHistory: ((doc?.usdtdHistory as UsdtdSample[] | undefined) ?? []).filter((s) => s.t >= now - 24 * 3_600_000),
  };
}
