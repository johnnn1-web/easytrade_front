import { env } from "../config/env";
import { CarryBasket } from "../models/CarryBasket";
import { getAll24hrTickers, getCryptoFuturesSymbols, getFundingRateRange, getKlines } from "./binance.service";
import {
  CARRY_CONFIG,
  buildCarryBasket,
  carryPeriodStart,
  carryResult,
  turnoverCost,
  type CarryBasketPlan,
  type CarrySeries,
} from "./carry/engine";
import { isScannableSymbol, runPool } from "./fq-scanner.service";
import { isTelegramConfigured, sendTelegramMessage } from "./telegram.service";

/** 30 kunlik hajm bo'yicha top N ni topish uchun 24 soatlik hajm bo'yicha shuncha nomzod olinadi. */
const PREFILTER = 120;
/** minAgeDays (730) ni tekshirish uchun yetarli kunlik sham. */
const DAILY_LIMIT = 1000;

const pair = (symbol: string) => (symbol.endsWith("USDT") ? symbol.slice(0, -4) : symbol);
const pct = (x: number, d = 2) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(d)}%`;

async function fundingSince(symbol: string, start: number, end: number): Promise<number> {
  const rows = await getFundingRateRange(symbol, start, end);
  return rows.reduce((a, r) => a + r.rate, 0);
}

async function loadSeries(now: number): Promise<CarrySeries[]> {
  const [tickers, crypto] = await Promise.all([getAll24hrTickers("futures"), getCryptoFuturesSymbols()]);
  const candidates = tickers
    .filter((t) => isScannableSymbol(t.symbol) && crypto.has(t.symbol))
    .sort((a, b) => b.quoteVolume - a.quoteVolume)
    .slice(0, PREFILTER);
  const lookbackStart = now - CARRY_CONFIG.lookbackDays * 86_400_000;
  const rows = await runPool(candidates, 8, async (t) => {
    try {
      const candles = (await getKlines(t.symbol, "1d", DAILY_LIMIT, "futures")).filter((c) => c.closeTime <= now);
      if (candles.length < CARRY_CONFIG.minAgeDays) return null;
      const recent = candles.slice(-30);
      return {
        symbol: t.symbol,
        price: candles.at(-1)!.close,
        ageDays: candles.length,
        avgDollarVolume: recent.reduce((a, c) => a + c.close * c.volume, 0) / recent.length,
        fundingSum: await fundingSince(t.symbol, lookbackStart, now),
      } satisfies CarrySeries;
    } catch {
      return null;
    }
  });
  return rows.filter((r): r is CarrySeries => r !== null);
}

interface ClosedSummary {
  pricePct: number;
  fundingPct: number;
  costPct: number;
  netPct: number;
  totalNetPct: number;
  closedCount: number;
}

function buildMessage(basket: CarryBasketPlan, next: Date, closed: ClosedSummary | null): string {
  const list = (legs: CarryBasketPlan["longs"]) =>
    legs.map((l) => `${pair(l.symbol)} <i>(${pct(l.fundingSum, 3)})</i>`).join(", ");
  const perCoin = basket.longs[0] ? (basket.longs[0].weight * 100).toFixed(1) : "0";
  const lines = [
    `💰 <b>Funding Carry savati</b> · 📄 PAPER`,
    `<i>Market-neutral: 50% long / 50% short · har coin ${perCoin}% kapital · keyingi yangilanish ${next.toISOString().slice(0, 10)} 00:15 UTC</i>`,
    "",
    `G'oya: 7 kunlik funding eng YUQORI coinlar (olomon long) — SHORT, eng PAST — LONG. Qavsda: 7 kunlik funding.`,
    "",
    `🟢 <b>LONG (${basket.longs.length})</b>: ${list(basket.longs)}`,
    `🔴 <b>SHORT (${basket.shorts.length})</b>: ${list(basket.shorts)}`,
  ];
  if (closed) {
    lines.push(
      "",
      `<b>O'tgan savat natijasi</b>: narx ${pct(closed.pricePct)} · funding ${pct(closed.fundingPct)} · xarajat ${pct(-closed.costPct)} → <b>${pct(closed.netPct)}</b>`,
      `Jami (${closed.closedCount} savat): <b>${pct(closed.totalNetPct)}</b>`,
    );
  }
  lines.push(
    "",
    `⚠️ Faqat butun savat sifatida ishlaydi (stop-loss yo'q, har 3 kunda to'liq yangilanadi). Backtest 2022–2026: OOS Sharpe ~1.9, lekin hozircha faqat paper.`,
  );
  return lines.join("\n");
}

