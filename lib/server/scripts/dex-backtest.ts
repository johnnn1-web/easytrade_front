/**
 * DEX backtest on pump.fun graduates (PumpSwap pools): migration, first_pullback, accumulation.
 *
 *   npm run backtest:dex                         # fetch (cached) + replay
 *   npm run backtest:dex -- --from 600 --to 1600 # pump.fun list offsets (newest first, ~30 graduates/h)
 *
 * Data: pump.fun graduated list → GeckoTerminal pool info (creation time = migration, reserve now)
 * → 1m candles for the first ~16.6h after migration, 5m candles for the first ~83h (alive pools only).
 * Cached under .cache/dex-backtest. Every graduate in the range is replayed, dead ones included
 * (no survivorship filter).
 *
 * What is NOT available historically and how it is approximated:
 * - Liquidity: constant product → quote reserve ∝ √price, so liq(t) = liqNow × √(p(t)/pNow).
 * - Market cap: pump.fun supply is 1B → MC = price × 1e9.
 * - Trade counts / buy-sell ratios / holders / RugCheck: unknown. Only the volume each count implies is
 *   required (e.g. ≥20 trades in 5m × $15 min avg trade → 5m volume ≥ $300). B/S checks are assumed to pass,
 *   so results are an upper bound for the live filters' selection.
 * - Lifecycle: the live job polls once a minute; here one price per candle (close). A second "intrabar"
 *   pass also feeds the candle low first (stop touched within the minute).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { analyzeEntry } from "../dex/analysis";
import { DEX_CONFIG } from "../dex/config";
import { advanceTrade, type LiveTrade } from "../dex/lifecycle";
import { evaluateAccumulation, newWatch, observe, watchPrefilter, type WatchState } from "../dex/strategies/accumulation";
import { evaluateFirstPullback, pullbackPrefilter } from "../dex/strategies/first-pullback";
import { evaluateMigrationFlush, migrationPrefilter } from "../dex/strategies/migration";
import type { Candle, DexDetection, DexPair, DexStatus, EntryPlan } from "../dex/types";

const CACHE = path.join(process.cwd(), ".cache", "dex-backtest");
mkdirSync(path.join(CACHE, "ohlcv"), { recursive: true });

function arg(name: string, def: number): number {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : def;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchJson<T>(url: string, headers: Record<string, string>, tries = 6): Promise<T> {
  for (let i = 0; ; i++) {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (res?.ok) return (await res.json()) as T;
    if (i >= tries) throw new Error(`${res?.status ?? "network"} ${url}`);
    await sleep(res?.status === 429 ? 20_000 * (i + 1) : 3_000);
  }
}

// ---------- data ----------

interface Grad {
  mint: string;
  symbol: string;
  pool: string;
  /** All-time-high market cap (USD, bonding curve included) — any later MC is at or below it. */
  athMc: number;
}
interface PoolInfo {
  pool: string;
  mint: string;
  symbol: string;
  createdMs: number;
  liqNow: number;
  priceNow: number;
  dex: string;
}

const GT = "https://api.geckoterminal.com/api/v2/networks/solana";
const GT_H = { Accept: "application/json;version=20230302" };
/** The free API allows far fewer calls than documented; spacing avoids the 429 penalty box. */
const GT_SPACING = 6_500;

async function loadGraduates(from: number, to: number): Promise<Grad[]> {
  const file = path.join(CACHE, `grads_${from}_${to}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const out: Grad[] = [];
  for (let off = from; off < to; off += 50) {
    const rows = await fetchJson<{ mint: string; symbol: string; complete: boolean; pump_swap_pool: string | null; ath_market_cap?: number }[]>(
      `https://frontend-api-v3.pump.fun/coins?offset=${off}&limit=50&sort=created_timestamp&order=DESC&complete=true&includeNsfw=false`,
      { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
    );
    for (const c of rows) if (c.complete && c.pump_swap_pool) out.push({ mint: c.mint, symbol: c.symbol, pool: c.pump_swap_pool, athMc: c.ath_market_cap ?? Infinity });
    process.stdout.write(`\rpump.fun ${off + 50 - from}/${to - from} → ${out.length} graduates`);
    await sleep(1_500);
  }
  console.log();
  writeFileSync(file, JSON.stringify(out));
  return out;
}

