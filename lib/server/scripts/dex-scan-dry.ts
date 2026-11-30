/**
 * One DEX scanner cycle against the live APIs, without Mongo or Telegram.
 *   npx tsx lib/server/scripts/dex-scan-dry.ts
 */
import { runDexCycle } from "../dex/runner";

async function main() {
  const r = await runDexCycle({ dryRun: true });
  console.log(`\nSources:`, r.sources);
  console.log(`Candidates ${r.candidates} · pairs ${r.pairs} · OHLCV ${r.ohlcvFetched} · setups ${r.setups} · safety ${r.safetyChecked} (failed ${r.safetyFailed}) · would send ${r.sent} · ${r.tookMs}ms`);
  console.log(`\nRejections:`);
  for (const [k, v] of Object.entries(r.rejections).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(4)}  ${k}`);
  console.log(`\nSetups checked:`);
  for (const p of r.preview) {
    console.log(`  ${p.strategy.padEnd(15)} ${p.symbol.padEnd(12)} score ${p.score.toFixed(2).padStart(6)}  safety ${p.safety ? `${p.safety.level}${p.safety.ok ? "" : ` (${p.safety.failReasons.join(", ")})`}` : "n/a"}  ${p.url}`);
  }
  if (r.errors.length) console.log(`\nErrors:`, r.errors);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
