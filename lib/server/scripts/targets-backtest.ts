/**
 * Structural targets + path filter A/B (targets.ts), same code path as live:
 *
 *   npm run backtest:targets                                  # universe40.txt (or CORE_20), last 180 days
 *   npm run backtest:targets -- --days 90 --symbols BTCUSDT,ETHUSDT
 *
 * Variants: A fixed (old live) · B fixed + path filter · C structure · D structure + path filter ·
 * E = ENGINE_CONFIG as it is now (per-strategy modes, open-sky bonus, silent strategies).
 * Prints totals, both halves of the period, per strategy, and — from A — outcome by room to the first
 * strong level (so the path filter can be judged without re-running anything).
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { runEngineBacktest, type BacktestSignal } from "../backtest/engine-backtest";
import { loadSymbolHistory, type SymbolHistory } from "../backtest/engine-data";
import { CACHE_DIR, CORE_20, loadCandles } from "../backtest/live-strategies";
import { ENGINE_CONFIG, STRATEGY_LABELS, isSilentGroup, type EngineConfig, type StrategyName } from "../signal-engine/config";
import { summarize, type StrategySummary } from "../signal-engine/stats";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const days = Number(arg("days") ?? ENGINE_CONFIG.backtest.days);
const uniFile = path.join(CACHE_DIR, "universe40.txt");
const defaultSymbols = existsSync(uniFile) ? readFileSync(uniFile, "utf8").split(",") : CORE_20;
const symbols = (arg("symbols")?.split(",") ?? defaultSymbols).map((s) => s.trim().toUpperCase()).filter(Boolean);

/** Every strategy on one mode (byStrategy cleared), no open-sky bonus, Liquidity Sweep posting — the pre-2026-11-30 baseline family. */
function variant(mode: "fixed" | "structure", path: boolean): EngineConfig {
  const strategies = { ...ENGINE_CONFIG.strategies, liquidity_sweep: { ...ENGINE_CONFIG.strategies.liquidity_sweep, telegram: true } };
  return {
    ...ENGINE_CONFIG,
    strategies,
    targets: { ...ENGINE_CONFIG.targets, mode, byStrategy: {}, openSkyPts: 0, pathFilter: { ...ENGINE_CONFIG.targets.pathFilter, enabled: path } },
  };
}

const fmt = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : x === Infinity ? "∞" : "—");
const HEAD = `${"".padEnd(30)}${"sig".padStart(6)}${"fill".padStart(6)}${"closed".padStart(7)}${"win".padStart(7)}${"avgR".padStart(8)}${"sumR".padStart(8)}${"PF".padStart(6)}${"maxDD".padStart(7)}`;
const line = (name: string, s: StrategySummary) =>
  `${name.padEnd(30)}${String(s.signals).padStart(6)}${String(s.filled).padStart(6)}${String(s.closed).padStart(7)}${`${fmt(s.winRate, 1)}%`.padStart(7)}${fmt(s.avgR, 3).padStart(8)}${fmt(s.totalR, 1).padStart(8)}${fmt(s.profitFactor).padStart(6)}${fmt(s.maxDrawdownR, 1).padStart(7)}`;

