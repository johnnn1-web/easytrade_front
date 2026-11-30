"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchDexSignals, fetchDexStats, runDexNow } from "@/lib/api";

export function useDexStats(days: number) {
  return useQuery({
    queryKey: ["dex-stats", days],
    queryFn: () => fetchDexStats(days),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

export function useDexSignals() {
  return useQuery({
    queryKey: ["dex-signals"],
    queryFn: () => fetchDexSignals(100),
    staleTime: 20_000,
    refetchInterval: 60_000,
  });
}

export function useRunDex() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: runDexNow,
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["dex-stats"] });
      void client.invalidateQueries({ queryKey: ["dex-signals"] });
    },
  });
}
