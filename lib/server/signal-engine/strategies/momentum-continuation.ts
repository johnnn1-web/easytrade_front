/**
 * 8. Momentum Continuation / bear-bull flag (new, Dec 2026). Built for sharp moves where price runs far
 * from the EMAs and Trend Pullback (which needs an EMA20–50 touch) stays silent. No EMA anywhere.
 * On 15m (short described; long is the mirror):
 *   1. Impulse: the impulse low L sits `flagMinBars`–`flagMaxBars` bars before the last closed bar; the
 *      impulse high H = max high in the `impulseMaxBars` bars up to L. H − L ≥ impulseAtr1h × ATR(1H).
 *   2. Flag: bars after L up to the bar before the trigger. Flag high FH; depth = (FH − L) / (H − L) must be
 *      in [minDepth, maxDepth] (shallow pullback — our only stable pullback edge, see pullback study Dec 2).
 *      Flag never trades below L (else the break already happened). Flag avg volume ≤ maxFlagVolRatio × impulse avg.
 *   3. Trigger: last 15m close < L while the previous close was ≥ L (fresh break), volume ≥ triggerVolMult × flag avg.
 *   4. Optional BTC filter: BTC 1H return over `btcHours` in the trade direction (or BTC itself).
 * Levels: zone from the trigger close; SL = FH + slBufferAtr × ATR(15m) (min minSlAtr × ATR(15m));
 * risk must be ≤ maxRiskImpulseFrac × impulse. TP1 = tp1R, TP2 = measured move L − tp2ImpulseMult × (H − L)
 * (at least tp2MinR).
 */
import { last } from "../indicators";
import type { Direction, Signal, Strategy, StrategyInput } from "../types";
import { buildEntry, entryMid, round, sign, zoneFromClose } from "./helpers";

function evaluate(symbol: string, input: StrategyInput): Signal | null {
  const { data, ind, cfg } = input;
  const p = cfg.strategies.momentum_continuation;
  const c = data.c15m;
  const n = c.length;
  if (n < p.flagMaxBars + p.impulseMaxBars + 3) return null;
  const atr = last(ind.m15.atr);
  const atr1h = last(ind.h1.atr);
  if (!(atr > 0) || !(atr1h > 0)) return null;
  const t = n - 1; // trigger = last closed bar
  const cur = c[t]!;
  const prev = c[t - 1]!;

  for (const d of ["short", "long"] as Direction[]) {
    const s = sign(d);
    // "extreme" in trade direction: low for short, high for long. ext(i) bigger = further in trade direction.
    const ext = (i: number) => (d === "short" ? -c[i]!.low : c[i]!.high);
    const back = (i: number) => (d === "short" ? c[i]!.high : -c[i]!.low); // counter-direction extreme

    // 1. Impulse end L: the most extreme bar in [t − flagMaxBars, t − flagMinBars], and nothing beyond it after it.
    let iL = -1;
    for (let i = t - p.flagMaxBars; i <= t - p.flagMinBars; i++) if (iL < 0 || ext(i) >= ext(iL)) iL = i;
    if (iL < 0) continue;
    let flagOk = true;
    for (let i = iL + 1; i < t; i++) if (ext(i) > ext(iL)) flagOk = false;
    if (!flagOk) continue;
    const level = d === "short" ? c[iL]!.low : c[iL]!.high;

    // 3. Fresh break of L on the trigger bar.
    if (!(s * (cur.close - level) > 0 && s * (prev.close - level) <= 0)) continue;

    // Impulse start H.
    let iH = iL;
    for (let i = Math.max(0, iL - p.impulseMaxBars); i < iL; i++) if (back(i) >= back(iH)) iH = i;
    const start = d === "short" ? c[iH]!.high : c[iH]!.low;
    const impulse = Math.abs(start - level);
    if (iH >= iL || impulse < p.impulseAtr1h * atr1h) continue;

    // 2. Flag depth + volume.
    let fh = d === "short" ? -Infinity : Infinity;
    let flagVol = 0;
    for (let i = iL + 1; i < t; i++) {
      fh = d === "short" ? Math.max(fh, c[i]!.high) : Math.min(fh, c[i]!.low);
      flagVol += c[i]!.volume;
    }
    const flagBars = t - iL - 1;
    if (flagBars < 1) continue;
    const depth = Math.abs(fh - level) / impulse;
    if (depth < p.minDepth || depth > p.maxDepth) continue;
    let impVol = 0;
    for (let i = iH; i <= iL; i++) impVol += c[i]!.volume;
    const flagAvg = flagVol / flagBars;
    const impAvg = impVol / (iL - iH + 1);
    const flagVolRatio = impAvg > 0 ? flagAvg / impAvg : NaN;
    if (!(flagVolRatio <= p.maxFlagVolRatio)) continue;
    const trigVol = flagAvg > 0 ? cur.volume / flagAvg : NaN;
    if (!(trigVol >= p.triggerVolMult)) continue;

    // 4. BTC agrees.
    let btcPct: number | null = null;
    const b = data.btc1h;
    if (b.length > p.btcHours) {
      btcPct = (b.at(-1)!.close / b.at(-1 - p.btcHours)!.close - 1) * 100;
      if (p.btcFilter && symbol !== "BTCUSDT" && !(s * btcPct > 0)) continue;
    }

    // Levels.
    const zone = zoneFromClose(cur.close, atr, p.entryZoneAtr, d);
    const mid = entryMid(zone[0], zone[1]);
    let stop = fh + s * -1 * p.slBufferAtr * atr; // short: above FH, long: below FL
    if (s * (mid - stop) < p.minSlAtr * atr) stop = mid - s * p.minSlAtr * atr;
    const risk = Math.abs(mid - stop);
    if (risk > p.maxRiskImpulseFrac * impulse) continue;
    const measured = level + s * p.tp2ImpulseMult * impulse;
    const tp2 = s * (measured - mid) >= p.tp2MinR * risk ? measured : mid + s * p.tp2MinR * risk;
    const impulseAtr = impulse / atr1h;

    return buildEntry({
      input,
      strategy: "momentum_continuation",
      direction: d,
      zone,
      stopLoss: stop,
      tp1: mid + s * p.tp1R * risk,
      tp2,
      confidence:
        p.baseConfidence +
        Math.min(p.impulseBonusMax, Math.max(0, (impulseAtr - p.impulseAtr1h) * p.impulseBonusPerAtr)) +
        (depth <= p.shallowDepth ? p.shallowBonus : 0),
      invalidation: { timeframe: "15m", level: fh, description: `15m close back ${d === "short" ? "above" : "below"} the flag ${d === "short" ? "high" : "low"}` },
      reasons: [
        `Impulse ${impulseAtr.toFixed(1)} ATR(1H) ${d === "short" ? "down" : "up"}`,
        `Shallow flag (${(depth * 100).toFixed(0)}% retrace, ${flagBars} bars, vol ${flagVolRatio.toFixed(2)}x impulse)`,
        `Broke impulse ${d === "short" ? "low" : "high"} with ${trigVol.toFixed(1)}x volume`,
      ],
      factors: {
        mc_impulse_atr1h: round(impulseAtr, 3),
        mc_depth: round(depth, 3),
        mc_flag_bars: flagBars,
        mc_flag_vol_ratio: round(flagVolRatio, 3),
        mc_trigger_vol: round(trigVol, 2),
        mc_btc_pct: btcPct === null ? null : round(btcPct, 3),
      },
    });
  }
  return null;
}

export const momentumContinuation: Strategy = { name: "momentum_continuation", evaluate };
