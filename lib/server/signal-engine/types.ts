import type { Candle } from "../types/index";
import type { EngineConfig, Regime, StrategyName } from "./config";
import type { Indicators } from "./indicators";

export type Direction = "long" | "short";
export type SignalKind = "entry" | "watch";
export type Grade = "A" | "B" | "C";

export interface OiPoint {
  time: number;
  /** Open interest in contracts (base asset). */
  oi: number;
}

/**
 * Everything a strategy may look at for one symbol at decision time `now`.
 * Candle arrays hold CLOSED candles only — live and backtest providers both enforce it,
 * which is what keeps the backtest free of look-ahead.
 */
export interface MarketData {
  symbol: string;
  now: number;
  /** Latest traded price (live: forming 5m candle close; backtest: last closed 5m close). */
  price: number;
  c4h: Candle[];
  c1h: Candle[];
  c15m: Candle[];
  c5m: Candle[];
  oi: OiPoint[];
  /** Current funding rate, fraction (0.0001 = 0.01%). null when unknown. */
  funding: number | null;
  volume24hUsd: number;
  /** BTC 1H closed candles — BTC filter and relative strength. */
  btc1h: Candle[];
  /** Optional data from Part-A providers (absent = provider off / failed → factor skipped). */
  extra?: ProviderData;
}

/** Live-only (or archive-backed) data attached per symbol by the providers layer. */
export interface ProviderData {
  book?: import("./orderbook").BookAnalysis;
  positioning?: import("./positioning").Positioning;
  /** null = the coin has no spot pair. */
  spotflow?: import("./spotflow").SpotFlow | null;
}

/** What a strategy's `evaluate` receives: raw data plus indicators computed once per symbol. */
export interface StrategyInput {
  data: MarketData;
  ind: Indicators;
  regime: Regime;
  cfg: EngineConfig;
  /** Cross-symbol view of the same cycle (BTC 15m, RS watchlist, …). Absent → cross-symbol strategies stay silent. */
  ctx?: MarketContext;
  /** Whole-chart read of this symbol (analyst/): bias, phase, structure, location, OI × price, levels. */
  analysis?: import("./analyst").ChartRead | null;
}

/** Relative-strength watchlist entry (strategy 7). */
export interface RsWatchEntry {
  symbol: string;
  /** long = strong while BTC fell; short = weak while BTC rose. */
  side: Direction;
  /** First / last 15m close in the last `watchHours` where the condition held. */
  addedAt: number;
  lastSeenAt: number;
  expiresAt: number;
  /** Current values (%). */
  rs4h: number;
  rs24h: number;
  /** BTC 4h return (%) when last seen on the list. */
  btc4hAtSeen: number;
  /** Ranking score (higher = stronger for its side). */
  score: number;
  /** Among the top `topN` of its side right now. */
  eligible: boolean;
}

export interface BtcTriggerState {
  /** BTC 15m higher low + reclaimed EMA20 (long trigger for strong alts). */
  long: boolean;
  /** BTC 15m lower high + lost EMA20 (short trigger for weak alts). */
  short: boolean;
  btc4hPct: number;
  closeVsEma20Pct: number;
}

/** Built once per cycle from every symbol's MarketData — pure, same in live and backtest. */
export interface MarketContext {
  now: number;
  btc15m: Candle[];
  btcTrigger: BtcTriggerState | null;
  rsWatchlist: RsWatchEntry[];
  /** Market breadth (USDT.D proxy); null when too few coins. */
  breadth?: import("./breadth").Breadth | null;
  /** Real USDT dominance (live only). */
  usdtd?: import("./breadth").UsdtD | null;
}

export type FactorValue = number | boolean | string | null;

export interface Invalidation {
  timeframe: "1h" | "15m";
  /** Pending signal is cancelled when a candle of `timeframe` closes below (long) / above (short) `level`. */
  level: number;
  /** Breakout-retest: cancel on a close back inside, i.e. on the opposite side of the level. */
  description: string;
}

export interface Signal {
  symbol: string;
  direction: Direction;
  strategy: StrategyName;
  kind: SignalKind;
  /** ENTRY: limit zone. WATCH: the range to watch. */
  entryZoneLow: number;
  entryZoneHigh: number;
  /** null for WATCH. */
  stopLoss: number | null;
  tp1: number | null;
  tp2: number | null;
  confidence: number;
  /** Close time of the trigger candle. Same strategy + symbol + direction + triggerTime = same signal. */
  triggerTime: number;
  expiresAt: number;
  invalidation: Invalidation | null;
  reasons: string[];
  /** All factor values at signal time — stored for stats and ML re-weighting. */
  factors: Record<string, FactorValue>;
}

export interface Strategy {
  name: StrategyName;
  evaluate(symbol: string, input: StrategyInput): Signal | null;
}

export type DecisionStatus =
  | "send" // new message
  | "upgrade" // joins an already-sent group → grade upgrade reply
  | "missed"
  | "rejected_rr"
  | "suppressed_conflict"
  | "capped"
  | "risk_blocked"; // blocked by the risk manager (see Decision.risk)

/** One merged (confluence) signal, the unit that becomes a Telegram message and a DB row. */
export interface GroupedSignal {
  key: string;
  symbol: string;
  direction: Direction;
  kind: SignalKind;
  regime: Regime;
  strategies: StrategyName[];
  grade: Grade;
  confidence: number;
  /** Levels come from the highest-confidence component. */
  primary: Signal;
  components: Signal[];
  createdAt: number;
  expiresAt: number;
  price: number;
  atr15m: number;
  reasons: string[];
  factors: Record<string, FactorValue>;
}

export interface Decision {
  status: DecisionStatus;
  group: GroupedSignal;
  /** For "upgrade": the book entry being upgraded. For a pre-pump ENTRY: the WATCH it upgrades. */
  target?: BookEntry;
  note?: string;
  /** Set by the risk manager on every "send" decision it reviews. */
  risk?: RiskDecision;
}

export type RiskAction = "allow" | "block" | "downgrade" | "replace";

export interface RiskDecision {
  action: RiskAction;
  /** Machine code: btc_dump, btc_pump, extreme_vol, correlated, max_direction, max_total, max_sector, loss_streak, news. */
  reason: string | null;
  note: string | null;
  originalGrade?: Grade;
  /** For "replace": the weaker pending signal that is cancelled to make room. */
  replaced?: BookEntry;
}

/** Minimal state the pipeline needs about recent signals (DB in live, memory in backtest). */
export interface BookEntry {
  id: string;
  symbol: string;
  direction: Direction;
  kind: SignalKind;
  strategies: StrategyName[];
  grade: Grade;
  createdAt: number;
  expiresAt: number;
  /** pending/open/tp1 = active; anything else = done. */
  status: string;
  telegramMessageId?: number | null;
  confidence?: number;
}
