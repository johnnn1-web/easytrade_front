import { ENGINE_CONFIG } from "../signal-engine/config";
import { analyzeBook } from "../signal-engine/orderbook";
import { getJson } from "../signal-engine/providers/http";

(async () => {
  for (const symbol of ["BTCUSDT", "SOLUSDT", "1000PEPEUSDT", "LINKUSDT"]) {
    const raw = await getJson<{ T: number; bids: [string, string][]; asks: [string, string][] }>("https://fapi.binance.com/fapi/v1/depth", { symbol, limit: 1000 });
    const snap = {
      time: raw.T,
      bids: raw.bids.map(([p, q]) => [Number(p), Number(q)] as [number, number]),
      asks: raw.asks.map(([p, q]) => [Number(p), Number(q)] as [number, number]),
    };
    const a = analyzeBook(snap, [], { low: 0, high: 0 }, ENGINE_CONFIG.dataFactors.orderbook)!;
    const imb = a.imbalance.map((i) => `±${i.usedPct.toFixed(2)}%=${i.value.toFixed(2)}${i.partial ? "*" : ""}`).join(" ");
    const walls = a.walls.slice(0, 4).map((w) => `${w.side}@${w.price} $${Math.round(w.notionalUsd / 1000)}k x${w.mult}`).join(", ");
    console.log(symbol, `coverage bid ${a.coverageBidPct.toFixed(2)}% ask ${a.coverageAskPct.toFixed(2)}%`, imb, "|", walls);
  }
})();
