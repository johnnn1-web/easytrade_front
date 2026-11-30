/**
 * Provider runtime: cache, retry with exponential backoff, rate-limit cooldown and per-run health.
 *
 * Every provider call goes through `ProviderRun.call`. It NEVER throws. On failure it returns the
 * last cached value (health "degraded") or null (factor skipped). Module-level cache and cooldowns
 * survive between cron runs while the serverless instance is warm. Health is persisted by the runner.
 */
import type { EngineConfig } from "../config";
import { PROVIDERS, keyPresent, type ProviderId } from "./registry";

export type Health = "ok" | "degraded" | "down" | "disabled";

export interface ProviderStatus {
  id: ProviderId;
  label: string;
  cost: "free" | "paid";
  keyRequired: boolean;
  keyPresent: boolean;
  backtest: string;
  health: Health;
  lastSuccess: number | null;
  lastError: string | null;
  lastErrorAt: number | null;
  consecutiveFailures: number;
  note: string | null;
}

const cache = new Map<string, { value: unknown; at: number; until: number }>();
const cooldownUntil = new Map<ProviderId, number>();

export class RateLimitError extends Error {
  constructor(message: string, readonly retryAfterMs: number | null) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Error text without query strings (keys may travel in URLs). */
export function safeMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/\?[^\s]*/g, "?…").slice(0, 200);
}

function isRateLimit(error: unknown): RateLimitError | null {
  if (error instanceof RateLimitError) return error;
  const status = (error as { response?: { status?: number }; status?: number })?.response?.status ?? (error as { status?: number })?.status;
  return status === 429 || status === 418 ? new RateLimitError(`HTTP ${status}`, null) : null;
}

export function providerEnabled(cfg: EngineConfig, id: ProviderId): boolean {
  const p = (cfg.providers as unknown as Record<string, { enabled?: boolean }>)[id];
  return Boolean(p?.enabled) && keyPresent(PROVIDERS[id]);
}

interface RunRecord {
  calls: number;
  failures: number;
  servedStale: number;
  lastError: string | null;
  lastSuccess: number | null;
  note: string | null;
}

export class ProviderRun {
  private records = new Map<ProviderId, RunRecord>();

  constructor(private readonly cfg: EngineConfig, private readonly now: number) {}

  private rec(id: ProviderId): RunRecord {
    let r = this.records.get(id);
    if (!r) this.records.set(id, (r = { calls: 0, failures: 0, servedStale: 0, lastError: null, lastSuccess: null, note: null }));
    return r;
  }

  /** Cached, retried, rate-limit-aware call. null = no data (factor skipped). */
  async call<T>(id: ProviderId, key: string, ttlMs: number, fn: () => Promise<T>): Promise<T | null> {
    if (!providerEnabled(this.cfg, id)) return null;
    const r = this.rec(id);
    const ck = `${id}:${key}`;
    const hit = cache.get(ck);
    if (hit && this.now < hit.until) return hit.value as T;
    if ((cooldownUntil.get(id) ?? 0) > this.now) {
      r.servedStale += hit ? 1 : 0;
      r.note = "rate-limit cooldown";
      return (hit?.value as T) ?? null;
    }
    r.calls += 1;
    const P = this.cfg.providers;
    for (let attempt = 0; attempt <= P.retries; attempt++) {
      try {
        const value = await fn();
        cache.set(ck, { value, at: this.now, until: this.now + ttlMs });
        if (cache.size > 5_000) cache.delete(cache.keys().next().value!);
        r.lastSuccess = this.now;
        return value;
      } catch (error) {
        const rl = isRateLimit(error);
        if (rl) {
          cooldownUntil.set(id, this.now + Math.max(P.rateLimitCooldownMs, rl.retryAfterMs ?? 0));
          r.lastError = `rate limited (${rl.message})`;
          break;
        }
        r.lastError = safeMessage(error);
        if (attempt < P.retries) await sleep(P.backoffMs * 2 ** attempt);
      }
    }
    r.failures += 1;
    if (hit) r.servedStale += 1;
    return (hit?.value as T) ?? null;
  }

  /** For derived providers (no network): record that the data was usable or not this run. */
  report(id: ProviderId, ok: boolean, note: string | null = null): void {
    if (!providerEnabled(this.cfg, id)) return;
    const r = this.rec(id);
    r.calls += 1;
    if (ok) r.lastSuccess = this.now;
    else {
      r.failures += 1;
      r.lastError = note;
    }
    r.note = note;
  }

  /** Health per provider for this run, continuing the counters of the previous run. */
  statuses(previous: ProviderStatus[] = []): ProviderStatus[] {
    const P = this.cfg.providers;
    return (Object.keys(PROVIDERS) as ProviderId[]).map((id) => {
      const info = PROVIDERS[id];
      const prev = previous.find((x) => x.id === id);
      const r = this.records.get(id);
      const enabled = providerEnabled(this.cfg, id);
      const base = {
        id,
        label: info.label,
        cost: info.cost,
        keyRequired: info.envKey !== null,
        keyPresent: keyPresent(info),
        backtest: info.backtest,
      };
      if (!enabled) {
        return { ...base, health: "disabled" as Health, lastSuccess: prev?.lastSuccess ?? null, lastError: null, lastErrorAt: null, consecutiveFailures: 0, note: keyPresent(info) ? "disabled in config" : `no ${info.envKey} set` };
      }
      const failedRun = r ? r.calls > 0 && r.failures >= r.calls : false;
      const consecutiveFailures = failedRun ? (prev?.consecutiveFailures ?? 0) + 1 : r?.calls ? 0 : prev?.consecutiveFailures ?? 0;
      const lastSuccess = r?.lastSuccess ?? prev?.lastSuccess ?? null;
      const stale = lastSuccess === null || this.now - lastSuccess > P.staleMin * 60_000;
      const health: Health =
        consecutiveFailures >= P.downAfterFailures ? "down" : failedRun || (r?.failures ?? 0) > 0 || (r?.servedStale ?? 0) > 0 || stale ? "degraded" : "ok";
      return {
        ...base,
        health,
        lastSuccess,
        lastError: r?.lastError ?? prev?.lastError ?? null,
        lastErrorAt: r?.lastError ? this.now : prev?.lastErrorAt ?? null,
        consecutiveFailures,
        note: r?.note ?? null,
      };
    });
  }
}

/** Tests only. */
export function resetProviderRuntime(): void {
  cache.clear();
  cooldownUntil.clear();
}
