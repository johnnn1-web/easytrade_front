import { z } from "zod";
import { createRouteHandler, json } from "@/lib/server/http/route";
import { loadUsdtdPoints } from "@/lib/server/signal-engine/market-state";

const querySchema = z.object({
  /** How far back (hours). Default 24, max 90 days. */
  hours: z.coerce.number().int().min(1).max(24 * 90).default(24),
  /** "1h" = one point per hour (last value in the hour); "raw" = every stored point. */
  interval: z.enum(["raw", "1h"]).default("raw"),
});

/**
 * GET /api/market/usdtd?hours=168&interval=1h — our own USDT dominance history.
 * points: [{ t (ms), v (% of total market cap), src ("approx" backfill | "live" CoinGecko /global) }]
 */
export const GET = createRouteHandler(
  async (ctx) => {
    const { hours, interval } = ctx.query as z.infer<typeof querySchema>;
    const now = Date.now();
    let points = await loadUsdtdPoints(now - hours * 3_600_000);
    if (interval === "1h") {
      const byHour = new Map<number, (typeof points)[number]>();
      for (const p of points) byHour.set(Math.floor(p.t / 3_600_000) * 3_600_000, p);
      points = [...byHour.entries()].map(([t, p]) => ({ ...p, t }));
    }
    const latest = points.at(-1) ?? null;
    const at = (ms: number) => [...points].reverse().find((p) => p.t <= latest!.t - ms);
    const change = (ms: number) => (latest && at(ms) ? Number((latest.v - at(ms)!.v).toFixed(4)) : null);
    return json({ latest, chg1hPp: change(3_600_000), chg4hPp: change(4 * 3_600_000), chg24hPp: change(24 * 3_600_000), count: points.length, points });
  },
  { auth: true, requireDb: true, querySchema },
);
