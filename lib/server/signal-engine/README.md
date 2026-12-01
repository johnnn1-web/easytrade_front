# Signal engine v2

Independent strategy modules combined with **OR**, confluence grading, strict anti-late rules and
early-warning WATCH signals. It runs next to the old pipelines (`/api/signals/run`), which are untouched.

```
cron-job.org (every 1 min) ─▶ POST /api/engine/run ─▶ runner.ts
  universe (24h vol > $20M, top 40) ─▶ data/live.ts (REST; 4H/1H/15m/OI cached until next close)
  for each symbol: analyst (chart read) ─▶ regime.ts ─▶ strategies allowed for the regime ─▶ factors.ts (+confidence)
  pipeline.decide: cooldown ─▶ chart gate ─▶ R:R + cost ─▶ conflict ─▶ confluence A/B/C ─▶ anti-late ─▶ hourly cap
  book.applyDecisions ─▶ MongoDB (EngineSignal) + Telegram
  lifecycle.advanceLifecycle on 5m candles ─▶ TP1/TP2/SL/BE/EXPIRED/INVALIDATED replies
```

The backtest (`npm run backtest:engine`) calls the same `evaluateSymbol → decide → applyDecisions →
advanceLifecycle`. Only the data provider differs. It feeds closed candles only (closeTime < t), so
it cannot look ahead.

| File | Role |
|---|---|
| `config.ts` | **every** threshold (explained below) |
| `types.ts` | `Signal`, `MarketData`, `Strategy` interface: `evaluate(symbol, input) → Signal \| null` |
| `strategies/*.ts` | 5 modules, ≤ 4 core AND conditions each |
| `regime.ts`, `indicators.ts`, `factors.ts` | regime, shared indicators, supporting factors |
| `pipeline.ts`, `book.ts` | decisions + recent-signal state (pure, shared live/backtest) |
| `lifecycle.ts` | fill / TP / SL / BE / expiry / invalidation / timeout, MFE/MAE |
| `runner.ts` | live IO (Binance, Mongo, Telegram) |
| `stats.ts`, `service.ts` | per-strategy stats (website + backtest) |

## Running

| What | How |
|---|---|
| Live | cron-job.org → `POST https://<site>/api/engine/run` every **1 min**, header `Authorization: Bearer <CRON_SECRET>`. Keep the old 5-min job on `/api/signals/run`. |
| Telegram | `ENGINE_TELEGRAM_ENABLED=true` (default **false**: signals are only saved and tracked on `/engine`). |
| Kill switch | `ENGINE_SIGNALS_ENABLED=false` makes `/api/engine/run` a no-op. |
| Backtest | `npm run backtest:engine [-- --days 180 --symbols BTCUSDT,ETHUSDT --csv]` |
| Website | `/engine`: per-strategy, per-regime and per-grade tables plus recent signals. |

Turn a strategy off with `strategies.<name>.enabled = false`. Change which strategies run in which
regime with `routing`.

## Config reference

Units: **%** = percent (2 = 2%), **frac** = fraction (0.0005 = 0.05%), **ATR** = multiple of the named ATR, **bars** = closed candles.

### universe / history
| Key | Default | Meaning |
|---|---|---|
| `universe.minQuoteVolumeUsd` | 20 000 000 | Skip symbols below this 24h USD volume (manipulated low caps). |
| `universe.maxSymbols` | 40 | Top-N by volume per run. ~7 Binance weight per symbol per new candle. |
| `universe.exclude` | stables | Never scanned. |
| `universe.fetchConcurrency` | 6 | Parallel symbol downloads per run. |
| `history.4h/1h/15m/5m` | 260/260/220/60 | Candles loaded. Must cover EMA200 warm-up (4H/1H) and the 100-bar BB rank (15m). |
| `history.oiPoints` | 100 | 15m OI points (25h). |

### regime (4H, per symbol)
| Key | Default | Meaning |
|---|---|---|
| `regime.adxPeriod` / `adxTrend` | 14 / 20 | ADX above `adxTrend` + EMA alignment → TREND, else RANGE. |
| `regime.emaFast` / `emaSlow` | 50 / 200 | Alignment: fast > slow and close > fast (or mirror). |
| `regime.atrPeriod` / `atrAvgPeriod` | 14 / 50 | ATR and the window of its average. |
| `regime.highVolAtrMult` | 1.8 | ATR > 1.8 × average → HIGH_VOL (overrides). |
| `routing.TREND/RANGE/HIGH_VOL` | spec §4 | Strategies allowed per regime. |
| `highVolStopMult` | 1.3 | HIGH_VOL stop distance × this. TPs scale too, so R multiples stay the same. |

