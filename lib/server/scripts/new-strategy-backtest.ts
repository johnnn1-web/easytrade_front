/**
 * Quick first estimate for ONE new strategy, same code path as live:
 *
 *   npm run backtest:new -- --strategy session_breakout              # CORE_20, last 180 days
 *   npm run backtest:new -- --strategy session_breakout --days 90 --symbols BTCUSDT,ETHUSDT
 *   npm run backtest:new -- --strategy session_breakout --risk       # also run through the risk layer
 *
 * Runs the engine twice: BASELINE = old strategies only (every isNew strategy off), and
 * WITH = baseline + this one strategy. Prints the strategy's own numbers (by participation,
 * by regime, by session factor), how often an old strategy agreed and how those did, and the
 * overall difference it makes to the engine.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { runEngineBacktest } from "../backtest/engine-backtest";
import { loadSymbolHistory, type SymbolHistory } from "../backtest/engine-data";
import { CACHE_DIR, CORE_20, loadCandles } from "../backtest/live-strategies";
import { ENGINE_CONFIG, STRATEGY_LABELS, isNewStrategy, type EngineConfig, type StrategyName } from "../signal-engine/config";
import { agreementStats, breakdown, summarize, type StrategySummary } from "../signal-engine/stats";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const strategy = arg("strategy") as StrategyName | undefined;
if (!strategy || !(strategy in STRATEGY_LABELS)) {
  console.error(`--strategy required, one of: ${Object.keys(STRATEGY_LABELS).join(", ")}`);
  process.exit(1);
}
const days = Number(arg("days") ?? ENGINE_CONFIG.backtest.days);
const symbols = (arg("symbols")?.split(",") ?? CORE_20).map((s) => s.trim().toUpperCase());
const withRisk = process.argv.includes("--risk");

/** Config with every new strategy off except `keep`. */
function variant(keep: StrategyName | null): EngineConfig {
  const strategies = { ...ENGINE_CONFIG.strategies } as Record<StrategyName, { enabled: boolean }>;
  for (const name of Object.keys(strategies) as StrategyName[]) {
    if (isNewStrategy(ENGINE_CONFIG, name)) strategies[name] = { ...strategies[name], enabled: name === keep };
  }
  return { ...ENGINE_CONFIG, strategies: strategies as EngineConfig["strategies"] };
}

const fmt = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : x === Infinity ? "∞" : "—");
const HEAD = `${"".padEnd(26)}${"sig".padStart(6)}${"fill".padStart(6)}${"closed".padStart(7)}${"win".padStart(7)}${"avgR".padStart(8)}${"sumR".padStart(8)}${"PF".padStart(6)}${"maxDD".padStart(7)}`;
const line = (name: string, s: StrategySummary) =>
  `${name.padEnd(26)}${String(s.signals).padStart(6)}${String(s.filled).padStart(6)}${String(s.closed).padStart(7)}${`${fmt(s.winRate, 1)}%`.padStart(7)}${fmt(s.avgR, 3).padStart(8)}${fmt(s.totalR, 1).padStart(8)}${fmt(s.profitFactor).padStart(6)}${fmt(s.maxDrawdownR, 1).padStart(7)}`;

async function main(): Promise<void> {
  const end = Math.floor(Date.now() / 900_000) * 900_000;
  const start = end - days * 86_400_000;
  const warmupMs = 260 * 4 * 3_600_000;
  const label = STRATEGY_LABELS[strategy!];
  console.log(`New-strategy backtest: ${label}, ${symbols.length} symbols, ${days} days (${new Date(start).toISOString().slice(0, 10)} → ${new Date(end).toISOString().slice(0, 10)})`);

  const histories: SymbolHistory[] = [];
  for (const symbol of symbols) {
    try {
      histories.push(await loadSymbolHistory(symbol, start, end, warmupMs));
    } catch (error) {
      console.log(`  ${symbol} skipped (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  const btc1h = await loadCandles("BTCUSDT", "1h", start - warmupMs, end);
  const btc5m = withRisk ? await loadCandles("BTCUSDT", "5m", start - 86_400_000, end) : [];

  const run = (cfg: EngineConfig, name: string) => {
    const t0 = Date.now();
    const r = runEngineBacktest(histories, btc1h, start, end, cfg, undefined, withRisk ? { btc5m } : undefined);
    console.log(`  ${name} done in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    return r;
  };
  const base = run(variant(null), "baseline (old strategies)");
  const withNew = run(variant(strategy!), `with ${label}`);

  const bs = breakdown(base.trades);
  const ws = breakdown(withNew.trades);
  const mine = ws.byStrategy[strategy!];
  const agree = agreementStats(withNew.trades, (s) => isNewStrategy(ENGINE_CONFIG, s))[strategy!];

  console.log(`\nCosts ${ENGINE_CONFIG.backtest.roundTripCostPct}% round trip, R net of costs.${withRisk ? " Risk layer ON." : " Risk layer OFF (use --risk)."}`);
  console.log(`\n${label.toUpperCase()} — its own signals (credited when it took part)\n${HEAD}`);
  console.log(line("all", mine ?? summarize([])));
  for (const [regime, s] of Object.entries(ws.byStrategyRegime[strategy!] ?? {})) console.log(line(`  ${regime}`, s));
  const ownRows = withNew.trades.filter((t) => t.kind === "entry" && t.strategies.includes(strategy!));
  // Optional per-strategy breakdown by one of its own factors.
  const FACTOR_SPLIT: Partial<Record<StrategyName, string>> = { session_breakout: "sb_session" };
  const splitKey = FACTOR_SPLIT[strategy!];
  const byFactor: Record<string, typeof ownRows> = {};
  if (splitKey) {
    for (const t of ownRows) {
      const key = t.features[splitKey] != null ? `${splitKey} ${String(t.features[splitKey])}` : "joined a group later";
      (byFactor[key] ??= []).push(t);
    }
  }
  for (const [k, rows] of Object.entries(byFactor)) console.log(line(`  ${k}`, summarize(rows)));
  const longs = ownRows.filter((t) => t.direction === "long");
  console.log(line("  long", summarize(longs)));
  console.log(line("  short", summarize(ownRows.filter((t) => t.direction === "short"))));

  if (agree) {
    console.log(`\nAGREEMENT WITH OLD STRATEGIES: ${agree.total} signals, old strategy agreed on ${fmt(agree.agreeRatePct, 1)}%\n${HEAD}`);
    console.log(line("with old (grade B/A)", agree.withOld));
    console.log(line(`${label} alone (grade C)`, agree.withoutOld));
  }

  console.log(`\nENGINE TOTAL — does adding it help?\n${HEAD}`);
  console.log(line("baseline (old only)", bs.overall));
  console.log(line(`+ ${label}`, ws.overall));
  console.log(`Decisions baseline: ${JSON.stringify(base.decisions)}\nDecisions with:     ${JSON.stringify(withNew.decisions)}`);
  const reasons: Record<string, number> = {};
  for (const t of withNew.trades) if (t.strategies.includes(strategy!) && t.status) reasons[t.status] = (reasons[t.status] ?? 0) + 1;
  console.log(`${label} outcomes: ${JSON.stringify(reasons)}`);

  const outDir = path.join(CACHE_DIR, "engine");
  await mkdir(outDir, { recursive: true });
  const file = path.join(outDir, `new-${strategy}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`);
  await writeFile(file, JSON.stringify({ strategy, days, symbols, withRisk, baseline: bs, with: ws, agreement: agree ?? null, trades: ownRows }, null, 1));
  console.log(`\nSaved ${file}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