async function loadPoolInfo(grads: Grad[]): Promise<PoolInfo[]> {
  const file = path.join(CACHE, "pools.json");
  const cache: Record<string, PoolInfo> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const missing = grads.filter((g) => !cache[g.pool]);
  for (let i = 0; i < missing.length; i += 30) {
    const chunk = missing.slice(i, i + 30);
    type Row = { attributes: { address: string; pool_created_at: string; reserve_in_usd: string; base_token_price_usd: string }; relationships: { dex: { data: { id: string } } } };
    const res = await fetchJson<{ data: Row[] }>(`${GT}/pools/multi/${chunk.map((g) => g.pool).join(",")}`, GT_H);
    for (const r of res.data ?? []) {
      const g = chunk.find((x) => x.pool === r.attributes.address);
      if (!g) continue;
      cache[g.pool] = {
        pool: g.pool,
        mint: g.mint,
        symbol: g.symbol,
        createdMs: Date.parse(r.attributes.pool_created_at),
        liqNow: Number(r.attributes.reserve_in_usd),
        priceNow: Number(r.attributes.base_token_price_usd),
        dex: r.relationships.dex.data.id,
      };
    }
    process.stdout.write(`\rpool info ${Math.min(i + 30, missing.length)}/${missing.length}`);
    writeFileSync(file, JSON.stringify(cache));
    await sleep(GT_SPACING);
  }
  if (missing.length) console.log();
  return grads.map((g) => cache[g.pool]).filter((p): p is PoolInfo => !!p);
}

/** First 1000 candles after the migration, gaps filled with flat zero-volume candles. */
async function loadCandles(p: PoolInfo, intervalMin: 1 | 5): Promise<Candle[]> {
  const file = path.join(CACHE, "ohlcv", `${p.pool}_${intervalMin}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const step = intervalMin * 60;
  const startSec = Math.floor(p.createdMs / 1000 / step) * step;
  const before = startSec + 1000 * step + step;
  const res = await fetchJson<{ data?: { attributes?: { ohlcv_list?: number[][] } } }>(
    `${GT}/pools/${p.pool}/ohlcv/minute?aggregate=${intervalMin}&limit=1000&currency=usd&before_timestamp=${before}`,
    GT_H,
  );
  await sleep(GT_SPACING);
  const raw = (res.data?.attributes?.ohlcv_list ?? [])
    .map(([t, o, h, l, c, v]) => ({ t: t!, o: o!, h: h!, l: l!, c: c!, v: v! }))
    .filter((k) => k.t >= startSec && k.t < before && k.c > 0)
    .sort((a, b) => a.t - b.t);
  const filled: Candle[] = [];
  const nowSec = Date.now() / 1000;
  for (const k of raw) {
    const prev = filled[filled.length - 1];
    if (prev) for (let t = prev.t + step; t < k.t; t += step) filled.push({ t, o: prev.c, h: prev.c, l: prev.c, c: prev.c, v: 0 });
    filled.push(k);
  }
  // Closed candles only.
  const out = filled.filter((k) => k.t + step <= nowSec);
  writeFileSync(file, JSON.stringify(out));
  return out;
}

// ---------- replay helpers ----------

const SUPPLY = 1e9;
const pctChg = (a: number, b: number) => (a > 0 ? ((b - a) / a) * 100 : 0);

/** DexScreener-like pair at the close of candle i (candles of `intervalMin`). */
function pairAt(p: PoolInfo, ks: Candle[], i: number, intervalMin: number): DexPair {
  const k = ks[i]!;
  const back = (min: number) => ks[Math.max(0, i - Math.round(min / intervalMin))]!.c;
  const vol = (min: number) => {
    let s = 0;
    for (let j = Math.max(0, i - Math.round(min / intervalMin) + 1); j <= i; j++) s += ks[j]!.v;
    return s;
  };
  const price = k.c;
  const liq = p.priceNow > 0 && p.liqNow > 0 ? p.liqNow * Math.sqrt(price / p.priceNow) : 0;
  // Trade counts are unknown: set so the B/S checks pass and the count follows the $15 min avg trade.
  const tx = (v: number) => {
    const n = Math.floor(v / DEX_CONFIG.flow.minAvgTradeUsd);
    return { buys: Math.ceil(n * 0.6), sells: Math.floor(n * 0.4) };
  };
  return {
    mint: p.mint,
    symbol: p.symbol,
    name: p.symbol,
    pairAddress: p.pool,
    dexId: "pumpswap",
    url: `https://dexscreener.com/solana/${p.pool}`,
    priceUsd: price,
    liquidityUsd: liq,
    fdv: price * SUPPLY,
    marketCap: price * SUPPLY,
    pairCreatedAt: p.createdMs,
    txns: { m5: tx(vol(5)), h1: tx(vol(60)), h6: tx(vol(360)), h24: tx(vol(1440)) },
    volume: { m5: vol(5), h1: vol(60), h6: vol(360), h24: vol(1440) },
    priceChange: { m5: pctChg(back(5), price), h1: pctChg(back(60), price), h6: pctChg(back(360), price), h24: pctChg(back(1440), price) },
    boosts: 0,
  };
}

