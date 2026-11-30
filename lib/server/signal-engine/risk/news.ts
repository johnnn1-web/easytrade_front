/**
 * Macro-event sources for the news pause:
 *   1. events.json (manual, in the repo)            — always applied
 *   2. events added on the website (MacroEvent DB)  — always applied
 *   3. optional calendar feed (ForexFactory format) — filtered to high-impact events
 */
import type { EngineConfig } from "../config";
import MANUAL from "./events.json";
import type { MacroEvent } from "./state";

export interface FeedEvent {
  key: string;
  title: string;
  time: number;
  country: string;
  impact: string;
}

/** Events from events.json. */
export function manualFileEvents(): (MacroEvent & { note?: string })[] {
  return (MANUAL.events as { title: string; time: string; note?: string }[])
    .map((e) => ({ id: `file:${e.time}:${e.title}`, title: e.title, time: Date.parse(e.time), note: e.note }))
    .filter((e) => Number.isFinite(e.time));
}

interface RawFeedItem {
  title?: string;
  country?: string;
  date?: string;
  impact?: string;
}

/** Keeps high-impact events of the configured countries whose title matches a keyword. */
export function parseCalendarFeed(raw: unknown, cfg: EngineConfig): FeedEvent[] {
  if (!Array.isArray(raw)) return [];
  const N = cfg.risk.news;
  const countries = new Set(N.feedCountries.map((c) => c.toUpperCase()));
  const keywords = N.feedKeywords.map((k) => k.toLowerCase());
  const out: FeedEvent[] = [];
  for (const item of raw as RawFeedItem[]) {
    const title = String(item.title ?? "").trim();
    const country = String(item.country ?? "").toUpperCase();
    const time = Date.parse(String(item.date ?? ""));
    if (!title || !Number.isFinite(time)) continue;
    if (String(item.impact ?? "").toLowerCase() !== "high") continue;
    if (countries.size && !countries.has(country)) continue;
    if (keywords.length && !keywords.some((k) => title.toLowerCase().includes(k))) continue;
    out.push({ key: `feed:${country}:${time}:${title}`, title: `${country} ${title}`, time, country, impact: "High" });
  }
  return out;
}

export async function fetchCalendarFeed(cfg: EngineConfig): Promise<FeedEvent[]> {
  const res = await fetch(cfg.risk.news.feedUrl, { signal: AbortSignal.timeout(10_000), headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`calendar feed HTTP ${res.status}`);
  return parseCalendarFeed(await res.json(), cfg);
}
