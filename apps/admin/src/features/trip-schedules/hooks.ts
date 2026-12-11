import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createTripSchedule,
  deactivateTripSchedule,
  getCalendar,
  listTripSchedules,
  materializeOccurrence,
  previewTripSchedule,
  skipOccurrence,
  unskipOccurrence,
  updateTripSchedule,
  type SchedulePreviewPayload,
  type TripSchedulePayload,
} from "@/services/trip-schedules.service";

export function useTripSchedules() {
  return useQuery({ queryKey: ["trip-schedules"], queryFn: listTripSchedules });
}

export function useCalendar(from: string, to: string) {
  return useQuery({
    queryKey: ["trips", "calendar", from, to],
    queryFn: () => getCalendar(from, to),
    refetchInterval: 60_000,
  });
}

/** Everything a schedule change can move: the series list, the calendar
 * windows, and the trips a materialization may have created. */
function useInvalidateScheduleData() {
  const queryClient = useQueryClient();
  return () => {
    queryClient.invalidateQueries({ queryKey: ["trip-schedules"] });
    queryClient.invalidateQueries({ queryKey: ["trips"] });
  };
}

export function useCreateTripSchedule() {
  const invalidate = useInvalidateScheduleData();
  return useMutation({
    mutationFn: (payload: TripSchedulePayload) => createTripSchedule(payload),
    onSuccess: invalidate,
  });
}

export function useUpdateTripSchedule() {
  const invalidate = useInvalidateScheduleData();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: Partial<TripSchedulePayload> }) =>
      updateTripSchedule(id, patch),
    onSuccess: invalidate,
  });
}

export function useDeactivateTripSchedule() {
  const invalidate = useInvalidateScheduleData();
  return useMutation({
    mutationFn: (id: string) => deactivateTripSchedule(id),
    onSuccess: invalidate,
  });
}

export function useMaterializeOccurrence() {
  const invalidate = useInvalidateScheduleData();
  return useMutation({
    mutationFn: ({ scheduleId, date }: { scheduleId: string; date: string }) =>
      materializeOccurrence(scheduleId, date),
    onSuccess: invalidate,
  });
}

export function useSkipOccurrence() {
  const invalidate = useInvalidateScheduleData();
  return useMutation({
    mutationFn: ({ scheduleId, date, reason }: { scheduleId: string; date: string; reason?: string }) =>
      skipOccurrence(scheduleId, date, reason),
    onSuccess: invalidate,
  });
}

export function useUnskipOccurrence() {
  const invalidate = useInvalidateScheduleData();
  return useMutation({
    mutationFn: ({ scheduleId, date }: { scheduleId: string; date: string }) =>
      unskipOccurrence(scheduleId, date),
    onSuccess: invalidate,
  });
}

/** The form's live dry run. `enabled` so it only fires once the pattern is
 * complete enough to expand — a half-filled form has nothing to preview. */
export function useSchedulePreview(payload: SchedulePreviewPayload | null) {
  return useQuery({
    queryKey: ["trip-schedules", "preview", payload],
    queryFn: () => previewTripSchedule(payload!),
    enabled: payload !== null,
    staleTime: 10_000,
  });
}
