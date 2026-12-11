import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getBackups, startBackup } from "@/services/backups.service";
import {
  getSettings,
  updateKioskReleasePassword,
  updateMaintenanceThresholds,
  updateTimezone,
  type MaintenanceThresholds,
} from "@/services/settings.service";

export function useSettings() {
  return useQuery({ queryKey: ["settings"], queryFn: getSettings });
}

export function useUpdateMaintenanceThresholds() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (patch: Partial<MaintenanceThresholds>) => updateMaintenanceThresholds(patch),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings"] }),
  });
}

export function useUpdateTimezone() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (timezone: string) => updateTimezone(timezone),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["settings"] });
      // Every recurring occurrence's departure time is computed in this zone,
      // so the calendar is stale the moment it changes.
      queryClient.invalidateQueries({ queryKey: ["trips"] });
      queryClient.invalidateQueries({ queryKey: ["trip-schedules"] });
    },
  });
}

export function useUpdateKioskReleasePassword() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (password: string) => updateKioskReleasePassword(password),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["settings"] }),
  });
}

/**
 * The database backups, polled while one is running.
 *
 * A dump is taken in a background thread on the server and the POST returns
 * immediately, so the only way to learn the outcome is to ask again. Polling
 * stops the moment nothing is running — this is a page an administrator leaves
 * open, and there is no reason to keep asking about a settled list.
 */
export function useBackups() {
  return useQuery({
    queryKey: ["backups"],
    queryFn: getBackups,
    refetchInterval: (query) =>
      query.state.data?.backups.some((b) => b.status === "running") ? 5_000 : false,
  });
}

export function useStartBackup() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: startBackup,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["backups"] }),
  });
}
