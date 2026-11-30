/** Pure part of the website strategy toggles (no DB imports, so tests and the backtest can use it). */
import { STRATEGY_LABELS, type EngineConfig, type StrategyName } from "./config";

export type StrategyToggles = Partial<Record<StrategyName, boolean>>;

export const isStrategy = (k: string): k is StrategyName => k in STRATEGY_LABELS;

/** Pure: config with `enabled` replaced by the overrides (unknown keys / non-booleans ignored). */
export function applyStrategyToggles(cfg: EngineConfig, overrides: unknown): EngineConfig {
  if (!overrides || typeof overrides !== "object") return cfg;
  const strategies = { ...cfg.strategies } as Record<StrategyName, { enabled: boolean }>;
  let changed = false;
  for (const [k, v] of Object.entries(overrides)) {
    if (!isStrategy(k) || typeof v !== "boolean" || strategies[k].enabled === v) continue;
    strategies[k] = { ...strategies[k], enabled: v };
    changed = true;
  }
  return changed ? { ...cfg, strategies: strategies as EngineConfig["strategies"] } : cfg;
}

/** Pure: config with each strategy's `telegram` flag replaced by the overrides (false = silent). */
export function applyTelegramToggles(cfg: EngineConfig, overrides: unknown): EngineConfig {
  if (!overrides || typeof overrides !== "object") return cfg;
  const strategies = { ...cfg.strategies } as Record<StrategyName, { telegram?: boolean }>;
  let changed = false;
  for (const [k, v] of Object.entries(overrides)) {
    if (!isStrategy(k) || typeof v !== "boolean" || (strategies[k].telegram !== false) === v) continue;
    strategies[k] = { ...strategies[k], telegram: v };
    changed = true;
  }
  return changed ? { ...cfg, strategies: strategies as EngineConfig["strategies"] } : cfg;
}
