/**
 * Historical data for the engine backtest, cached under .cache/backtest/.
 *   - klines 4h / 1h / 15m / 5m (with taker buy volume → CVD) via the shared `loadCandles` cache
 *   - funding settlements via /fapi/v1/fundingRate
 *   - open interest (5m) from data.binance.vision daily "metrics" archives — the REST endpoint
 *     only keeps 30 days, the archive goes back years
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { getFundingRateRange, getKlinesRange } from "../services/binance.service";
import { spotSymbol } from "../signal-engine/spotflow";
import type { PositioningPoint } from "../signal-engine/positioning";
import type { OiPoint } from "../signal-engine/types";
import { CACHE_DIR, loadCandles } from "./live-strategies";
import type { Candle } from "../types/index";

const DAY_MS = 86_400_000;

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T;
  } catch {
    return null;
  }
}

async function writeJson(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data));
}

/** Extracts the first file of a zip archive (central-directory based, handles data descriptors). */
export function unzipFirst(buf: Buffer): Buffer {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("zip: end of central directory not found");
  const cd = buf.readUInt32LE(eocd + 16);
  if (buf.readUInt32LE(cd) !== 0x02014b50) throw new Error("zip: bad central directory");
  const method = buf.readUInt16LE(cd + 10);
  const compSize = buf.readUInt32LE(cd + 20);
  const localOffset = buf.readUInt32LE(cd + 42);
  const nameLen = buf.readUInt16LE(localOffset + 26);
  const extraLen = buf.readUInt16LE(localOffset + 28);
  const start = localOffset + 30 + nameLen + extraLen;
  const data = buf.subarray(start, start + compSize);
  if (method === 0) return Buffer.from(data);
  if (method === 8) return inflateRawSync(data);
  throw new Error(`zip: unsupported method ${method}`);
}

function parseMetricsCsv(text: string): OiPoint[] {
  const out: OiPoint[] = [];
  for (const line of text.split("\n").slice(1)) {
    const cols = line.split(",");
    if (cols.length < 3) continue;
    const time = Date.parse(`${cols[0]!.replace(" ", "T")}Z`);
    const oi = Number(cols[2]);
    if (Number.isFinite(time) && Number.isFinite(oi)) out.push({ time, oi });
  }
  return out;
}

async function fetchMetricsDay(symbol: string, day: number): Promise<OiPoint[] | null> {
  const date = new Date(day).toISOString().slice(0, 10);
  const url = `https://data.binance.vision/data/futures/um/daily/metrics/${symbol}/${symbol}-metrics-${date}.zip`;
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (res.status === 404) return null; // listed later / archive not published yet
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return parseMetricsCsv(unzipFirst(Buffer.from(await res.arrayBuffer())).toString("utf8"));
}

/** 5m OI points between start and end, cached per symbol (missing days are retried next run). */
export async function loadOpenInterest(symbol: string, start: number, end: number): Promise<OiPoint[]> {
  const file = path.join(CACHE_DIR, "oi", `${symbol}.json`);
  const cache = (await readJson<{ days: Record<string, OiPoint[]> }>(file)) ?? { days: {} };
  const firstDay = Math.floor(start / DAY_MS) * DAY_MS;
  // The archive publishes with ~1 day delay.
  const lastDay = Math.floor((end - DAY_MS) / DAY_MS) * DAY_MS;
  const missing: number[] = [];
  for (let d = firstDay; d <= lastDay; d += DAY_MS) if (!cache.days[d]) missing.push(d);

  let changed = false;
  for (let i = 0; i < missing.length; i += 8) {
    const batch = missing.slice(i, i + 8);
    const results = await Promise.all(batch.map((d) => fetchMetricsDay(symbol, d).catch(() => null)));
    batch.forEach((d, k) => {
      const points = results[k];
      if (points) {
        cache.days[d] = points;
        changed = true;
      }
    });
  }
  if (changed) await writeJson(file, cache);

  return Object.values(cache.days)
    .flat()
    .filter((p) => p.time >= start && p.time <= end)
    .sort((a, b) => a.time - b.time);
}

function num(x: string | undefined): number | null {
  const v = Number(x);
  return x !== undefined && x !== "" && Number.isFinite(v) ? v : null;
}

/** Metrics CSV → positioning: sum_toptrader = top-trader POSITION ratio, count_long_short = global ACCOUNT ratio, sum_taker = taker buy/sell. */
function parsePositioningCsv(text: string): PositioningPoint[] {
  const lines = text.split("\n");
  const head = (lines[0] ?? "").split(",");
  const col = (name: string) => head.indexOf(name);
  const iTop = col("sum_toptrader_long_short_ratio");
  const iGlobal = col("count_long_short_ratio");
  const iTaker = col("sum_taker_long_short_vol_ratio");
  const out: PositioningPoint[] = [];
  for (const line of lines.slice(1)) {
    const c = line.split(",");
    if (c.length < 3) continue;
    const time = Date.parse(`${c[0]!.replace(" ", "T")}Z`);
    if (!Number.isFinite(time)) continue;
    out.push({ time, topPos: num(c[iTop]), globalAcc: num(c[iGlobal]), taker: num(c[iTaker]) });
  }
  return out;
}

