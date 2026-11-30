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
    slPct: 25,
    tp1Pct: 40,
    tp2Pct: 100,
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
     * GeckoTerminal OHLCV candidates per cycle. The free API 429s on bursts, so calls are
     * sequential and spaced; candles are cached per 5m bucket, so repeats cost nothing.
     */
    maxOhlcvPerCycle: 4,
    ohlcvSpacingMs: 2_500,
    /** 4h of 5m candles. */
    breakoutLookback: 48,
    /** Volume of the breakout candle vs the average of the previous 12 candles (1h). */
    minVolMultiple: 3,
    minRiskPct: 4,
    maxRiskPct: 15,
    /** Skip when the live price already ran this far above the breakout close. */
    maxChasePct: 5,
    tp1R: 1.5,
    tp2R: 3,
    timeStopH: 24,
    maxTop10Pct: 40,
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
