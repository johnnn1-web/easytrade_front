/**
 * Does the chart analyst help? — measures every `an_*` feature on real engine signals.
 *
 *   npm run backtest:analyst
 *   npm run backtest:analyst -- --days 180 --symbols BTCUSDT,ETHUSDT,SOLUSDT
 *   npm run backtest:analyst -- --end 2026-12-01T16:00:00Z     (fixed end = reproducible, cache only)
 *   npm run backtest:analyst -- --gate h1                       (real run with the 1H-structure gate on)
 *   npm run backtest:analyst -- --gate h1,choch4h,align:-40     (gates combined)
 *   npm run backtest:analyst -- --set strategies.trend_pullback.adxMin=30   (any config value)
 *   npm run backtest:analyst -- --gate off                      (force all gates off)
 *   npm run backtest:analyst -- --disable pre_pump,breakout_retest  (turn strategies off for this run)
 *   npm run backtest:analyst -- --json trades.json              (also save every ENTRY row for your own analysis)
 *
 * Raw engine (no risk layer), all ENTRY signals including silent strategies. The analyst is measure-only by
 * default (points 0, gate off), so ONE engine run gives the baseline, and every table below is a split of it:
 *
 *   1) every boolean an_* flag: with vs without
 *   2) an_align buckets (bias × direction: + = trade with the chart)
 *   3) per primary strategy: with / neutral / against the bias
 *   4) phase × alignment, 5) location (direction-adjusted premium/discount) and stretch quintiles, 6) OI × price
 *   7) gate simulation: drop signals with an_align < X (post-hoc — an earlier rejection could free a cooldown
 *      or an hourly slot, which is not re-simulated; the real gate run is `--gate X`)
 *
 * Every row is shown for the whole period AND its two halves: a weight is only worth setting when the
 * effect has the same sign in both halves.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { runEngineBacktest, type BacktestSignal } from "../backtest/engine-backtest";
import { loadSymbolHistory, type SymbolHistory } from "../backtest/engine-data";
import { CACHE_DIR, CORE_20, loadCandles } from "../backtest/live-strategies";
import { ENGINE_CONFIG, type EngineConfig } from "../signal-engine/config";
import { summarize, type StrategySummary } from "../signal-engine/stats";
import type { UsdtdSample } from "../signal-engine/usdtd";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const uniFile = path.join(CACHE_DIR, "universe40.txt");
const defaultSymbols = existsSync(uniFile) ? readFileSync(uniFile, "utf8").split(",") : CORE_20;
const symbols = (arg("symbols")?.split(",") ?? defaultSymbols).map((s) => s.trim().toUpperCase()).filter(Boolean);
const days = Number(arg("days") ?? 180);
const gateArg = arg("gate");
function gateConfig(spec: string | undefined): EngineConfig {
  if (spec === undefined) return ENGINE_CONFIG;
  const parts = spec.split(",").map((x) => x.trim());
  const off = parts.includes("off");
  const align = parts.find((p) => p.startsWith("align:"));
  return {
    ...ENGINE_CONFIG,
    analyst: {
      ...ENGINE_CONFIG.analyst,
      gate: {
        ...ENGINE_CONFIG.analyst.gate,
        enabled: !off,
        h1Against: !off && parts.includes("h1"),
        chochWith4h: !off && parts.includes("choch4h"),
        minAlign: !off && align ? Number(align.slice(6)) : null,
      },
    },
  };
}
function withDisabled(c: EngineConfig, spec: string | undefined): EngineConfig {
  if (!spec) return c;
  const off = new Set(spec.split(",").map((x) => x.trim()));
  const strategies = Object.fromEntries(
    Object.entries(c.strategies).map(([k, v]) => [k, off.has(k) ? { ...v, enabled: false } : v]),
  ) as EngineConfig["strategies"];
  return { ...c, strategies };
}
/** --set strategies.trend_pullback.adxMin=30 (repeatable via commas: a.b=1,c.d=true) */
function withSets(c: EngineConfig, spec: string | undefined): EngineConfig {
  if (!spec) return c;
  const out = structuredClone(c) as unknown as Record<string, unknown>;
  for (const pair of spec.split(",")) {
    const [key, raw] = pair.split("=");
    const pathParts = key!.trim().split(".");
    let node = out;
    for (const p of pathParts.slice(0, -1)) node = node[p] as Record<string, unknown>;
    node[pathParts.at(-1)!] = raw === "true" ? true : raw === "false" ? false : Number.isFinite(Number(raw)) ? Number(raw) : raw;
  }
  return out as unknown as EngineConfig;
}
const cfg: EngineConfig = withSets(withDisabled(gateConfig(gateArg), arg("disable")), arg("set"));

