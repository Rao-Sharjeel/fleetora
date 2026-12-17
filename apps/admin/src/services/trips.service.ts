import type { Trip, TripStop, ReturnCondition } from "@/types";
import { apiDelete, apiGet, apiList, apiPatch, apiPost } from "@/lib/api-client";

export async function listTrips(): Promise<Trip[]> {
  return apiList<Trip>("/trips/"); // backend orders planned-first, then most recent
}

export async function listOpenTrips(): Promise<Trip[]> {
  return apiList<Trip>("/trips/", { status: "open" });
}

export async function listPlannedTrips(): Promise<Trip[]> {
  return apiList<Trip>("/trips/", { status: "planned" });
}

export async function getOpenTripForVehicle(vehicleId: string): Promise<Trip | undefined> {
  const trips = await apiList<Trip>("/trips/", { vehicle_id: vehicleId, status: "open" });
  return trips[0];
}

export interface PlannedTripLookup {
  trip: Trip | null;
  /** True when a plan exists for this vehicle but its date has passed. */
  expired: boolean;
}

/** The gate's "is this vehicle authorized to leave today?" check — used by the
 * office's own Gate-Out screen the same way the exit kiosk uses it. */
export async function getPlannedTripForVehicle(vehicleId: string): Promise<PlannedTripLookup> {
  return apiGet<PlannedTripLookup>("/trips/for-vehicle/", { vehicle_id: vehicleId });
}

export interface TripPlanPayload {
  vehicleId: string;
  driverId: string;
  purpose: string;
  destination: string;
  requestedBy: string;
  department: string;
  plannedOutTime: string;
  expectedReturn?: string;
  remarks?: string;
  /** Only ever set after the user has been shown which recurring trip they
   * are displacing and has confirmed. The backend refuses the clash outright
   * without it, so this is never a quiet default. */
  displaceSchedules?: boolean;
  /** Stops known at planning time. Sent with the trip rather than in a second
   * call, so a failure can't leave a saved trip holding half its itinerary. */
  stops?: TripStopInput[];
}

export interface TripStopInput {
  name: string;
  note?: string;
}

/** Authorizes a vehicle+driver combination ahead of the gate — the Transport
 * Incharge's Plan Trip action. The gate later only ever confirms this. */
export async function planTrip(payload: TripPlanPayload): Promise<Trip> {
  return apiPost<Trip>("/trips/", payload);
}

export async function updateTripPlan(id: string, patch: Partial<TripPlanPayload>): Promise<Trip> {
  return apiPatch<Trip>(`/trips/${id}/`, patch);
}

export async function cancelTripPlan(id: string, reason?: string): Promise<Trip> {
  return apiPost<Trip>(`/trips/${id}/cancel/`, { reason: reason || undefined });
}

export interface GateOutPayload {
  vehicleId: string;
  driverId: string;
  guardId?: string;
  odometerOut: number;
}

/** Confirms a trip already planned — the vehicle actually left. No duplicate
 * active trip, no odometer regression, vehicle status/odometer updated
 * atomically — all enforced server-side (fleet.views.TripViewSet.gate_out). */
export async function createGateOut(payload: GateOutPayload): Promise<Trip> {
  return apiPost<Trip>("/trips/gate-out/", payload);
}

export interface GateInPayload {
  vehicleId: string;
  odometerIn: number;
  returnCondition: ReturnCondition;
  remarks?: string;
}

/** Keyed by vehicle, not trip — a guard scans the vehicle at the gate, not a trip id
 * they don't know. Requires an open trip, rejects odometer regression, updates the
 * vehicle's status/odometer atomically — all server-side (fleet.views.VehicleViewSet.gate_in). */
export async function completeGateIn(payload: GateInPayload): Promise<Trip> {
  const { vehicleId, ...body } = payload;
  return apiPost<Trip>(`/vehicles/${vehicleId}/gate-in/`, body);
}

export function formatDuration(fromIso: string, toIso?: string): string {
  const from = new Date(fromIso).getTime();
  const to = toIso ? new Date(toIso).getTime() : Date.now();
  const totalMinutes = Math.max(0, Math.floor((to - from) / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${minutes}m`;
}

/** Adds one or more stops to a trip's itinerary.
 *
 * Deliberately not part of updateTripPlan: a trip can't be edited at all once
 * the vehicle has left (the backend refuses it), and adding a stop mid-trip is
 * the main thing this is for — a department asking for a pickup an hour after
 * departure. Only the itinerary has that wider window; vehicle, driver and
 * purpose stay locked at departure.
 */
export async function addTripStops(tripId: string, stops: TripStopInput[]): Promise<TripStop[]> {
  return apiPost<TripStop[]>(`/trips/${tripId}/stops/`, stops);
}

export async function updateTripStop(
  tripId: string,
  stopId: string,
  patch: { name?: string; note?: string },
): Promise<TripStop> {
  return apiPatch<TripStop>(`/trips/${tripId}/stops/${stopId}/`, patch);
}

export async function deleteTripStop(tripId: string, stopId: string): Promise<void> {
  return apiDelete(`/trips/${tripId}/stops/${stopId}/`);
}

/** Sets the whole order at once. The backend refuses a partial list: an
 *  itinerary only means anything as a sequence, and moving one stop at a time
 *  can leave two claiming the same place. */
export async function reorderTripStops(tripId: string, stopIds: string[]): Promise<TripStop[]> {
  return apiPost<TripStop[]>(`/trips/${tripId}/stops-order/`, { stopIds });
}
