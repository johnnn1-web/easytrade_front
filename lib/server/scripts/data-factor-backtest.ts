/**
 * Do the new data factors help? Same code path as live:
 *
 *   npm run backtest:data                         # CORE_20, last 180 days
 *   npm run backtest:data -- --days 90 --symbols BTCUSDT,ETHUSDT
 *
 * Runs the engine twice — data-factor points OFF (every Part-A provider disabled) and ON — and prints
 * the engine totals side by side plus, for every boolean data factor, signals WITH vs WITHOUT it.
 * Factors only move confidence, so the totals change only through ordering (hourly cap, risk
 * replacement, which strategy's levels lead a confluence group). The with/without table is the
 * real "does this source predict anything" test. Sources without history are listed as such.
 */
import { runEngineBacktest } from "../backtest/engine-backtest";
import { loadSymbolHistory, type SymbolHistory } from "../backtest/engine-data";
import { CORE_20, loadCandles } from "../backtest/live-strategies";
import { ENGINE_CONFIG, type EngineConfig } from "../signal-engine/config";
import { PROVIDERS, type ProviderId } from "../signal-engine/providers/registry";
import { breakdown, factorStats, type StrategySummary } from "../signal-engine/stats";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const days = Number(arg("days") ?? ENGINE_CONFIG.backtest.days);
const symbols = (arg("symbols")?.split(",") ?? CORE_20).map((s) => s.trim().toUpperCase());

function providersOff(cfg: EngineConfig): EngineConfig {
  const providers = { ...cfg.providers } as Record<string, unknown>;
  for (const id of Object.keys(PROVIDERS) as ProviderId[]) providers[id] = { ...(providers[id] as object), enabled: false };
  return { ...cfg, providers: providers as EngineConfig["providers"] };
}

const fmt = (x: number | null, d = 2) => (x === null ? "—" : Number.isFinite(x) ? x.toFixed(d) : x === Infinity ? "∞" : "—");
const HEAD = `${"".padEnd(30)}${"sig".padStart(6)}${"closed".padStart(7)}${"win".padStart(7)}${"avgR".padStart(8)}${"sumR".padStart(8)}${"PF".padStart(6)}`;
const line = (name: string, s: StrategySummary) =>
  `${name.padEnd(30)}${String(s.signals).padStart(6)}${String(s.closed).padStart(7)}${`${fmt(s.winRate, 1)}%`.padStart(7)}${fmt(s.avgR, 3).padStart(8)}${fmt(s.totalR, 1).padStart(8)}${fmt(s.profitFactor).padStart(6)}`;

async function main(): Promise<void> {
  const end = Math.floor(Date.now() / 900_000) * 900_000;
  const start = end - days * 86_400_000;
  const warmupMs = 260 * 4 * 3_600_000;
  console.log(`Data-factor backtest: ${symbols.length} symbols, ${days} days`);
  const histories: SymbolHistory[] = [];
  for (const s of symbols) {
    try {
      histories.push(await loadSymbolHistory(s, start, end, warmupMs, { withPositioning: true, withSpot: true }));
    } catch (e) {
      console.log(`  ${s} skipped (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  const btc1h = await loadCandles("BTCUSDT", "1h", start - warmupMs, end);
  const off = runEngineBacktest(histories, btc1h, start, end, providersOff(ENGINE_CONFIG));
  const on = runEngineBacktest(histories, btc1h, start, end, ENGINE_CONFIG);

  console.log(`\nENGINE TOTAL (R net of ${ENGINE_CONFIG.backtest.roundTripCostPct}% costs, risk layer off)\n${HEAD}`);
  console.log(line("data factors OFF", breakdown(off.trades).overall));
  console.log(line("data factors ON", breakdown(on.trades).overall));

  const fs = factorStats(on.trades, ENGINE_CONFIG.factorStats.prefixes, ENGINE_CONFIG.factorStats.minSignals);
  console.log(`\nWITH vs WITHOUT each factor (ENTRY signals; edge = avgR with − avgR without, needs ≥ ${ENGINE_CONFIG.factorStats.minSignals} closed each side)`);
  console.log(`${HEAD}${"edge R".padStart(9)}`);
  for (const f of fs) {
    console.log(`${line(`${f.factor} = yes`, f.with)}${fmt(f.edgeR, 3).padStart(9)}`);
    console.log(line(`${f.factor} = no`, f.without));
  }
  console.log("\nProviders:");
  for (const p of Object.values(PROVIDERS)) console.log(`  ${p.label.padEnd(34)} ${p.cost.padEnd(5)} backtest: ${p.backtest}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