/** Closed 5m candles from 1m candles, up to (and including) the 5m bucket that ends at 1m index i. */
function to5m(ks1: Candle[], i: number): Candle[] {
  const out: Candle[] = [];
  for (let j = 0; j + 4 <= i; j += 0) {
    const bucket = Math.floor(ks1[j]!.t / 300) * 300;
    const grp: Candle[] = [];
    while (j <= i && Math.floor(ks1[j]!.t / 300) * 300 === bucket) grp.push(ks1[j++]!);
    if (grp.length && grp[grp.length - 1]!.t === bucket + 240) {
      out.push({ t: bucket, o: grp[0]!.o, h: Math.max(...grp.map((g) => g.h)), l: Math.min(...grp.map((g) => g.l)), c: grp[grp.length - 1]!.c, v: grp.reduce((s, g) => s + g.v, 0) });
    }
    if (j > i) break;
  }
  return out;
}

type Mode = "close" | "intrabar";
interface Trade {
  strategy: string;
  symbol: string;
  pool: string;
  signalT: number;
  planMode: EntryPlan["mode"];
  riskPct: number;
  status: DexStatus | "open_end";
  resultPct: number;
  resultR: number;
  maxUpPct: number;
}

/** Replays a plan on candles starting after index i. Returns the trade and the index where it ended. */
function simulate(strategy: DexDetection, plan: EntryPlan, p: PoolInfo, ks: Candle[], i: number, intervalMin: number, mode: Mode): { trade: Trade | null; endIdx: number } {
  const step = intervalMin * 60_000;
  const t0 = ks[i]!.t * 1000 + step; // signal at the close of candle i
  const isZone = plan.mode === "zone";
  let t: LiveTrade = {
    status: isZone ? "pending" : "open",
    entry: plan.entry,
    stopLoss: plan.stopLoss,
    tp1: plan.tp1,
    tp2: plan.tp2,
    zoneHigh: isZone ? plan.zoneHigh : null,
    fillBy: isZone ? new Date(t0 + plan.validMin * 60_000) : null,
    entryLiquidityUsd: 0,
    createdAt: new Date(t0),
    timeStopAt: new Date(t0 + strategy.timeStopH * 3_600_000),
    realizedPct: 0,
    maxUpPct: 0,
    maxDownPct: 0,
    trailPeak: null,
    trailPct: DEX_CONFIG.lifecycle.trailPct[strategy.strategy],
  };
  const done = (status: Trade["status"], resultPct: number, endIdx: number) => {
    const riskPct = ((t.entry - t.stopLoss) / t.entry) * 100;
    return {
      trade: { strategy: strategy.strategy, symbol: p.symbol, pool: p.pool, signalT: t0, planMode: plan.mode, riskPct, status, resultPct, resultR: resultPct / riskPct, maxUpPct: t.maxUpPct },
      endIdx,
    };
  };
  for (let j = i + 1; j < ks.length; j++) {
    const k = ks[j]!;
    const now = new Date(k.t * 1000 + step);
    const prices = mode === "intrabar" ? [k.l, k.c] : [k.c];
    for (const price of prices) {
      const u = advanceTrade(t, price, null, now);
      if (u.fillPrice !== null) t = { ...t, entry: u.fillPrice, timeStopAt: new Date(now.getTime() + strategy.timeStopH * 3_600_000) };
      t = { ...t, status: u.status, realizedPct: u.realizedPct, maxUpPct: u.maxUpPct, maxDownPct: u.maxDownPct, trailPeak: u.trailPeak };
      if (u.status === "expired") return { trade: null, endIdx: j };
      if (u.resultPct !== null) return done(u.status, u.resultPct, j);
    }
  }
  if (t.status === "pending") return { trade: null, endIdx: ks.length - 1 };
  const last = ks[ks.length - 1]!.c;
  const rem = t.status === "tp1" ? 1 - DEX_CONFIG.lifecycle.tp1ClosePart : 1;
  return done("open_end", t.realizedPct + rem * pctChg(t.entry, last), ks.length - 1);
}