### strategies.trend_pullback
| Key | Default | Meaning |
|---|---|---|
| `adxMin` | 30 | 4H ADX floor for the trend context (20 until 2026-12-02, see Chart analyst). |
| `emaBandFast` / `emaBandSlow` | 20 / 50 | 1H EMA band the pullback must reach. EMA50 is also the invalidation. |
| `fibLow` / `fibHigh` | 0.382 / 0.618 | Alternative zone: retracement of the last 1H impulse. |
| `swingPivot1h` | 3 | Bars each side for 1H swings (impulse, TP1 target). |
| `zoneLookback1h` | 4 | Zone touch must be within the last 4 closed 1H bars. |
| `swingPivot15m` / `triggerSwingMaxAge` | 2 / 24 | 15m lower-high detection and its max age for the break trigger. |
| `slAtr` | 0.5 | SL = zone far edge − 0.5 × ATR(1H). |
| `tp2R` / `tp1FallbackR` | 2 / 1 | TP2 in R. TP1 = previous swing high, or 1R if none lies between 0.5R and TP2. |
| `baseConfidence` | 55 | Starting confidence (+ADX strength, +5 when engulfing and break agree). |

### strategies.pre_pump
| Key | Default | Meaning |
|---|---|---|
| `bbPeriod` / `bbStd` | 20 / 2 | Bollinger bands on 15m. |
| `bbSqueezePct` / `bbRankWindow` | 10 / 100 | Squeeze = bandwidth in the lowest 10% of the last 100 bars. |
| `squeezeRecentBars` | 4 | Squeeze may be up to 4 bars old (the volume surge itself widens the bands). |
| `volBars` / `volMult` / `volAvgPeriod` | 3 / 2.5 / 20 | Last 3 bars' average volume > 2.5 × the prior 20-bar average. |
| `oiRisePct` / `oiWindowHours` / `flatPricePct` | 8 / 4 / 2 | OI +8% in 4h while price moved ≤ ±2%. |
| `btcMaxAdverse1hPct` | 1.5 | BTC's last 1h move against the bias must be < 1.5% (mirrored for short bias). |
| `minConditions` | 3 | Conditions (of 4) required for WATCH. |
| `rangeBars` | 16 | Watched range = last 16 × 15m (4h). |
| `breakoutVolMult` | 2 | WATCH → ENTRY: close beyond range with volume > 2 × average. |
| `watchValidBars` | 24 | WATCH lifetime (6h) for the upgrade. |
| `slAtr` / `tp1RangeMult` / `tp2RangeMult` | 0.25 / 1 / 2 | SL at range mid ∓ 0.25 ATR. TPs = 1× / 2× range height. |
| `baseConfidence` / `watchConfidence` | 50 / 40 | Starting confidence for ENTRY / WATCH. |

### strategies.funding_squeeze
| Key | Default | Meaning |
|---|---|---|
| `longFundingMax` | −0.0005 frac | Funding < −0.05% → short-squeeze long setup. |
| `shortFundingMin` | 0.0008 frac | Funding > +0.08% → long-squeeze short setup. |
| `oiRisePct` / `oiWindowHours` | 2 / 4 | Long: OI rose ≥ 2% in 4h. |
| `oiLocalHighFrac` | 0.98 | Short: OI ≥ 98% of its 24h max. |
| `recentBars` / `priorBars` | 8 / 32 | "No new low/high": last 8 bars did not exceed the extreme of the 32 before. |
| `swingPivot15m` / `triggerSwingMaxAge` | 2 / 24 | 15m structure-break trigger. |
| `slAtr` / `tp1R` / `tp2R` | 0.3 / 1.2 / 2.5 | SL beyond the last opposite swing; TPs in R. |
| `cvdBonus` / `cvdBars` | 8 / 16 | +8 confidence when CVD falls over 16 bars into a short. |

### strategies.liquidity_sweep
| Key | Default | Meaning |
|---|---|---|
| `equalMinTouches` / `equalTolAtr` / `equalLookback1h` | 2 / 0.15 / 72 | Equal highs/lows = ≥ 2 1H swings within 0.15 ATR, last 72h. |
| `swingPivot1h` | 3 | 1H swing strength for equal levels. |
| `volMult` / `volAvgPeriod` | 1.5 / 20 | Sweep candle volume > 1.5 × average. |
| `slAtr` | 0.1 | SL = wick tip ± 0.1 ATR(15m). |
| `entryZoneAtr` | 0.3 | Limit zone from the confirmation close back toward the level. |
| `weeklyBonus` | 8 | Extra confidence for PWH/PWL sweeps. |

### strategies.breakout_retest
| Key | Default | Meaning |
|---|---|---|
| `rangeBars` / `maxRangeAtr` | 20 / 3 | Range = 20 bars before the breakout, height < 3 ATR. |
| `volMult` / `volAvgPeriod` | 2 / 20 | Breakout candle volume > 2 × average. |
| `retestMaxBars` / `retestTolAtr` | 8 / 0.15 | First touch of the level within 8 bars, ±0.15 ATR. |
| `slAtr` / `entryZoneAtr` | 0.6 / 0.3 | SL beyond the level. Zone = level → level ± 0.3 ATR. |
| `tp1RangeMult` / `tp2RangeMult` | 1 / 2 | Measured move: 1× / 2× range height. |

## New strategies (Nov 2026)

New strategies go through the same pipeline (regime routing → confluence → anti-late → risk → Telegram) and
get the same trade management. While a strategy has `isNew: true`:
- Telegram shows `🆕` before its name ("Strategies: Trend Pullback + 🆕 Session Breakout").
- With `newStrategies.capOnlyNewAtC: true` (default), a group made **only** of new strategies is Grade C.
  An old strategy joining (same group or a later confluence upgrade) grades normally.

