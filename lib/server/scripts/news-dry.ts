/**
 * One news cycle against the live feeds without sending or storing anything.
 *   npx tsx --env-file=.env.local lib/server/scripts/news-dry.ts
 */
import { disconnectDatabase, ensureDatabaseConnected } from "../config/db";
import { runNewsCycle } from "../news/runner";

async function main() {
  await ensureDatabaseConnected();
  const r = await runNewsCycle({ dryRun: true });
  console.log(`fetched ${r.fetched} · fresh ${r.fresh} · would send ${r.sent}`);
  const byImpact = { high: 0, medium: 0, low: 0 };
  for (const p of r.preview) byImpact[p.impact]++;
  console.log("impact:", byImpact);
  for (const p of r.preview.filter((x) => x.impact !== "low"))
    console.log(`${p.skipped ? "  ·" : "  ✔"} [${p.impact}/${p.bias}] ${p.topic} — ${p.source}: ${p.title}${p.skipped ? `  (${p.skipped})` : ""}`);
  if (r.errors.length) console.log("errors:", r.errors);
  await disconnectDatabase();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