const COOLDOWN_MS = DEX_CONFIG.limits.cooldownH * 3_600_000;

function runMigration(p: PoolInfo, ks1: Candle[], mode: Mode, out: Trade[]) {
  let nextAllowed = 0;
  for (let i = 0; i < ks1.length; i++) {
    const nowMs = ks1[i]!.t * 1000 + 60_000;
    const ageMin = (nowMs - p.createdMs) / 60_000;
    if (ageMin > DEX_CONFIG.migration.maxAgeMin) break;
    if (nowMs < nextAllowed) continue;
    const pair = pairAt(p, ks1, i, 1);
    if (pair.volume.m5 < DEX_CONFIG.migration.minTxns5m * DEX_CONFIG.flow.minAvgTradeUsd) continue;
    if (pair.volume.h1 < DEX_CONFIG.flow.minTxns1h * DEX_CONFIG.flow.minAvgTradeUsd) continue;
    if (!migrationPrefilter(pair, nowMs).ok) continue;
    const candles = ks1.slice(Math.max(0, i + 1 - DEX_CONFIG.analysis.candles1m), i + 1);
    const r = evaluateMigrationFlush(pair, candles, nowMs);
    if (!r.ok) continue;
    const a = analyzeEntry(r.detection, candles, pair.priceUsd, 1);
    if (!a.ok) continue;
    const { trade, endIdx } = simulate(r.detection, a.plan, p, ks1, i, 1, mode);
    if (trade) out.push(trade);
    nextAllowed = Math.max(nowMs + COOLDOWN_MS, ks1[endIdx]!.t * 1000);
    if (trade) i = endIdx;
  }
}

