import { z } from "zod";
import { createRouteHandler, json } from "@/lib/server/http/route";
import { setRiskFilters } from "@/lib/server/signal-engine/risk/service";

const bodySchema = z.object({
  filters: z
    .object({
      btcKillSwitch: z.boolean(),
      extremeVol: z.boolean(),
      correlation: z.boolean(),
      exposure: z.boolean(),
      sector: z.boolean(),
      lossStreak: z.boolean(),
      news: z.boolean(),
    })
    .partial(),
});

/** PATCH /api/risk/filters { filters: { news: false, … } } — toggle risk filters on/off. */
export const PATCH = createRouteHandler(
  async (ctx) => {
    const { filters } = ctx.body as z.infer<typeof bodySchema>;
    return json({ filters: await setRiskFilters(filters) });
  },
  { auth: true, requireDb: true, bodySchema },
);
