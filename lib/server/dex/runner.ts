/**
 * DEX scanner cycle (Solana). cron-job.org → /api/dex/run every minute.
 *
 * 1. Lifecycle: re-price active paper trades by their pair, close on TP/SL/BE/time/rug, reply on Telegram.
 * 2. Discovery: DexScreener + GeckoTerminal → unique mints, minus active and cooled-down ones.
 * 3. Pair data (DexScreener) → strategy A (fresh pairs) or B pre-filter → 5m candles → strategy B.
 * 4. Best setups → RugCheck → save + Telegram.
 *
 * `dryRun` touches neither Mongo nor Telegram and returns the setups it would have sent.
 */
import { env } from "../config/env";
import { DexSignal } from "../models/DexSignal";
import { isTelegramConfigured, sendTelegramMessage } from "../services/telegram.service";
import { mapLimit } from "../signal-engine/data/live";
import { DEX_CONFIG } from "./config";
import { advanceTrade, riskPct, type LiveTrade } from "./lifecycle";
import { getBestPairs, getPairsByAddress } from "./providers/dexscreener";
import { RateLimitError } from "../signal-engine/providers/runtime";
import { getOhlcv5mCached } from "./providers/geckoterminal";
import { getSafety } from "./providers/rugcheck";
import { evaluateNewLaunch } from "./strategies/new-launch";
import { evaluateTrendMomentum, trendPrefilter } from "./strategies/trend-momentum";
import { formatDexSignal, formatDexUpdate } from "./telegram-format";
import { DEX_ACTIVE_STATUSES, type DexPair, type DexSafety, type DexSetup } from "./types";
import { discoverMints, type Discovery } from "./universe";

export interface DexPreview {
  symbol: string;
  mint: string;
  strategy: DexSetup["strategy"];
  entry: number;
  score: number;
  safety: Pick<DexSafety, "ok" | "level" | "failReasons"> | null;
  url: string;
}

