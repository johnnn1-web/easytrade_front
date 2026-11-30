/**
 * Market breadth (USDT.D proxy) — does trading with / against the whole market matter?
 *
 *   npm run backtest:market                                   # universe40.txt (or CORE_20), last 180 days
 *   npm run backtest:market -- --days 90 --symbols BTCUSDT,ETHUSDT
 *
 * One engine run with the live config. Telegram-posted ENTRY signals only (silent groups out).
 * Prints outcome by `mkt_align` bucket (score × direction), both halves, long/short, per strategy, and
 * a post-hoc "drop signals against the market" table for several thresholds.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { runEngineBacktest, type BacktestSignal } from "../backtest/engine-backtest";
import { loadSymbolHistory, type SymbolHistory } from "../backtest/engine-data";
import { CACHE_DIR, CORE_20, loadCandles } from "../backtest/live-strategies";
import { ENGINE_CONFIG, STRATEGY_LABELS, isSilentGroup, type StrategyName } from "../signal-engine/config";
import { summarize, type StrategySummary } from "../signal-engine/stats";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const days = Number(arg("days") ?? ENGINE_CONFIG.backtest.days);
const uniFile = path.join(CACHE_DIR, "universe40.txt");
const defaultSymbols = existsSync(uniFile) ? readFileSync(uniFile, "utf8").split(",") : CORE_20;
const symbols = (arg("symbols")?.split(",") ?? defaultSymbols).map((s) => s.trim().toUpperCase()).filter(Boolean);

const fmt = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : x === Infinity ? "∞" : "—");
const HEAD = `${"".padEnd(30)}${"sig".padStart(6)}${"closed".padStart(7)}${"win".padStart(7)}${"avgR".padStart(8)}${"sumR".padStart(8)}${"PF".padStart(6)}${"maxDD".padStart(7)}`;
const line = (name: string, s: StrategySummary) =>
  `${name.padEnd(30)}${String(s.signals).padStart(6)}${String(s.closed).padStart(7)}${`${fmt(s.winRate, 1)}%`.padStart(7)}${fmt(s.avgR, 3).padStart(8)}${fmt(s.totalR, 1).padStart(8)}${fmt(s.profitFactor).padStart(6)}${fmt(s.maxDrawdownR, 1).padStart(7)}`;

async function main(): Promise<void> {
  const end = Math.floor(Date.now() / 900_000) * 900_000;
  const start = end - days * 86_400_000;
  const mid = start + (end - start) / 2;
  const warmupMs = 260 * 4 * 3_600_000;
  console.log(`Market breadth backtest: ${symbols.length} symbols, ${days} days (${new Date(start).toISOString().slice(0, 10)} → ${new Date(end).toISOString().slice(0, 10)})`);

  const histories: SymbolHistory[] = [];
  for (const symbol of symbols) {
    try {
      histories.push(await loadSymbolHistory(symbol, start, end, warmupMs));
    } catch (error) {
      console.log(`  ${symbol} skipped (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  const btc1h = await loadCandles("BTCUSDT", "1h", start - warmupMs, end);
  const t0 = Date.now();
  const all = runEngineBacktest(histories, btc1h, start, end, ENGINE_CONFIG).trades.filter((t) => t.kind === "entry");
  console.log(`  run done in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  const rows = all.filter((t) => !isSilentGroup(ENGINE_CONFIG, t.strategies));
  const align = (t: BacktestSignal) => (typeof t.features.mkt_align === "number" ? t.features.mkt_align : null);
  const withA = rows.filter((t) => align(t) !== null);
  console.log(`\nTelegram ENTRY signals ${rows.length}, with breadth ${withA.length}. Costs ${ENGINE_CONFIG.backtest.roundTripCostPct}% round trip.`);

  const buckets: [string, number, number][] = [
    ["strongly against (≤ −0.6)", -Infinity, -0.6],
    ["against (−0.6…−0.4)", -0.6, -0.4],
    ["mildly against (−0.4…−0.2)", -0.4, -0.2],
    ["neutral (−0.2…0.2)", -0.2, 0.2],
    ["mildly with (0.2…0.4)", 0.2, 0.4],
    ["with (0.4…0.6)", 0.4, 0.6],
    ["strongly with (≥ 0.6)", 0.6, Infinity],
  ];
  const inB = (t: BacktestSignal, lo: number, hi: number) => {
    const a = align(t);
    return a !== null && a > lo && a <= hi;
  };
  console.log(`\nOUTCOME BY MARKET ALIGNMENT (mkt_align = breadth score × direction)\n${HEAD}`);
  for (const [name, lo, hi] of buckets) {
    const b = withA.filter((t) => inB(t, lo, hi));
    console.log(line(name, summarize(b)));
    console.log(line("   1st half", summarize(b.filter((t) => t.createdAt < mid))));
    console.log(line("   2nd half", summarize(b.filter((t) => t.createdAt >= mid))));
  }

  console.log(`\nBY DIRECTION\n${HEAD}`);
  for (const dir of ["long", "short"] as const) {
    for (const [name, test] of [
      ["against (≤ −0.4)", (a: number) => a <= -0.4],
      ["neutral", (a: number) => a > -0.4 && a < 0.4],
      ["with (≥ 0.4)", (a: number) => a >= 0.4],
    ] as const) {
      console.log(line(`${dir} ${name}`, summarize(withA.filter((t) => t.direction === dir && test(align(t)!)))));
    }
  }

  console.log(`\nPOST-HOC FILTER: drop signals with mkt_align ≤ −X (Telegram signals)\n${HEAD}`);
  console.log(line("no filter", summarize(rows)));
  for (const x of [0.2, 0.3, 0.4, 0.5, 0.6]) {
    const kept = rows.filter((t) => !(align(t) !== null && align(t)! <= -x));
    console.log(line(`drop ≤ −${x}`, summarize(kept)));
    console.log(line("   1st half", summarize(kept.filter((t) => t.createdAt < mid))));
    console.log(line("   2nd half", summarize(kept.filter((t) => t.createdAt >= mid))));
  }

  console.log(`\nPER STRATEGY: against (≤ −0.4) vs rest\n${HEAD}`);
  for (const s of Object.keys(STRATEGY_LABELS) as StrategyName[]) {
    const mine = withA.filter((t) => t.strategies.includes(s));
    if (!mine.length) continue;
    console.log(line(`${STRATEGY_LABELS[s]} against`, summarize(mine.filter((t) => align(t)! <= -0.4))));
    console.log(line(`${STRATEGY_LABELS[s]} rest`, summarize(mine.filter((t) => align(t)! > -0.4))));
  }

  const outDir = path.join(CACHE_DIR, "engine");
  await mkdir(outDir, { recursive: true });
  const file = path.join(outDir, `market-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`);
  await writeFile(file, JSON.stringify({ days, symbols, trades: all }, null, 0));
  console.log(`\nSaved ${file}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
