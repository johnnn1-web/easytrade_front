/**
 * DEX scanner cycle (Solana). cron-job.org → /api/dex/run every minute.
 *
 * 1. Lifecycle: re-price active paper trades by their pair (zone fills, TP/SL/BE/time/rug), reply on Telegram.
 * 2. Discovery: DexScreener + GeckoTerminal → unique mints, minus active and cooled-down ones.
 * 3. Detection: strategy A on pair data; strategy B pre-filter → 5m candles → 4h breakout.
 *    E (accumulation): re-price the Mongo watch list → trigger → 5m candle check; then add new basing coins.
 * 4. Best detections → RugCheck → chart analysis (entry zone, structural stop, targets) → save + Telegram (chart + text).
 *
 * GeckoTerminal is the bottleneck (bursts get 429): one shared budget per cycle, sequential, cached per candle.
 * `dryRun` touches neither Mongo nor Telegram and returns what it would have sent.
 */
import { env } from "../config/env";
import { DexSignal } from "../models/DexSignal";
import { DexWatch } from "../models/DexWatch";
import { isTelegramConfigured, messageLink, sendResultPost, sendTelegramMessage, sendTelegramPhoto, targetChatId } from "../services/telegram.service";
import { mapLimit } from "../signal-engine/data/live";
import { RateLimitError } from "../signal-engine/providers/runtime";
import { analyzeEntry } from "./analysis";
import { buildDexSignalChart } from "./chart";
import { claimSlot, cpuMs } from "../utils/cron-slot";
import { DEX_CONFIG } from "./config";
import { advanceTrade, riskPct, type LiveTrade } from "./lifecycle";
import { getBestPairs, getPairsByAddress } from "./providers/dexscreener";
import { getOhlcvCached, peekOhlcvCache } from "./providers/geckoterminal";
import { getSafety } from "./providers/rugcheck";
import { getOlderGraduates, getRecentGraduates } from "./providers/pumpfun";
import { evaluateAccumulation, newWatch, observe, watchPrefilter, type WatchState } from "./strategies/accumulation";
import { evaluateFirstPullback, pullbackPrefilter } from "./strategies/first-pullback";
import { flowCheck } from "./strategies/flow";
import { evaluateMigrationFlush, migrationPrefilter } from "./strategies/migration";
import { evaluateNewLaunch } from "./strategies/new-launch";
import { evaluateTrendMomentum, trendPrefilter } from "./strategies/trend-momentum";
import { formatDexResultPost, formatDexSignal, formatDexUpdate } from "./telegram-format";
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
  /** "scan" = discovery ran; "light" = only open paper trades re-priced (discovery already ran this slot). */
  mode: "scan" | "light";
  /** CPU ms spent in this run (Vercel budget). */
  cpuMs: number;
  sources: Discovery["sources"] & { pf_graduates?: number | string; pf_older?: number | string };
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
  /** Accumulation watch list: size after the cycle, added / dropped / triggered this cycle. */
  watch: { size: number; added: number; dropped: number; triggered: number };
  /** Why pairs were skipped: reason → count. */
  rejections: Record<string, number>;
  preview: DexPreview[];
  errors: string[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** DEX chat: DEX_TELEGRAM_CHAT_ID (+ optional thread), else the main group's 🟣 DEX topic (when topics are enabled). */
const dexTarget = () => ({ chatId: env.DEX_TELEGRAM_CHAT_ID || null, threadId: env.DEX_TELEGRAM_THREAD_ID ?? null, topic: "dex" as const });
const telegramOn = () => env.DEX_TELEGRAM_ENABLED && isTelegramConfigured(dexTarget());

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

    if (u.events.length && telegramOn() && sig.telegramMessageId != null) {
      for (const ev of u.events) {
        const isLast = ev === u.events[u.events.length - 1];
        const text = formatDexUpdate(sig.symbol, ev, eventPrice(ev), isLast ? u : { resultPct: null, resultR: null });
        await sendTelegramMessage(text, { replyTo: sig.telegramMessageId, ...dexTarget() }).catch((e) => result.errors.push(`tg update ${sig.symbol}: ${String(e)}`));
        const tp1Move = ev === "tp1" && sig.entry > 0 ? ((sig.tp1 - sig.entry) / sig.entry) * 100 : null;
        const post = formatDexResultPost(
          sig.symbol,
          sig.strategy as DexStrategyId,
          ev,
          eventPrice(ev),
          isLast ? u : { resultPct: null, resultR: null },
          tp1Move,
          messageLink(targetChatId(dexTarget()), sig.telegramMessageId),
        );
        if (post) await sendResultPost(post);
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

async function loadWatches(result: DexRunResult): Promise<WatchState[]> {
  try {
    const rows = await DexWatch.find({}).sort({ addedAt: 1 }).lean();
    return rows.map((r) => ({
      mint: r.mint,
      pairAddress: r.pairAddress,
      symbol: r.symbol,
      url: r.url ?? "",
      addedAt: r.addedAt,
      lastSeenAt: r.lastSeenAt,
      priceAtAdd: r.priceAtAdd,
      rangeHigh: r.rangeHigh,
      rangeLow: r.rangeLow,
      obs: r.obs ?? 1,
      buyObs: r.buyObs ?? 0,
      liqAtAdd: r.liqAtAdd,
      liqLast: r.liqLast,
      mcAtAdd: r.mcAtAdd ?? 0,
      holdersAtAdd: r.holdersAtAdd ?? null,
    }));
  } catch (e) {
    result.errors.push(`watch load: ${String(e)}`);
    return [];
  }
}

type Found = { pair: DexPair; det: DexDetection; chart?: { candles: Candle[]; intervalMin: 1 | 5 } };

/**
 * Strategy E. Watch entries are re-priced from DexScreener (cheap; pairs already fetched this cycle are reused),
 * updated or dropped in Mongo, and triggers are confirmed on 5m candles (shared GeckoTerminal budget).
 * New entries: basing coins from this cycle's pairs that pass the prefilter, the flow check and RugCheck.
 */
async function accumulationStep(args: {
  result: DexRunResult;
  watches: WatchState[];
  known: DexPair[];
  blocked: Set<string>;
  nowMs: number;
  dryRun: boolean;
  candlesFor: ReturnType<typeof gtClient>;
}): Promise<Found[]> {
  const { result, watches, known, blocked, nowMs, dryRun, candlesFor } = args;
  const c = DEX_CONFIG.accumulation;
  const found: Found[] = [];
  const byAddress = new Map(known.map((p) => [p.pairAddress, p]));

  // ── re-price the watch list ──
  if (watches.length) {
    const missing = watches.map((w) => w.pairAddress).filter((a) => !byAddress.has(a));
    if (missing.length) {
      try {
        for (const [a, p] of await getPairsByAddress(missing)) byAddress.set(a, p);
      } catch (e) {
        result.errors.push(`watch pairs: ${String(e)}`);
      }
    }
    // A coin signalled recently (any strategy) is not re-triggered during the cooldown.
    const since = new Date(nowMs - DEX_CONFIG.limits.cooldownH * 3_600_000);
    const recent = new Set<string>(await DexSignal.distinct("mint", { mint: { $in: watches.map((w) => w.mint) }, createdAt: { $gte: since } }).catch(() => []));
    const triggered: { w: WatchState; pair: DexPair }[] = [];
    const drops: string[] = [];
    const updates: WatchState[] = [];
    for (const w of watches) {
      const pair = byAddress.get(w.pairAddress);
      if (!pair) {
        if (nowMs - w.lastSeenAt > 2 * 3_600_000) drops.push(w.mint);
        continue;
      }
      const o = observe(w, pair, nowMs);
      if (o.drop) {
        drops.push(w.mint);
        reject(result, "accumulation", `kuzatuvdan chiqdi: ${o.drop}`);
        continue;
      }
      updates.push(o.state);
      if (o.trigger.ok && !blocked.has(w.mint) && !recent.has(w.mint)) triggered.push({ w: o.state, pair });
    }
    if (drops.length) await DexWatch.deleteMany({ mint: { $in: drops } }).catch((e) => result.errors.push(`watch drop: ${String(e)}`));
    if (updates.length) {
      await DexWatch.bulkWrite(updates.map((u) => ({ updateOne: { filter: { mint: u.mint }, update: { $set: u } } }))).catch((e) =>
        result.errors.push(`watch save: ${String(e)}`),
      );
    }
    result.watch.dropped = drops.length;
    result.watch.triggered = triggered.length;

    // ── confirm triggers on candles (strongest volume spike first) ──
    triggered.sort((a, b) => b.pair.volume.m5 / Math.max(b.pair.volume.h1, 1) - a.pair.volume.m5 / Math.max(a.pair.volume.h1, 1));
    if (triggered.length > c.maxOhlcvPerCycle) reject(result, "accumulation", "OHLCV limiti (navbat)");
    for (const { w, pair } of triggered.slice(0, c.maxOhlcvPerCycle)) {
      const candles = await candlesFor(pair.pairAddress, 5, nowMs);
      if (typeof candles === "string") {
        reject(result, "accumulation", candles === "limit" ? "OHLCV limiti (429)" : "OHLCV xato");
        continue;
      }
      const safety = await getSafety(pair.mint, c.maxTop10Pct).catch(() => null);
      const r = evaluateAccumulation(w, pair, candles, nowMs, safety?.holders ?? null);
      if (!r.ok) {
        reject(result, "accumulation", r.reason);
        // Not confirmed: absorb this price into the range, so the next trigger needs a new, higher break.
        await DexWatch.updateOne({ mint: w.mint }, { $max: { rangeHigh: pair.priceUsd } }).catch(() => undefined);
        continue;
      }
      found.push({ pair, det: r.detection, chart: { candles, intervalMin: 5 } });
      // Signalled (or about to be judged by safety/analysis): leave the list either way — the cooldown covers re-entry.
      await DexWatch.deleteOne({ mint: w.mint }).catch(() => undefined);
    }
  }

  // ── add new basing coins ──
  const watched = new Set(watches.map((w) => w.mint));
  const candidates: DexPair[] = [];
  for (const p of known) {
    if (watched.has(p.mint) || blocked.has(p.mint)) continue;
    if (!flowCheck(p, nowMs).ok) continue;
    const pre = watchPrefilter(p, nowMs);
    if (pre.ok) candidates.push(p);
    else reject(result, "accumulation", pre.reason);
  }
  const room = Math.max(0, c.maxWatch - (watches.length - result.watch.dropped));
  const ratio6h = (p: DexPair) => p.txns.h6.buys / Math.max(p.txns.h6.sells, 1);
  candidates.sort((a, b) => ratio6h(b) - ratio6h(a));
  for (const p of candidates.slice(0, Math.min(c.maxAddsPerCycle, room))) {
    if (dryRun) {
      result.watch.added++;
      continue;
    }
    const safety = await getSafety(p.mint, c.maxTop10Pct).catch(() => null);
    if (!safety || !safety.ok) {
      reject(result, "accumulation", safety ? `kuzatuvga olinmadi: ${safety.failReasons[0] ?? "xavfsizlik"}` : "kuzatuvga olinmadi: RugCheck javob bermadi");
      continue;
    }
    try {
      await DexWatch.updateOne({ mint: p.mint }, { $setOnInsert: newWatch(p, nowMs, safety.holders) }, { upsert: true });
      result.watch.added++;
    } catch (e) {
      result.errors.push(`watch add ${p.symbol}: ${String(e)}`);
    }
  }
  result.watch.size = watches.length - result.watch.dropped - found.length + result.watch.added;
  return found;
}

export async function runDexCycle(opts: { dryRun?: boolean } = {}): Promise<DexRunResult> {
  const dryRun = Boolean(opts.dryRun);
  const t0 = Date.now();
  const cpu0 = cpuMs();
  const now = new Date(t0);
  const cfg = DEX_CONFIG;
  const result: DexRunResult = {
    dryRun, tookMs: 0, mode: "scan", cpuMs: 0, sources: {} as Discovery["sources"], candidates: 0, pairs: 0, ohlcvFetched: 0, setups: 0,
    safetyChecked: 0, safetyFailed: 0, sent: 0, sentSymbols: [], active: 0, updated: 0, closed: 0,
    watch: { size: 0, added: 0, dropped: 0, triggered: 0 }, rejections: {}, preview: [], errors: [],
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
  if (!dryRun && !(await claimSlot("dex-scan", cfg.scanEveryMin * 60_000, t0))) {
    return { ...result, mode: "light", tookMs: Date.now() - t0, cpuMs: cpuMs() - cpu0 };
  }

  // 2. Discovery (DexScreener/GeckoTerminal lists + pump.fun graduates) minus active / cooled-down mints
  const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const [discovery, graduates, older] = await Promise.all([
    discoverMints(),
    getRecentGraduates().catch(errText),
    getOlderGraduates().catch(errText),
  ]);
  result.sources = {
    ...discovery.sources,
    pf_graduates: typeof graduates === "string" ? graduates : graduates.length,
    pf_older: typeof older === "string" ? older : older.length,
  };
  const grads = typeof graduates === "string" ? [] : graduates;
  const olderGrads = typeof older === "string" ? [] : older;
  const blocked = new Set(activeMints);
  if (!dryRun) {
    const since = new Date(t0 - cfg.limits.cooldownH * 3_600_000);
    const all = [...discovery.mints, ...grads.map((g) => g.mint)];
    const recent = await DexSignal.distinct("mint", { mint: { $in: all }, createdAt: { $gte: since } });
    for (const m of recent) blocked.add(m);
  }
  const mints = discovery.mints.filter((m) => !blocked.has(m));
  const gradPools = grads.filter((g) => !blocked.has(g.mint)).map((g) => g.pool);
  const recentGradMints = new Set(grads.map((g) => g.mint));
  const olderPools = olderGrads.filter((g) => !blocked.has(g.mint) && !recentGradMints.has(g.mint)).map((g) => g.pool);
  // The watch list lives in Mongo; a dry run neither reads nor writes it.
  const watches: WatchState[] = dryRun ? [] : await loadWatches(result);
  result.candidates = mints.length + gradPools.length + olderPools.length;
  if (!result.candidates && !watches.length) return { ...result, tookMs: Date.now() - t0, cpuMs: cpuMs() - cpu0 };

  // 3. Detection
  const [pairs, gradPairs, olderPairs] = await Promise.all([
    mints.length ? getBestPairs(mints) : Promise.resolve(new Map<string, DexPair>()),
    gradPools.length ? getPairsByAddress(gradPools) : Promise.resolve(new Map<string, DexPair>()),
    olderPools.length ? getPairsByAddress(olderPools) : Promise.resolve(new Map<string, DexPair>()),
  ]);
  result.pairs = pairs.size + gradPairs.size + olderPairs.size;
  /** `chart` = candles a strategy already fetched, reused by the chart analysis when the interval matches. */
  const found: Found[] = [];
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

  // 3b. Accumulation (E): re-price the watch list, confirm triggers on 5m candles, add new basing coins.
  const accumulation = await accumulationStep({
    result,
    watches,
    known: [...pairs.values(), ...olderPairs.values()],
    blocked,
    nowMs: t0,
    dryRun,
    candlesFor,
  });
  found.push(...accumulation);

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
      if (telegramOn() && !DEX_CONFIG.silentStrategies.has(det.strategy)) {
        const text = formatDexSignal(pair, det, plan, safety, t0);
        try {
          let messageId: number;
          try {
            const png = buildDexSignalChart(pair, det, plan, candles);
            // Photo captions are capped at 1024 chars; longer texts go as a reply to the chart.
            messageId =
              text.length <= 1024
                ? await sendTelegramPhoto(png, text, dexTarget())
                : await sendTelegramPhoto(png, `🟣 <b>DEX · $${pair.symbol}</b>`, dexTarget());
            if (text.length > 1024) await sendTelegramMessage(text, { replyTo: messageId, ...dexTarget() });
          } catch (chartError) {
            result.errors.push(`chart ${pair.symbol}: ${String(chartError)}`);
            messageId = await sendTelegramMessage(text, dexTarget());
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

  return { ...result, tookMs: Date.now() - t0, cpuMs: cpuMs() - cpu0 };
}
