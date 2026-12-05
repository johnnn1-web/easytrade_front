export type {
  AuthResponse,
  FqAnalysisResponse as FqAnalysis,
  FqScanCoin,
  FqScanResponse,
  FqSetupType,
  FqVerdict,
  MarketType,
  PublicUser,
  SignalRecord,
  SignalRunResult,
  SignalStatus,
  SignalsResponse,
  StrategyChecklistItem,
  StrategyId,
  TradeSide,
  UserSettings,
} from "@/lib/server/types";

// ───────────── Signal engine v2 ─────────────

export type EngineStrategyId =
  | "trend_pullback"
  | "pre_pump"
  | "funding_squeeze"
  | "liquidity_sweep"
  | "breakout_retest"
  | "session_breakout"
  | "relative_strength"
  | "momentum_continuation";

export interface EngineStrategySummary {
  signals: number;
  filled: number;
  closed: number;
  open: number;
  expired: number;
  invalidated: number;
  wins: number;
  losses: number;
  winRate: number;
  avgR: number;
  totalR: number;
  /** null when JSON-serialised from Infinity (no losing trades). */
  profitFactor: number | null;
  maxDrawdownR: number;
  avgMinutesToTp1: number | null;
}

export interface EngineStatsResponse {
  days: number;
  stats: {
    overall: EngineStrategySummary;
    byStrategy: Record<string, EngineStrategySummary>;
    byPrimaryStrategy: Record<string, EngineStrategySummary>;
    byStrategyRegime: Record<string, Record<string, EngineStrategySummary>>;
    byGrade: Record<string, EngineStrategySummary>;
  };
  filtered: Record<string, Record<string, number>>;
  watches: { total: number; upgraded: number };
  strategies: {
    id: EngineStrategyId;
    label: string;
    enabled: boolean;
    defaultEnabled: boolean;
    isNew: boolean;
    /** false = silent: signals saved + tracked, not posted to Telegram. */
    telegram: boolean;
    defaultTelegram: boolean;
    regimes: ("TREND" | "RANGE" | "HIGH_VOL")[];
  }[];
  agreement: Record<string, EngineAgreementSummary>;
  factorStats: { factor: string; with: EngineStrategySummary; without: EngineStrategySummary; edgeR: number | null }[];
  /** How trades lost: instant (never went our way) / gave_back (≥1R then stop) / slow. Key "all" + primary strategy. */
  lossTypes: Record<string, EngineLossTypeSummary>;
  telegram: { configured: boolean; enabled: boolean };
}

export interface EngineLossBucket {
  n: number;
  sumR: number;
  medianMinutes: number | null;
}

export interface EngineLossTypeSummary {
  closed: number;
  wins: number;
  winR: number;
  instant: EngineLossBucket;
  gave_back: EngineLossBucket;
  slow: EngineLossBucket;
}

export interface EngineAgreementSummary {
  total: number;
  agreeRatePct: number;
  withOld: EngineStrategySummary;
  withoutOld: EngineStrategySummary;
}

export interface EngineSignalRecord {
  id: string;
  symbol: string;
  direction: "long" | "short";
  kind: "entry" | "watch";
  regime: string;
  strategies: EngineStrategyId[];
  grade: "A" | "B" | "C";
  confidence: number;
  decision: string;
  note: string | null;
  status: string;
  entryZoneLow: number;
  entryZoneHigh: number;
  stopLoss: number | null;
  tp1: number | null;
  tp2: number | null;
  netR: number | null;
  mfeR: number;
  maeR: number;
  reasons: string[];
  createdAt: string;
  closedAt: string | null;
  telegramSent: boolean;
}

export interface EngineRunResult {
  universe: number;
  evaluated: number;
  regimes: Record<string, number>;
  rawSignals: number;
  decisions: Record<string, number>;
  sent: number;
  telegram: boolean;
  updated: number;
  errors: string[];
  ranAt: string;
  tookMs: number;
}

// ───────────── Risk manager ─────────────

export type RiskFilterId = "btcKillSwitch" | "extremeVol" | "correlation" | "exposure" | "sector" | "lossStreak" | "news";

export interface RiskPause {
  key: string;
  kind: "btc_dump" | "btc_pump" | "extreme_vol" | "loss_streak" | "dir_streak" | "news";
  label: string;
  side: "long" | "short" | "all";
  allowGrades?: string[];
  since: number;
  until: number | null;
  reason: string;
}

