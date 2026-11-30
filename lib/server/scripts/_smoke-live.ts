import { ENGINE_CONFIG } from "../signal-engine/config";
import { loadLiveMarketData, loadUniverse } from "../signal-engine/data/live";
import { evaluateSymbol } from "../signal-engine/pipeline";
import { buildMarketContext } from "../signal-engine/context";
(async () => {
  const cfg = ENGINE_CONFIG; const now = Date.now();
  const u = await loadUniverse(cfg); const { data, errors } = await loadLiveMarketData(u, cfg, now);
  const ctx = buildMarketContext(data, cfg, now); console.log({ btcTrigger: ctx.btcTrigger, watchlist: ctx.rsWatchlist.map((e) => `${e.symbol} ${e.side} rs4h=${e.rs4h.toFixed(1)} ${e.eligible ? "TOP" : ""}`) });
  const evs = data.map((d) => evaluateSymbol(d, cfg, ctx));
  const ran: Record<string, number> = {}; for (const e of evs) for (const r of e.ran) ran[r] = (ran[r] ?? 0) + 1;
  console.log({ universe: u.length, loaded: data.length, dataErrors: errors.length, evalErrors: evs.flatMap((e) => e.errors), ranCounts: ran,
    signals: evs.flatMap((e) => e.signals.map((s) => `${s.symbol} ${s.strategy} ${s.direction}`)) });
})();
