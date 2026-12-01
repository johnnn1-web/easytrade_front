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
    /** Research: don't buy the first vertical pump — bigger movers go to first_pullback instead. */
    maxChange1hPct: 150,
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

  /**
   * C. First pullback ("reload") — the most recommended memecoin entry: after a real impulse,
   * buy the first 38–70% retrace on drying volume once a higher low prints. Covers PumpSwap graduates.
   */
  firstPullback: {
    minAgeMin: 30,
    maxAgeH: 12,
    minLiquidityUsd: 20_000,
    minFdv: 50_000,
    maxFdv: 10_000_000,
    /** DexScreener pre-filter: h1 or h6 change ≥ this (a real impulse happened). */
    minImpulseChangePct: 80,
    /** m5 change window: not dumping hard, not chasing a green candle. */
    minChange5mPct: -15,
    maxChange5mPct: 5,
    maxOhlcvPerCycle: 2,
    /** Candle checks. */
    minImpulsePct: 60,
    minRetrace: 0.38,
    maxRetrace: 0.7,
    /** Average pullback volume ≤ this share of the impulse's average volume. */
    maxPullbackVolRatio: 0.6,
    /** Price must still sit at least this deep (share of the impulse) below the peak — room to TP1. */
    minRoomToPeak: 0.2,
    minPullbackCandles: 3,
    minBuySellRatio5m: 1.2,
    /** Score bonus for pump.fun graduates (dexId "pumpswap"). */
    migratedBonus: 1.2,
    timeStopH: 8,
    maxTop10Pct: 30,
  },

  /**
   * D. Migration flush ("half sniper") — pump.fun graduates on PumpSwap. Bots dump right after the
   * migration; we skip that and enter on the first higher low after the flush. Discovery polls the
   * pump.fun graduated list every cycle (free; no gRPC/VPS). Paper only.
   * Observed Dec 1: ~17 graduations/hour, ~90% dead (liquidity < $2k) within minutes.
   */
  migration: {
    /** Graduated coins fetched per cycle (newest created first). */
    fetchLimit: 50,
    /** Migration age window: enough 1m candles for a flush + higher low, still early. */
    minAgeMin: 10,
    maxAgeMin: 90,
    minLiquidityUsd: 8_000,
    minMarketCap: 25_000,
    maxMarketCap: 3_000_000,
    minTxns5m: 20,
    minChange5mPct: -15,
    maxChange5mPct: 8,
    minBuySellRatio5m: 1.1,
    maxOhlcvPerCycle: 2,
    /** Candle checks (1m, since migration). */
    minCandles: 10,
    /** Flush = drop from the post-migration peak to the low after it, % of the peak. */
    minFlushPct: 25,
    maxFlushPct: 65,
    /** Average flush volume ≤ this share of the peak-phase volume (sellers drying up). */
    maxFlushVolRatio: 0.8,
    /** Last close at least this far below the peak (% of the peak) — room to TP1. */
    minRoomToPeakPct: 12,
    timeStopH: 3,
    maxTop10Pct: 30,
  },

  /**
   * Organic-flow filter (all strategies, before RugCheck). Proxies for wash trading / bot dust,
   * since DexScreener does not expose unique makers. Loose on purpose; check rejections before tightening.
   */
  flow: {
    /** 24h volume / liquidity above this (pairs ≥ 24h old) looks like circular volume. */
    maxVolLiq24h: 60,
    /** Average trade size over 1h: below = bot dust, above with few trades = a few whales. */
    minAvgTradeUsd: 15,
    whaleAvgTradeUsd: 3_000,
    whaleMaxTxns1h: 150,
    minTxns1h: 60,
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
      first_pullback: { minPct: 8, maxPct: 30 },
      migration: { minPct: 10, maxPct: 35 },
    },
    /** Minutes a zone order waits for the pullback. */
    zoneValidMin: { new_launch: 45, trend_momentum: 120, first_pullback: 45, migration: 20 },
    /** GeckoTerminal requests per cycle for all strategies (bursts get 429). */
    gtBudgetPerCycle: 5,
  },

  safety: {
    /** LP locked/burned % of the largest market. */
    minLpLockedPct: 90,
    /** Largest single non-pool holder: fail above, warn above. */
    maxSingleHolderPct: 10,
    warnSingleHolderPct: 5,
    /** Supply held now by RugCheck insider networks (bundled / same-funder wallets). */
    maxInsiderPct: 20,
    warnInsiderPct: 10,
    warnCreatorPct: 5,
    cacheMinutes: 30,
  },

  lifecycle: {
    /** Liquidity below this share of the entry liquidity → closed as RUG. */
    rugLiquidityRatio: 0.5,
    /** Share of the position closed at TP1; stop then moves to entry. */
    tp1ClosePart: 0.5,
    /**
     * "Take initials, ride the runner": after TP1 the rest trails the peak by this % (never below entry).
     * Above TP2 the trail tightens to half. Memecoin upside is fat-tailed, so there is no fixed TP2 exit.
     */
    trailPct: { new_launch: 25, first_pullback: 25, trend_momentum: 15, migration: 25 },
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
