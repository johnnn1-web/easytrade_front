import { ENGINE_CONFIG } from "../signal-engine/config";
import { loadLiveMarketData } from "../signal-engine/data/live";
import { loadSpotflow } from "../signal-engine/providers/spotflow-live";
import { ProviderRun } from "../signal-engine/providers/runtime";

(async () => {
  const now = Date.now();
  const symbols = ["BTCUSDT", "SOLUSDT", "1000PEPEUSDT", "ZECUSDT", "EVAAUSDT"];
  const { data } = await loadLiveMarketData(symbols.map((symbol) => ({ symbol, volume24hUsd: 1e9 })), ENGINE_CONFIG, now);
  const run = new ProviderRun(ENGINE_CONFIG, now);
  const res = await loadSpotflow(run, symbols, data, ENGINE_CONFIG, now);
  for (const [s, f] of res) console.log(s.padEnd(13), f ? `fut/spot now ${f.ratioNow.toFixed(2)} base ${f.baseline.toFixed(2)} spike ${f.spike.toFixed(2)} ${f.driver} move ${f.movePct.toFixed(2)}%` : "no spot pair");
  console.log(run.statuses().find((x) => x.id === "spotflow")?.health);
})();
