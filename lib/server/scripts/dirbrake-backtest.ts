/**
 * Direction brake backtest: N SL closes in one direction within windowMin → block that direction for pauseMin.
 *
 *   npm run backtest:dirbrake
 *   npm run backtest:dirbrake -- --days 90
 *
 * Every run uses the risk layer exactly as live (current default filters); the baseline has the brake off.
 * Columns: Telegram-posted ENTRY trades (silent strategies excluded, like the risk layer's own inputs),
 * total R in three equal thirds of the period, and what the brake-blocked signals WOULD have made.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { runEngineBacktest, type BacktestSignal, type EngineBacktestResult } from "../backtest/engine-backtest";
import { loadSymbolHistory, type SymbolHistory } from "../backtest/engine-data";
import { CACHE_DIR, CORE_20, loadCandles } from "../backtest/live-strategies";
import { ENGINE_CONFIG, isSilentGroup, type EngineConfig } from "../signal-engine/config";
import { summarize } from "../signal-engine/stats";
import type { UsdtdSample } from "../signal-engine/usdtd";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const uniFile = path.join(CACHE_DIR, "universe40.txt");
const defaultSymbols = existsSync(uniFile) ? readFileSync(uniFile, "utf8").split(",") : CORE_20;
const symbols = (arg("symbols")?.split(",") ?? defaultSymbols).map((s) => s.trim().toUpperCase()).filter(Boolean);
const days = Number(arg("days") ?? 180);
const fmt = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : x === Infinity ? "∞" : "—");

async function main(): Promise<void> {
  const end = Math.floor(Date.now() / 900_000) * 900_000;
  const start = end - days * 86_400_000;
  const warmupMs = 260 * 4 * 3_600_000;
  const third = (end - start) / 3;
  console.log(`Direction brake backtest: ${symbols.length} symbols, ${days} days (${new Date(start).toISOString().slice(0, 10)} → ${new Date(end).toISOString().slice(0, 10)})`);

  const histories: SymbolHistory[] = [];
  for (const symbol of symbols) {
    try {
      histories.push(await loadSymbolHistory(symbol, start, end, warmupMs));
    } catch (error) {
      console.log(`  ${symbol} skipped (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  const btc1h = await loadCandles("BTCUSDT", "1h", start - warmupMs, end);
  const btc5m = await loadCandles("BTCUSDT", "5m", start - 86_400_000, end);
  const usdtdFile = path.join(CACHE_DIR, "usdtd.json");
  const usdtd = existsSync(usdtdFile) ? (JSON.parse(readFileSync(usdtdFile, "utf8")) as { samples: UsdtdSample[] }).samples : undefined;

  const posted = (cfg: EngineConfig, xs: BacktestSignal[]) => xs.filter((t) => t.kind === "entry" && !isSilentGroup(cfg, t.strategies));
  const run = (cfg: EngineConfig): EngineBacktestResult => runEngineBacktest(histories, btc1h, start, end, cfg, undefined, { btc5m }, usdtd);

  const HEAD = `${"variant".padEnd(22)}${"closed".padStart(7)}${"win".padStart(7)}${"avgR".padStart(8)}${"sumR".padStart(8)}${"Δ".padStart(7)}${"PF".padStart(6)}${"maxDD".padStart(7)}${"thirds".padStart(20)}${"worstDay".padStart(10)}${"blocked".padStart(9)}${"would-be".padStart(10)}`;
  let baseR = 0;
  const row = (name: string, cfg: EngineConfig, r: EngineBacktestResult) => {
    const rows = posted(cfg, r.trades);
    const s = summarize(rows);
    const t = [0, 1, 2].map((k) => summarize(rows.filter((x) => x.createdAt >= start + k * third && x.createdAt < start + (k + 1) * third)).totalR);
    const byDay: Record<string, number> = {};
    for (const x of rows) if (x.netR !== null) byDay[new Date(x.createdAt).toISOString().slice(0, 10)] = (byDay[new Date(x.createdAt).toISOString().slice(0, 10)] ?? 0) + x.netR;
    const worst = Math.min(...Object.values(byDay));
    const blocked = posted(cfg, r.blocked).filter((b) => b.riskReason === "dir_streak");
    const bs = summarize(blocked);
    if (name === "baseline (off)") baseR = s.totalR;
    console.log(
      `${name.padEnd(22)}${String(s.closed).padStart(7)}${`${fmt(s.winRate)}%`.padStart(7)}${fmt(s.avgR, 3).padStart(8)}${fmt(s.totalR).padStart(8)}${fmt(s.totalR - baseR).padStart(7)}${fmt(s.profitFactor, 2).padStart(6)}${fmt(s.maxDrawdownR).padStart(7)}${t.map((x) => fmt(x, 0)).join("/").padStart(20)}${fmt(worst).padStart(10)}${String(blocked.length).padStart(9)}${fmt(bs.totalR).padStart(10)}`,
    );
  };

  console.log(`\nRisk layer as live (filters: ${JSON.stringify(ENGINE_CONFIG.risk.filters)}).\nΔ = vs baseline; would-be = R of signals the brake blocked (negative = brake saved R).\n${HEAD}`);
  const t0 = Date.now();
  row("baseline (off)", ENGINE_CONFIG, run(ENGINE_CONFIG));
  console.log(`  (one run ${((Date.now() - t0) / 1000).toFixed(0)}s)`);

  const variants: [number, number, number][] = [];
  for (const count of [2, 3, 4, 5]) for (const windowMin of [120, 240, 480]) for (const pauseMin of [120, 240, 480]) variants.push([count, windowMin, pauseMin]);
  for (const [count, windowMin, pauseMin] of variants) {
    const cfg: EngineConfig = { ...ENGINE_CONFIG, risk: { ...ENGINE_CONFIG.risk, dirStreak: { enabled: true, count, windowMin, pauseMin } } };
    row(`n${count} w${windowMin} p${pauseMin}`, cfg, run(cfg));
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
