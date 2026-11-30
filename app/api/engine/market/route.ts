import { createRouteHandler, json } from "@/lib/server/http/route";
import { getMarketState } from "@/lib/server/signal-engine/market-state";

/** GET /api/engine/market — latest cross-symbol view saved by the engine (RS watchlist, BTC trigger, …). */
export const GET = createRouteHandler(async () => json(await getMarketState()), { auth: true, requireDb: true });
