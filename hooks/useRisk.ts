"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { addRiskEvent, deleteRiskEvent, fetchRiskOverview, updateRiskFilters } from "@/lib/api";

export function useRiskOverview(days: number) {
  return useQuery({
    queryKey: ["risk", days],
    queryFn: () => fetchRiskOverview(days),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

function useRiskMutation<A, R>(fn: (arg: A) => Promise<R>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => void client.invalidateQueries({ queryKey: ["risk"] }),
  });
}

export const useUpdateRiskFilters = () => useRiskMutation(updateRiskFilters);
export const useAddRiskEvent = () => useRiskMutation(addRiskEvent);
export const useDeleteRiskEvent = () => useRiskMutation(deleteRiskEvent);
