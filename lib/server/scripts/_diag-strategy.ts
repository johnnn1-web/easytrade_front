import { snapshotAt } from "../backtest/engine-backtest";
import { loadSymbolHistory } from "../backtest/engine-data";
import { CORE_20, loadCandles } from "../backtest/live-strategies";
import { ENGINE_CONFIG, type StrategyName } from "../signal-engine/config";
import { computeIndicators } from "../signal-engine/indicators";
import { costInR, rewardRisk } from "../signal-engine/pipeline";
import { detectRegime } from "../signal-engine/regime";
import { STRATEGIES } from "../signal-engine/strategies";
const name = process.argv[2] as StrategyName; const days = Number(process.argv[3] ?? 60);
(async () => {
  const cfg = ENGINE_CONFIG; const end = Math.floor(Date.now()/900_000)*900_000; const start = end - days*86_400_000; const w = 260*4*3_600_000;
  const btc1h = await loadCandles("BTCUSDT","1h",start-w,end);
  const seen = new Set<string>(); const rows: string[] = []; let rr=0, cost=0, ok=0;
  for (const sym of CORE_20) { const h = await loadSymbolHistory(sym,start,end,w);
    for (let t = start; t <= end; t += 900_000) { const d = snapshotAt(h, btc1h, t, cfg); if (!d) continue;
      const ind = computeIndicators(d, cfg); const reg = detectRegime(d.c4h, ind.h4, cfg);
      const s = STRATEGIES[name].evaluate(sym, { data: d, ind, regime: reg.regime, cfg }); if (!s) continue;
      const k = `${sym}${s.triggerTime}`; if (seen.has(k)) continue; seen.add(k);
      const r = rewardRisk(s), c = costInR(s, cfg); if (r < cfg.antiLate.minRR) rr++; else if (c > cfg.antiLate.maxCostR) cost++; else ok++;
      rows.push(`${sym} ${new Date(s.triggerTime).toISOString().slice(0,16)} ${s.direction} ${reg.regime} rr=${r.toFixed(2)} cost=${c.toFixed(2)} ${JSON.stringify(s.factors)}`);
    } }
  console.log(rows.slice(-15).join("\n")); console.log({ raw: seen.size, rejectedRR: rr, rejectedCost: cost, ok });
})();
