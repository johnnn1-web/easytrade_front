/**
 * Why do we lose? Loss types + trend-pullback shape factors + time-stop sweep.
 *
 *   npm run backtest:pullback
 *   npm run backtest:pullback -- --days 180 --symbols BTCUSDT,ETHUSDT
 *
 * 1. Loss types per primary strategy: instant (MFE < 0.3R — never went our way), gave_back (MFE ≥ 1R), slow.
 * 2. Trend pullback: shape factors (tp_deep, tp_struct_broken, tp_pb_heavy, …) with vs without, and
 *    depth / volume-ratio quintiles — both halves of the period, to see if an effect is stable.
 * 3. Time stop: every filled ENTRY plan is replayed with time-stop variants (afterMin × minMfeR).
 *    Book interactions are not re-run (an earlier exit could free a slot) — a close approximation.
 *
 * Raw engine (no risk layer), all ENTRY signals including silent strategies.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { replayPlan, runEngineBacktest, type BacktestSignal } from "../backtest/engine-backtest";
import { loadSymbolHistory, type SymbolHistory } from "../backtest/engine-data";
import { CACHE_DIR, CORE_20, loadCandles } from "../backtest/live-strategies";
import { ENGINE_CONFIG, type EngineConfig } from "../signal-engine/config";
import { isFinal, netR } from "../signal-engine/lifecycle";
import { factorStats, lossTypeBreakdown, summarize, type LossBucket, type StrategySummary } from "../signal-engine/stats";
import type { UsdtdSample } from "../signal-engine/usdtd";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const uniFile = path.join(CACHE_DIR, "universe40.txt");
const defaultSymbols = existsSync(uniFile) ? readFileSync(uniFile, "utf8").split(",") : CORE_20;
const symbols = (arg("symbols")?.split(",") ?? defaultSymbols).map((s) => s.trim().toUpperCase()).filter(Boolean);
const days = Number(arg("days") ?? 90);
const cfg = ENGINE_CONFIG;

const fmt = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : x === Infinity ? "∞" : "—");
const HEAD = `${"".padEnd(36)}${"sig".padStart(6)}${"closed".padStart(7)}${"win".padStart(7)}${"avgR".padStart(8)}${"sumR".padStart(8)}${"PF".padStart(6)}`;
const line = (name: string, s: StrategySummary) =>
  `${name.padEnd(36)}${String(s.signals).padStart(6)}${String(s.closed).padStart(7)}${`${fmt(s.winRate, 1)}%`.padStart(7)}${fmt(s.avgR, 3).padStart(8)}${fmt(s.totalR, 1).padStart(8)}${fmt(s.profitFactor).padStart(6)}`;

function quantiles(xs: number[], n: number): number[] {
  const s = [...xs].sort((a, b) => a - b);
  return Array.from({ length: n - 1 }, (_, i) => s[Math.floor(((i + 1) * s.length) / n)]!);
}

function lossCell(b: LossBucket, closed: number): string {
  return `${b.n} (${closed ? Math.round((b.n / closed) * 100) : 0}%) ${fmt(b.sumR, 1)}R`.padStart(20);
}

async function main(): Promise<void> {
  const end = Math.floor(Date.now() / 900_000) * 900_000;
  const start = end - days * 86_400_000;
  const mid = start + (end - start) / 2;
  const warmupMs = 260 * 4 * 3_600_000;
  console.log(`Pullback / loss-type backtest: ${symbols.length} symbols, ${days} days (${new Date(start).toISOString().slice(0, 10)} → ${new Date(end).toISOString().slice(0, 10)})`);

  const histories: SymbolHistory[] = [];
  for (const symbol of symbols) {
    try {
      histories.push(await loadSymbolHistory(symbol, start, end, warmupMs));
    } catch (error) {
      console.log(`  ${symbol} skipped (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  const btc1h = await loadCandles("BTCUSDT", "1h", start - warmupMs, end);
  const usdtdFile = path.join(CACHE_DIR, "usdtd.json");
  const usdtd = existsSync(usdtdFile) ? (JSON.parse(readFileSync(usdtdFile, "utf8")) as { samples: UsdtdSample[] }).samples : undefined;

  const t0 = Date.now();
  const result = runEngineBacktest(histories, btc1h, start, end, cfg, (pct) => process.stdout.write(`\r  simulating ${(pct * 100).toFixed(0)}%`), undefined, usdtd);
  console.log(`\r  simulated ${result.steps} steps in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  const entries = result.trades.filter((t) => t.kind === "entry");
  console.log(`ENTRY signals ${entries.length}. Costs ${cfg.backtest.roundTripCostPct}% round trip. 1st half < ${new Date(mid).toISOString().slice(0, 10)} ≤ 2nd half.`);

  // ── 1. Loss types ──
  console.log(`\n1) LOSS TYPES by primary strategy (instant: MFE < ${cfg.lossTypes.instantMfeR}R · gave_back: MFE ≥ ${cfg.lossTypes.gaveBackMfeR}R · slow: the rest)`);
  console.log(`${"".padEnd(22)}${"closed".padStart(7)}${"wins".padStart(16)}${"instant".padStart(20)}${"gave_back".padStart(20)}${"slow".padStart(20)}`);
  const lt = lossTypeBreakdown(entries, cfg.lossTypes);
  for (const [k, v] of Object.entries(lt).sort((a, b) => (a[0] === "all" ? -1 : b[0] === "all" ? 1 : b[1].closed - a[1].closed))) {
    console.log(`${k.padEnd(22)}${String(v.closed).padStart(7)}${`${v.wins} ${fmt(v.winR, 1)}R`.padStart(16)}${lossCell(v.instant, v.closed)}${lossCell(v.gave_back, v.closed)}${lossCell(v.slow, v.closed)}`);
  }
  const med = (b: LossBucket) => (b.medianMinutes === null ? "—" : `${Math.round(b.medianMinutes)}m`);
  console.log(`median fill→close (all): instant ${med(lt.all!.instant)}, gave_back ${med(lt.all!.gave_back)}, slow ${med(lt.all!.slow)}`);

  // ── 2. Trend pullback shape ──
  const tp = entries.filter((t) => t.primaryStrategy === "trend_pullback");
  const halves = (name: string, rows: BacktestSignal[]) => {
    console.log(line(name, summarize(rows)));
    console.log(line("   1st half", summarize(rows.filter((t) => t.createdAt < mid))));
    console.log(line("   2nd half", summarize(rows.filter((t) => t.createdAt >= mid))));
  };
  console.log(`\n2) TREND PULLBACK (primary) — shape factors\n${HEAD}`);
  halves("all trend_pullback", tp);
  for (const f of factorStats(tp, ["tp_"], 1)) {
    halves(`${f.factor} = true`, tp.filter((t) => t.features[f.factor] === true));
    halves(`${f.factor} = false`, tp.filter((t) => t.features[f.factor] === false));
  }
  for (const key of ["tp_pb_depth", "tp_pb_vol_ratio", "tp_pb_bars"] as const) {
    const withV = tp.filter((t) => typeof t.features[key] === "number");
    if (withV.length < 25) continue;
    const v = (t: BacktestSignal) => t.features[key] as number;
    const edges = [-Infinity, ...quantiles(withV.map(v), 5), Infinity];
    console.log(`\n${key} quintiles\n${HEAD}`);
    for (let i = 0; i < 5; i++) {
      const lo = edges[i]!;
      const hi = edges[i + 1]!;
      halves(`Q${i + 1} (${Number.isFinite(lo) ? lo.toFixed(2) : "−∞"} … ${Number.isFinite(hi) ? hi.toFixed(2) : "+∞"})`, withV.filter((t) => v(t) > lo && v(t) <= hi));
    }
  }
  // Instant-loss share by factor (is the factor catching reversals?)
  console.log(`\nInstant-loss share in trend_pullback (closed trades):`);
  for (const key of ["tp_deep", "tp_struct_broken", "tp_pb_heavy", "tp_engulf", "tp_break"]) {
    for (const val of [true, false]) {
      const rows = tp.filter((t) => t.features[key] === val && t.netR !== null && t.filledAt !== null);
      const inst = rows.filter((t) => t.netR! <= 0 && t.mfeR < cfg.lossTypes.instantMfeR).length;
      if (rows.length) console.log(`  ${`${key}=${val}`.padEnd(24)} ${String(rows.length).padStart(5)} closed, instant ${String(inst).padStart(4)} (${fmt((100 * inst) / rows.length, 0)}%)`);
    }
  }

  // ── 3. Time stop sweep ──
  const bySymbol = new Map(histories.map((h) => [h.symbol, h]));
  const filled = entries.filter((t) => t.plan && t.filledAt !== null);
  const replay = (c: EngineConfig): BacktestSignal[] =>
    filled.map((t) => {
      const st = replayPlan(t.plan!, bySymbol.get(t.symbol)!, c);
      return { ...t, status: st.status, netR: isFinal(st.status) ? netR(st) : null, filledAt: st.filledAt, closedAt: st.closedAt, tp1At: st.tp1At, mfeR: st.mfeR };
    });
  const base = replay(cfg);
  const drift = base.filter((t, i) => t.netR !== filled[i]!.netR).length;
  console.log(`\n3) TIME STOP SWEEP — replayed ${filled.length} filled entries (baseline replay mismatches: ${drift})`);
  const groups: [string, (t: BacktestSignal) => boolean][] = [
    ["all", () => true],
    ["trend_pullback", (t) => t.primaryStrategy === "trend_pullback"],
    ["liquidity_sweep", (t) => t.primaryStrategy === "liquidity_sweep"],
    ["others", (t) => t.primaryStrategy !== "trend_pullback" && t.primaryStrategy !== "liquidity_sweep"],
  ];
  const cell = (rows: BacktestSignal[]) => {
    const s = summarize(rows);
    const h1 = summarize(rows.filter((t) => t.createdAt < mid)).totalR;
    const h2 = summarize(rows.filter((t) => t.createdAt >= mid)).totalR;
    return `${fmt(s.totalR, 1)} (${fmt(h1, 0)}/${fmt(h2, 0)}) pf${fmt(s.profitFactor)}`.padStart(26);
  };
  console.log(`${"variant".padEnd(20)}${groups.map(([g]) => g.padStart(26)).join("")}`);
  console.log(`${"baseline".padEnd(20)}${groups.map(([, f]) => cell(base.filter(f))).join("")}`);
  for (const afterMin of [45, 90, 120, 180, 240, 360]) {
    for (const minMfeR of [0.3, 0.5, 0.75]) {
      const c: EngineConfig = { ...cfg, lifecycle: { ...cfg.lifecycle, timeStop: { enabled: true, afterMin, minMfeR, strategies: [] } } };
      const rows = replay(c);
      const stopped = rows.filter((t, i) => t.status === "timeout" && base[i]!.status !== "timeout").length;
      console.log(`${`${afterMin}m <${minMfeR}R`.padEnd(14)}${String(stopped).padStart(6)}${groups.map(([, f]) => cell(rows.filter(f))).join("")}`);
    }
  }
  console.log(`cells: total R (1st half / 2nd half) PF · 2nd column after the name = trades cut by the time stop`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
