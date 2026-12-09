import { z } from "zod";
import { createRouteHandler, json } from "@/lib/server/http/route";
import { getVolatileCoins } from "@/lib/server/services/volatility.service";

const querySchema = z.object({ limit: z.coerce.number().int().min(5).max(100).default(40) });

export const dynamic = "force-dynamic";

/** GET /api/market/volatility?limit=40 — eng volatil likvid perp'lar (kunlik ATR % bo'yicha). */
export const GET = createRouteHandler(
  async (ctx) => {
    const { limit } = ctx.query as z.infer<typeof querySchema>;
    return json(await getVolatileCoins(limit));
  },
  { auth: true, querySchema },
);
