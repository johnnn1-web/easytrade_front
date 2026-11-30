import { z } from "zod";
import { createRouteHandler, json } from "@/lib/server/http/route";
import { STRATEGY_LABELS, type StrategyName } from "@/lib/server/signal-engine/config";
import { loadStrategyToggles, loadTelegramToggles, setStrategyToggles, setTelegramToggles } from "@/lib/server/signal-engine/settings";

const names = Object.keys(STRATEGY_LABELS) as [StrategyName, ...StrategyName[]];
const toggles = z.partialRecord(z.enum(names), z.boolean());
const bodySchema = z.object({ strategies: toggles.optional(), telegram: toggles.optional() });

/**
 * PATCH /api/engine/strategies { strategies: { session_breakout: false }, telegram: { liquidity_sweep: false } }
 * strategies = on/off; telegram = post to Telegram or stay silent (DB + stats only). Applies from the next cron run.
 */
export const PATCH = createRouteHandler(
  async (ctx) => {
    const body = ctx.body as z.infer<typeof bodySchema>;
    return json({
      strategies: body.strategies ? await setStrategyToggles(body.strategies) : await loadStrategyToggles(),
      telegram: body.telegram ? await setTelegramToggles(body.telegram) : await loadTelegramToggles(),
    });
  },
  { auth: true, requireDb: true, bodySchema },
);
