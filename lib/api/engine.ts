import { apiFetch } from "./client";
import type { EngineMarketState, EngineRunResult, EngineSignalRecord, EngineStatsResponse, EngineStrategyId } from "./types";

export function fetchEngineStats(days: number): Promise<EngineStatsResponse> {
  return apiFetch<EngineStatsResponse>("/api/engine/stats", { auth: true, query: { days: String(days) } });
}

export function fetchEngineSignals(limit = 100, all = false): Promise<{ signals: EngineSignalRecord[] }> {
  return apiFetch<{ signals: EngineSignalRecord[] }>("/api/engine/signals", {
    auth: true,
    query: { limit: String(limit), all: all ? "1" : "0" },
  });
}

export function runEngineNow(): Promise<EngineRunResult> {
  return apiFetch<EngineRunResult>("/api/engine/run", { method: "POST", auth: true });
}

type StrategyFlags = Partial<Record<EngineStrategyId, boolean>>;

/** `strategies` = on/off, `telegram` = post or stay silent. Either may be omitted. */
export function updateEngineStrategies(body: {
  strategies?: StrategyFlags;
  telegram?: StrategyFlags;
}): Promise<{ strategies: StrategyFlags; telegram: StrategyFlags }> {
  return apiFetch("/api/engine/strategies", { method: "PATCH", auth: true, body });
}

export function fetchEngineMarket(): Promise<EngineMarketState> {
  return apiFetch<EngineMarketState>("/api/engine/market", { auth: true });
}
