import type { NextRequest } from "next/server";
import { ensureDatabaseConnected } from "@/lib/server/config/db";
import { env } from "@/lib/server/config/env";
import { runDexCycle } from "@/lib/server/dex/runner";
import { authorizeCronOrUser } from "@/lib/server/http/cron-auth";
import { handleRouteError } from "@/lib/server/http/errors";
import { AppError } from "@/lib/server/utils/AppError";

/** DEX scanner (Solana) — cron-job.org calls this every minute. */
export const maxDuration = 60;
export const dynamic = "force-dynamic";

async function handle(request: NextRequest): Promise<Response> {
  try {
    authorizeCronOrUser(request);
    if (!env.DEX_SIGNALS_ENABLED) return Response.json({ skipped: "DEX_SIGNALS_ENABLED=false" });
    if (!(await ensureDatabaseConnected())) {
      throw new AppError("Ma'lumotlar bazasi ulanmagan", 503);
    }
    return Response.json(await runDexCycle());
  } catch (error) {
    return handleRouteError(error);
  }
}

export const GET = handle;
export const POST = handle;