const fmt = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : x === Infinity ? "∞" : "—");
const cell = (s: StrategySummary) => `${String(s.closed).padStart(5)} ${fmt(s.winRate, 0).padStart(3)}% ${fmt(s.avgR, 3).padStart(7)} ${fmt(s.totalR, 1).padStart(7)} ${fmt(s.profitFactor).padStart(5)}`;
const HEAD = `${"".padEnd(34)}${"│ all: n  win    avgR    sumR    PF".padEnd(38)}${"│ 1st half".padEnd(38)}${"│ 2nd half"}`;

let MID = 0;
function row(name: string, rows: BacktestSignal[]): string {
  return `${name.padEnd(34)}│ ${cell(summarize(rows))} │ ${cell(summarize(rows.filter((t) => t.createdAt < MID)))} │ ${cell(summarize(rows.filter((t) => t.createdAt >= MID)))}`;
}

function quantiles(xs: number[], n: number): number[] {
  const s = [...xs].sort((a, b) => a - b);
  return Array.from({ length: n - 1 }, (_, i) => s[Math.floor(((i + 1) * s.length) / n)]!);
}

const numF = (t: BacktestSignal, k: string): number | null => (typeof t.features[k] === "number" && Number.isFinite(t.features[k] as number) ? (t.features[k] as number) : null);
const dirS = (t: BacktestSignal) => (t.direction === "long" ? 1 : -1);

function quintileTable(title: string, rows: BacktestSignal[], value: (t: BacktestSignal) => number | null): void {
  const withV = rows.filter((t) => value(t) !== null);
  if (withV.length < 50) return;
  const edges = [-Infinity, ...quantiles(withV.map((t) => value(t)!), 5), Infinity];
  console.log(`\n${title}\n${HEAD}`);
  for (let i = 0; i < 5; i++) {
    const lo = edges[i]!;
    const hi = edges[i + 1]!;
    console.log(row(`Q${i + 1} (${Number.isFinite(lo) ? lo.toFixed(2) : "−∞"} … ${Number.isFinite(hi) ? hi.toFixed(2) : "+∞"})`, withV.filter((t) => value(t)! > lo && value(t)! <= hi)));
  }
}

