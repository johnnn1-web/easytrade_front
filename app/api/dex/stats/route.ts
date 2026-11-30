import { z } from "zod";
import { getDexStats } from "@/lib/server/dex/service";
import { createRouteHandler, json } from "@/lib/server/http/route";

const querySchema = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
});

/** GET /api/dex/stats?days=30 — paper results per DEX strategy. */
export const GET = createRouteHandler(
  async (ctx) => {
    const q = ctx.query as z.infer<typeof querySchema>;
    return json(await getDexStats(q.days));
  },
  { auth: true, requireDb: true, querySchema },
);
