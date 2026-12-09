import { apiFetch } from "./client";

export interface VolatileCoin {
  symbol: string;
  price: number;
  change24h: number;
  change7d: number;
  range24h: number;
  atrDaily: number;
  atrHour: number;
  activity: number;
  quoteVolume: number;
  trend: "up" | "down" | "flat";
  positionPct: number;
}

export interface VolatilityResponse {
  updatedAt: string;
  minQuoteVolume: number;
  coins: VolatileCoin[];
}

export function fetchVolatileCoins(limit = 40): Promise<VolatilityResponse> {
  return apiFetch<VolatilityResponse>("/api/market/volatility", { auth: true, query: { limit: String(limit) } });
}