Turn any strategy (old or new) on/off instantly on `/engine` → "Strategiyalarni yoqish / o'chirish". The
override is stored in Mongo (`EngineSettings`) and applied from the next cron run. The config value is the default.

Quick estimate per new strategy: `npm run backtest:new -- --strategy <name> [--days 180] [--symbols …] [--risk]`.
It runs old-only vs old + that strategy and prints the strategy's numbers, agreement with old strategies, and the engine delta.

### common keys (any strategy block)
| Key | Default | Meaning |
|---|---|---|
| `isNew` | true on new ones | 🆕 tag + Grade C cap (see above). Set to false once you trust it. |
| `maxPerSymbolPerDay` | — | Sent signals per symbol per UTC day from this strategy (checked in `decide`). |
| `newStrategies.capOnlyNewAtC` | true | Only-new-strategy signals capped at Grade C. |
| `newStrategies.tag` | 🆕 | Prefix shown in Telegram. |

### strategies.session_breakout (6)
| Key | Default | Meaning |
|---|---|---|
| `maxPerSymbolPerDay` | 1 | One session signal per symbol per day (London and NY together). |
| `asia.startHour` / `endHour` | 0 / 7 | Asia range = 15m bars opening in [00:00, 07:00) UTC. |
| `london` / `newYork` | 7–9 / 13–15 | Breakout windows (UTC). The breakout candle must open inside one. |
| `dstAdjust` / `dstShiftHours` | false / 1 | false = hours used all year as written. true = London/NY hours are summer times and shift 1h later while EU/US DST is off. Asia never shifts. |
| `minRangeAtr1h` / `maxRangeAtr1h` | 0.5 / 2.5 | Skip the day if Asia height is outside 0.5–2.5 × ATR(14, 1H). |
| `minAsiaBarsFrac` | 0.9 | Asia needs ≥ 90% of its 15m bars (data-gap guard). |
| `volMult` / `volAvgPeriod` | 1.8 / 20 | Breakout candle volume > 1.8 × SMA20 of the bars before it. Must be the day's first close beyond the level. |
| `confirmBars` | 2 | The next 2 candles must close outside. A close back inside = sweep → no signal (Liquidity Sweep's job). The signal is sent after these 2 candles. |
| `zoneAtr` | 0.2 | Entry zone = Asia High ± 0.2 ATR(15m) (retest). Mirror at Asia Low. |
| `slBufferAtr` | 0.1 | "Below retest" stop = zone low − 0.1 ATR(15m). The tighter of it and the Asia midpoint is used… |
| `minSlAtr` / `minSlAtrTf` | 0.7 / 15m | …but never closer than 0.7 × ATR(15m) to the entry. `1h` was backtested: much worse (PF 0.51). |
| `tp1R` / `tp2RangeMult` | 1 / 1 | TP1 = 1R. TP2 = breakout level ± 1 × Asia height. |
| `validMin` | 60 | Unfilled zone expires after 60 min. |
| `baseConfidence` / `volBonusMax` | 55 / 10 | Confidence 55 + up to 10 for volume above 1.8x. |

Routing: TREND and RANGE (not HIGH_VOL). Note that many Asia ranges are tight. The stop is then small
vs fees, so the existing `antiLate.maxCostR` filter rejects about 3 of 4 raw breakouts.

### MarketContext (cross-symbol)
`context.ts` builds one `MarketContext` per cycle from all symbols' closed-candle snapshots (live and
backtest identical). Strategies get it as `input.ctx`. Live saves a copy to `EngineMarketState` for the website
(`GET /api/engine/market`). BTCUSDT must be in the universe. If it isn't, cross-symbol strategies stay
silent and the run result reports it.

### strategies.relative_strength (7)
| Key | Default | Meaning |
|---|---|---|
| `rsShortHours` / `rsLongHours` | 4 / 24 | RS = symbol % return − BTC % return over 4h and 24h (15m closes). |
| `btcMovePct` / `rsMinPct` | 2 / 3 | Watchlist LONG when BTC 4h < −2% and RS 4h > +3%. SHORT: BTC 4h > +2% and RS 4h < −3%. |
| `watchHours` | 12 | Entry stays 12h after the last 15m close where the condition held. Rebuilt from candles each cycle (no hidden state). |
| `rsLongWeight` / `topN` | 0.5 / 3 | Score = RS 4h + 0.5 × RS 24h. Only the top 3 per side may trigger. |
| `btcSwingPivot` / `btcSwingLookback` | 2 / 32 | BTC "higher low" = last 15m swing low (2-bar pivot) above the previous one, within 32 bars. Short: lower high. |
| `btcEma` / `reclaimBars` | 20 / 4 | BTC closes above EMA20 after a close below it in the last 4 bars ("reclaim"). Short: closes below after being above. |
| `rangeBars` | 16 | Symbol trigger: last 15m close breaks the high (low) of the previous 16 bars, and the previous close had not. |
| `entryZoneAtr` | 0.3 | Limit zone from the trigger close back 0.3 ATR(15m). |
| `slAtr` / `minSlAtr` | 0.2 / 0.7 | SL = range midpoint ∓ 0.2 ATR, at least 0.7 ATR(15m) from entry. *(Not in the spec; my choice.)* |
| `tp1R` / `tp2R` | 1.2 / 2.5 | TPs in R. *(Not in the spec; my choice.)* |
| `baseConfidence` / `rsBonusPerPct` / `rsBonusMax` | 55 / 2 / 10 | +2 per 1% of RS above 3%, max +10. |