async function main(): Promise<void> {
  const end = Math.floor(Date.now() / 900_000) * 900_000;
  const start = end - days * 86_400_000;
  const mid = start + (end - start) / 2;
  const warmupMs = 260 * 4 * 3_600_000;
  console.log(`Targets backtest: ${symbols.length} symbols, ${days} days (${new Date(start).toISOString().slice(0, 10)} → ${new Date(end).toISOString().slice(0, 10)})`);

  const histories: SymbolHistory[] = [];
  for (const symbol of symbols) {
    try {
      histories.push(await loadSymbolHistory(symbol, start, end, warmupMs));
    } catch (error) {
      console.log(`  ${symbol} skipped (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  const btc1h = await loadCandles("BTCUSDT", "1h", start - warmupMs, end);

  const VARIANTS = [
    ["A fixed (old live)", variant("fixed", false)],
    ["B fixed + path filter", variant("fixed", true)],
    ["C structure TPs", variant("structure", false)],
    ["D structure + path filter", variant("structure", true)],
    ["E live config (now)", ENGINE_CONFIG],
  ] as const;
  const results: Record<string, BacktestSignal[]> = {};
  for (const [name, cfg] of VARIANTS) {
    const t0 = Date.now();
    results[name] = runEngineBacktest(histories, btc1h, start, end, cfg).trades.filter((t) => t.kind === "entry");
    console.log(`  ${name} done in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  }

  console.log(`\nCosts ${ENGINE_CONFIG.backtest.roundTripCostPct}% round trip, R net of costs, risk layer OFF.`);
  console.log(`\nTOTAL\n${HEAD}`);
  for (const [name] of VARIANTS) {
    const rows = results[name]!;
    console.log(line(name, summarize(rows)));
    console.log(line("   1st half", summarize(rows.filter((t) => t.createdAt < mid))));
    console.log(line("   2nd half", summarize(rows.filter((t) => t.createdAt >= mid))));
  }

  const audible = (rows: BacktestSignal[], cfg: EngineConfig) => rows.filter((t) => !isSilentGroup(cfg, t.strategies));
  console.log(`\nTELEGRAM ONLY (silent groups left out)\n${HEAD}`);
  for (const [name, cfg] of VARIANTS) {
    const rows = audible(results[name]!, cfg);
    console.log(line(name, summarize(rows)));
    console.log(line("   1st half", summarize(rows.filter((t) => t.createdAt < mid))));
    console.log(line("   2nd half", summarize(rows.filter((t) => t.createdAt >= mid))));
  }
  const e = results["E live config (now)"]!;
  console.log(line("E: open sky", summarize(e.filter((t) => t.features.tgt_open_sky === true))));
  console.log(line("E: not open sky", summarize(e.filter((t) => t.features.tgt_open_sky === false))));

  console.log(`\nPER STRATEGY (credited when it took part)\n${HEAD}`);
  for (const s of Object.keys(STRATEGY_LABELS) as StrategyName[]) {
    console.log(STRATEGY_LABELS[s]);
    for (const [name] of VARIANTS) console.log(line(`  ${name}`, summarize(results[name]!.filter((t) => t.strategies.includes(s)))));
  }

  const a = results[VARIANTS[0][0]]!;
  const room = (t: BacktestSignal) => (typeof t.features.tgt_room_r === "number" ? t.features.tgt_room_r : null);
  const buckets: [string, (r: number | null) => boolean][] = [
    ["no strong level ahead", (r) => r === null],
    ["room < 0.5R", (r) => r !== null && r < 0.5],
    ["room 0.5–1R", (r) => r !== null && r >= 0.5 && r < 1],
    ["room 1–1.5R", (r) => r !== null && r >= 1 && r < 1.5],
    ["room 1.5–2R", (r) => r !== null && r >= 1.5 && r < 2],
    ["room 2–3R", (r) => r !== null && r >= 2 && r < 3],
    ["room ≥ 3R", (r) => r !== null && r >= 3],
  ];
  console.log(`\nA (fixed): OUTCOME BY ROOM TO THE FIRST STRONG LEVEL\n${HEAD}`);
  for (const [name, test] of buckets) console.log(line(name, summarize(a.filter((t) => test(room(t))))));

  const c = results[VARIANTS[2][0]]!;
  const srcCount = (key: string) => {
    const out: Record<string, number> = {};
    for (const t of c) {
      const v = String(t.features[key] ?? "—");
      out[v] = (out[v] ?? 0) + 1;
    }
    return Object.entries(out).sort((x, y) => y[1] - x[1]).slice(0, 10);
  };
  console.log(`\nC: TP1 source ${JSON.stringify(srcCount("tgt_tp1_src"))}`);
  console.log(`C: TP2 source ${JSON.stringify(srcCount("tgt_tp2_src"))}`);
  console.log(line("C: TP1 structural", summarize(c.filter((t) => t.features.tgt_tp1_src !== "fixed"))));
  console.log(line("C: TP1 fixed (no level)", summarize(c.filter((t) => t.features.tgt_tp1_src === "fixed"))));

  const outDir = path.join(CACHE_DIR, "engine");
  await mkdir(outDir, { recursive: true });
  const file = path.join(outDir, `targets-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`);
  await writeFile(file, JSON.stringify({ days, symbols, results }, null, 0));
  console.log(`\nSaved ${file}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
