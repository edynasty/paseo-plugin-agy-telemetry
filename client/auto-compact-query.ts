import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import {
  autoCompactGetRpc,
  autoCompactInstallHookRpc,
  autoCompactSaveRpc,
  type AutoCompactConfigValues,
  type AutoCompactState,
} from "../shared/auto-compact";

export const AUTO_COMPACT_QUERY_KEY = ["agy-telemetry", "auto-compact"] as const;

export function useAutoCompact(enabled = true) {
  const queryClient = useQueryClient();
  const fetchState = useRpc(autoCompactGetRpc);
  const saveConfig = useRpc(autoCompactSaveRpc);
  const installHookRpc = useRpc(autoCompactInstallHookRpc);

  const query = useQuery<AutoCompactState>({
    queryKey: AUTO_COMPACT_QUERY_KEY,
    queryFn: () => fetchState({}),
    enabled,
    staleTime: 15_000,
    refetchInterval: enabled ? 30_000 : false,
  });

  const save = useCallback(
    async (patch: Partial<AutoCompactConfigValues>): Promise<AutoCompactState> => {
      const next = await saveConfig(patch);
      queryClient.setQueryData(AUTO_COMPACT_QUERY_KEY, next);
      return next;
    },
    [queryClient, saveConfig],
  );

  const installHook = useCallback(async () => {
    const result = await installHookRpc({});
    await queryClient.invalidateQueries({ queryKey: AUTO_COMPACT_QUERY_KEY });
    return result;
  }, [installHookRpc, queryClient]);

  return {
    data: query.data,
    isLoading: query.isLoading,
    error: query.error,
    save,
    installHook,
    refetch: query.refetch,
  };
}
