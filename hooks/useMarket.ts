"use client";

import { useQuery } from "@tanstack/react-query";
import { fetchVolatileCoins } from "@/lib/api";

export function useVolatileCoins(limit = 40) {
  return useQuery({
    queryKey: ["volatility", limit],
    queryFn: () => fetchVolatileCoins(limit),
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });
}
