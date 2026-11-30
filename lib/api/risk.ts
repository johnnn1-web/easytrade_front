import { apiFetch } from "./client";
import type { RiskEvent, RiskFilterId, RiskOverview } from "./types";

export function fetchRiskOverview(days: number): Promise<RiskOverview> {
  return apiFetch<RiskOverview>("/api/risk", { auth: true, query: { days: String(days) } });
}

export function updateRiskFilters(filters: Partial<Record<RiskFilterId, boolean>>): Promise<{ filters: Record<RiskFilterId, boolean> }> {
  return apiFetch("/api/risk/filters", { method: "PATCH", auth: true, body: { filters } });
}

export function addRiskEvent(input: { title: string; time: string; note?: string }): Promise<{ event: RiskEvent }> {
  return apiFetch("/api/risk/events", { method: "POST", auth: true, body: input });
}

export function deleteRiskEvent(id: string): Promise<void> {
  return apiFetch("/api/risk/events", { method: "DELETE", auth: true, query: { id } });
}