function runFirstPullback(p: PoolInfo, ks1: Candle[], mode: Mode, out: Trade[]) {
  const c = DEX_CONFIG.firstPullback;
  let nextAllowed = 0;
  for (let i = 0; i < ks1.length; i++) {
    const nowMs = ks1[i]!.t * 1000 + 60_000;
    const ageMin = (nowMs - p.createdMs) / 60_000;
    if (ageMin > c.maxAgeH * 60) break;
    if (nowMs < nextAllowed) continue;
    const pair = pairAt(p, ks1, i, 1);
    if (pair.volume.h1 < DEX_CONFIG.flow.minTxns1h * DEX_CONFIG.flow.minAvgTradeUsd) continue;
    if (!pullbackPrefilter(pair, nowMs).ok) continue;
    const oneMin = ageMin < DEX_CONFIG.analysis.oneMinuteMaxAgeH * 60;
    // 5m chart: only re-read at 5m boundaries (the live candle cache does the same).
    if (!oneMin && (ks1[i]!.t / 60 + 1) % 5 !== 0) continue;
    const candles = oneMin ? ks1.slice(Math.max(0, i + 1 - DEX_CONFIG.analysis.candles1m), i + 1) : to5m(ks1, i).slice(-DEX_CONFIG.analysis.candles5m);
    const r = evaluateFirstPullback(pair, candles, nowMs);
    if (!r.ok) continue;
    const a = analyzeEntry(r.detection, candles, pair.priceUsd, oneMin ? 1 : 5);
    if (!a.ok) continue;
    const { trade, endIdx } = simulate(r.detection, a.plan, p, ks1, i, 1, mode);
    if (trade) out.push(trade);
    nextAllowed = Math.max(nowMs + COOLDOWN_MS, ks1[endIdx]!.t * 1000);
    if (trade) i = endIdx;
  }
}

/** Accumulation on 5m candles: one observation per 5m close (live: one per minute). */
function runAccumulation(p: PoolInfo, ks5: Candle[], mode: Mode, out: Trade[]) {
  const c = DEX_CONFIG.accumulation;
  let watch: WatchState | null = null;
  let nextAllowed = 0;
  for (let i = 0; i < ks5.length; i++) {
    const nowMs = ks5[i]!.t * 1000 + 300_000;
    if (nowMs < nextAllowed) continue;
    const pair = pairAt(p, ks5, i, 5);
    if (!watch) {
      if (pair.volume.h6 < c.minTxns6h * DEX_CONFIG.flow.minAvgTradeUsd) continue;
      if (pair.volume.h1 < DEX_CONFIG.flow.minTxns1h * DEX_CONFIG.flow.minAvgTradeUsd) continue;
      if (watchPrefilter(pair, nowMs).ok) watch = newWatch(pair, nowMs, null);
      continue;
    }
    const o = observe(watch, pair, nowMs);
    if (o.drop) {
      watch = null;
      nextAllowed = nowMs + 3_600_000;
      continue;
    }
    if (!o.trigger.ok) {
      watch = o.state;
      continue;
    }
    const candles = ks5.slice(Math.max(0, i + 1 - DEX_CONFIG.analysis.candles5m), i + 1);
    const r = evaluateAccumulation(o.state, pair, candles, nowMs, null);
    watch = null; // the live runner removes it from the list either way
    if (!r.ok) continue;
    const a = analyzeEntry(r.detection, candles, pair.priceUsd, 5);
    if (!a.ok) continue;
    const { trade, endIdx } = simulate(r.detection, a.plan, p, ks5, i, 5, mode);
    if (trade) out.push(trade);
    nextAllowed = Math.max(nowMs + COOLDOWN_MS, ks5[endIdx]!.t * 1000);
    if (trade) i = endIdx;
  }
}

// ---------- report ----------

function report(title: string, trades: Trade[]) {
  console.log(`\n=== ${title} ===`);
  console.log("strategy        n  win%   avgR   sumR  net2%R net4%R  medPct  avgPct  statuses");
  const by = new Map<string, Trade[]>();
  for (const t of trades) by.set(t.strategy, [...(by.get(t.strategy) ?? []), t]);
  for (const [s, ts] of [...by.entries()].sort()) {
    const n = ts.length;
    const sumR = ts.reduce((a, t) => a + t.resultR, 0);
    const net = (cost: number) => ts.reduce((a, t) => a + (t.resultPct - cost) / t.riskPct, 0);
    const pcts = ts.map((t) => t.resultPct).sort((a, b) => a - b);
    const st: Record<string, number> = {};
    for (const t of ts) st[t.status] = (st[t.status] ?? 0) + 1;
    console.log(
      `${s.padEnd(15)}${String(n).padStart(3)} ${((ts.filter((t) => t.resultPct > 0).length / n) * 100).toFixed(0).padStart(4)}% ${(sumR / n).toFixed(2).padStart(6)} ${sumR.toFixed(1).padStart(6)} ${net(2).toFixed(1).padStart(7)} ${net(4).toFixed(1).padStart(6)} ${pcts[Math.floor(n / 2)]!.toFixed(1).padStart(7)} ${(pcts.reduce((a, b) => a + b, 0) / n).toFixed(1).padStart(7)}  ${Object.entries(st).map(([k, v]) => `${k}:${v}`).join(" ")}`,
    );
  }
}

