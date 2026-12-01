/**
 * One DEX scanner cycle against the live APIs, without Mongo or Telegram.
 *   npx tsx lib/server/scripts/dex-scan-dry.ts
 */
import { runDexCycle } from "../dex/runner";
import { fmtTokenPrice } from "../dex/telegram-format";

async function main() {
  const r = await runDexCycle({ dryRun: true });
  console.log(`\nSources:`, r.sources);
  console.log(`Candidates ${r.candidates} · pairs ${r.pairs} · OHLCV ${r.ohlcvFetched} · detections ${r.setups} · safety ${r.safetyChecked} (failed ${r.safetyFailed}) · would send ${r.sent} · ${r.tookMs}ms`);
  console.log(`\nRejections:`);
  for (const [k, v] of Object.entries(r.rejections).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(4)}  ${k}`);
  console.log(`\nDetections checked:`);
  for (const p of r.preview) {
    const safety = p.safety ? `${p.safety.level}${p.safety.ok ? "" : ` (${p.safety.failReasons.join(", ")})`}` : "n/a";
    console.log(`  ${p.strategy.padEnd(15)} ${p.symbol.padEnd(12)} score ${p.score.toFixed(2).padStart(6)}  safety ${safety}  ${p.url}`);
    if (p.rejected) console.log(`      ✖ ${p.rejected}`);
    if (p.plan) {
      const e = p.plan.mode === "zone" ? `zona ${fmtTokenPrice(p.plan.zoneLow)}–${fmtTokenPrice(p.plan.zoneHigh)}` : `hozir ${fmtTokenPrice(p.plan.entry)}`;
      console.log(`      ✔ ${e} · SL ${fmtTokenPrice(p.plan.stopLoss)} · TP1 ${fmtTokenPrice(p.plan.tp1)} · TP2 ${fmtTokenPrice(p.plan.tp2)}`);
      for (const n of p.plan.notes) console.log(`        · ${n}`);
    }
  }
  if (r.errors.length) console.log(`\nErrors:`, r.errors);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
