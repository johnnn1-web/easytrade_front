/**
 * Organic-flow filter (pure), run on every pair before any strategy.
 * DexScreener has no unique-maker counts, so wash trading and bot dust are judged by proxies:
 * volume vs liquidity, average trade size and the number of trades.
 */
import { DEX_CONFIG } from "../config";
import type { DexPair } from "../types";

export function flowCheck(p: DexPair, nowMs: number): { ok: true } | { ok: false; reason: string } {
  const c = DEX_CONFIG.flow;
  const txns1h = p.txns.h1.buys + p.txns.h1.sells;
  if (txns1h < c.minTxns1h) return { ok: false, reason: "1h savdolar kam" };

  const avgTrade = p.volume.h1 / txns1h;
  if (avgTrade < c.minAvgTradeUsd) return { ok: false, reason: "o'rtacha savdo juda kichik (bot)" };
  if (avgTrade > c.whaleAvgTradeUsd && txns1h < c.whaleMaxTxns1h) return { ok: false, reason: "bir nechta kit savdosi" };

  // 24h volume vs liquidity is only meaningful once the pair has 24h of history.
  const ageH = p.pairCreatedAt === null ? null : (nowMs - p.pairCreatedAt) / 3_600_000;
  if (ageH !== null && ageH >= 24 && p.liquidityUsd > 0 && p.volume.h24 / p.liquidityUsd > c.maxVolLiq24h) {
    return { ok: false, reason: "hajm/likvidlik juda yuqori (wash?)" };
  }
  return { ok: true };
}
