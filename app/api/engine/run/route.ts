import type { NextRequest } from "next/server";
import { ensureDatabaseConnected } from "@/lib/server/config/db";
import { env } from "@/lib/server/config/env";
import { authorizeCronOrUser } from "@/lib/server/http/cron-auth";
import { handleRouteError } from "@/lib/server/http/errors";
import { newsDue, runNewsCycle } from "@/lib/server/news/runner";
import { runEngineCycle } from "@/lib/server/signal-engine/runner";
import { AppError } from "@/lib/server/utils/AppError";

/** Signal engine v2 — cron-job.org calls this every minute (old pipelines stay on /api/signals/run). */
export const maxDuration = 120;
export const dynamic = "force-dynamic";

async function handle(request: NextRequest): Promise<Response> {
  try {
    authorizeCronOrUser(request);
    if (!env.ENGINE_SIGNALS_ENABLED) return Response.json({ skipped: "ENGINE_SIGNALS_ENABLED=false" });
    if (!(await ensureDatabaseConnected())) {
      throw new AppError("Ma'lumotlar bazasi ulanmagan", 503);
    }
    const engine = await runEngineCycle();
    // News piggybacks on this every-minute cron (every 5th minute); a news failure never fails the engine run.
    const news = newsDue()
      ? await runNewsCycle().catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }))
      : undefined;
    return Response.json(news ? { ...engine, news } : engine);
  } catch (error) {
    return handleRouteError(error);
  }
}

export const GET = handle;
export const POST = handle;
