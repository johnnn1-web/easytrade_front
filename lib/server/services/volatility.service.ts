/**
 * Volatil coinlar ro'yxati (Binance USDT perp): kunlik ATR % bo'yicha saralangan, likvidlik filtri bilan.
 * Savdo uchun: volatil coin — katta harakat, lekin katta stop ham. Shuning uchun har bir coin uchun
 * "1% risk → pozitsiya hajmi" ham beriladi (SL = 1 kunlik ATR deb olinganda).
 */
import type { Candle } from "../types/index";
import { getAll24hrTickers, getCryptoFuturesSymbols, getKlines } from "./binance.service";
import { isScannableSymbol, runPool } from "./fq-scanner.service";

/** 24 soatlik hajm shundan kam bo'lsa — kirib-chiqish qiyin, ro'yxatga kirmaydi. */
export const MIN_QUOTE_VOLUME = 20_000_000;
/** Hajm bo'yicha shuncha nomzod tekshiriladi. */
const CANDIDATES = 120;
const CACHE_MS = 5 * 60_000;

export interface VolatileCoin {
  symbol: string;
  price: number;
  /** 24 soatlik o'zgarish, %. */
  change24h: number;
  /** 7 kunlik o'zgarish, %. */
  change7d: number;
  /** Oxirgi 24 soat high−low / low, %. */
  range24h: number;
  /** Kunlik ATR(14) / narx, %. */
  atrDaily: number;
  /** 1 soatlik ATR(14) / narx, %. */
  atrHour: number;
  /** Bugungi harakat kunlik ATR ga nisbatan (1 dan katta — odatdagidan faolroq). */
  activity: number;
  quoteVolume: number;
  trend: "up" | "down" | "flat";
  /** 1% risk, SL = 1 kunlik ATR bo'lsa: pozitsiya ≈ kapitalning shuncha foizi (notional). */
  positionPct: number;
}

export interface VolatilityResponse {
  updatedAt: string;
  minQuoteVolume: number;
  coins: VolatileCoin[];
}

/** ATR foizda: har shamning TR i o'z oldingi yopilishiga nisbatan (qulagan coinda eski narx foizni buzmasin). */
function atrPct(c: Candle[], len = 14): number {
  if (c.length < len + 1) return NaN;
  let atr = 0;
  for (let i = 1; i <= len; i++) atr += trPct(c, i);
  atr /= len;
  for (let i = len + 1; i < c.length; i++) atr = (atr * (len - 1) + trPct(c, i)) / len;
  return atr;
}

const trPct = (c: Candle[], i: number) =>
  (Math.max(c[i]!.high - c[i]!.low, Math.abs(c[i]!.high - c[i - 1]!.close), Math.abs(c[i]!.low - c[i - 1]!.close)) /
    c[i - 1]!.close) *
  100;

/** 7 kunda shundan ko'p qulagan coin — delisting / rug ehtimoli, ro'yxatga kirmaydi. */
export const MAX_WEEK_CRASH = -70;

function ema(values: number[], len: number): number {
  const k = 2 / (len + 1);
  return values.reduce((e, v, i) => (i === 0 ? v : v * k + e * (1 - k)), values[0] ?? NaN);
}

/** Sof hisob (test uchun): kunlik va soatlik shamlardan bitta coin ko'rsatkichlari. */
export function summarize(
  symbol: string,
  daily: Candle[],
  hourly: Candle[],
  quoteVolume: number,
  change24h: number,
): VolatileCoin | null {
  if (daily.length < 20 || hourly.length < 30) return null;
  const price = hourly.at(-1)!.close;
  const last24 = hourly.slice(-24);
  const hi = Math.max(...last24.map((c) => c.high));
  const lo = Math.min(...last24.map((c) => c.low));
  const atrDaily = atrPct(daily);
  const range24h = ((hi - lo) / lo) * 100;
  const weekAgo = daily.at(-8)?.close ?? daily[0]!.close;
  const e20 = ema(daily.map((c) => c.close), 20);
  const trend = price > e20 * 1.02 ? "up" : price < e20 * 0.98 ? "down" : "flat";
  const change7d = ((price - weekAgo) / weekAgo) * 100;
  if (change7d < MAX_WEEK_CRASH) return null;
  return {
    symbol,
    price,
    change24h,
    change7d,
    range24h,
    atrDaily,
    atrHour: atrPct(hourly),
    activity: atrDaily > 0 ? range24h / atrDaily : NaN,
    quoteVolume,
    trend,
    positionPct: atrDaily > 0 ? 100 / atrDaily : NaN,
  };
}

let cache: { at: number; data: VolatilityResponse } | null = null;

export async function getVolatileCoins(limit = 40): Promise<VolatilityResponse> {
  if (!cache || Date.now() - cache.at > CACHE_MS) {
    const [tickers, crypto] = await Promise.all([getAll24hrTickers("futures"), getCryptoFuturesSymbols()]);
    const candidates = tickers
      .filter((t) => isScannableSymbol(t.symbol) && crypto.has(t.symbol) && t.quoteVolume >= MIN_QUOTE_VOLUME)
      .sort((a, b) => b.quoteVolume - a.quoteVolume)
      .slice(0, CANDIDATES);
    const now = Date.now();
    const coins = await runPool(candidates, 8, async (t) => {
      try {
        const [daily, hourly] = await Promise.all([
          getKlines(t.symbol, "1d", 40, "futures"),
          getKlines(t.symbol, "1h", 60, "futures"),
        ]);
        // Kunlik: faqat yopilgan shamlar (bugungi chala sham ATR ni buzmasin).
        return summarize(t.symbol, daily.filter((c) => c.closeTime <= now), hourly, t.quoteVolume, t.priceChangePercent);
      } catch {
        return null;
      }
    });
    coins.sort((a, b) => b.atrDaily - a.atrDaily);
    cache = { at: Date.now(), data: { updatedAt: new Date().toISOString(), minQuoteVolume: MIN_QUOTE_VOLUME, coins } };
  }
  return { ...cache.data, coins: cache.data.coins.slice(0, limit) };
}
