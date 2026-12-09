/**
 * Swing 4H breakout backtest (lib/server/services/swing/engine.ts mantig'i bilan).
 *   npx tsx lib/server/scripts/swing-backtest.ts
 * 60 ta eski likvid perp (2022-01 dan beri savdoda): A = top 30, B = 31–60 (ikkinchi coin to'plami).
 * IS 2022-01..2024-06, OOS 2024-07..; xarajat 0.08%/tomon + haqiqiy funding.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import axios from "axios";
import type { Candle } from "../types/index";
import {
  SWING_CONFIG,
  atrSeries,
  costR,
  detectBreakout,
  emaSeries,
  openPosition,
  stepPosition,
  type SwingConfig,
  type SwingSide,
} from "../services/swing/engine";

const UNIVERSE =
  "BTCUSDT,ETHUSDT,SOLUSDT,ZECUSDT,XRPUSDT,DOGEUSDT,BNBUSDT,NEARUSDT,ADAUSDT,LINKUSDT,AVAXUSDT,UNIUSDT,BCHUSDT,FILUSDT,AAVEUSDT,LTCUSDT,DOTUSDT,XLMUSDT,DASHUSDT,XMRUSDT,TRXUSDT,AXSUSDT,1000SHIBUSDT,HBARUSDT,CRVUSDT,ETCUSDT,SANDUSDT,DUSKUSDT,ZENUSDT,ATOMUSDT,GALAUSDT,CHZUSDT,ONEUSDT,ALGOUSDT,ENJUSDT,ONTUSDT,COTIUSDT,IOSTUSDT,GTCUSDT,DYDXUSDT,RLCUSDT,ARUSDT,ZILUSDT,BATUSDT,TRBUSDT,ROSEUSDT,OGNUSDT,COMPUSDT,VETUSDT,ALICEUSDT,MANAUSDT,STORJUSDT,SNXUSDT,ENSUSDT,RUNEUSDT,PEOPLEUSDT,LPTUSDT,RSRUSDT,EGLDUSDT,KAVAUSDT".split(
    ",",
  );
const SET_A = new Set(UNIVERSE.slice(0, 30));
const START = Date.UTC(2022, 0, 1);
const OOS = Date.UTC(2024, 6, 1);
const CACHE = path.join(process.cwd(), ".cache", "research", "4h");
const H4 = 4 * 3_600_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function load4h(symbol: string): Promise<Candle[]> {
  const file = path.join(CACHE, `${symbol}.json`);
  try {
    return JSON.parse(await readFile(file, "utf8")) as Candle[];
  } catch {
    /* yuklaymiz */
  }
  const out: Candle[] = [];
  let cursor = START;
  const end = Date.now();
  while (cursor < end) {
    let page: [number, string, string, string, string, string, number, string][] = [];
    for (let a = 0; ; a++) {
      try {
        ({ data: page } = await axios.get("https://fapi.binance.com/fapi/v1/klines", {
          params: { symbol, interval: "4h", startTime: cursor, endTime: end, limit: 1500 },
          timeout: 20_000,
        }));
        break;
      } catch (e) {
        if (a >= 4) throw e;
        await sleep(3000 * (a + 1));
      }
    }
    if (!page.length) break;
    for (const k of page)
      out.push({ openTime: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[7], closeTime: k[6] });
    cursor = page.at(-1)![0] + H4;
    if (page.length < 1500) break;
  }
  const closed = out.filter((c) => c.closeTime <= end);
  await mkdir(CACHE, { recursive: true });
  await writeFile(file, JSON.stringify(closed));
  return closed;
}

async function loadFunding(symbol: string): Promise<{ t: number; r: number }[]> {
  try {
    return JSON.parse(await readFile(path.join(process.cwd(), ".cache", "research", "funding", `${symbol}.json`), "utf8"));
  } catch {
    return [];
  }
}

interface Trade {
  symbol: string;
  side: SwingSide;
  entryT: number;
  exitT: number;
  r: number;
  tp1: boolean;
}

function simulate(symbol: string, c: Candle[], funding: { t: number; r: number }[], cfg: SwingConfig): Trade[] {
  const atr = atrSeries(c, cfg.atrLen);
  const ema = emaSeries(c, cfg.trendEma);
  const trades: Trade[] = [];
  let pos: ReturnType<typeof openPosition> | null = null;
  let entryT = 0;
  for (let i = 0; i < c.length; i++) {
    if (pos) {
      const ev = stepPosition(pos, c[i]!, atr[i]!, cfg);
      const done = ev.find((e) => e.type === "stop");
      if (done && done.type === "stop") {
        const exitT = c[i]!.closeTime;
        // Funding: LONG musbat funding to'laydi. Notional ≈ kirish narxi × hajm, R ga o'tkazamiz.
        const risk = Math.abs(pos.entry - pos.initialStop) / pos.entry;
        let f = 0;
        for (const x of funding) if (x.t > entryT && x.t <= exitT) f += x.r;
        const fundR = ((pos.side === "LONG" ? -f : f) / risk) * 0.75; // o'rtacha ochiq ulush ~0.75
        trades.push({ symbol, side: pos.side, entryT, exitT, r: pos.realizedR - costR(pos, cfg) + fundR, tp1: pos.tp1Hit });
        pos = null;
      }
      continue;
    }
    const e = detectBreakout(c, i, atr, ema, cfg);
    if (e) {
      pos = openPosition(e);
      entryT = c[i]!.closeTime;
    }
  }
  return trades;
}

