/**
 * DEX scanner cycle (Solana). cron-job.org → /api/dex/run every minute.
 *
 * 1. Lifecycle: re-price active paper trades by their pair (zone fills, TP/SL/BE/time/rug), reply on Telegram.
 * 2. Discovery: DexScreener + GeckoTerminal → unique mints, minus active and cooled-down ones.
 * 3. Detection: strategy A on pair data; strategy B pre-filter → 5m candles → 4h breakout.
 * 4. Best detections → RugCheck → chart analysis (entry zone, structural stop, targets) → save + Telegram (chart + text).
 *
 * GeckoTerminal is the bottleneck (bursts get 429): one shared budget per cycle, sequential, cached per candle.
 * `dryRun` touches neither Mongo nor Telegram and returns what it would have sent.
 */
import { env } from "../config/env";
import { DexSignal } from "../models/DexSignal";
import { isTelegramConfigured, sendTelegramMessage, sendTelegramPhoto } from "../services/telegram.service";
import { mapLimit } from "../signal-engine/data/live";
import { RateLimitError } from "../signal-engine/providers/runtime";
import { analyzeEntry } from "./analysis";
import { buildDexSignalChart } from "./chart";
import { DEX_CONFIG } from "./config";
import { advanceTrade, riskPct, type LiveTrade } from "./lifecycle";
import { getBestPairs, getPairsByAddress } from "./providers/dexscreener";
import { getOhlcvCached, peekOhlcvCache } from "./providers/geckoterminal";
import { getSafety } from "./providers/rugcheck";
import { getRecentGraduates } from "./providers/pumpfun";
import { evaluateFirstPullback, pullbackPrefilter } from "./strategies/first-pullback";
import { flowCheck } from "./strategies/flow";
import { evaluateMigrationFlush, migrationPrefilter } from "./strategies/migration";
import { evaluateNewLaunch } from "./strategies/new-launch";
import { evaluateTrendMomentum, trendPrefilter } from "./strategies/trend-momentum";
import { formatDexSignal, formatDexUpdate } from "./telegram-format";
import { DEX_ACTIVE_STATUSES, type Candle, type DexDetection, type DexPair, type DexSafety, type DexStrategyId, type EntryPlan } from "./types";
import { discoverMints, type Discovery } from "./universe";

export interface DexPreview {
  symbol: string;
  mint: string;
  strategy: DexDetection["strategy"];
  score: number;
  safety: Pick<DexSafety, "ok" | "level" | "failReasons"> | null;
  /** Chart analysis outcome: the plan, or why there is no trade. */
  plan: Pick<EntryPlan, "mode" | "entry" | "zoneLow" | "zoneHigh" | "stopLoss" | "tp1" | "tp2" | "notes"> | null;
  rejected: string | null;
  url: string;
}

export interface DexRunResult {
  dryRun: boolean;
  tookMs: number;
  sources: Discovery["sources"] & { pf_graduates?: number | string };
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

const ACTIVE = new Set<string>(DEX_ACTIVE_STATUSES);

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
      zoneHigh: sig.zoneHigh ?? null,
      fillBy: sig.fillBy ?? null,
      entryLiquidityUsd: sig.entryLiquidityUsd,
      createdAt: sig.createdAt,
      timeStopAt: sig.timeStopAt,
      realizedPct: sig.realizedPct ?? 0,
      maxUpPct: sig.maxUpPct ?? 0,
      maxDownPct: sig.maxDownPct ?? 0,
      trailPeak: sig.trailPeak ?? null,
      trailPct: DEX_CONFIG.lifecycle.trailPct[sig.strategy as DexStrategyId] ?? 25,
    };
    // Without a fresh quote only time-based events can fire (liquidity unknown).
    const u = advanceTrade(trade, price, pair ? pair.liquidityUsd : null, now);

    if (u.fillPrice !== null) {
      sig.entry = u.fillPrice;
      sig.riskPct = riskPct({ entry: u.fillPrice, stopLoss: sig.stopLoss });
      sig.filledAt = now;
      sig.timeStopAt = new Date(now.getTime() + (sig.timeStopH ?? 6) * 3_600_000);
    }
    sig.status = u.status;
    sig.realizedPct = u.realizedPct;
    sig.maxUpPct = u.maxUpPct;
    sig.maxDownPct = u.maxDownPct;
    sig.trailPeak = u.trailPeak;
    if (pair) {
      sig.lastPrice = pair.priceUsd;
      sig.lastLiquidityUsd = pair.liquidityUsd;
      sig.lastCheckedAt = now;
    }
    const eventPrice = (ev: string) => (ev === "filled" ? u.fillPrice! : ev === "tp1" ? sig.tp1 : u.exitPrice ?? price);
    for (const ev of u.events) sig.history.push({ status: ev, at: now, price: eventPrice(ev), note: null });
    if (u.resultPct !== null || u.status === "expired") {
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
        const text = formatDexUpdate(sig.symbol, ev, eventPrice(ev), isLast ? u : { resultPct: null, resultR: null });
        await sendTelegramMessage(text, { replyTo: sig.telegramMessageId }).catch((e) => result.errors.push(`tg update ${sig.symbol}: ${String(e)}`));
      }
    }
  }
  return active.filter((s) => ACTIVE.has(s.status)).map((s) => s.mint);
}

