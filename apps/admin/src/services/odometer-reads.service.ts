import { apiList } from "@/lib/api-client";
import type { OdometerRead } from "@/types";

export interface OdometerReadFilters {
  vehicle?: string;
  stage?: string;
  outcome?: string;
  kioskDevice?: string;
}

/** The capture trail, newest first. Every odometer photo a gate phone took,
 * including the ones nothing could be read from — those are the rows that
 * explain a gate where reading keeps failing. */
export async function listOdometerReads(filters: OdometerReadFilters = {}): Promise<OdometerRead[]> {
  const params = new URLSearchParams();
  if (filters.vehicle) params.set("vehicle", filters.vehicle);
  if (filters.stage) params.set("stage", filters.stage);
  if (filters.outcome) params.set("outcome", filters.outcome);
  if (filters.kioskDevice) params.set("kiosk_device", filters.kioskDevice);
  const query = params.toString();
  return apiList<OdometerRead>(`/odometer-reads/${query ? `?${query}` : ""}`);
}