Routing: TREND, RANGE and HIGH_VOL. The website `/engine` shows the live watchlist and the BTC trigger state.

## Data providers (Part A)

`providers/registry.ts` lists every source: cost (free/paid), the env var holding its key, and what the backtest can use.
`providers/runtime.ts` (`ProviderRun`) wraps every call: cache with TTL, retry with exponential backoff, a cooldown after
HTTP 429/418 (honours Retry-After), and health per run. Health is **ok**, **degraded** (an error, stale data or a cached
value served) or **down** (N failed runs in a row), plus **disabled**. Calls never throw. A failed or disabled provider
returns null, and its factor is skipped: no points, no block. Error text has query strings stripped, so keys in URLs never
reach logs or the DB. Health is saved each run (`EngineMarketState.providers`) and shown on `/engine`.

`data-factors.ts` adds the new sources as **confidence points only** to every strategy's signals. Values are stored as
`df_*` features on each signal row, and readable reasons go into Telegram ("Reasons: …", now up to 8).
`npm run backtest:data` runs the engine with these factors off and on, and prints for every boolean `df_*` factor how
signals did **with vs without** it. The same table is on `/engine` (from live rows).

| Key | Default | Meaning |
|---|---|---|
| `providers.retries` / `backoffMs` | 2 / 400 | Retries per call; first delay 400 ms, doubling. |
| `providers.rateLimitCooldownMs` | 120 000 | After 429/418 the provider is skipped for 2 min (or Retry-After). |
| `providers.downAfterFailures` | 3 | Failed runs in a row → "down". |
| `providers.staleMin` | 10 | No fresh data for 10 min → "degraded". |
| `providers.<id>.enabled` | per source | Turn a source off. Paid sources also need their env key. |
| `factorStats.prefixes` / `minSignals` | df_, sf_rsi_div, sf_cvd_div / 10 | Which boolean features get a with/without row. Edge is shown only with ≥ 10 closed trades per side. |

### A2: order flow (`orderflow.ts`, `providers.orderflow`, `dataFactors.orderflow`) — free
Klines carry taker **buy** volume, so delta = buy − (volume − buy) and CVD is its running sum. That is the exact
aggTrades delta at candle resolution. It needs no WebSocket, costs no extra requests, and history exists (backtestable).
1m CVD is added with Strategy 11, which monitors symbols close to a zone.

| Key | Default | Meaning |
|---|---|---|
| `absTf` / `absWindow` / `absLookback` | 5m / 3 / 48 | Absorption window = last 3 × 5m (15 min). Average from the 48 candles (4h) before it. |
| `absMult` / `absMaxMoveAtr` | 3 / 0.3 | Aggressive buys (sells) > 3× average, the window's delta on that side, yet price moved < 0.3 ATR(15m) that way. The window range is the zone. Buy absorption = bearish, sell absorption = bullish. |
| `divLookback` | 20 | Delta divergence (15m): new high (low) vs the last 20 bars without a new CVD high (low). |
| `cvdTrendBars` | 4 | Stored `df_cvd_trend_15m` = delta of the last 4 bars ÷ their volume (−1…1). No points. |
| `absorptionAlignedPts` / `absorptionOpposedPts` | +8 / −8 | Absorption on the trade's side / against it. |
| `divergenceAlignedPts` / `divergenceOpposedPts` | +5 / −5 | Same for delta divergence. |

First backtest (180d × 20 coins): absorption **against** the trade = 72 signals, avgR −0.38, PF 0.47 (vs −0.07
without), a strong warning. Absorption with the trade: +0.10 R edge (43 trades). Delta divergence "aligned" did
**worse** (−0.26 R edge, 100 trades), so its +5 is not supported yet.

### A1: order book (`orderbook.ts`, `providers/orderbook-live.ts`, `providers.orderbook`, `dataFactors.orderbook`) — free
REST depth snapshot (`/fapi/v1/depth`, 1000 levels, weight 20) once a minute for a **watch set**: symbols with a fresh raw
signal, symbols with an active signal, then the top N by volume. After the first evaluation, those symbols get the book
attached and are evaluated again, so book factors land on the same signal. Each snapshot is compared with the previous one
(`EngineBookState`) to tell walls apart: **persists**, **eaten** (price traded through it) or **pulled** (vanished before
price got there, a possible spoof). Changes are recorded compactly in `EngineWallEvent` (TTL). Raw books are not stored
(storage). Limits of REST: minute resolution, so fast spoofs are invisible. For BTC, 1000 levels cover only about ±0.2%,
so imbalance is measured over the covered range and flagged `partial` (`*` on the website). **Not backtestable**: walls are
recorded from now on. Binance's next-day archive has ±1% depth only, which could back an imbalance backtest later.