function reject(result: DexRunResult, strategy: string, reason: string) {
  const key = `${strategy}: ${reason}`;
  result.rejections[key] = (result.rejections[key] ?? 0) + 1;
}

/** One GeckoTerminal budget per cycle: sequential, spaced, stops for the cycle at the first 429. */
function gtClient(result: DexRunResult) {
  const cfg = DEX_CONFIG;
  let left = cfg.analysis.gtBudgetPerCycle;
  let blocked = false;
  return async (pool: string, intervalMin: 1 | 5, nowMs: number): Promise<Candle[] | "limit" | "error"> => {
    if (blocked) return "limit";
    const limit = intervalMin === 1 ? cfg.analysis.candles1m : cfg.analysis.candles5m;
    try {
      // A cache hit is free, so try it even with no budget left.
      if (left <= 0) return peekOhlcvCache(pool, intervalMin, nowMs) ?? "limit";
      const { candles, fromCache } = await getOhlcvCached(pool, intervalMin, limit, nowMs);
      if (!fromCache) {
        left--;
        result.ohlcvFetched++;
        await sleep(cfg.trendMomentum.ohlcvSpacingMs);
      }
      return candles;
    } catch (e) {
      if (e instanceof RateLimitError) {
        blocked = true;
        return "limit";
      }
      result.errors.push(`ohlcv ${pool}: ${String(e)}`);
      return "error";
    }
  };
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
  const candlesFor = gtClient(result);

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

  // 2. Discovery (DexScreener/GeckoTerminal lists + pump.fun graduates) minus active / cooled-down mints
  const [discovery, graduates] = await Promise.all([
    discoverMints(),
    getRecentGraduates().catch((e: unknown) => (e instanceof Error ? e.message : String(e))),
  ]);
  result.sources = { ...discovery.sources, pf_graduates: typeof graduates === "string" ? graduates : graduates.length };
  const grads = typeof graduates === "string" ? [] : graduates;
  const blocked = new Set(activeMints);
  if (!dryRun) {
    const since = new Date(t0 - cfg.limits.cooldownH * 3_600_000);
    const all = [...discovery.mints, ...grads.map((g) => g.mint)];
    const recent = await DexSignal.distinct("mint", { mint: { $in: all }, createdAt: { $gte: since } });
    for (const m of recent) blocked.add(m);
  }
  const mints = discovery.mints.filter((m) => !blocked.has(m));
  const gradPools = grads.filter((g) => !blocked.has(g.mint)).map((g) => g.pool);
  result.candidates = mints.length + gradPools.length;
  if (!result.candidates) return { ...result, tookMs: Date.now() - t0 };

  // 3. Detection
  const [pairs, gradPairs] = await Promise.all([
    mints.length ? getBestPairs(mints) : Promise.resolve(new Map<string, DexPair>()),
    gradPools.length ? getPairsByAddress(gradPools) : Promise.resolve(new Map<string, DexPair>()),
  ]);
  result.pairs = pairs.size + gradPairs.size;
  /** `chart` = candles a strategy already fetched, reused by the chart analysis when the interval matches. */
  const found: { pair: DexPair; det: DexDetection; chart?: { candles: Candle[]; intervalMin: 1 | 5 } }[] = [];
  const trendQueue: DexPair[] = [];
  const pullbackQueue: DexPair[] = [];
  const chartInterval = (p: DexPair): 1 | 5 =>
    p.pairCreatedAt !== null && t0 - p.pairCreatedAt < cfg.analysis.oneMinuteMaxAgeH * 3_600_000 ? 1 : 5;

  // 3a. Migration flush first: time-sensitive, and it takes the first share of the candle budget.
  // Graduates it evaluates are not re-evaluated by the other strategies this cycle.
  const migrationOwned = new Set<string>();
  const migrationQueue: DexPair[] = [];
  for (const pair of gradPairs.values()) {
    const flow = flowCheck(pair, t0);
    if (!flow.ok) {
      reject(result, "migration", `flow: ${flow.reason}`);
      continue;
    }
    const pre = migrationPrefilter(pair, t0);
    if (pre.ok) migrationQueue.push(pair);
    else reject(result, "migration", pre.reason);
  }
  migrationQueue.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
  if (migrationQueue.length > cfg.migration.maxOhlcvPerCycle) reject(result, "migration", "OHLCV limiti (navbat)");
  for (const pair of migrationQueue.slice(0, cfg.migration.maxOhlcvPerCycle)) {
    migrationOwned.add(pair.mint);
    const candles = await candlesFor(pair.pairAddress, 1, t0);
    if (typeof candles === "string") {
      reject(result, "migration", candles === "limit" ? "OHLCV limiti (429)" : "OHLCV xato");
      continue;
    }
    const r = evaluateMigrationFlush(pair, candles, t0);
    if (r.ok) found.push({ pair, det: r.detection, chart: { candles, intervalMin: 1 } });
    else reject(result, "migration", r.reason);
  }

  for (const pair of pairs.values()) {
    if (migrationOwned.has(pair.mint)) continue;
    const flow = flowCheck(pair, t0);
    if (!flow.ok) {
      reject(result, "flow", flow.reason);
      continue;
    }
    const ageH = pair.pairCreatedAt === null ? null : (t0 - pair.pairCreatedAt) / 3_600_000;
    if (ageH !== null && ageH <= cfg.newLaunch.maxAgeH) {
      const r = evaluateNewLaunch(pair, t0);
      if (r.ok) {
        found.push({ pair, det: r.detection });
        continue;
      }
      reject(result, "new_launch", r.reason);
      // Not a fresh-flow entry → maybe a first pullback after its pump.
      const pb = pullbackPrefilter(pair, t0);
      if (pb.ok) pullbackQueue.push(pair);
      else reject(result, "pullback", pb.reason);
      continue;
    }
    const pre = trendPrefilter(pair, t0);
    if (pre.ok) trendQueue.push(pair);
    else reject(result, "trend", pre.reason);
  }

  trendQueue.sort((a, b) => b.volume.m5 / Math.max(b.volume.h1, 1) - a.volume.m5 / Math.max(a.volume.h1, 1));
  if (trendQueue.length > cfg.trendMomentum.maxOhlcvPerCycle) reject(result, "trend", "OHLCV limiti (navbat)");
  for (const pair of trendQueue.slice(0, cfg.trendMomentum.maxOhlcvPerCycle)) {
    const candles = await candlesFor(pair.pairAddress, 5, t0);
    if (typeof candles === "string") {
      reject(result, "trend", candles === "limit" ? "OHLCV limiti (429)" : "OHLCV xato");
      continue;
    }
    const r = evaluateTrendMomentum(candles);
    if (r.ok) found.push({ pair, det: r.detection, chart: { candles, intervalMin: 5 } });
    else reject(result, "trend", r.reason);
  }

  // Biggest impulse first.
  pullbackQueue.sort((a, b) => Math.max(b.priceChange.h1, b.priceChange.h6) - Math.max(a.priceChange.h1, a.priceChange.h6));
  if (pullbackQueue.length > cfg.firstPullback.maxOhlcvPerCycle) reject(result, "pullback", "OHLCV limiti (navbat)");
  for (const pair of pullbackQueue.slice(0, cfg.firstPullback.maxOhlcvPerCycle)) {
    const intervalMin = chartInterval(pair);
    const candles = await candlesFor(pair.pairAddress, intervalMin, t0);
    if (typeof candles === "string") {
      reject(result, "pullback", candles === "limit" ? "OHLCV limiti (429)" : "OHLCV xato");
      continue;
    }
    const r = evaluateFirstPullback(pair, candles, t0);
    if (r.ok) found.push({ pair, det: r.detection, chart: { candles, intervalMin } });
    else reject(result, "pullback", r.reason);
  }
  result.setups = found.length;

  // 4. Safety → chart analysis → save → Telegram, best scores first, within the active cap.
  const slots = Math.max(0, Math.min(cfg.limits.maxNewPerCycle, cfg.limits.maxActive - activeMints.length));
  found.sort((a, b) => b.det.score - a.det.score);
  const checked = await mapLimit(found.slice(0, cfg.limits.maxSafetyChecks), 2, async (s) => ({
    ...s,
    safety: await getSafety(s.pair.mint, s.det.maxTop10Pct),
  }));

  for (const { pair, det, chart, safety } of checked) {
    result.safetyChecked++;
    const preview: DexPreview = {
      symbol: pair.symbol,
      mint: pair.mint,
      strategy: det.strategy,
      score: det.score,
      safety: safety ? { ok: safety.ok, level: safety.level, failReasons: safety.failReasons } : null,
      plan: null,
      rejected: null,
      url: pair.url,
    };
    result.preview.push(preview);
    const skip = (reason: string) => {
      preview.rejected = reason;
      reject(result, det.strategy, reason);
    };

    if (!safety) {
      skip("RugCheck javob bermadi");
      continue;
    }
    if (!safety.ok) {
      result.safetyFailed++;
      skip(`xavfsizlik: ${safety.failReasons[0]}`);
      continue;
    }
    if (result.sent >= slots) {
      skip("faol signallar limiti");
      continue;
    }

    // Chart: young pairs on 1m, older ones on 5m (reuse the strategy's candles when they match).
    const intervalMin = chartInterval(pair);
    const candles = chart && chart.intervalMin === intervalMin ? chart.candles : await candlesFor(pair.pairAddress, intervalMin, t0);
    if (typeof candles === "string") {
      skip(candles === "limit" ? "grafik: OHLCV limiti" : "grafik: OHLCV xato");
      continue;
    }
    const analysis = analyzeEntry(det, candles, pair.priceUsd, intervalMin);
    if (!analysis.ok) {
      skip(`grafik: ${analysis.reason}`);
      continue;
    }
    const plan = analysis.plan;
    preview.plan = { mode: plan.mode, entry: plan.entry, zoneLow: plan.zoneLow, zoneHigh: plan.zoneHigh, stopLoss: plan.stopLoss, tp1: plan.tp1, tp2: plan.tp2, notes: plan.notes };

    result.sent++;
    result.sentSymbols.push(pair.symbol);
    if (dryRun) continue;

    try {
      const isZone = plan.mode === "zone";
      const doc = await DexSignal.create({
        mint: pair.mint,
        symbol: pair.symbol,
        name: pair.name,
        pairAddress: pair.pairAddress,
        dexId: pair.dexId,
        url: pair.url,
        strategy: det.strategy,
        status: isZone ? "pending" : "open",
        entryMode: plan.mode,
        zoneLow: plan.zoneLow,
        zoneHigh: plan.zoneHigh,
        fillBy: isZone ? new Date(t0 + plan.validMin * 60_000) : null,
        filledAt: isZone ? null : now,
        plannedEntry: plan.entry,
        timeStopH: det.timeStopH,
        entry: plan.entry,
        stopLoss: plan.stopLoss,
        tp1: plan.tp1,
        tp2: plan.tp2,
        riskPct: riskPct(plan),
        // Zone orders get their time stop when they fill (lifecycle resets it).
        timeStopAt: new Date(t0 + ((isZone ? plan.validMin / 60 : 0) + det.timeStopH) * 3_600_000),
        entryLiquidityUsd: pair.liquidityUsd,
        entryFdv: pair.fdv,
        pairCreatedAt: pair.pairCreatedAt ? new Date(pair.pairCreatedAt) : null,
        lastPrice: pair.priceUsd,
        lastLiquidityUsd: pair.liquidityUsd,
        lastCheckedAt: now,
        reasons: det.reasons,
        notes: plan.notes,
        levels: plan.levels,
        safety,
        features: { volume: pair.volume, priceChange: pair.priceChange, txns: pair.txns, marketCap: pair.marketCap, boosts: pair.boosts, score: det.score },
        history: [{ status: isZone ? "pending" : "open", at: now, price: pair.priceUsd, note: null }],
      });
      if (telegramOn()) {
        const text = formatDexSignal(pair, det, plan, safety, t0);
        try {
          let messageId: number;
          try {
            const png = buildDexSignalChart(pair, det, plan, candles);
            // Photo captions are capped at 1024 chars; longer texts go as a reply to the chart.
            messageId = text.length <= 1024 ? await sendTelegramPhoto(png, text) : await sendTelegramPhoto(png, `🟣 <b>DEX · $${pair.symbol}</b>`);
            if (text.length > 1024) await sendTelegramMessage(text, { replyTo: messageId });
          } catch (chartError) {
            result.errors.push(`chart ${pair.symbol}: ${String(chartError)}`);
            messageId = await sendTelegramMessage(text);
          }
          doc.telegramMessageId = messageId;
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
