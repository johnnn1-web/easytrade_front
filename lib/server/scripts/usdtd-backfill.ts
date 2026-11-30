/**
 * Backfill our own USDT.D history from FREE CoinGecko endpoints (no key):
 *
 *   npm run usdtd:backfill                 # 90 days hourly, top 40 coins, writes Mongo + .cache/backtest/usdtd.json
 *   npm run usdtd:backfill -- --coins 30 --no-db
 *
 * Total crypto market cap history needs a paid key, so it is approximated by Σ market caps of the top N coins
 * (stablecoins included). USDT.D ≈ USDT cap ÷ that sum, then scaled so the latest hour equals the real
 * /global value. Existing points (live ones especially) are never overwritten.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import mongoose from "mongoose";
import { CACHE_DIR } from "../backtest/live-strategies";
import { UsdtdPointModel } from "../models/UsdtdPoint";
import { approxDominance, hourly } from "../signal-engine/usdtd";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const N = Number(arg("coins") ?? 40);
const DAYS = 90; // CoinGecko free: hourly granularity up to 90 days
const noDb = process.argv.includes("--no-db");
const BASE = "https://api.coingecko.com/api/v3";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function get<T>(url: string): Promise<T> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (res.status === 429) {
      console.log("  rate limited, waiting 65s…");
      await sleep(65_000);
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url.replace(/\?.*/, "")}`);
    return (await res.json()) as T;
  }
  throw new Error(`gave up after rate limits: ${url.replace(/\?.*/, "")}`);
}

async function main(): Promise<void> {
  const top = await get<{ id: string; symbol: string; market_cap: number }[]>(`${BASE}/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=${N}&page=1`);
  const global = await get<{ data: { total_market_cap: { usd: number }; market_cap_percentage: { usdt: number } } }>(`${BASE}/global`);
  const totalNow = global.data.total_market_cap.usd;
  const realNow = global.data.market_cap_percentage.usdt;
  const coverage = top.reduce((s, c) => s + (c.market_cap ?? 0), 0) / totalNow;
  console.log(`Top ${top.length} coins cover ${(coverage * 100).toFixed(1)}% of total market cap. Real USDT.D now ${realNow.toFixed(3)}%.`);
  if (!top.some((c) => c.id === "tether")) throw new Error("tether not in the top list");

  const series = new Map<string, Map<number, number>>();
  for (const [i, c] of top.entries()) {
    const r = await get<{ market_caps: [number, number][] }>(`${BASE}/coins/${c.id}/market_chart?vs_currency=usd&days=${DAYS}`);
    const h = hourly(r.market_caps ?? []);
    series.set(c.id, h);
    console.log(`  ${String(i + 1).padStart(2)}/${top.length} ${c.symbol.toUpperCase().padEnd(6)} ${h.size} hours`);
    await sleep(6_500); // ~9 calls/min, inside the free limit
  }

  // Coins without (nearly) full history (new listings) are left out — they would create jumps.
  const usdt = series.get("tether")!;
  const full = [...series.entries()].filter(([, h]) => h.size >= usdt.size * 0.97);
  const dropped = top.filter((c) => !full.some(([id]) => id === c.id)).map((c) => c.symbol.toUpperCase());
  if (dropped.length) console.log(`Left out (short history): ${dropped.join(", ")}`);

  const raw = approxDominance(usdt, full.map(([, h]) => h));
  if (!raw.length) throw new Error("no overlapping hours");
  const scale = realNow / raw.at(-1)!.v;
  const samples = raw.map((s) => ({ t: s.t, v: Number((s.v * scale).toFixed(4)) }));
  const vs = samples.map((s) => s.v);
  console.log(`${samples.length} hourly points ${new Date(samples[0]!.t).toISOString().slice(0, 13)} → ${new Date(samples.at(-1)!.t).toISOString().slice(0, 13)}, scale ${scale.toFixed(4)}, range ${Math.min(...vs).toFixed(2)}–${Math.max(...vs).toFixed(2)}%`);

  await mkdir(CACHE_DIR, { recursive: true });
  const file = path.join(CACHE_DIR, "usdtd.json");
  await writeFile(file, JSON.stringify({ createdAt: Date.now(), coins: full.map(([id]) => id), scale, samples }));
  console.log(`Saved ${file}`);

  if (noDb) return;
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI not set (use --no-db or run with .env.local)");
  await mongoose.connect(uri);
  const res = await UsdtdPointModel.bulkWrite(
    samples.map((s) => ({ updateOne: { filter: { t: new Date(s.t) }, update: { $setOnInsert: { v: s.v, src: "approx" } }, upsert: true } })),
    { ordered: false },
  );
  console.log(`Mongo: ${res.upsertedCount} inserted, ${samples.length - res.upsertedCount} already there (kept).`);
  await mongoose.disconnect();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
