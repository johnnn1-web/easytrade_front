/**
 * Website strategy toggles. The config file holds the defaults (`strategies.<name>.enabled`);
 * /engine stores overrides in Mongo (EngineSettings). Every live run applies them, so turning a
 * strategy off stops its NEW signals from the next cron minute. Active signals keep getting
 * trade-management updates. A strategy with Telegram off keeps running "silent": its signals are
 * saved and tracked, but groups made only of silent strategies are not posted.
 */
import { EngineSettingsModel } from "../models/EngineSettings";
import type { EngineConfig } from "./config";
import { applyStrategyToggles, applyTelegramToggles, isStrategy, type StrategyToggles } from "./strategy-toggles";

export { applyStrategyToggles, applyTelegramToggles, type StrategyToggles };

const KEY = "engine";

type Field = "strategies" | "telegram";

async function load(field: Field): Promise<StrategyToggles> {
  const doc = await EngineSettingsModel.findOne({ key: KEY }).lean();
  return (doc?.[field] as StrategyToggles | undefined) ?? {};
}

export const loadStrategyToggles = () => load("strategies");
export const loadTelegramToggles = () => load("telegram");

/** Live config = file config + website toggles (enabled + Telegram on/off). */
export async function liveConfig(cfg: EngineConfig): Promise<EngineConfig> {
  const doc = await EngineSettingsModel.findOne({ key: KEY }).lean();
  return applyTelegramToggles(applyStrategyToggles(cfg, doc?.strategies), doc?.telegram);
}

async function set(field: Field, patch: StrategyToggles): Promise<StrategyToggles> {
  const next: StrategyToggles = { ...(await load(field)) };
  for (const [k, v] of Object.entries(patch)) if (isStrategy(k) && typeof v === "boolean") next[k] = v;
  await EngineSettingsModel.updateOne({ key: KEY }, { $set: { [field]: next, updatedAt: new Date() } }, { upsert: true });
  return next;
}

export const setStrategyToggles = (patch: StrategyToggles) => set("strategies", patch);
export const setTelegramToggles = (patch: StrategyToggles) => set("telegram", patch);