/** 5m positioning points from the daily metrics archive, cached per symbol under .cache/backtest/positioning/. */
export async function loadPositioningHistory(symbol: string, start: number, end: number): Promise<PositioningPoint[]> {
  const file = path.join(CACHE_DIR, "positioning", `${symbol}.json`);
  const cache = (await readJson<{ days: Record<string, PositioningPoint[]> }>(file)) ?? { days: {} };
  const firstDay = Math.floor(start / DAY_MS) * DAY_MS;
  const lastDay = Math.floor((end - DAY_MS) / DAY_MS) * DAY_MS;
  const missing: number[] = [];
  for (let d = firstDay; d <= lastDay; d += DAY_MS) if (!cache.days[d]) missing.push(d);
  let changed = false;
  for (let i = 0; i < missing.length; i += 8) {
    const batch = missing.slice(i, i + 8);
    const results = await Promise.all(
      batch.map(async (d) => {
        const date = new Date(d).toISOString().slice(0, 10);
        const url = `https://data.binance.vision/data/futures/um/daily/metrics/${symbol}/${symbol}-metrics-${date}.zip`;
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
          if (!res.ok) return null;
          return parsePositioningCsv(unzipFirst(Buffer.from(await res.arrayBuffer())).toString("utf8"));
        } catch {
          return null;
        }
      }),
    );
    batch.forEach((d, k) => {
      if (results[k]) {
        cache.days[d] = results[k]!;
        changed = true;
      }
    });
  }
  if (changed) await writeJson(file, cache);
  return Object.values(cache.days)
    .flat()
    .filter((p) => p.time >= start && p.time <= end)
    .sort((a, b) => a.time - b.time);
}

const SPOT_STEP: Record<string, number> = { "15m": 900_000, "1h": 3_600_000 };

/**
 * Spot klines for a futures symbol's spot pair (1000PEPEUSDT → PEPEUSDT), cached under
 * .cache/backtest/spot/. A coin without a spot pair is cached as { none: true } → [].
 */
export async function loadSpotCandles(futuresSymbol: string, interval: "15m" | "1h", start: number, end: number): Promise<Candle[]> {
  const symbol = spotSymbol(futuresSymbol);
  const file = path.join(CACHE_DIR, "spot", `${symbol}-${interval}.json`);
  const cached = await readJson<{ none?: boolean; candles?: Candle[] }>(file);
  if (cached?.none) return [];
  const step = SPOT_STEP[interval]!;
  const have = cached?.candles && cached.candles.length && cached.candles[0]!.openTime <= start + step ? cached.candles : [];
  const out = [...have];
  let cursor = have.length ? have.at(-1)!.openTime + step : start;
  while (cursor < end - step) {
    let page: Candle[];
    try {
      page = await getKlinesRange(symbol, interval, cursor, end, "spot");
    } catch (error) {
      if (!out.length && /invalid symbol|400|topilmadi/i.test(error instanceof Error ? error.message : String(error))) {
        await writeJson(file, { none: true });
        return [];
      }
      throw error;
    }
    if (!page.length) break;
    out.push(...page);
    cursor = page.at(-1)!.openTime + step;
    if (page.length < 1000) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  const closed = out.filter((c) => c.closeTime <= Date.now());
  if (closed.length !== (cached?.candles?.length ?? -1)) await writeJson(file, { candles: closed });
  return closed.filter((c) => c.openTime >= start);
}

export async function loadFundingHistory(symbol: string, start: number, end: number): Promise<{ time: number; rate: number }[]> {
  const file = path.join(CACHE_DIR, "funding", `${symbol}.json`);
  const cached = (await readJson<{ time: number; rate: number }[]>(file)) ?? [];
  const out = [...cached];
  let cursor = out.length && out[0]!.time <= start + 8 * 3_600_000 ? out.at(-1)!.time + 1 : start;
  if (cursor === start) out.length = 0;
  while (cursor < end) {
    const page = await getFundingRateRange(symbol, cursor, end);
    if (!page.length) break;
    out.push(...page.map((p) => ({ time: p.fundingTime, rate: p.rate })));
    cursor = page.at(-1)!.fundingTime + 1;
    if (page.length < 1000) break;
  }
  if (out.length !== cached.length) await writeJson(file, out);
  return out.filter((p) => p.time <= end);
}

export interface SymbolHistory {
  symbol: string;
  c4h: Candle[];
  c1h: Candle[];
  c15m: Candle[];
  c5m: Candle[];
  oi: OiPoint[];
  funding: { time: number; rate: number }[];
  /** A5 positioning (5m), loaded only when requested (`withPositioning`). */
  positioning?: PositioningPoint[];
  /** A4 spot klines of the same coin (`withSpot`); empty = no spot pair. */
  spot15m?: Candle[];
  spot1h?: Candle[];
}

export async function loadSymbolHistory(
  symbol: string,
  start: number,
  end: number,
  warmupMs: number,
  opts: { withPositioning?: boolean; withSpot?: boolean } = {},
): Promise<SymbolHistory> {
  const from = start - warmupMs;
  const [c4h, c1h, c15m] = [
    await loadCandles(symbol, "4h", from, end),
    await loadCandles(symbol, "1h", from, end),
    await loadCandles(symbol, "15m", from, end),
  ];
  const c5m = await loadCandles(symbol, "5m", start - DAY_MS, end);
  const oi = await loadOpenInterest(symbol, start - 2 * DAY_MS, end);
  const funding = await loadFundingHistory(symbol, start - 7 * DAY_MS, end);
  // 30-day ranking window → load 31 days before the start.
  const positioning = opts.withPositioning ? await loadPositioningHistory(symbol, start - 31 * DAY_MS, end) : undefined;
  let spot15m: Candle[] | undefined;
  let spot1h: Candle[] | undefined;
  if (opts.withSpot) {
    spot1h = await loadSpotCandles(symbol, "1h", from, end).catch(() => []);
    spot15m = spot1h.length ? await loadSpotCandles(symbol, "15m", start - DAY_MS, end).catch(() => []) : [];
  }
  return { symbol, c4h, c1h, c15m, c5m, oi, funding, positioning, spot15m, spot1h };
}
