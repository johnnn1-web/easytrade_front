/**
 * Does USDT.D direction matter for our signals? Uses our own USDT.D history (.cache/backtest/usdtd.json,
 * from `npm run usdtd:backfill`), so the period is the history span (~90 days).
 *
 *   npm run backtest:usdtd
 *   npm run backtest:usdtd -- --symbols BTCUSDT,ETHUSDT
 *
 * "Aligned change" = USDT.D change × (−1 for long, +1 for short): positive = USDT.D moved in the trade's
 * favour (falling for a long, rising for a short). Telegram-posted ENTRY signals only.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { runEngineBacktest, type BacktestSignal } from "../backtest/engine-backtest";
import { loadSymbolHistory, type SymbolHistory } from "../backtest/engine-data";
import { CACHE_DIR, CORE_20, loadCandles } from "../backtest/live-strategies";
import { ENGINE_CONFIG, isSilentGroup } from "../signal-engine/config";
import { summarize, type StrategySummary } from "../signal-engine/stats";
import type { UsdtdSample } from "../signal-engine/usdtd";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const uniFile = path.join(CACHE_DIR, "universe40.txt");
const defaultSymbols = existsSync(uniFile) ? readFileSync(uniFile, "utf8").split(",") : CORE_20;
const symbols = (arg("symbols")?.split(",") ?? defaultSymbols).map((s) => s.trim().toUpperCase()).filter(Boolean);

const fmt = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : x === Infinity ? "∞" : "—");
const HEAD = `${"".padEnd(34)}${"sig".padStart(6)}${"closed".padStart(7)}${"win".padStart(7)}${"avgR".padStart(8)}${"sumR".padStart(8)}${"PF".padStart(6)}`;
const line = (name: string, s: StrategySummary) =>
  `${name.padEnd(34)}${String(s.signals).padStart(6)}${String(s.closed).padStart(7)}${`${fmt(s.winRate, 1)}%`.padStart(7)}${fmt(s.avgR, 3).padStart(8)}${fmt(s.totalR, 1).padStart(8)}${fmt(s.profitFactor).padStart(6)}`;

function quantiles(xs: number[], n: number): number[] {
  const s = [...xs].sort((a, b) => a - b);
  return Array.from({ length: n - 1 }, (_, i) => s[Math.floor(((i + 1) * s.length) / n)]!);
}

async function main(): Promise<void> {
  const file = path.join(CACHE_DIR, "usdtd.json");
  if (!existsSync(file)) throw new Error("run `npm run usdtd:backfill` first");
  const { samples } = JSON.parse(readFileSync(file, "utf8")) as { samples: UsdtdSample[] };
  const start = Math.ceil((samples[0]!.t + 4 * 3_600_000) / 900_000) * 900_000;
  const end = Math.floor(samples.at(-1)!.t / 900_000) * 900_000;
  const mid = start + (end - start) / 2;
  const warmupMs = 260 * 4 * 3_600_000;
  console.log(`USDT.D backtest: ${symbols.length} symbols, ${new Date(start).toISOString().slice(0, 10)} → ${new Date(end).toISOString().slice(0, 10)} (${((end - start) / 86_400_000).toFixed(0)} days)`);

  const histories: SymbolHistory[] = [];
  for (const symbol of symbols) {
    try {
      histories.push(await loadSymbolHistory(symbol, start, end, warmupMs));
    } catch (error) {
      console.log(`  ${symbol} skipped (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  const btc1h = await loadCandles("BTCUSDT", "1h", start - warmupMs, end);
  const all = runEngineBacktest(histories, btc1h, start, end, ENGINE_CONFIG, undefined, undefined, samples).trades.filter((t) => t.kind === "entry");
  const rows = all.filter((t) => !isSilentGroup(ENGINE_CONFIG, t.strategies));
  const aligned = (t: BacktestSignal, key: "usdtd_chg_4h_pp" | "usdtd_chg_1h_pp") => {
    const v = t.features[key];
    return typeof v === "number" ? (t.direction === "long" ? -v : v) : null;
  };
  console.log(`Telegram ENTRY signals ${rows.length}, with USDT.D 4h change ${rows.filter((t) => aligned(t, "usdtd_chg_4h_pp") !== null).length}. Costs ${ENGINE_CONFIG.backtest.roundTripCostPct}% round trip.`);
  console.log(`\nALL\n${HEAD}\n${line("all", summarize(rows))}`);

  for (const key of ["usdtd_chg_4h_pp", "usdtd_chg_1h_pp"] as const) {
    const withV = rows.filter((t) => aligned(t, key) !== null);
    const q = quantiles(withV.map((t) => aligned(t, key)!), 5);
    console.log(`\n${key === "usdtd_chg_4h_pp" ? "4H" : "1H"} USDT.D CHANGE, ALIGNED WITH THE TRADE — quintiles (pp; + = in the trade's favour)\n${HEAD}`);
    const edges = [-Infinity, ...q, Infinity];
    for (let i = 0; i < 5; i++) {
      const lo = edges[i]!;
      const hi = edges[i + 1]!;
      const b = withV.filter((t) => aligned(t, key)! > lo && aligned(t, key)! <= hi);
      const name = `Q${i + 1} (${Number.isFinite(lo) ? lo.toFixed(3) : "−∞"} … ${Number.isFinite(hi) ? hi.toFixed(3) : "+∞"})`;
      console.log(line(name, summarize(b)));
      console.log(line("   1st half", summarize(b.filter((t) => t.createdAt < mid))));
      console.log(line("   2nd half", summarize(b.filter((t) => t.createdAt >= mid))));
    }
    for (const dir of ["long", "short"] as const) {
      const d = withV.filter((t) => t.direction === dir);
      const lo = d.filter((t) => aligned(t, key)! <= q[0]!);
      const hi = d.filter((t) => aligned(t, key)! > q[3]!);
      console.log(line(`${dir}: USDT.D strongly against (Q1)`, summarize(lo)));
      console.log(line(`${dir}: USDT.D strongly with (Q5)`, summarize(hi)));
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