async function main() {
  const from = arg("from", 600);
  const to = arg("to", 1600);
  const all = await loadGraduates(from, to);
  // Never reached the lowest MC any strategy accepts → cannot signal; skipping it saves candle requests.
  const minMc = Math.min(DEX_CONFIG.migration.minMarketCap, DEX_CONFIG.firstPullback.minFdv, DEX_CONFIG.accumulation.minMarketCap);
  const grads = all.filter((g) => g.athMc >= minMc);
  console.log(`Graduates: ${all.length} · ATH MC ≥ $${minMc / 1000}k: ${grads.length} (the rest can never signal)`);
  const pools = (await loadPoolInfo(grads)).filter((p) => p.dex === "pumpswap" && Date.now() - p.createdMs > 17 * 3_600_000);
  const span = pools.map((p) => p.createdMs);
  console.log(`Pools: ${pools.length} PumpSwap graduates, migrated ${new Date(Math.min(...span)).toISOString()} → ${new Date(Math.max(...span)).toISOString()}`);

  const data: { p: PoolInfo; ks1: Candle[]; ks5: Candle[] }[] = [];
  let n = 0;
  for (const p of pools) {
    n++;
    process.stdout.write(`\rcandles ${n}/${pools.length}`);
    const ks1 = await loadCandles(p, 1).catch(() => [] as Candle[]);
    // Accumulation needs a pool that is still trading with real liquidity at ≥ 3h.
    const at3h = ks1.find((k) => k.t * 1000 >= p.createdMs + 3 * 3_600_000);
    const alive = at3h && at3h.c * SUPPLY >= DEX_CONFIG.accumulation.minMarketCap;
    const ks5 = alive ? await loadCandles(p, 5).catch(() => [] as Candle[]) : [];
    data.push({ p, ks1, ks5 });
  }
  console.log();
  const peakMc = data.map((d) => Math.max(0, ...d.ks1.map((k) => k.h)) * SUPPLY);
  console.log(
    `With 1m data: ${data.filter((d) => d.ks1.length).length} · with 5m (alive ≥3h, MC ≥ $50k): ${data.filter((d) => d.ks5.length).length} · peak MC ≥ $100k: ${peakMc.filter((m) => m >= 100_000).length}`,
  );

  for (const mode of ["close", "intrabar"] as Mode[]) {
    const trades: Trade[] = [];
    for (const d of data) {
      if (d.ks1.length) {
        runMigration(d.p, d.ks1, mode, trades);
        runFirstPullback(d.p, d.ks1, mode, trades);
      }
      if (d.ks5.length) runAccumulation(d.p, d.ks5, mode, trades);
    }
    report(`${mode === "close" ? "1 price per candle (close) — like the live 1-min poll" : "intrabar: candle low first, then close"}`, trades);
    if (mode === "close") {
      const mid = [...trades].sort((a, b) => a.signalT - b.signalT)[Math.floor(trades.length / 2)]?.signalT ?? 0;
      report("first half (by signal time)", trades.filter((t) => t.signalT < mid));
      report("second half", trades.filter((t) => t.signalT >= mid));
      report("market entries only", trades.filter((t) => t.planMode === "market"));
      report("zone entries only", trades.filter((t) => t.planMode === "zone"));
      writeFileSync(path.join(CACHE, "trades.json"), JSON.stringify(trades, null, 1));
      console.log(`\nTrades → ${path.join(CACHE, "trades.json")}`);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
