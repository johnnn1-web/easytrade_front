/**
 * A1 live glue: fetch REST depth for the watch set, analyse against the previous snapshot (Mongo),
 * save the new state and wall events. Every failure is contained: a symbol without a book simply
 * gets no book factors.
 */
import { EngineBookState, EngineWallEvent, type EngineBookStateDoc } from "../../models/EngineBook";
import type { EngineConfig } from "../config";
import { mapLimit } from "../data/live";
import { analyzeBook, type BookAnalysis, type DepthSnapshot, type Wall } from "../orderbook";

export { pickBookSymbols } from "../orderbook";
import type { MarketData } from "../types";
import { getJson } from "./http";
import { providerEnabled, safeMessage, type ProviderRun } from "./runtime";

const DEPTH_URL = "https://fapi.binance.com/fapi/v1/depth";
let ttlEnsured = false;

async function ensureTtl(cfg: EngineConfig): Promise<void> {
  if (ttlEnsured) return;
  ttlEnsured = true;
  const seconds = cfg.dataFactors.orderbook.eventRetentionDays * 86_400;
  const coll = EngineWallEvent.collection;
  const existing = await coll.indexes().catch(() => []);
  const ttl = existing.find((i) => i.name === "at_ttl");
  if (ttl && ttl.expireAfterSeconds !== seconds) await coll.dropIndex("at_ttl").catch(() => undefined);
  if (!ttl || ttl.expireAfterSeconds !== seconds) await coll.createIndex({ at: 1 }, { name: "at_ttl", expireAfterSeconds: seconds });
}

export async function loadBooks(
  run: ProviderRun,
  symbols: string[],
  data: MarketData[],
  cfg: EngineConfig,
  now: number,
  errors: string[],
): Promise<Map<string, BookAnalysis>> {
  const out = new Map<string, BookAnalysis>();
  if (!providerEnabled(cfg, "orderbook") || !symbols.length) return out;
  const P = cfg.providers.orderbook;
  await ensureTtl(cfg).catch((e: unknown) => errors.push(`wall TTL: ${safeMessage(e)}`));
  const prevDocs = await EngineBookState.find({ symbol: { $in: symbols } }).lean<EngineBookStateDoc[]>();
  const prevBy = new Map(prevDocs.map((d) => [d.symbol, d]));

  await mapLimit(symbols, 4, async (symbol) => {
    const raw = await run.call("orderbook", symbol, P.ttlMs, () =>
      getJson<{ T: number; bids: [string, string][]; asks: [string, string][] }>(DEPTH_URL, { symbol, limit: P.depthLimit }),
    );
    if (!raw) return;
    try {
      const snap: DepthSnapshot = {
        time: raw.T || now,
        bids: raw.bids.map(([p, q]) => [Number(p), Number(q)]),
        asks: raw.asks.map(([p, q]) => [Number(p), Number(q)]),
      };
      const prev = prevBy.get(symbol);
      const prevTime = prev?.time?.getTime() ?? 0;
      // Fresh previous snapshot only: an hour-old one can't tell eaten from pulled.
      const previous = prev && now - prevTime < 10 * 60_000 ? ((prev.walls as Wall[]) ?? []) : [];
      const md = data.find((d) => d.symbol === symbol);
      const after = (md?.c5m ?? []).filter((c) => c.closeTime > prevTime);
      const price = md?.price ?? snap.bids[0]?.[0] ?? 0;
      const traded = { low: Math.min(price, ...after.map((c) => c.low)), high: Math.max(price, ...after.map((c) => c.high)) };
      const book = analyzeBook(snap, previous, traded, cfg.dataFactors.orderbook);
      if (!book) return;
      out.set(symbol, book);
      await EngineBookState.updateOne(
        { symbol },
        { $set: { time: new Date(book.time), mid: book.mid, coverageBidPct: book.coverageBidPct, coverageAskPct: book.coverageAskPct, imbalance: book.imbalance, walls: book.walls } },
        { upsert: true },
      );
      const events = [
        ...book.walls.filter((w) => w.status === "new").map((w) => ({ ...w, livedMin: null })),
        ...book.gone.map((w) => ({ ...w, livedMin: Math.round((book.time - w.since) / 60_000) })),
      ];
      if (events.length) {
        await EngineWallEvent.insertMany(
          events.map((w) => ({ symbol, at: new Date(book.time), side: w.side, price: w.price, notionalUsd: w.notionalUsd, mult: w.mult, status: w.status, livedMin: w.livedMin })),
          { ordered: false },
        );
      }
    } catch (error) {
      errors.push(`orderbook ${symbol}: ${safeMessage(error)}`);
    }
  });
  return out;
}
