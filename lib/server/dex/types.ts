export type DexStrategyId = "new_launch" | "trend_momentum";

export const DEX_STRATEGIES: DexStrategyId[] = ["new_launch", "trend_momentum"];

export const DEX_ACTIVE_STATUSES = ["open", "tp1"] as const;
export const DEX_CLOSED_STATUSES = ["tp2", "sl", "be", "timeout", "rug"] as const;
export type DexStatus = (typeof DEX_ACTIVE_STATUSES)[number] | (typeof DEX_CLOSED_STATUSES)[number];

interface Window4 {
  m5: number;
  h1: number;
  h6: number;
  h24: number;
}

/** A DexScreener pair, normalised. `mint` is always the base token. */
export interface DexPair {
  mint: string;
  symbol: string;
  name: string;
  pairAddress: string;
  dexId: string;
  url: string;
  priceUsd: number;
  liquidityUsd: number;
  fdv: number;
  marketCap: number;
  /** ms epoch, null when DexScreener does not know it. */
  pairCreatedAt: number | null;
  txns: { m5: { buys: number; sells: number }; h1: { buys: number; sells: number } };
  volume: Window4;
  priceChange: Window4;
  boosts: number;
}

/** 5m candle, ascending by time. `t` = open time in seconds. */
export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export interface DexSetup {
  strategy: DexStrategyId;
  entry: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  timeStopH: number;
  /** Upper bound for top-10 holders % (strategy specific). */
  maxTop10Pct: number;
  /** Used to rank setups when there are more than the cycle limit. */
  score: number;
  reasons: string[];
}

export type StrategyResult = { ok: true; setup: DexSetup } | { ok: false; reason: string };

export interface DexSafety {
  ok: boolean;
  level: "green" | "yellow" | "red";
  mintAuthority: boolean;
  freezeAuthority: boolean;
  lpLockedPct: number | null;
  top10Pct: number | null;
  rugged: boolean;
  holders: number | null;
  launchpad: string | null;
  dangers: string[];
  warnings: string[];
  /** Why `ok` is false. */
  failReasons: string[];
}
