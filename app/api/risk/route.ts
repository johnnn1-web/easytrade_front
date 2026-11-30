import { z } from "zod";
import { createRouteHandler, json } from "@/lib/server/http/route";
import { getRiskOverview } from "@/lib/server/signal-engine/risk/service";

const querySchema = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) });

/** GET /api/risk?days=30 — risk status, active trades, blocked signals today, per-filter stats, events. */
export const GET = createRouteHandler(
  async (ctx) => {
    const { days } = ctx.query as z.infer<typeof querySchema>;
    return json(await getRiskOverview(days));
  },
  { auth: true, requireDb: true, querySchema },
);