| Key | Default | Meaning |
|---|---|---|
| `providers.orderbook.depthLimit` | 1000 | Levels per side per snapshot. |
| `providers.orderbook.maxSymbols` / `alwaysWatchTop` | 10 / 4 | Watch-set cap (≈ 200 weight/min). Top 4 by volume are always watched, for wall history. |
| `providers.orderbook.ttlMs` | 50 000 | Snapshot cache (one per cron minute). |
| `imbalanceRangesPct` / `imbalanceThreshold` | [0.5, 1] / 0.2 | (bid − ask) / (bid + ask) notional within ±0.5% / ±1%. Above +0.2 = bid imbalance (the first range is used for points). |
| `bucketPct` / `wallMult` / `minWallUsd` | 0.05 / 5 / 100 000 | Levels grouped into 0.05% buckets. A wall = bucket > 5× the side's average and ≥ $100k. |
| `maxWallsPerSide` / `wallMaxDistPct` | 5 / 2 | Strongest 5 walls per side within ±2% of mid. |
| `persistMinFrac` | 0.5 | Same wall next minute with ≥ 50% of its size = persists. |
| `imbalanceAlignedPts` / `imbalanceOpposedPts` | +3 / −3 | Any strategy. |
| `prePumpImbalancePts` | +4 | Extra for Pre-Pump when the imbalance supports it. |
| `wallAheadAtr` / `wallAheadPts` / `breakoutStrategies` | 1 / −6 / breakout types | Opposing wall within 1 ATR(15m) beyond the entry zone → −6 for Breakout Retest, Session Breakout, Relative Strength, Pre-Pump. |
| `wallBehindAtr` / `wallBehindPts` | 0.5 / +4 | A persisting wall just behind the zone (support for a long). |
| `sweepWallAtr` / `sweepWallPts` | 0.3 / +5 | Liquidity Sweep: the swept level (≈ stop) sits on a wall. |
| `eventRetentionDays` | 30 | Wall events kept 30 days. |

### A5: positioning (`positioning.ts`, `providers/positioning-live.ts`, `providers.positioning`, `dataFactors.positioning`) — free
Three Binance ratios for the same watch set as the order book: **global long/short account ratio** (the crowd),
**top-trader long/short position ratio**, and **taker buy/sell volume ratio**. Each current value (5m) is ranked against
its last 30 days (2h points, 360 = what the endpoint returns). Top or bottom 10% = extreme. **Backtestable**: the same
three ratios are in the data.binance.vision daily metrics archive (5m), cached under `.cache/backtest/positioning/`.

| Key | Default | Meaning |
|---|---|---|
| `providers.positioning.historyTtlMs` / `currentTtlMs` | 2h / 5 min | Cache for the 30-day history and the current point (6 calls per symbol per refresh; Binance allows ~1000 / 5 min). |
| `windowDays` / `extremePct` / `minHistoryPoints` | 30 / 10 / 100 | Percentile window, extreme band, minimum history (else unknown → no factor). |
| `contrarianStrategies` / `crowdAgainstPts` | Funding Squeeze, Liquidity Sweep / +6 | Crowd extreme on the **other** side (e.g. crowd very long while we short): contrarian fuel. |
| `crowdWithPts` | −3 | Any strategy joining a crowd that is extreme on the **same** side. |
| `momentumStrategies` / `takerWithPts` | breakout types / +3 | Taker flow extreme in the trade direction. |

Stored per signal: `df_ls_global(_pct)`, `df_ls_top(_pct)`, `df_taker_ratio(_pct)`, and the flags `df_crowd_against`,
`df_crowd_with`, `df_taker_extreme_with`, `df_top_traders_with`. The flags are in the with/without table.

### A4: spot vs futures volume (`spotflow.ts`, `providers/spotflow-live.ts`, `providers.spotflow`, `dataFactors.spotflow`) — free
USD volume (close × volume) of the futures contract vs the same coin's **spot** pair (1000PEPEUSDT → PEPEUSDT). Using USD
makes contract sizes irrelevant. Futures normally trade about 8–11× spot. What matters is a change from that **normal**:
`spike` = futures/spot ratio over the last hour ÷ its 7-day median. A move into the signal with spike ≥ 1.5 = **futures-driven**
(leverage, less healthy). Spike ≤ 0.7 = **spot-driven** (real buying or selling, healthier). Coins without a spot pair get no
factor. Live uses spot klines from api.binance.com (a separate weight budget from futures) for the watch set.
**Backtestable**: spot kline history is cached under `.cache/backtest/spot/`.

| Key | Default | Meaning |
|---|---|---|
| `providers.spotflow.baselineTtlMs` / `windowTtlMs` / `noSpotTtlMs` | 30 min / 1 min / 24h | Cache for the 1h baseline, the 15m window, and "no spot pair". |
| `windowBars` / `baselineHours` / `minAlignedFrac` | 4 / 168 / 0.8 | Window = last 4 × 15m. Baseline = median hourly ratio over 7 days, needing ≥ 80% matching hours. |
| `futuresSpike` / `spotSpike` | 1.5 / 0.7 | Spike thresholds for futures-driven / spot-driven. |
| `minMovePct` | 0.5 | Only judged when the window moved ≥ 0.5% in the trade direction. |
| `spotDrivenPts` / `futuresDrivenPts` | +4 / −4 | Any strategy. |
| `prePumpSpotPts` | +3 | Extra for Pre-Pump on a spot-driven move. |