/** Portfel: maxOpen chegarasi (kirish vaqti bo'yicha), keyin chiqish tartibida equity. */
function portfolio(all: Trade[], maxOpen: number): Trade[] {
  const sorted = [...all].sort((a, b) => a.entryT - b.entryT);
  const open: Trade[] = [];
  const taken: Trade[] = [];
  for (const t of sorted) {
    for (let k = open.length - 1; k >= 0; k--) if (open[k]!.exitT <= t.entryT) open.splice(k, 1);
    if (open.length >= maxOpen) continue;
    open.push(t);
    taken.push(t);
  }
  return taken;
}

function stats(ts: Trade[]) {
  const s = [...ts].sort((a, b) => a.exitT - b.exitT);
  let eq = 0;
  let peak = 0;
  let dd = 0;
  let gw = 0;
  let gl = 0;
  for (const t of s) {
    eq += t.r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
    if (t.r > 0) gw += t.r;
    else gl -= t.r;
  }
  return {
    n: s.length,
    wr: s.length ? (s.filter((t) => t.r > 0).length / s.length) * 100 : 0,
    avg: s.length ? eq / s.length : 0,
    total: eq,
    pf: gl ? gw / gl : 0,
    dd,
  };
}

async function main() {
  const data: { symbol: string; c: Candle[]; f: { t: number; r: number }[] }[] = [];
  for (const s of UNIVERSE) {
    try {
      data.push({ symbol: s, c: await load4h(s), f: await loadFunding(s) });
    } catch (e) {
      console.log(s, "ERR", (e as Error).message);
    }
  }
  console.log(`coinlar: ${data.length}, BTC 4H: ${data[0]!.c.length} sham`);

  const variants: [string, Partial<SwingConfig>][] = [];
  const mode = process.argv[2] ?? "grid";
  if (mode === "grid") {
    for (const lookbackBars of [42, 84])
      for (const [slAtr, trailAtr] of [[3, 3], [3, 4], [3, 5], [4, 4]] as const)
        for (const minVolRatio of [0, 1.5, 2])
          for (const maxRangeAtr of [0, 8])
            variants.push([
              `L${lookbackBars} sl${slAtr} tr${trailAtr} vol${minVolRatio} sq${maxRangeAtr}`,
              { lookbackBars, slAtr, trailAtr, minVolRatio, maxRangeAtr },
            ]);
  } else {
    variants.push([mode, JSON.parse(process.argv[3] ?? "{}") as Partial<SwingConfig>]);
  }

  const avg = (ts: Trade[]) => stats(ts).avg;
  const sgn = (x: number, d = 3) => `${x >= 0 ? "+" : ""}${x.toFixed(d)}`;
  console.log("variant                         | portfel total  PF   DD  | A-IS   A-OOS  B-IS   B-OOS | L/S avg | yillar");
  for (const [name, over] of variants) {
    const cfg = { ...SWING_CONFIG, ...over };
    const raw = data.flatMap((d) => simulate(d.symbol, d.c, d.f, cfg));
    const pf = portfolio(raw, cfg.maxOpen);
    const isA = (t: Trade) => SET_A.has(t.symbol);
    const P = stats(pf);
    const years = [2022, 2023, 2024, 2025, 2026].map((y) => sgn(stats(pf.filter((t) => new Date(t.entryT).getUTCFullYear() === y)).total, 0));
    console.log(
      `${name.padEnd(32)}| n${String(P.n).padStart(4)} ${sgn(P.total, 0).padStart(5)}R ${P.pf.toFixed(2)} ${P.dd.toFixed(0).padStart(3)} | ` +
        [
          raw.filter((t) => isA(t) && t.entryT < OOS),
          raw.filter((t) => isA(t) && t.entryT >= OOS),
          raw.filter((t) => !isA(t) && t.entryT < OOS),
          raw.filter((t) => !isA(t) && t.entryT >= OOS),
        ]
          .map((x) => sgn(avg(x)))
          .join(" ") +
        ` | ${sgn(avg(raw.filter((t) => t.side === "LONG")), 2)}/${sgn(avg(raw.filter((t) => t.side === "SHORT")), 2)} | ${years.join(" ")}`,
    );
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
