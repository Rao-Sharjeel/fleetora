import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  cancelRental,
  closeRental,
  createRental,
  deleteRental,
  getRentalCost,
  listRentals,
  markRentalDay,
  unmarkRentalDay,
  updateRental,
  type CreateRentalPayload,
  type MarkRentalDayPayload,
  type UpdateRentalPayload,
} from "@/services/rentals.service";

export function useRentals() {
  return useQuery({ queryKey: ["rentals"], queryFn: listRentals });
}

export function useCreateRental() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: CreateRentalPayload) => createRental(payload),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["rentals"] }),
  });
}

export function useUpdateRental() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: UpdateRentalPayload }) => updateRental(id, patch),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["rentals"] }),
  });
}

export function useDeleteRental() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => deleteRental(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["rentals"] }),
  });
}

/** Closing or cancelling changes what transport has cost, so the Reports
 * screen's figures are invalidated alongside the list. */
export function useCloseRental() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, action, reason }: { id: string; action: "close" | "cancel"; reason?: string }) =>
      action === "close" ? closeRental(id, reason) : cancelRental(id, reason),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["rentals"] }),
  });
}

/** Rental cost for a reporting window, for the Reports screen. Keyed on the
 * dates so switching period refetches rather than reusing a stale figure. */
export function useRentalCost(from: string, to: string) {
  return useQuery({
    queryKey: ["rentals", "cost", from, to],
    queryFn: () => getRentalCost(from, to),
  });
}

/** Marking or unmarking a day changes the hire's day count, its total, and
 * what the Reports screen says transport cost — all of which come off the
 * same query key. */
export function useMarkRentalDay() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ rentalId, payload }: { rentalId: string; payload: MarkRentalDayPayload }) =>
      markRentalDay(rentalId, payload),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["rentals"] }),
  });
}

export function useUnmarkRentalDay() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ rentalId, exceptionId }: { rentalId: string; exceptionId: string }) =>
      unmarkRentalDay(rentalId, exceptionId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["rentals"] }),
  });
}
