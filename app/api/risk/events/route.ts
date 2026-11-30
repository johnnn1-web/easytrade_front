import { z } from "zod";
import { createRouteHandler, json, noContent } from "@/lib/server/http/route";
import { addEvent, deleteEvent, listEvents } from "@/lib/server/signal-engine/risk/service";

/** GET /api/risk/events — events from yesterday to +60 days (manual, feed, events.json). */
export const GET = createRouteHandler(
  async () => json({ events: await listEvents(Date.now() - 86_400_000, Date.now() + 60 * 86_400_000) }),
  { auth: true, requireDb: true },
);

const bodySchema = z.object({
  title: z.string().trim().min(2).max(120),
  /** ISO 8601, UTC. */
  time: z.string().min(10),
  note: z.string().trim().max(300).nullish(),
});

/** POST /api/risk/events { title, time, note } — add a manual high-impact event. */
export const POST = createRouteHandler(
  async (ctx) => json({ event: await addEvent(ctx.body as z.infer<typeof bodySchema>) }, 201),
  { auth: true, requireDb: true, bodySchema },
);

const deleteQuery = z.object({ id: z.string().min(1) });

/** DELETE /api/risk/events?id=… — remove a manual event. */
export const DELETE = createRouteHandler(
  async (ctx) => {
    await deleteEvent((ctx.query as z.infer<typeof deleteQuery>).id);
    return noContent();
  },
  { auth: true, requireDb: true, querySchema: deleteQuery },
);
