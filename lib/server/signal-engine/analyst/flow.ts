/**
 * Open interest × price — who is behind the move.
 *
 *   price ↑  OI ↑   new_longs         fresh longs open: the rally is backed by new money (bullish)
 *   price ↑  OI ↓   short_covering    shorts closing: the rally burns fuel, weaker (mildly bullish)
 *   price ↓  OI ↑   new_shorts        fresh shorts open (bearish)
 *   price ↓  OI ↓   long_liquidation  longs closing / liquidated: selling burns fuel (mildly bearish)
 *   price →  OI ↑   oi_build          positions build while price is flat (coiling, no direction yet)
 *   price →  OI ↓   oi_flush          positions leave while price is flat
 */
export type OiQuad = "new_longs" | "short_covering" | "new_shorts" | "long_liquidation" | "oi_build" | "oi_flush" | "flat" | "unknown";

export const QUAD_SCORE: Record<OiQuad, number> = {
  new_longs: 1,
  short_covering: 0.4,
  new_shorts: -1,
  long_liquidation: -0.4,
  oi_build: 0,
  oi_flush: 0,
  flat: 0,
  unknown: 0,
};

export function oiQuadrant(priceChgPct: number, oiChgPct: number, priceMinPct: number, oiMinPct: number): OiQuad {
  if (!Number.isFinite(priceChgPct) || !Number.isFinite(oiChgPct)) return "unknown";
  const up = priceChgPct >= priceMinPct;
  const down = priceChgPct <= -priceMinPct;
  const oiUp = oiChgPct >= oiMinPct;
  const oiDown = oiChgPct <= -oiMinPct;
  if (up && oiUp) return "new_longs";
  if (up && oiDown) return "short_covering";
  if (down && oiUp) return "new_shorts";
  if (down && oiDown) return "long_liquidation";
  if (oiUp) return "oi_build";
  if (oiDown) return "oi_flush";
  return "flat";
}

/** "long" = longs pay a high funding (crowded long), "short" = mirror, null = normal / unknown. */
export function fundingCrowd(funding: number | null, crowdedLong: number, crowdedShort: number): "long" | "short" | null {
  if (funding === null || !Number.isFinite(funding)) return null;
  if (funding >= crowdedLong) return "long";
  if (funding <= crowdedShort) return "short";
  return null;
}
