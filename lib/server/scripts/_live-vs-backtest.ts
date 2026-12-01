/**
 * Live vs backtest over the same window, signal by signal.
 *
 *   npx tsx --env-file=.env.local lib/server/scripts/_live-vs-backtest.ts [days=14] [strategy=trend_pullback]
 *
 * Universe = symbols with a live signal in the window. Raw engine (no risk layer) vs ALL live docs
 * (sent + filtered; blocked ones use shadowNetR). Three questions:
 *   (a) same signals?   match = same symbol + direction + primary strategy, created within 20 min
 *   (b) same plan?      entry zone / SL / TP difference on matched pairs
 *   (c) same outcome?   the LIVE plan replayed on historical 5m candles vs what live recorded
 */
import { MongoClient } from "mongodb";
import { replayPlan, runEngineBacktest, type BacktestSignal } from "../backtest/engine-backtest";
import { loadSymbolHistory, type SymbolHistory } from "../backtest/engine-data";
import { CACHE_DIR, loadCandles } from "../backtest/live-strategies";
import { ENGINE_CONFIG } from "../signal-engine/config";
import { isFinal, netR, type TradePlan } from "../signal-engine/lifecycle";
import { summarize, type TradeRow } from "../signal-engine/stats";
import type { UsdtdSample } from "../signal-engine/usdtd";
import type { Invalidation } from "../signal-engine/types";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const days = Number(process.argv[2] ?? 14);
const strategy = process.argv[3] ?? "trend_pullback";
const cfg = ENGINE_CONFIG;
const fmt = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "—");

interface LiveDoc {
  symbol: string;
  direction: "long" | "short";
  kind: string;
  primaryStrategy: string;
  strategies: string[];
  regime: string;
  grade: string;
  decision: string;
  sent: boolean;
  status: string;
  createdAt: Date;
  expiresAt: Date;
  filledAt: Date | null;
  closedAt: Date | null;
  tp1At?: Date | null;
  entryZoneLow: number;
  entryZoneHigh: number;
  stopLoss: number | null;
  tp1: number | null;
  tp2: number | null;
  invalidation: Invalidation | null;
  atr15m?: number | null;
  netR: number | null;
  resultR: number | null;
  shadowNetR: number | null;
  shadowStatus: string | null;
  mfeR: number;
  fillPrice: number | null;
}

const liveR = (d: LiveDoc) => d.netR ?? d.shadowNetR ?? null;

function liveRow(d: LiveDoc): TradeRow & { mfeR: number } {
  const r = liveR(d);
  return {
    strategies: d.strategies as TradeRow["strategies"],
    primaryStrategy: d.primaryStrategy as TradeRow["primaryStrategy"],
    regime: d.regime,
    grade: d.grade,
    kind: d.kind,
    // risk-blocked docs carry the shadow outcome; treat them as closed trades for the comparison
    status: d.netR !== null ? d.status : r !== null ? (d.shadowStatus ?? "sl") : d.status,
    resultR: r,
    netR: r,
    createdAt: d.createdAt.getTime(),
    filledAt: d.filledAt?.getTime() ?? (r !== null ? d.createdAt.getTime() : null),
    tp1At: d.tp1At?.getTime() ?? null,
    closedAt: d.closedAt?.getTime() ?? null,
    mfeR: d.mfeR ?? 0,
  };
}