Stored: `df_fut_spot_ratio`, `df_fut_spot_spike`, flags `df_spot_driven` / `df_futures_driven`.

### shared
| Key | Default | Meaning |
|---|---|---|
| `entryZoneAtr` | 0.3 | Limit zone for trigger-candle strategies: close → close ∓ 0.3 ATR(15m). |
| `factors.*` | 5/5/5/3 pts | Supporting factors (RSI divergence, CVD divergence, RS vs BTC over 4h, VWAP side). Points only, never standalone. |
| `confluence.windowMin` | 30 | Same symbol + direction within 30 min → one message. A later joiner sends an "upgrade" reply. |
| `confluence.extraStrategyPts` | 10 | Confidence per extra agreeing strategy. |
| `confluence.gradeB` / `gradeA` | 2 / 3 | Strategies needed for grade B / A. |
| `antiLate.maxChaseAtr` | 0.8 | Price > 0.8 ATR(15m) past the zone → MISSED. Retried each minute until expiry: sent if price returns. |
| `antiLate.expiryMin` | 45 | Unfilled limit zone expires (3 × 15m) → "EXPIRED" reply. |
| `antiLate.minRR` | 1.8 | Minimum R:R from zone midpoint to TP2. |
| `antiLate.maxCostR` | 0.25 | Skip if fees+slippage > 0.25R (stop too tight for the edge to survive costs). |
| `cooldown.sameSetupHours` | 4 | Same symbol + strategy + direction silenced for 4h. |
| `cooldown.maxPerHour` | 10 | Messages per rolling hour. Highest grade wins, ENTRY before WATCH. |
| `lifecycle.tp1ClosePct` | 0.5 | Fraction closed at TP1. All results are whole-position R: `pct × TP1 R + (1 − pct) × exit R`. |
| `lifecycle.beOffsetR` | 0 | After TP1 the stop moves to entry + this many R (0 = exactly the fill price). |
| `lifecycle.trailEnabled` / `trailAtrMult` | true / 1.5 | After TP1: stop = best extreme since TP1 ∓ 1.5 × ATR(15m at signal time), moved only toward profit, never below breakeven. Exit → "trail" status. |
| `lifecycle.maxHoldHours` | 48 | Filled trades still open after 48h are closed at market ("timeout"). |
| `lifecycle.maxUpdatesPerRun` | 40 | Active signals updated per run (Binance load). |
| `backtest.days` / `roundTripCostPct` | 180 / 0.12 | Backtest window and round-trip cost (also used by `maxCostR` and `netR` live). |

## Structural targets + path check (`targets.ts`, config `targets.*`)

Runs after each strategy, before the supporting factors. It never changes the entry zone or the stop.

- **Levels ahead of the zone:** weekly H/L (3), daily H/L (2), equal H/L (2), unbroken 4H swings (2),
  unbroken 1H swings (1), unmitigated 1H order blocks (1), round numbers (1), live book walls (1, live only).
  Levels within `mergeAtr1h` × ATR(1H) merge. Two independent kinds add +1 (max 3). Swings that sit on a
  daily or weekly H/L count once.
- **`mode: "structure"`** (or per strategy via `byStrategy`): TP1 = first level between `tp1MinR` and `tp1MaxR`,
  TP2 = first strength ≥ `tp2MinStrength` level beyond TP1 (≤ `tp2MaxR`). Both sit `frontRunAtr` × ATR(15m)
  before the level. No level → the strategy's own TP. A close strong level after TP1 makes R:R small, so
  `antiLate.minRR` rejects the signal.
- **`pathFilter`:** a strength ≥ `minStrength` level closer than `minRoomR` → `rejected_rr` ("path blocked").
- **Factors, recorded in every mode:** `tgt_room_r` / `tgt_room_src` (distance to the first strong level),
  `tgt_room_lt1`, `tgt_path_blocked`, plus `tgt_tp1_src` / `tgt_tp2_src` / `tgt_tp1_r` / `tgt_tp2_r` in structure mode.
- **A/B:** `npm run backtest:targets` runs fixed / fixed+path / structure / structure+path, splits the period into
  halves, breaks results down per strategy, and shows outcome by room bucket.

## Chart analyst (`analyst/`, config `analyst.*`)

Reads the **whole chart** of each symbol once per cycle, before the strategies run, and turns it into one
conclusion. Strategies receive it as `input.analysis`. Every signal stores it as `an_*` features (DB, backtest,
the website with/without table via the `an_` prefix), and Telegram shows a "📊 Chart tahlili" block under "Nega kirildi".

