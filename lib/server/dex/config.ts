/**
 * DEX scanner (Solana) — all thresholds in one place.
 * Starting values; tune them after 1–2 weeks of paper results on /dex.
 */
export const DEX_CONFIG = {
  chain: "solana",
  /**
   * Discovery (lists + candles + RugCheck) runs once per this many minutes; every other cron call only re-prices
   * open paper trades. 2026-12-11: Vercel Hobby CPU budget — one discovery ≈ 0.2 s CPU, every minute ≈ 3–6 h/month.
   */
  scanEveryMin: 3,
  /**
   * Silent strategies: still scanned, saved and paper-tracked on /dex, but never posted to Telegram
   * (entry, updates and result posts). Dec 9 2026 live: first_pullback 55 trades −22.5R,
   * trend_momentum 10 trades −16.7R → silenced; new_launch (+16R) keeps posting.
   * Dec 10: migration 11 closed −6.0R, accumulation 1 closed −0.4R → silenced too (only new_launch posts).
   */
  silentStrategies: new Set<string>(["first_pullback", "trend_momentum", "migration", "accumulation"]),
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
   * E. Accumulation breakout ("yig'ilish → pump") — what DEX traders call loading before the move.
   * Stage 1 (watch): an older coin trades sideways for hours while buyers outnumber sellers (absorption),
   *   liquidity holds and RugCheck is clean → saved to the `DexWatch` list (Mongo, survives cold starts).
   * Stage 2 (trigger): every cycle the list is re-priced from DexScreener (cheap). When price leaves the
   *   range it built while watched, on a 5m volume spike with buyers in control, the 5m candles confirm the
   *   base (tight range, breakout close above it on volume) → signal. Entry/stop/targets from analysis.ts
   *   with the base high as the retest support. Holder growth since the watch started is reported.
   * Starting values — check /dex results after 1–2 weeks before tightening or loosening.
   */
  accumulation: {
    /** Stage 1 — DexScreener prefilter for a new watch entry. ≥ 3h so the chart is read on 5m candles. */
    minAgeH: 3,
    maxAgeH: 24 * 14,
    minLiquidityUsd: 20_000,
    minMarketCap: 50_000,
    maxMarketCap: 20_000_000,
    /** Sideways: |h6| and |h1| price change at most this (%). */
    maxAbsChange6hPct: 25,
    maxAbsChange1hPct: 10,
    /** Absorption: h6 buys / sells at least this while price is flat. */
    minBuySell6h: 1.1,
    /** Alive: at least this many trades in 6h. */
    minTxns6h: 150,
    /** New watch entries per cycle (each costs one RugCheck call). */
    maxAddsPerCycle: 2,
    /** Watch list cap; the oldest entries are dropped first. */
    maxWatch: 60,
    /** Drop a watch entry after this many hours without a trigger. */
    maxWatchH: 48,
    /** Stage 2 — trigger (DexScreener data). Watched at least this long, so the range is real. */
    minWatchMin: 60,
    /** Range built from the per-cycle price observations: (high − low) / low at most this (%). */
    maxRangePct: 35,
    /** Share of observations where h1 buys > h1 sells (buyers kept absorbing). */
    minBuyObsShare: 0.55,
    /** Liquidity now ≥ this × liquidity when added (not draining). */
    minLiqKeep: 0.85,
    /** Price must close at least this % above the range high. */
    breakoutPct: 1,
    /** 5m volume ≥ this × the average 5m volume of the last hour. */
    minVolSpike: 2.5,
    minBuySellRatio5m: 1.4,
    /** Price below the range low by this % → the base broke down → drop. */
    breakdownPct: 3,
    /** Stage 2 — candle confirmation (5m). Base = candles since the watch started (before the breakout candle). */
    minBaseCandles: 12,
    maxBaseRangePct: 40,
    /** Breakout candle volume ≥ this × the base average 5m volume. */
    minBreakoutVolMult: 2.5,
    maxOhlcvPerCycle: 2,
    /** Holders may not shrink while watched (RugCheck count, % change). */
    minHolderGrowthPct: 0,
    /** Older pump.fun graduates (survivors, often basing) as an extra discovery source. */
    pfOlderOffset: 50,
    pfOlderLimit: 100,
    timeStopH: 12,
    maxTop10Pct: 35,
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
      accumulation: { minPct: 8, maxPct: 30 },
    },
    /** Minutes a zone order waits for the pullback. */
    zoneValidMin: { new_launch: 45, trend_momentum: 120, first_pullback: 45, migration: 20, accumulation: 60 },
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
    trailPct: { new_launch: 25, first_pullback: 25, trend_momentum: 15, migration: 25, accumulation: 25 },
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
