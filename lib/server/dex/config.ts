/**
 * DEX scanner (Solana) — all thresholds in one place.
 * Starting values; tune them after 1–2 weeks of paper results on /dex.
 */
export const DEX_CONFIG = {
  chain: "solana",
  /** Quote / wrapped tokens that are never scanned as a base token. */
  ignoreMints: new Set([
    "So11111111111111111111111111111111111111112", // WSOL
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  ]),

  newLaunch: {
    minAgeMin: 15,
    maxAgeH: 24,
    minLiquidityUsd: 15_000,
    minFdv: 50_000,
    maxFdv: 5_000_000,
    minVolume5m: 10_000,
    minBuySellRatio5m: 1.5,
    minTxns5m: 40,
    /** h1 must be up, but not a vertical move we would be chasing. */
    maxChange1hPct: 300,
    timeStopH: 6,
    maxTop10Pct: 30,
  },

  trendMomentum: {
    minAgeH: 24,
    minLiquidityUsd: 100_000,
    minVolume24h: 500_000,
    /** Cheap pre-filter before fetching candles: 5m volume vs the 1h average 5m volume. */
    prefilterVolRatio: 1.5,
    /**
     * Trend candidates whose candles are fetched per cycle (shares analysis.gtBudgetPerCycle).
     * The free API 429s on bursts, so calls are sequential and spaced; candles are cached per bucket.
     */
    maxOhlcvPerCycle: 3,
    ohlcvSpacingMs: 2_500,
    /** 4h of 5m candles. */
    breakoutLookback: 48,
    /** Volume of the breakout candle vs the average of the previous 12 candles (1h). */
    minVolMultiple: 3,
    timeStopH: 24,
    maxTop10Pct: 40,
  },

  /** Chart analysis → entry zone, structural stop and targets (analysis.ts). */
  analysis: {
    /** Pairs younger than this are read on 1m candles, older ones on 5m. */
    oneMinuteMaxAgeH: 3,
    candles1m: 120,
    candles5m: 120,
    minCandles: 15,
    atrPeriod: 14,
    /** Swing pivots: a low with this many higher lows on each side. */
    swingPivot: 2,
    /** Price more than this many ATRs above the support → wait for a pullback (zone entry). */
    maxMarketExtensionAtr: 1.5,
    /** Zone = support … support + zoneWidthAtr × ATR. */
    zoneWidthAtr: 0.6,
    /** Stop = swing low − slBufferAtr × ATR. */
    slBufferAtr: 0.5,
    /** TP1 must be at least this many R away, else no trade. */
    minTp1R: 1.2,
    /** TP1 used when the previous top is too close (or already broken). */
    fallbackTp1R: 1.5,
    tp2R: 3,
    /** Last closed candle: upper wick ≥ this share of its range and a red close → seller rejection. */
    rejectionWickRatio: 0.6,
    /** Max price distance above the support, in ATRs — further than this is a chase, not a setup. */
    maxExtensionAtr: 6,
    risk: {
      new_launch: { minPct: 8, maxPct: 35 },
      trend_momentum: { minPct: 4, maxPct: 15 },
    },
    /** Minutes a zone order waits for the pullback. */
    zoneValidMin: { new_launch: 45, trend_momentum: 120 },
    /** GeckoTerminal requests per cycle for all strategies (bursts get 429). */
    gtBudgetPerCycle: 4,
  },

  safety: {
    /** LP locked/burned % of the largest market. */
    minLpLockedPct: 90,
    cacheMinutes: 30,
  },

  lifecycle: {
    /** Liquidity below this share of the entry liquidity → closed as RUG. */
    rugLiquidityRatio: 0.5,
    /** Share of the position closed at TP1; stop then moves to entry. */
    tp1ClosePart: 0.5,
  },

  limits: {
    cooldownH: 6,
    maxActive: 10,
    maxNewPerCycle: 3,
    /** RugCheck calls per cycle (only for setups that passed a strategy). */
    maxSafetyChecks: 6,
  },
} as const;

export type DexConfig = typeof DEX_CONFIG;