```
1D (from closed 4H) ┐
4H                  ├─ structure: BOS/CHoCH state + HH/HL sequence ─┐
1H                  ┘                                                ├─ bias −100…+100 ─ phase ─ levels / scenarios
OI × price 4h/24h + funding crowding ── flow ───────────────────────┤
breadth (ctx) ── market ─────────────────────────────────────────────┘
location: premium/discount in the 4H/1D range · stretch: ATR distance to 4H EMA50 / 1H EMA20
```

| File | Role |
|---|---|
| `analyst/structure.ts` | `readStructure` (confirmed swings only, no look-ahead), `dailyFrom4h` (complete UTC days) |
| `analyst/flow.ts` | `oiQuadrant`: new_longs / short_covering / new_shorts / long_liquidation / oi_build / oi_flush; `fundingCrowd` |
| `analyst/index.ts` | `analyzeChart` → `ChartRead`; `analystFactors` (per signal); `analystGate` |
| `analyst/explain.ts` | Uzbek text from the `an_*` factors (bias, structure, location, OI, scenarios, conclusion) |

Phases: `range` (|bias| < 25), `reversal` (fresh 4H CHoCH), `extended` (≥ 3 ATR from 4H EMA50 in the bias direction),
`pullback` (1H structure against the bias or price under 1H EMA20), `impulse`.

**Measured, not assumed** (`npm run backtest:analyst`, raw engine, 2026-12-02):

| Finding | 13 coins × 180d | 9 other coins × 170d |
|---|---|---|
| Entry while **1H structure is against the trade** (pullback still running) | 701 trades, −82R, worse in both halves and both directions | worse in both halves |
| **Gate `h1Against` on** (real run, not post-hoc) | −112.0R → **−23.5R** (halves −110.9 → −63.5, −1.1 → +40.0) | −10.0R → **+16.4R** (−52.1 → −32.4, +42.1 → +48.8) |
| `an_overextended` (strong momentum) | +0.080R vs −0.098R | +0.087R vs −0.038R |
| Trade with the whole-chart bias (`an_with`) | no edge | no edge |
| `minAlign` gate (block counter-bias) | no edge at any threshold | — |

So the gate `h1Against` is **on**; `minAlign` and all points stay off. The lesson the data gives: wait until 1H has
broken back in the trade direction; strength continues more often than dips get bought.

**Round 2 (same day), every change tested by a real run on both coin sets:**

| Change | Why | 13 coins × 180d | 9 other coins × 170d |
|---|---|---|---|
| baseline (h1Against on) | | −23.5R, PF 0.98 | +16.4R, PF 1.03 |
| + gate `chochWith4h` | fresh 4H CHoCH in the trade direction: 462 trades −97R, negative in all 4 halves | +29.0R | +59.9R |
| + `trend_pullback.adxMin` 20 → 30 | ADX < 30 pullbacks lost in all 4 halves, ≥ 35 won in all 4 | +66.7R | +37.7R |
| + `pre_pump` silent | negative in all 4 halves even after the gate | −0.2R | +31.3R |
| **all together (live default)** | | **+86.5R, PF 1.20, win 48%** (halves +34.7 / +51.8) | **+56.9R, PF 1.22, win 49%** (+7.6 / +49.3) |

About half as many signals. Long went from −66R to ≈ 0 (set A) and +33R (set B); short stayed positive. Both sets cover
the same months (Jun–Nov 2026, mostly falling market) and the thresholds were picked on them, so treat this as
promising, not proven: watch live results and re-run `npm run backtest:analyst` on new months.

| Key | Default | Meaning |
|---|---|---|
| `analyst.enabled` | true | Master switch (off → no `an_*` factors, no gate). |
| `structure.pivot1d/4h/1h` / `seqWeight` | 2 / 3 / 3 / 0.4 | Swing pivots; share of the HH/HL sequence in a timeframe score. |
| `weights` | d1 .3, h4 .3, h1 .15, flow .15, market .1 | Bias weights (re-normalised when a part is missing). |
| `location.range4hBars` / `range1dBars` | 60 / 30 | Dealing range for premium/discount. |
| `location.premium` / `discount` | 0.75 / 0.25 | `an_premium_long` / `an_discount_short`. |
| `extension.overextAtr4h` / `overextAtr1h` | 3 / 2.5 | `an_overextended` and the `extended` phase. |
| `flow.price4hPct/oi4hPct/price24hPct/oi24hPct` | 0.75 / 1.5 / 2 / 3 | OI × price thresholds (smaller = flat). |
| `flow.crowdedLong` / `crowdedShort` | 0.0005 / −0.0003 | Funding crowding (frac). |
| `alignThreshold` | 30 | `an_with` / `an_against`. |
| `points.*` | 0 | Confidence per flag — measure only. |
| `gate.enabled` / `h1Against` / `chochWith4h` / `minAlign` / `strategies` | true / true / true / null / [] | Hard filters (rejected_rr, note says why). |

Run: `npm run backtest:analyst [-- --days 180 --symbols … --end 2026-11-30T00:00:00Z --gate off|h1|h1,choch4h|h1,align:-40 --set a.b=1 --disable pre_pump --json out.json]`.
Every table shows the whole period and both halves; set a weight only when the effect has the same sign in both.

## Risk manager (`risk/`, config `risk.*`)