export interface RiskEvent {
  id: string;
  title: string;
  time: string;
  source: "manual" | "feed" | "file";
  note: string | null;
  editable: boolean;
}

export interface RiskOverview {
  enabled: boolean;
  mode: "normal" | "paused" | "restricted" | "disabled";
  pauses: RiskPause[];
  filters: Record<RiskFilterId, boolean>;
  btcAtrRatio: number | null;
  updatedAt: string | null;
  feed: { enabled: boolean; fetchedAt: string | null; error: string | null };
  todayR: number;
  active: {
    id: string;
    symbol: string;
    direction: "long" | "short";
    grade: string;
    status: string;
    entryZoneLow: number;
    entryZoneHigh: number;
    fillPrice: number | null;
    stopLoss: number | null;
    currentStop: number | null;
    tp1: number | null;
    tp2: number | null;
    tp1Hit: boolean;
    mfeR: number;
    createdAt: string;
  }[];
  blockedToday: {
    id: string;
    symbol: string;
    direction: "long" | "short";
    kind: string;
    grade: string;
    reason: string;
    note: string | null;
    createdAt: string;
    shadowStatus: string | null;
    shadowNetR: number | null;
  }[];
  filterStats: {
    reason: string;
    blocked: number;
    simulated: number;
    wins: number;
    totalR: number;
    avgR: number;
    verdict: "helps" | "hurts" | "too few";
  }[];
  events: RiskEvent[];
  limits: {
    maxSameDirection: number;
    maxTotal: number;
    maxPerSector: number;
    lossStreak: number;
    newsBeforeMin: number;
    newsAfterMin: number;
  };
}

export interface EngineRsWatchEntry {
  symbol: string;
  side: "long" | "short";
  addedAt: number;
  lastSeenAt: number;
  expiresAt: number;
  rs4h: number;
  rs24h: number;
  btc4hAtSeen: number;
  score: number;
  eligible: boolean;
}

export interface EngineProviderStatus {
  id: string;
  label: string;
  cost: "free" | "paid";
  keyRequired: boolean;
  keyPresent: boolean;
  backtest: string;
  health: "ok" | "degraded" | "down" | "disabled";
  lastSuccess: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  consecutiveFailures: number;
  note: string | null;
}

export interface EnginePositioningMetric {
  value: number;
  pct: number;
  extreme: "high" | "low" | null;
}

export interface EngineWall {
  side: "bid" | "ask";
  price: number;
  notionalUsd: number;
  mult: number;
  distPct: number;
  status: "new" | "persists" | "eaten" | "pulled";
  since: number;
}

export interface EngineMarketState {
  updatedAt: string | null;
  providers: EngineProviderStatus[];
  books: {
    symbol: string;
    time: string;
    mid: number;
    coverageBidPct: number;
    coverageAskPct: number;
    imbalance: { rangePct: number; usedPct: number; partial: boolean; value: number }[];
    walls: EngineWall[];
  }[];
  wallEvents: { symbol: string; at: string; side: string; price: number; notionalUsd: number; status: string; livedMin: number | null }[];
  positioning: {
    symbol: string;
    time: number;
    topPos: EnginePositioningMetric | null;
    globalAcc: EnginePositioningMetric | null;
    taker: EnginePositioningMetric | null;
  }[];
  spotflow: {
    symbol: string;
    time: number;
    flow: { ratioNow: number; baseline: number; spike: number; driver: "futures" | "spot" | "mixed"; movePct: number } | null;
  }[];
  btcTrigger: { long: boolean; short: boolean; btc4hPct: number; closeVsEma20Pct: number } | null;
  rsWatchlist: EngineRsWatchEntry[];
  /** Market breadth across the universe (USDT.D proxy). score −1 … +1. */
  breadth: {
    coins: number;
    up1hPct: number;
    up4hPct: number;
    med1hPct: number;
    med4hPct: number;
    med24hPct: number;
    aboveEmaPct: number;
    score: number;
  } | null;
  /** Real USDT dominance (CoinGecko); changes in percentage points. */
  usdtd: { value: number; chg1hPp: number | null; chg4hPp: number | null; time: number } | null;
  usdtdHistory: { t: number; v: number }[];
}