export interface DexRunResult {
  dryRun: boolean;
  tookMs: number;
  sources: Discovery["sources"];
  candidates: number;
  pairs: number;
  ohlcvFetched: number;
  setups: number;
  safetyChecked: number;
  safetyFailed: number;
  sent: number;
  sentSymbols: string[];
  active: number;
  updated: number;
  closed: number;
  /** Why pairs were skipped: reason → count. */
  rejections: Record<string, number>;
  preview: DexPreview[];
  errors: string[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const telegramOn = () => env.DEX_TELEGRAM_ENABLED && isTelegramConfigured();

async function updateActive(result: DexRunResult, now: Date): Promise<string[]> {
  const active = await DexSignal.find({ status: { $in: DEX_ACTIVE_STATUSES } });
  if (!active.length) return [];
  const pairs = await getPairsByAddress([...new Set(active.map((s) => s.pairAddress))]);

  for (const sig of active) {
    const pair = pairs.get(sig.pairAddress);
    const price = pair?.priceUsd ?? sig.lastPrice ?? null;
    if (!price) continue;
    const trade: LiveTrade = {
      status: sig.status as LiveTrade["status"],
      entry: sig.entry,
      stopLoss: sig.stopLoss,
      tp1: sig.tp1,
      tp2: sig.tp2,
      entryLiquidityUsd: sig.entryLiquidityUsd,
      createdAt: sig.createdAt,
      timeStopAt: sig.timeStopAt,
      realizedPct: sig.realizedPct ?? 0,
      maxUpPct: sig.maxUpPct ?? 0,
      maxDownPct: sig.maxDownPct ?? 0,
    };
    // Without a fresh quote only the time stop can fire (liquidity unknown).
    const u = advanceTrade(trade, price, pair ? pair.liquidityUsd : null, now);

    sig.status = u.status;
    sig.realizedPct = u.realizedPct;
    sig.maxUpPct = u.maxUpPct;
    sig.maxDownPct = u.maxDownPct;
    if (pair) {
      sig.lastPrice = pair.priceUsd;
      sig.lastLiquidityUsd = pair.liquidityUsd;
      sig.lastCheckedAt = now;
    }
    for (const ev of u.events) sig.history.push({ status: ev, at: now, price: ev === "tp1" ? sig.tp1 : u.exitPrice ?? price, note: null });
    if (u.resultPct !== null) {
      sig.resultPct = u.resultPct;
      sig.resultR = u.resultR;
      sig.exitPrice = u.exitPrice;
      sig.closedAt = now;
      result.closed++;
    }
    await sig.save();
    if (u.events.length) result.updated++;

    if (u.events.length && telegramOn()) {
      for (const ev of u.events) {
        const isLast = ev === u.events[u.events.length - 1];
        const text = formatDexUpdate(sig.symbol, ev, ev === "tp1" ? sig.tp1 : u.exitPrice ?? price, isLast ? u : { resultPct: null, resultR: null });
        await sendTelegramMessage(text, { replyTo: sig.telegramMessageId }).catch((e) => result.errors.push(`tg update ${sig.symbol}: ${String(e)}`));
      }
    }
  }
  return active.filter((s) => DEX_ACTIVE_STATUSES.includes(s.status as (typeof DEX_ACTIVE_STATUSES)[number])).map((s) => s.mint);
}

function reject(result: DexRunResult, strategy: string, reason: string) {
  const key = `${strategy}: ${reason}`;
  result.rejections[key] = (result.rejections[key] ?? 0) + 1;
}

export async function runDexCycle(opts: { dryRun?: boolean } = {}): Promise<DexRunResult> {
  const dryRun = Boolean(opts.dryRun);
  const t0 = Date.now();
  const now = new Date(t0);
  const cfg = DEX_CONFIG;
  const result: DexRunResult = {
    dryRun, tookMs: 0, sources: {} as Discovery["sources"], candidates: 0, pairs: 0, ohlcvFetched: 0, setups: 0,
    safetyChecked: 0, safetyFailed: 0, sent: 0, sentSymbols: [], active: 0, updated: 0, closed: 0, rejections: {}, preview: [], errors: [],
  };

  // 1. Lifecycle
  let activeMints: string[] = [];
  if (!dryRun) {
    try {
      activeMints = await updateActive(result, now);
    } catch (e) {
      result.errors.push(`lifecycle: ${String(e)}`);
    }
  }
  result.active = activeMints.length;

  // 2. Discovery minus active / cooled-down mints
  const discovery = await discoverMints();
  result.sources = discovery.sources;
  const blocked = new Set(activeMints);
  if (!dryRun) {
    const since = new Date(t0 - cfg.limits.cooldownH * 3_600_000);
    const recent = await DexSignal.distinct("mint", { mint: { $in: discovery.mints }, createdAt: { $gte: since } });
    for (const m of recent) blocked.add(m);
  }
  const mints = discovery.mints.filter((m) => !blocked.has(m));
  result.candidates = mints.length;
  if (!mints.length) return { ...result, tookMs: Date.now() - t0 };

  // 3. Pairs → strategies
  const pairs = await getBestPairs(mints);
  result.pairs = pairs.size;
  const setups: { pair: DexPair; setup: DexSetup }[] = [];
  const trendQueue: DexPair[] = [];

  for (const pair of pairs.values()) {
    const ageH = pair.pairCreatedAt === null ? null : (t0 - pair.pairCreatedAt) / 3_600_000;
    if (ageH !== null && ageH <= cfg.newLaunch.maxAgeH) {
      const r = evaluateNewLaunch(pair, t0);
      if (r.ok) setups.push({ pair, setup: r.setup });
      else reject(result, "new_launch", r.reason);
      continue;
    }
    const pre = trendPrefilter(pair, t0);
    if (pre.ok) trendQueue.push(pair);
    else reject(result, "trend", pre.reason);
  }

  trendQueue.sort((a, b) => b.volume.m5 / Math.max(b.volume.h1, 1) - a.volume.m5 / Math.max(a.volume.h1, 1));
  const toFetch = trendQueue.slice(0, cfg.trendMomentum.maxOhlcvPerCycle);
  if (trendQueue.length > toFetch.length) reject(result, "trend", "OHLCV limiti (navbat)");
  // GeckoTerminal rate-limits bursts: one request at a time, spaced, and stop at the first 429.
  let rateLimited = false;
  for (const pair of toFetch) {
    if (rateLimited) {
      reject(result, "trend", "OHLCV limiti (429)");
      continue;
    }
    try {
      const { candles, fromCache } = await getOhlcv5mCached(pair.pairAddress, cfg.trendMomentum.breakoutLookback + 3, t0);
      if (!fromCache) {
        result.ohlcvFetched++;
        await sleep(cfg.trendMomentum.ohlcvSpacingMs);
      }
      const r = evaluateTrendMomentum(pair, candles);
      if (r.ok) setups.push({ pair, setup: r.setup });
      else reject(result, "trend", r.reason);
    } catch (e) {
      if (e instanceof RateLimitError) rateLimited = true;
      reject(result, "trend", rateLimited ? "OHLCV limiti (429)" : "OHLCV xato");
      if (!rateLimited) result.errors.push(`ohlcv ${pair.symbol}: ${String(e)}`);
    }
  }
  result.setups = setups.length;

  // 4. Safety → save → Telegram, best scores first, within the active cap.
  const slots = Math.max(0, Math.min(cfg.limits.maxNewPerCycle, cfg.limits.maxActive - activeMints.length));
  setups.sort((a, b) => b.setup.score - a.setup.score);
  const checked = await mapLimit(setups.slice(0, cfg.limits.maxSafetyChecks), 2, async (s) => ({
    ...s,
    safety: await getSafety(s.pair.mint, s.setup.maxTop10Pct),
  }));

  for (const { pair, setup, safety } of checked) {
    result.safetyChecked++;
    result.preview.push({
      symbol: pair.symbol,
      mint: pair.mint,
      strategy: setup.strategy,
      entry: setup.entry,
      score: setup.score,
      safety: safety ? { ok: safety.ok, level: safety.level, failReasons: safety.failReasons } : null,
      url: pair.url,
    });
    if (!safety) {
      reject(result, setup.strategy, "RugCheck javob bermadi");
      continue;
    }
    if (!safety.ok) {
      result.safetyFailed++;
      reject(result, setup.strategy, `xavfsizlik: ${safety.failReasons[0]}`);
      continue;
    }
    if (result.sent >= slots) {
      reject(result, setup.strategy, "faol signallar limiti");
      continue;
    }
    result.sent++;
    result.sentSymbols.push(pair.symbol);
    if (dryRun) continue;

    try {
      const doc = await DexSignal.create({
        mint: pair.mint,
        symbol: pair.symbol,
        name: pair.name,
        pairAddress: pair.pairAddress,
        dexId: pair.dexId,
        url: pair.url,
        strategy: setup.strategy,
        status: "open",
        entry: setup.entry,
        stopLoss: setup.stopLoss,
        tp1: setup.tp1,
        tp2: setup.tp2,
        riskPct: riskPct(setup),
        timeStopAt: new Date(t0 + setup.timeStopH * 3_600_000),
        entryLiquidityUsd: pair.liquidityUsd,
        entryFdv: pair.fdv,
        pairCreatedAt: pair.pairCreatedAt ? new Date(pair.pairCreatedAt) : null,
        lastPrice: pair.priceUsd,
        lastLiquidityUsd: pair.liquidityUsd,
        lastCheckedAt: now,
        reasons: setup.reasons,
        safety,
        features: { volume: pair.volume, priceChange: pair.priceChange, txns: pair.txns, marketCap: pair.marketCap, boosts: pair.boosts, score: setup.score },
        history: [{ status: "open", at: now, price: setup.entry, note: null }],
      });
      if (telegramOn()) {
        try {
          doc.telegramMessageId = await sendTelegramMessage(formatDexSignal(pair, setup, safety, t0));
          await doc.save();
        } catch (e) {
          result.errors.push(`tg ${pair.symbol}: ${String(e)}`);
        }
      }
    } catch (e) {
      result.errors.push(`save ${pair.symbol}: ${String(e)}`);
    }
  }

  return { ...result, tookMs: Date.now() - t0 };
}
