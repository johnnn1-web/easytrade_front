import { loadSymbolHistory } from "../backtest/engine-data";
import { loadCandles } from "../backtest/live-strategies";
import { ENGINE_CONFIG } from "../signal-engine/config";
import { loadUniverse } from "../signal-engine/data/live";
import { writeFileSync } from "node:fs";
(async () => {
  const u = (await loadUniverse(ENGINE_CONFIG)).map((x) => x.symbol);
  writeFileSync(".cache/backtest/universe40.txt", u.join(","));
  console.log(u.join(","));
  const end = Math.floor(Date.now()/900_000)*900_000; const start = end - 180*86_400_000; const w = 260*4*3_600_000;
  for (const s of u) { const t0 = Date.now(); try { const h = await loadSymbolHistory(s, start, end, w); console.log(s, h.c5m.length, h.oi.length, `${((Date.now()-t0)/1000).toFixed(0)}s`); } catch (e) { console.log(s, "ERR", (e as Error).message); } }
  await loadCandles("BTCUSDT", "5m", start - 86_400_000, end);
  console.log("DONE");
})();
