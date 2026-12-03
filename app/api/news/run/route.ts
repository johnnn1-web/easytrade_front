import type { NextRequest } from "next/server";
import { ensureDatabaseConnected } from "@/lib/server/config/db";
import { authorizeCronOrUser } from "@/lib/server/http/cron-auth";
import { handleRouteError } from "@/lib/server/http/errors";
import { runNewsCycle } from "@/lib/server/news/runner";
import { AppError } from "@/lib/server/utils/AppError";

/**
 * News cycle on demand (the engine cron already runs it every 5 minutes).
 * `?dry=1` = read and classify only: nothing is sent or stored. `Authorization: Bearer <CRON_SECRET or JWT>`.
 */
export const maxDuration = 60;
export const dynamic = "force-dynamic";

async function handle(request: NextRequest): Promise<Response> {
  try {
    authorizeCronOrUser(request);
    if (!(await ensureDatabaseConnected())) throw new AppError("Ma'lumotlar bazasi ulanmagan", 503);
    const dryRun = request.nextUrl.searchParams.get("dry") === "1";
    return Response.json(await runNewsCycle({ dryRun }));
  } catch (error) {
    return handleRouteError(error);
  }
}

export const GET = handle;
export const POST = handle;
