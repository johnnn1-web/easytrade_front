export type DexStrategyId = "new_launch" | "trend_momentum" | "first_pullback" | "migration" | "accumulation";

export const DEX_STRATEGIES: DexStrategyId[] = ["new_launch", "trend_momentum", "first_pullback", "migration", "accumulation"];

/** pending = waiting for price to reach the entry zone. */
export const DEX_ACTIVE_STATUSES = ["pending", "open", "tp1"] as const;
/** expired = the zone was never reached (no trade, not counted). trail = the runner hit its trailing stop. tp2 = legacy. */
export const DEX_CLOSED_STATUSES = ["tp2", "trail", "sl", "be", "timeout", "rug", "expired"] as const;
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
  txns: Record<keyof Window4, { buys: number; sells: number }>;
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

/** What a strategy saw. Entry, stop and targets come from the chart analysis (analysis.ts). */
export interface DexDetection {
  strategy: DexStrategyId;
  timeStopH: number;
  /** Upper bound for top-10 holders % (strategy specific). */
  maxTop10Pct: number;
  /** Used to rank detections when there are more than the cycle limit. */
  score: number;
  reasons: string[];
  /** Level the move broke (trend: the 4h high) — a retest of it is a support candidate. */
  breakoutLevel?: number;
}

export interface ChartLevels {
  vwap: number;
  atr: number;
  atrPct: number;
  swingLow: number;
  /** Highest high in the window (resistance / previous top). */
  recentHigh: number;
  /** Support the entry zone sits on, and what it is. */
  support: number;
  supportKind: "vwap" | "swing_low" | "breakout";
  /** Price distance above the support, in ATRs. */
  extensionAtr: number;
}

export interface EntryPlan {
  /** market = enter now; zone = wait for a pullback into [zoneLow, zoneHigh]. */
  mode: "market" | "zone";
  zoneLow: number;
  zoneHigh: number;
  /** Planned fill (market: current price, zone: zone middle). */
  entry: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  /** Zone orders expire after this many minutes. */
  validMin: number;
  /** Candle interval the analysis used, in minutes (1 or 5). */
  intervalMin: number;
  levels: ChartLevels;
  /** Why each level sits where it does. */
  notes: string[];
}

export type AnalysisResult = { ok: true; plan: EntryPlan } | { ok: false; reason: string };

export type StrategyResult = { ok: true; detection: DexDetection } | { ok: false; reason: string };

export interface DexSafety {
  ok: boolean;
  level: "green" | "yellow" | "red";
  mintAuthority: boolean;
  freezeAuthority: boolean;
  lpLockedPct: number | null;
  top10Pct: number | null;
  /** Largest single non-pool holder %. */
  maxHolderPct: number | null;
  /** Supply % held now by RugCheck insider networks (bundled / same-funder wallets). */
  insiderPct: number | null;
  creatorPct: number | null;
  transferFeePct: number;
  rugged: boolean;
  holders: number | null;
  launchpad: string | null;
  dangers: string[];
  warnings: string[];
  /** Why `ok` is false. */
  failReasons: string[];
}
