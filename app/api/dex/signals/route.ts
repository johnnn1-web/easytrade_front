import { z } from "zod";
import { getDexSignals } from "@/lib/server/dex/service";
import { createRouteHandler, json } from "@/lib/server/http/route";

const querySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

/** GET /api/dex/signals?limit=100 — recent DEX paper trades. */
export const GET = createRouteHandler(
  async (ctx) => {
    const q = ctx.query as z.infer<typeof querySchema>;
    return json({ signals: await getDexSignals(q.limit) });
  },
  { auth: true, requireDb: true, querySchema },
);