async function main(): Promise<void> {
  const client = new MongoClient(process.env.MONGODB_URI!);
  await client.connect();
  const end = Math.floor(Date.now() / 900_000) * 900_000;
  const start = end - days * 86_400_000;
  const docs = (await client
    .db()
    .collection("enginesignals")
    .find({ createdAt: { $gte: new Date(start) }, kind: "entry" })
    .toArray()) as unknown as LiveDoc[];
  await client.close();

  const symbols = [...new Set(docs.map((d) => d.symbol))].sort();
  console.log(`Live vs backtest: ${days}d (${new Date(start).toISOString().slice(0, 16)} → ${new Date(end).toISOString().slice(0, 16)}), ${symbols.length} live symbols, focus ${strategy}`);
  const decisions: Record<string, number> = {};
  for (const d of docs) decisions[d.decision] = (decisions[d.decision] ?? 0) + 1;
  console.log("Live ENTRY decisions:", decisions);

  const warmupMs = 260 * 4 * 3_600_000;
  const histories: SymbolHistory[] = [];
  for (const s of symbols) {
    try {
      histories.push(await loadSymbolHistory(s, start, end, warmupMs));
    } catch (e) {
      console.log(`  ${s} skipped (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  const bySymbol = new Map(histories.map((h) => [h.symbol, h]));
  const btc1h = await loadCandles("BTCUSDT", "1h", start - warmupMs, end);
  const usdtdFile = path.join(CACHE_DIR, "usdtd.json");
  const usdtd = existsSync(usdtdFile) ? (JSON.parse(readFileSync(usdtdFile, "utf8")) as { samples: UsdtdSample[] }).samples : undefined;
  // Last cached 5m candle — trades after it cannot be replayed.
  const last5m = Math.min(...histories.map((h) => h.c5m.at(-1)?.closeTime ?? 0));
  console.log(`5m data until ${new Date(last5m).toISOString().slice(0, 16)}`);

  const bt = runEngineBacktest(histories, btc1h, start, end, cfg, undefined, undefined, usdtd).trades.filter((t) => t.kind === "entry");
  const live = docs.filter((d) => bySymbol.has(d.symbol));

  // ── Overall per strategy ──
  const HEAD = `${"".padEnd(30)}${"sig".padStart(6)}${"closed".padStart(7)}${"win".padStart(7)}${"avgR".padStart(8)}${"sumR".padStart(8)}${"PF".padStart(6)}`;
  const line = (name: string, s: ReturnType<typeof summarize>) =>
    `${name.padEnd(30)}${String(s.signals).padStart(6)}${String(s.closed).padStart(7)}${`${fmt(s.winRate, 1)}%`.padStart(7)}${fmt(s.avgR, 3).padStart(8)}${fmt(s.totalR, 1).padStart(8)}${fmt(s.profitFactor).padStart(6)}`;
  console.log(`\nOVERALL by primary strategy (live = all decisions incl. blocked shadow)\n${HEAD}`);
  const strategies = [...new Set([...bt.map((t) => t.primaryStrategy), ...live.map((d) => d.primaryStrategy)])].sort();
  for (const s of strategies) {
    console.log(line(`${s} · live`, summarize(live.filter((d) => d.primaryStrategy === s).map(liveRow))));
    console.log(line(`${s} · backtest`, summarize(bt.filter((t) => t.primaryStrategy === s))));
  }

  // ── (a) Matching ──
  const L = live.filter((d) => d.primaryStrategy === strategy);
  const B = bt.filter((t) => t.primaryStrategy === strategy);
  const used = new Set<BacktestSignal>();
  const pairs: [LiveDoc, BacktestSignal][] = [];
  for (const d of L) {
    const c = d.createdAt.getTime();
    const m = B.filter((t) => !used.has(t) && t.symbol === d.symbol && t.direction === d.direction && Math.abs(c - t.createdAt) <= 20 * 60_000).sort(
      (a, b) => Math.abs(c - a.createdAt) - Math.abs(c - b.createdAt),
    )[0];
    if (m) {
      used.add(m);
      pairs.push([d, m]);
    }
  }
  const liveOnly = L.filter((d) => !pairs.some(([x]) => x === d));
  const btOnly = B.filter((t) => !used.has(t));
  console.log(`\n(a) ${strategy}: live ${L.length}, backtest ${B.length}, matched ${pairs.length}, live-only ${liveOnly.length}, backtest-only ${btOnly.length}`);
  console.log(line("matched · live", summarize(pairs.map(([d]) => liveRow(d)))));
  console.log(line("matched · backtest", summarize(pairs.map(([, t]) => t))));
  console.log(line("live-only", summarize(liveOnly.map(liveRow))));
  console.log(line("backtest-only", summarize(btOnly)));
  const reasons: Record<string, number> = {};
  for (const d of liveOnly) reasons[d.decision] = (reasons[d.decision] ?? 0) + 1;
  console.log("live-only decisions:", reasons);

  // ── (b) Plan differences ──
  const rel = (a: number | null, b: number | null | undefined) => (a && b ? (100 * Math.abs(a - b)) / b : NaN);
  const diffs = pairs.map(([d, t]) => ({
    zone: rel(d.entryZoneHigh, t.plan?.entryZoneHigh),
    sl: rel(d.stopLoss, t.plan?.stopLoss),
    tp1: rel(d.tp1, t.plan?.tp1),
  }));
  const medianOf = (xs: number[]) => {
    const s = xs.filter(Number.isFinite).sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)]! : NaN;
  };
  console.log(`\n(b) plan difference on matched pairs (median % of price): zone ${fmt(medianOf(diffs.map((x) => x.zone)), 3)}%, SL ${fmt(medianOf(diffs.map((x) => x.sl)), 3)}%, TP1 ${fmt(medianOf(diffs.map((x) => x.tp1)), 3)}%`);
  const samePlan = diffs.filter((x) => x.zone < 0.05 && x.sl < 0.05).length;
  console.log(`   pairs with near-identical zone+SL (<0.05%): ${samePlan}/${pairs.length}`);

  // ── (c) Live plans replayed on history ──
  console.log(`\n(c) LIVE plans replayed on historical 5m candles (same lifecycle code) vs what live recorded`);
  let agree = 0;
  let n = 0;
  let sumLive = 0;
  let sumReplay = 0;
  const mism: string[] = [];
  for (const d of L) {
    const r = liveR(d);
    if (r === null || d.stopLoss === null || d.tp1 === null || d.tp2 === null) continue;
    const h = bySymbol.get(d.symbol);
    if (!h) continue;
    const plan: TradePlan = {
      direction: d.direction,
      entryZoneLow: d.entryZoneLow,
      entryZoneHigh: d.entryZoneHigh,
      stopLoss: d.stopLoss,
      tp1: d.tp1,
      tp2: d.tp2,
      createdAt: d.createdAt.getTime(),
      expiresAt: d.expiresAt.getTime(),
      invalidation: d.invalidation,
      atr15m: d.atr15m ?? null,
      strategy: d.primaryStrategy,
    };
    const st = replayPlan(plan, h, cfg);
    if (!isFinal(st.status) || (st.closedAt ?? Infinity) > last5m) continue;
    const rr = netR(st) ?? 0;
    n += 1;
    sumLive += r;
    sumReplay += rr;
    if (Math.abs(rr - r) < 0.15) agree += 1;
    else mism.push(`${d.createdAt.toISOString().slice(5, 16)} ${d.symbol.padEnd(12)} ${d.direction.padEnd(5)} ${d.decision.padEnd(12)} live ${(d.netR !== null ? d.status : `${d.shadowStatus}*`).padEnd(8)} ${fmt(r).padStart(6)}  replay ${st.status.padEnd(8)} ${fmt(rr).padStart(6)}`);
  }
  console.log(`   closed & replayable ${n}: live ${fmt(sumLive, 1)}R, replay ${fmt(sumReplay, 1)}R, same result (±0.15R) ${agree}/${n}`);
  if (mism.length) console.log(`   mismatches (* = shadow):\n   ${mism.slice(0, 40).join("\n   ")}`);

  // daily live R vs bt R for the strategy
  console.log(`\nDAILY ${strategy}: live R / backtest R`);
  const day = (x: number) => new Date(x).toISOString().slice(0, 10);
  const daysList = [...new Set([...L.map((d) => day(d.createdAt.getTime())), ...B.map((t) => day(t.createdAt))])].sort();
  for (const dd of daysList) {
    const lr = L.filter((d) => day(d.createdAt.getTime()) === dd).reduce((a, d) => a + (liveR(d) ?? 0), 0);
    const br = B.filter((t) => day(t.createdAt) === dd).reduce((a, t) => a + (t.netR ?? 0), 0);
    const ln = L.filter((d) => day(d.createdAt.getTime()) === dd && liveR(d) !== null).length;
    const bn = B.filter((t) => day(t.createdAt) === dd && t.netR !== null).length;
    console.log(`  ${dd}  live ${fmt(lr, 1).padStart(6)} (${ln})   backtest ${fmt(br, 1).padStart(6)} (${bn})`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
