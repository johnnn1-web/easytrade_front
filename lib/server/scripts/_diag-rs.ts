import { snapshotAt } from "../backtest/engine-backtest";
import { loadSymbolHistory } from "../backtest/engine-data";
import { CORE_20, loadCandles } from "../backtest/live-strategies";
import { ENGINE_CONFIG } from "../signal-engine/config";
import { buildMarketContext } from "../signal-engine/context";
(async () => {
  const cfg = ENGINE_CONFIG; const end = Math.floor(Date.now()/900_000)*900_000; const start = end - 180*86_400_000; const w = 260*4*3_600_000;
  const syms = (process.argv[2]?.split(",") ?? CORE_20);
  const hs = []; for (const s of syms) hs.push(await loadSymbolHistory(s, start, end, w));
  const btc1h = await loadCandles("BTCUSDT","1h",start-w,end);
  let steps=0, withList=0, trigL=0, trigS=0, listAndTrig=0; const entries = new Set<string>();
  for (let t = start; t <= end; t += 900_000) { steps++;
    const snaps = hs.map((h) => snapshotAt(h, btc1h, t, cfg)).filter((x) => x !== null);
    const ctx = buildMarketContext(snaps, cfg, t);
    const l = ctx.rsWatchlist.filter((e) => e.eligible);
    if (l.length) withList++; if (ctx.btcTrigger?.long) trigL++; if (ctx.btcTrigger?.short) trigS++;
    if (l.some((e) => ctx.btcTrigger?.[e.side])) listAndTrig++;
    for (const e of l) entries.add(`${e.symbol}:${e.side}:${e.addedAt}`);
  }
  console.log({ steps, stepsWithEligibleWatchlist: withList, btcLongTrig: trigL, btcShortTrig: trigS, stepsListAndTrigger: listAndTrig, distinctWatchEntries: entries.size });
})();
