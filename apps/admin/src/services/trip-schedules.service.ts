import type {
  CalendarWindow,
  SchedulePreview,
  ScheduleFrequency,
  Trip,
  TripSchedule,
} from "@/types";
import { apiDelete, apiGet, apiList, apiPatch, apiPost } from "@/lib/api-client";

export async function listTripSchedules(): Promise<TripSchedule[]> {
  return apiList<TripSchedule>("/trip-schedules/");
}

export interface TripSchedulePayload {
  name: string;
  vehicleId: string;
  driverId: string;
  purpose: string;
  destination: string;
  requestedBy: string;
  department: string;
  /** "HH:mm" from an <input type="time">; the backend takes seconds or not. */
  departureTime: string;
  expectedReturnTime?: string | null;
  frequency: ScheduleFrequency;
  weekdays?: number[];
  dayOfMonth?: number | null;
  startDate: string;
  endDate?: string | null;
  remarks?: string;
  isActive?: boolean;
}

export async function createTripSchedule(payload: TripSchedulePayload): Promise<TripSchedule> {
  return apiPost<TripSchedule>("/trip-schedules/", payload);
}

export async function updateTripSchedule(
  id: string,
  patch: Partial<TripSchedulePayload>,
): Promise<TripSchedule> {
  return apiPatch<TripSchedule>(`/trip-schedules/${id}/`, patch);
}

/** Deactivates the series (the backend never deletes one — trips reference it)
 * and cancels any of its plans that haven't departed yet. */
export async function deactivateTripSchedule(id: string): Promise<void> {
  return apiDelete(`/trip-schedules/${id}/`);
}

export interface SchedulePreviewPayload {
  vehicleId: string;
  driverId: string;
  departureTime: string;
  frequency: ScheduleFrequency;
  weekdays?: number[];
  dayOfMonth?: number | null;
  startDate: string;
  endDate?: string | null;
  /** Set when previewing an edit, so the series isn't reported as clashing
   * with itself on every date. */
  scheduleId?: string;
  days?: number;
}

/** The dry run behind the schedule form: exactly which dates this recurrence
 * would claim, and which it cannot because the vehicle or driver is already
 * committed. Nothing is written. */
export async function previewTripSchedule(payload: SchedulePreviewPayload): Promise<SchedulePreview> {
  return apiPost<SchedulePreview>("/trip-schedules/preview/", payload);
}

/** Turns one future occurrence into a real planned trip, so it can be edited
 * or cancelled on its own without touching the series. */
export async function materializeOccurrence(scheduleId: string, date: string): Promise<Trip> {
  return apiPost<Trip>(`/trip-schedules/${scheduleId}/materialize/`, { date });
}

export async function skipOccurrence(
  scheduleId: string,
  date: string,
  reason?: string,
): Promise<TripSchedule> {
  return apiPost<TripSchedule>(`/trip-schedules/${scheduleId}/skip/`, { date, reason: reason || "" });
}

export async function unskipOccurrence(scheduleId: string, date: string): Promise<TripSchedule> {
  return apiPost<TripSchedule>(`/trip-schedules/${scheduleId}/unskip/`, { date });
}

/** Both the calendar screen and the dashboard card read this one endpoint, so
 * a day can't show a different number of trips in the two places. */
export async function getCalendar(from: string, to: string): Promise<CalendarWindow> {
  return apiGet<CalendarWindow>("/trips/calendar/", { from, to });
}