async function main(): Promise<void> {
  const endArg = arg("end");
  const end = Math.floor((endArg ? Date.parse(endArg) : Date.now()) / 900_000) * 900_000;
  const start = end - days * 86_400_000;
  MID = start + (end - start) / 2;
  const warmupMs = 260 * 4 * 3_600_000;
  console.log(`Chart analyst backtest: ${symbols.length} symbols, ${days} days (${new Date(start).toISOString().slice(0, 10)} → ${new Date(end).toISOString().slice(0, 10)})${cfg.analyst.gate.enabled ? ` · GATE ON (h1Against ${cfg.analyst.gate.h1Against}, chochWith4h ${cfg.analyst.gate.chochWith4h}, minAlign ${cfg.analyst.gate.minAlign})` : " · gate off"}`);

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
  const read = entries.filter((t) => typeof t.features.an_bias === "number");
  const jsonOut = arg("json");
  if (jsonOut) {
    writeFileSync(jsonOut, JSON.stringify(entries.map(({ plan: _plan, ...t }) => t)));
    console.log(`saved ${entries.length} ENTRY rows → ${jsonOut}`);
  }
  console.log(`ENTRY signals ${entries.length} (${read.length} with a chart read). Costs ${cfg.backtest.roundTripCostPct}% round trip. Halves split at ${new Date(MID).toISOString().slice(0, 10)}.`);
  console.log(`Decisions: ${Object.entries(result.decisions).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  console.log(`cells: closed trades · win% · avg R · total R · profit factor\n\n${HEAD}`);
  console.log(row("ALL entries", entries));

  // 1) Boolean flags
  console.log(`\n1) FLAGS — with (=true) vs without (=false)\n${HEAD}`);
  const flags = [...new Set(read.flatMap((t) => Object.keys(t.features).filter((k) => k.startsWith("an_") && typeof t.features[k] === "boolean")))].sort();
  for (const k of flags) {
    console.log(row(`${k} = true`, read.filter((t) => t.features[k] === true)));
    console.log(row(`${k} = false`, read.filter((t) => t.features[k] === false)));
  }

  // 2) Alignment buckets
  console.log(`\n2) an_align = bias × direction (+ with the chart, − against)\n${HEAD}`);
  const buckets: [string, number, number][] = [
    ["≤ −60 strong against", -Infinity, -60],
    ["−60 … −30 against", -60, -30],
    ["−30 … 0 weak against", -30, 0],
    ["0 … 30 weak with", 0, 30],
    ["30 … 60 with", 30, 60],
    ["≥ 60 strong with", 60, Infinity],
  ];
  const align = (t: BacktestSignal) => numF(t, "an_align");
  for (const [name, lo, hi] of buckets) console.log(row(name, read.filter((t) => align(t) !== null && align(t)! > lo && align(t)! <= hi)));

  // 3) Per primary strategy
  console.log(`\n3) PER PRIMARY STRATEGY × alignment (|an_align| ≥ ${cfg.analyst.alignThreshold})\n${HEAD}`);
  const strategies = [...new Set(read.map((t) => t.primaryStrategy))].sort();
  for (const s of strategies) {
    const mine = read.filter((t) => t.primaryStrategy === s);
    console.log(row(`${s}`, mine));
    console.log(row("   with", mine.filter((t) => t.features.an_with === true)));
    console.log(row("   neutral", mine.filter((t) => t.features.an_with !== true && t.features.an_against !== true)));
    console.log(row("   against", mine.filter((t) => t.features.an_against === true)));
  }

  // 4) Phase × alignment
  console.log(`\n4) PHASE × alignment\n${HEAD}`);
  for (const ph of ["impulse", "pullback", "extended", "reversal", "range"]) {
    const mine = read.filter((t) => t.features.an_phase === ph);
    if (!mine.length) continue;
    console.log(row(ph, mine));
    console.log(row("   with bias", mine.filter((t) => (align(t) ?? 0) > 0)));
    console.log(row("   against bias", mine.filter((t) => (align(t) ?? 0) < 0)));
  }

  // 5) Location and stretch (direction-adjusted: high = expensive for the trade / stretched in its direction)
  quintileTable("5a) LOCATION — trade-adjusted range position (long: pd4h, short: 1 − pd4h; 1 = buying the top / selling the bottom)", read, (t) => {
    const pd = numF(t, "an_pd4h");
    return pd === null ? null : dirS(t) === 1 ? pd : 1 - pd;
  });
  quintileTable("5b) STRETCH — (price − EMA50 4H) / ATR 4H in the trade direction", read, (t) => {
    const e = numF(t, "an_ext4h");
    return e === null ? null : dirS(t) * e;
  });
  quintileTable("5c) STRETCH — (price − EMA20 1H) / ATR 1H in the trade direction", read, (t) => {
    const e = numF(t, "an_ext1h");
    return e === null ? null : dirS(t) * e;
  });

  // 6) OI × price (4h), seen from the trade
  console.log(`\n6) OI × PRICE (4h) from the trade's side\n${HEAD}`);
  const side = (t: BacktestSignal) => {
    const q = t.features.an_oi_quad_4h;
    const long = t.direction === "long";
    if (q === "unknown" || q === undefined) return "unknown";
    if (q === (long ? "new_longs" : "new_shorts")) return "fresh money WITH trade";
    if (q === (long ? "short_covering" : "long_liquidation")) return "covering WITH trade";
    if (q === (long ? "new_shorts" : "new_longs")) return "fresh money AGAINST";
    if (q === (long ? "long_liquidation" : "short_covering")) return "covering AGAINST";
    return String(q);
  };
  for (const k of [...new Set(read.map(side))].sort()) console.log(row(k, read.filter((t) => side(t) === k)));

  // 7) Gate simulation
  console.log(`\n7) GATE SIMULATION — keep an_align ≥ X (post-hoc; trades without a read are kept)\n${HEAD}`);
  console.log(row("no gate", entries));
  for (const x of [-80, -60, -40, -20, 0, 20]) {
    const keep = entries.filter((t) => align(t) === null || align(t)! >= x);
    const drop = entries.filter((t) => align(t) !== null && align(t)! < x);
    console.log(row(`keep ≥ ${x}`, keep));
    console.log(row(`   dropped (< ${x})`, drop));
  }
  console.log(`\nRule of thumb: set a point / gate only when the row beats its complement in BOTH halves with ≥ ${cfg.factorStats.minSignals} trades per side.`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
