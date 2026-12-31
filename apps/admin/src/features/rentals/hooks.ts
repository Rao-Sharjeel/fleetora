import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  cancelRental,
  closeRental,
  createRental,
  deleteRental,
  getRentalCost,
  listRentals,
  updateRental,
  type CreateRentalPayload,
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
