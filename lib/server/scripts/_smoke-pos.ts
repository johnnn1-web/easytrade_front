import { ENGINE_CONFIG } from "../signal-engine/config";
import { loadPositioning } from "../signal-engine/providers/positioning-live";
import { ProviderRun } from "../signal-engine/providers/runtime";

(async () => {
  const run = new ProviderRun(ENGINE_CONFIG, Date.now());
  const t0 = Date.now();
  const res = await loadPositioning(run, ["BTCUSDT", "SOLUSDT", "1000PEPEUSDT", "ZECUSDT"], ENGINE_CONFIG);
  const f = (m: { value: number; pct: number; extreme: string | null } | null) => (m ? `${m.value.toFixed(2)} (${m.pct.toFixed(0)}%${m.extreme ? ` ${m.extreme}` : ""})` : "—");
  for (const [s, p] of res) console.log(s.padEnd(13), "crowd", f(p.globalAcc), "| top", f(p.topPos), "| taker", f(p.taker));
  console.log(`${Date.now() - t0} ms`, run.statuses().find((x) => x.id === "positioning"));
})();
