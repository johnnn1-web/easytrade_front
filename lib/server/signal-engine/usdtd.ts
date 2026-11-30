/**
 * USDT dominance helpers — pure (no DB, no network), shared by the backfill script, live and backtest.
 */
export interface UsdtdSample {
  t: number;
  v: number;
}

const H = 3_600_000;

/** [time, value] pairs → value per whole hour (last value inside each hour). */
export function hourly(pairs: [number, number][]): Map<number, number> {
  const out = new Map<number, number>();
  for (const [t, v] of pairs) if (Number.isFinite(v) && v > 0) out.set(Math.floor(t / H) * H, v);
  return out;
}

/**
 * Approximate USDT.D per hour: USDT market cap ÷ Σ market caps of `coins` (USDT included), × `scale`.
 * Only hours where EVERY coin has a value are kept, so a missing coin never makes a jump.
 */
export function approxDominance(usdt: Map<number, number>, coins: Map<number, number>[], scale = 1): UsdtdSample[] {
  const out: UsdtdSample[] = [];
  for (const [t, u] of usdt) {
    let total = 0;
    let ok = true;
    for (const c of coins) {
      const v = c.get(t);
      if (v === undefined) {
        ok = false;
        break;
      }
      total += v;
    }
    if (ok && total > 0) out.push({ t, v: (100 * u) / total * scale });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** Value at or before `t` (ascending samples); NaN when none within `maxGapMs`. */
export function valueAt(samples: UsdtdSample[], t: number, maxGapMs = 2 * H): number {
  let lo = 0;
  let hi = samples.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid]!.t <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans >= 0 && t - samples[ans]!.t <= maxGapMs ? samples[ans]!.v : NaN;
}

/** USDT.D state at time t for the engine (value + 1h / 4h change in percentage points). */
export function usdtdAt(samples: UsdtdSample[], t: number): { value: number; chg1hPp: number | null; chg4hPp: number | null; time: number } | null {
  const v = valueAt(samples, t);
  if (!Number.isFinite(v)) return null;
  const a = valueAt(samples, t - H);
  const b = valueAt(samples, t - 4 * H);
  return { value: v, chg1hPp: Number.isFinite(a) ? v - a : null, chg4hPp: Number.isFinite(b) ? v - b : null, time: t };
}
