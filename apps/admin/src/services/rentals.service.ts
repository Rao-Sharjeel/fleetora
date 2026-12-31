import type { RentalDayAction, RentalDayException, VehicleRental } from "@/types";
import { apiDelete, apiGet, apiList, apiPatch, apiPost } from "@/lib/api-client";

export async function listRentals(): Promise<VehicleRental[]> {
  return apiList<VehicleRental>("/rentals/"); // backend orders -start_date already
}

/** rentalNumber, status and the derived totals are all server-assigned. */
export type CreateRentalPayload = Omit<
  VehicleRental,
  | "id"
  | "rentalNumber"
  | "status"
  | "closedReason"
  | "billableDays"
  | "totalAmount"
  | "exceptions"
  | "createdAt"
>;

export async function createRental(payload: CreateRentalPayload): Promise<VehicleRental> {
  return apiPost<VehicleRental>("/rentals/", payload);
}

export type UpdateRentalPayload = Partial<CreateRentalPayload>;

export async function updateRental(id: string, patch: UpdateRentalPayload): Promise<VehicleRental> {
  return apiPatch<VehicleRental>(`/rentals/${id}/`, patch);
}

export async function deleteRental(id: string): Promise<void> {
  return apiDelete(`/rentals/${id}/`);
}

/** Ends a running hire. The server also stamps an end date on an open-ended
 * one, which is what stops its day count — and so its total — from growing. */
export async function closeRental(id: string, reason?: string): Promise<VehicleRental> {
  return apiPost<VehicleRental>(`/rentals/${id}/close/`, { reason });
}

/** For a hire that was arranged and never ran. Kept, not deleted — the
 * arrangement is itself worth a record. */
export async function cancelRental(id: string, reason?: string): Promise<VehicleRental> {
  return apiPost<VehicleRental>(`/rentals/${id}/cancel/`, { reason });
}

/** Only a running hire can be closed or cancelled. The server returns 409
 * otherwise; the UI uses this to avoid offering what would be refused. */
export function isRunning(rental: VehicleRental): boolean {
  return rental.status === "active";
}

export interface RentalCost {
  total: number;
  withDriver: number;
  withoutDriver: number;
  byDepartment: { department: string; amount: number }[];
}

/** What hired-in vehicles cost over a window. Computed server-side so the
 * day rule is not implemented a second time here and left to drift. */
export async function getRentalCost(from: string, to: string): Promise<RentalCost> {
  return apiGet<RentalCost>("/rentals/cost/", { from, to });
}

export interface MarkRentalDayPayload {
  date: string;
  action: RentalDayAction;
  substituteRegistrationNumber?: string;
  reason?: string;
}

/** Marks a day that did not go as the hire's pattern says. Sending the same
 * date twice corrects it rather than conflicting — somebody changing their
 * mind should not have to delete a row first. */
export async function markRentalDay(
  rentalId: string,
  payload: MarkRentalDayPayload,
): Promise<RentalDayException> {
  return apiPost<RentalDayException>(`/rentals/${rentalId}/exceptions/`, payload);
}

/** Puts a date back on the hire's normal pattern. */
export async function unmarkRentalDay(rentalId: string, exceptionId: string): Promise<void> {
  return apiDelete(`/rentals/${rentalId}/exceptions/${exceptionId}/`);
}

/** How a marked day reads on screen, and what it does to the charge. */
export const RENTAL_DAY_ACTIONS: { value: RentalDayAction; label: string; effect: string }[] = [
  { value: "not_provided", label: "Vehicle not provided", effect: "Not charged" },
  { value: "half_day", label: "Half day", effect: "Charged at half" },
  { value: "extra_day", label: "Extra day", effect: "Charged in full" },
  { value: "substitute", label: "Different vehicle", effect: "Charged as normal" },
];