/**
 * Har 3 kunda (00:15 UTC dan keyin) birinchi chaqiruvda: oldingi savat yopiladi (narx + funding − xarajat),
 * yangisi tuziladi, saqlanadi va Telegramga yuboriladi. Davrning qolgan chaqiruvlarida hech narsa qilmaydi.
 */
export async function runCarryRebalance(now: number = Date.now()): Promise<{ rebalanced: boolean; sent: boolean }> {
  const period = carryPeriodStart(now);
  if (await CarryBasket.exists({ periodStart: period })) return { rebalanced: false, sent: false };

  const series = await loadSeries(now);
  const basket = buildCarryBasket(series);
  if (!basket.longs.length) throw new Error(`Carry: universe juda kichik (${basket.universe})`);

  const prevDoc = await CarryBasket.findOne({ periodStart: { $lt: period }, closedAt: null }).sort({ periodStart: -1 });
  let closed: ClosedSummary | null = null;
  if (prevDoc) {
    const legs = [...prevDoc.longs, ...prevDoc.shorts];
    const priceMap = new Map(series.map((s) => [s.symbol, s.price]));
    const missing = legs.filter((l) => !priceMap.has(l.symbol));
    await runPool(missing, 4, async (l) => {
      const c = await getKlines(l.symbol, "1d", 2, "futures").catch(() => []);
      const last = c.filter((x) => x.closeTime <= now).at(-1);
      if (last) priceMap.set(l.symbol, last.close);
      return null;
    });
    const fundingMap = new Map<string, number>();
    await runPool(legs, 8, async (l) => {
      fundingMap.set(l.symbol, await fundingSince(l.symbol, prevDoc.openedAt.getTime(), now).catch(() => 0));
      return null;
    });
    const r = carryResult(prevDoc, priceMap, fundingMap);
    if (r) {
      const netPct = r.pricePct + r.fundingPct - (prevDoc.entryCostPct ?? 0);
      await CarryBasket.updateOne(
        { _id: prevDoc._id },
        { closedAt: new Date(now), pricePct: r.pricePct, fundingPct: r.fundingPct, netPct },
      );
      const all = await CarryBasket.find({ netPct: { $ne: null } }, { netPct: 1 }).lean();
      closed = {
        pricePct: r.pricePct,
        fundingPct: r.fundingPct,
        costPct: prevDoc.entryCostPct ?? 0,
        netPct,
        totalNetPct: all.reduce((a, d) => a + (d.netPct ?? 0), 0),
        closedCount: all.length,
      };
    }
  }

  let doc;
  try {
    doc = await CarryBasket.create({
      periodStart: period,
      openedAt: new Date(now),
      ...basket,
      entryCostPct: turnoverCost(prevDoc ?? null, basket),
    });
  } catch (error) {
    if ((error as { code?: number }).code === 11000) return { rebalanced: false, sent: false };
    throw error;
  }

  if (!env.CARRY_TELEGRAM_ENABLED || !isTelegramConfigured({ topic: "futures" })) return { rebalanced: true, sent: false };
  const next = new Date(period.getTime() + CARRY_CONFIG.holdDays * 86_400_000);
  const messageId = await sendTelegramMessage(buildMessage(basket, next, closed), { topic: "futures" });
  await CarryBasket.updateOne({ _id: doc._id }, { telegramMessageId: messageId });
  return { rebalanced: true, sent: true };
}

/** Dry run: hozirgi savat va Telegram matni — DB va Telegramga tegmaydi. */
export async function previewCarry(now: number = Date.now()): Promise<{ basket: CarryBasketPlan; message: string }> {
  const basket = buildCarryBasket(await loadSeries(now));
  const next = new Date(carryPeriodStart(now).getTime() + CARRY_CONFIG.holdDays * 86_400_000);
  return { basket, message: buildMessage(basket, next, null) };
}