```
strategies → confluence → anti-late → hourly cap → RISK MANAGER → Telegram / DB
```
`risk/manager.ts` (pure) reviews every "send" decision and sets `decision.risk`: **allow**, **downgrade**
(one grade), **replace** (cancels the weakest *unfilled* active signal, which gets a "🔁 Replaced by better setup" reply) or
**block** (`decision = "risk_blocked"`, saved with `riskReason` / `riskNote`). `risk/state.ts` (pure) is
the pause state machine. It produces the Telegram notices (paused / resumed / news heads-up / warnings
in active signal threads). `risk/live.ts` is the Mongo/Binance glue. The backtest calls the same two pure functions.

Blocked ENTRY signals are simulated in the background (`shadowStatus`, `shadowNetR`), so the Risk page
and the backtest can show whether each filter saved R (negative would-be R) or cost R.
If the risk layer throws, the engine **fails open** (signals still go out) and the error is in the run result.

| Key | Default | Meaning |
|---|---|---|
| `risk.enabled` | true | Master switch. false = risk manager skipped. |
| `risk.filters.*` | all true | Default on/off per filter. The website Risk page overrides them (stored in `RiskState`). |
| `risk.btc.liveInterval` / `liveCandles` | 1m / 30 | BTC candles fetched every run for the kill-switch (backtest uses 5m). |
| `risk.btc.windowMin` | 15 | Sharp-move window: close vs window high (drop) / window low (pump). |
| `risk.btc.dropPct` / `pumpPct` | 2.5 / 2.5 | Drop → block new LONGs; pump → block new SHORTs. |
| `risk.btc.pauseMin` | 60 | Kill-switch length after the last detection (re-detection extends it). |
| `risk.btc.atrPeriod` / `atrAvgPeriod` / `atrMult` | 14 / 50 / 2 | BTC 1H ATR(14) > 2 × SMA50 of ATR → extreme volatility. |
| `risk.btc.extremeVolAllowedGrades` | ["A"] | Grades still allowed during extreme volatility. |
| `risk.exposure.maxSameDirection` | 4 | Active (pending/open/tp1) entries in one direction. |
| `risk.exposure.maxTotal` | 8 | Active entries in total. |
| `risk.exposure.maxPerSector` | 2 | Active entries per sector (`risk/sectors.json`). |
| `risk.exposure.limitUnknownSector` | false | Whether symbols not in sectors.json ("other") obey the sector limit. |
| `risk.exposure.replaceWeaker` | true | At a limit, a strictly higher-grade newcomer replaces the weakest unfilled active signal. |
| `risk.correlation.lookbackHours` | 168 | 1H returns over 7 days. |
| `risk.correlation.threshold` | 0.85 | Pearson correlation counted as "correlated". |
| `risk.correlation.blockAtCount` | 2 | Block when correlated with ≥ 2 active same-direction signals. |
| `risk.correlation.downgradeAtCount` | 1 | Downgrade one grade when correlated with ≥ 1 (0 = off). |
| `risk.correlation.minPoints` | 100 | Fewer overlapping hours → correlation unknown, not blocked. |
| `risk.lossStreak.count` / `pauseMin` | 4 / 120 | 4 SL closes in a row → 2h pause from the last SL. |
| `risk.news.beforeMin` / `afterMin` | 30 / 30 | No new signals from 30 min before to 30 min after an event. |
| `risk.news.noticeMin` | 60 | "📅 CPI at 13:30 UTC — signals will pause 13:00–14:00" + warnings to active threads. |
| `risk.news.feedEnabled` / `feedUrl` / `feedRefreshHours` | true / FF weekly JSON / 6 | Optional calendar feed. Manual events (events.json + website) always apply. |
| `risk.news.feedCountries` / `feedKeywords` | USD / CPI, FOMC, NFP, PPI… | Feed events kept: High impact, these countries, title contains a keyword. |
| `risk.shadow.enabled` / `maxUpdatesPerRun` | true / 20 | Background simulation of blocked signals. |

Editable files: `risk/sectors.json` (symbol → sector), `risk/events.json` (manual events, UTC).
Website `/risk`: status, active trades with current stop, blocked today, per-filter stats, filter toggles, event editor.
`npm run backtest:engine` prints results without and with the risk layer side by side (`--no-risk` to skip).

## Data notes
- OI: live = `/futures/data/openInterestHist` (15m). Backtest = data.binance.vision daily `metrics`
  archive (5m), because the REST endpoint keeps only 30 days.
- Funding: live = current `lastFundingRate`. Backtest = last settled rate at t. These are close but not identical.
- Live runs at minute resolution while triggers use closed 15m candles. The extra live benefit is
  the anti-late check on the real current price.

## ML
Every `EngineSignal` row stores `features` (flat map of ~40 values at signal time: regime, ADX,
ATR ratio, funding, OI changes, volume ratios, RSI, BB percentile, strategy flags, per-strategy
factors) plus labels (`status`, `netR`, `mfeR`, `maeR`, `hitTp1`). `npm run backtest:engine -- --csv`
writes the same columns for history. Train a model (e.g. XGBoost) on `hitTp1` / `netR > 0`. Use its
probability to re-weight `confidence` or as a gate.
