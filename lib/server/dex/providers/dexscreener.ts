/**
 * DexScreener public API (no key).
 * Limits: profiles/boosts 60 req/min, /tokens/v1 300 req/min (≤30 addresses per call).
 */
import { getJson } from "../../signal-engine/providers/http";
import { mapLimit } from "../../signal-engine/data/live";
import { DEX_CONFIG } from "../config";
import type { DexPair } from "../types";

const BASE = "https://api.dexscreener.com";

interface RawToken {
  chainId: string;
  tokenAddress: string;
}

interface RawPair {
  chainId: string;
  dexId: string;
  url: string;
  pairAddress: string;
  baseToken: { address: string; name: string; symbol: string };
  priceUsd?: string;
  txns?: Record<string, { buys: number; sells: number }>;
  volume?: Record<string, number>;
  priceChange?: Record<string, number>;
  liquidity?: { usd?: number };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
  boosts?: { active?: number };
}

const n = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : Number(x) || 0);

export function normalizePair(p: RawPair): DexPair {
  const w = (o: Record<string, number> | undefined) => ({ m5: n(o?.m5), h1: n(o?.h1), h6: n(o?.h6), h24: n(o?.h24) });
  const t = (k: string) => ({ buys: n(p.txns?.[k]?.buys), sells: n(p.txns?.[k]?.sells) });
  return {
    mint: p.baseToken.address,
    symbol: p.baseToken.symbol,
    name: p.baseToken.name,
    pairAddress: p.pairAddress,
    dexId: p.dexId,
    url: p.url,
    priceUsd: n(p.priceUsd),
    liquidityUsd: n(p.liquidity?.usd),
    fdv: n(p.fdv),
    marketCap: n(p.marketCap),
    pairCreatedAt: p.pairCreatedAt ?? null,
    txns: { m5: t("m5"), h1: t("h1"), h6: t("h6"), h24: t("h24") },
    volume: w(p.volume),
    priceChange: w(p.priceChange),
    boosts: n(p.boosts?.active),
  };
}

async function tokenList(path: string): Promise<string[]> {
  const rows = await getJson<RawToken[]>(`${BASE}${path}`);
  return (Array.isArray(rows) ? rows : []).filter((r) => r.chainId === DEX_CONFIG.chain).map((r) => r.tokenAddress);
}

export const getLatestProfiles = () => tokenList("/token-profiles/latest/v1");
export const getLatestBoosts = () => tokenList("/token-boosts/latest/v1");
export const getTopBoosts = () => tokenList("/token-boosts/top/v1");

function chunks<T>(xs: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

/** Exact pairs by pair address (lifecycle tracks the pair it entered on). */
export async function getPairsByAddress(pairAddresses: string[]): Promise<Map<string, DexPair>> {
  const out = new Map<string, DexPair>();
  const results = await mapLimit(chunks(pairAddresses, 30), 3, async (batch) => {
    try {
      const res = await getJson<{ pairs?: RawPair[] | null }>(`${BASE}/latest/dex/pairs/${DEX_CONFIG.chain}/${batch.join(",")}`);
      return res.pairs ?? [];
    } catch {
      return [] as RawPair[];
    }
  });
  for (const rows of results) for (const raw of rows) out.set(raw.pairAddress, normalizePair(raw));
  return out;
}

/**
 * The most liquid pair per mint (only pairs where the mint is the base token, with a USD price).
 * Batches of 30 addresses. A failed batch is skipped, not thrown.
 */
export async function getBestPairs(mints: string[]): Promise<Map<string, DexPair>> {
  const out = new Map<string, DexPair>();
  const results = await mapLimit(chunks(mints, 30), 3, async (batch) => {
    try {
      return await getJson<RawPair[]>(`${BASE}/tokens/v1/${DEX_CONFIG.chain}/${batch.join(",")}`);
    } catch {
      return [] as RawPair[];
    }
  });
  const wanted = new Set(mints);
  for (const rows of results) {
    for (const raw of Array.isArray(rows) ? rows : []) {
      if (raw.chainId !== DEX_CONFIG.chain || !wanted.has(raw.baseToken?.address)) continue;
      const pair = normalizePair(raw);
      if (pair.priceUsd <= 0) continue;
      const prev = out.get(pair.mint);
      if (!prev || pair.liquidityUsd > prev.liquidityUsd) out.set(pair.mint, pair);
    }
  }
  return out;
}
