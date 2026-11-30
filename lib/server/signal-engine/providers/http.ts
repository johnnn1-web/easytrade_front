/** Minimal JSON GET for providers: HTTP 429/418 → RateLimitError (with Retry-After), other non-2xx → Error. */
import { RateLimitError } from "./runtime";

export async function getJson<T>(url: string, params: Record<string, string | number> = {}, timeoutMs = 10_000, headers: Record<string, string> = {}): Promise<T> {
  const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
  const res = await fetch(qs ? `${url}?${qs}` : url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: "application/json", ...headers } });
  if (res.status === 429 || res.status === 418) {
    const ra = Number(res.headers.get("retry-after"));
    throw new RateLimitError(`HTTP ${res.status}`, Number.isFinite(ra) && ra > 0 ? ra * 1000 : null);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}`);
  return (await res.json()) as T;
}
