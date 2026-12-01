/** DEX signal chart: the candles the analysis used, VWAP, entry zone, stop and targets (engine renderer). */
import { CHART_COLORS, renderSignalChart } from "../services/chart-image.service";
import type { Candle as ChartCandle } from "../types/index";
import { vwap } from "./analysis";
import { fmtTokenPrice } from "./telegram-format";
import type { Candle, DexDetection, DexPair, EntryPlan } from "./types";

const BARS = 90;

/** Running VWAP over the window (same anchor as the analysis). */
function vwapSeries(candles: Candle[]): number[] {
  return candles.map((_, i) => vwap(candles.slice(0, i + 1)));
}

export function buildDexSignalChart(p: DexPair, d: DexDetection, plan: EntryPlan, candles: Candle[]): Buffer {
  const stepMs = plan.intervalMin * 60_000;
  const from = Math.max(0, candles.length - BARS);
  const shown: ChartCandle[] = candles.slice(from).map((k) => ({
    openTime: k.t * 1000,
    open: k.o,
    high: k.h,
    low: k.l,
    close: k.c,
    volume: k.v,
    closeTime: k.t * 1000 + stepMs - 1,
  }));
  const levels = [
    { price: plan.tp2, label: "TP2", color: CHART_COLORS.tp },
    { price: plan.tp1, label: "TP1", color: CHART_COLORS.tp },
    { price: plan.stopLoss, label: "STOP", color: CHART_COLORS.stop },
    ...(plan.mode === "zone"
      ? [
          { price: plan.zoneHigh, label: "ZONA", color: CHART_COLORS.entry },
          { price: plan.zoneLow, label: "ZONA", color: CHART_COLORS.entry },
        ]
      : [{ price: plan.entry, label: "KIRISH", color: CHART_COLORS.entry }]),
  ];
  return renderSignalChart({
    title: `LONG · $${p.symbol} | DEX ${d.strategy === "new_launch" ? "New Launch" : "Trend Momentum"}`,
    subtitle: `Solana · ${p.dexId} · ${plan.intervalMin}m · ${plan.mode === "zone" ? "pullback zonasi" : "hozir kirish"}`,
    side: "long",
    candles: shown,
    lines: [{ values: vwapSeries(candles).slice(from), color: CHART_COLORS.ema20, label: "VWAP" }],
    levels,
    signalTime: shown.length ? shown[shown.length - 1]!.openTime : undefined,
    marker: plan.mode === "zone" ? "ZONA" : "LONG",
    position: { entry: plan.entry, stopLoss: plan.stopLoss, target: plan.tp2, targetLabel: "TP2" },
    formatPrice: fmtTokenPrice,
  });
}
