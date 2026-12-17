import type {
  Vehicle,
  Guard,
  Driver,
  GateOutPayload,
  GateInPayload,
  CreateFuelEntryPayload,
  FuelEntry,
  Trip,
  PlannedTripLookup,
  CreateAlertPayload,
  OpenTripLookup,
  OdometerReadingResult,
  ServerReadOptions,
  LogOdometerReadPayload,
} from "../types";
import { ApiError, apiGet, apiPost } from "./api-client";
import type { KioskApp } from "../config";

/** Direct calls to the real backend, authenticated as this device (see api-client.ts).
 * Replaces the old postMessage bridge to the admin app — same function names and
 * signatures as before, so no page in any kiosk app needs to change. */

async function byCode<T>(path: string): Promise<T | undefined> {
  try {
    return await apiGet<T>(path);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return undefined;
    throw err;
  }
}

export function getVehicleByCode(code: string): Promise<Vehicle | undefined> {
  return byCode<Vehicle>(`/vehicles/by-code/${encodeURIComponent(code)}/`);
}

export function getGuardByCode(code: string): Promise<Guard | undefined> {
  return byCode<Guard>(`/guards/by-code/${encodeURIComponent(code)}/`);
}

export function getDriverByCode(code: string): Promise<Driver | undefined> {
  return byCode<Driver>(`/drivers/by-code/${encodeURIComponent(code)}/`);
}

/** The plan the Transport Incharge authorized for this vehicle today, if any —
 * the exit kiosk calls this right after the vehicle scan, before it will show
 * a driver step at all. See PlannedTripLookup for the three outcomes. */
export function getPlannedTripForVehicle(vehicleId: string): Promise<PlannedTripLookup> {
  return apiGet<PlannedTripLookup>(`/trips/for-vehicle/?vehicle_id=${encodeURIComponent(vehicleId)}`);
}

/** Who a vehicle is currently out with — the entry gate's "is this the same
 *  driver?" lookup. Returns `{ trip: null }` for a vehicle that is not out. */
export function getOpenTripForVehicle(vehicleId: string): Promise<OpenTripLookup> {
  return apiGet<OpenTripLookup>(`/trips/open-for-vehicle/?vehicle_id=${encodeURIComponent(vehicleId)}`);
}

export function createGateOut(payload: GateOutPayload): Promise<Trip> {
  return apiPost<Trip>("/trips/gate-out/", payload);
}

export function completeGateIn(payload: GateInPayload): Promise<Trip> {
  const { vehicleId, ...body } = payload;
  return apiPost<Trip>(`/vehicles/${vehicleId}/gate-in/`, body);
}

export function createFuelEntry(payload: CreateFuelEntryPayload): Promise<FuelEntry> {
  return apiPost<FuelEntry>("/fuel-entries/", payload);
}

/**
 * Server-side OCR of a captured odometer photo. `confident: false` means the
 * kiosk should treat the reading as a guess for a person to check against the
 * photo, not as a final answer.
 *
 * Two readers behind one call:
 *
 * - default — Tesseract (backend/fleet/services.py), deliberately plain rather
 *   than a deep-learning OCR given the production droplet's thin RAM margin.
 *   It reads about 1 of 8 real dashboard photos, so it is only worth calling
 *   when the on-device model wouldn't load at all.
 * - `escalate` — the paid vision model (backend/fleet/ai_odometer.py), for a
 *   photo the on-device reader *did* run on and declined. Costs money per
 *   call, so only ever send this on a decline, and never on a read the phone
 *   already answered. Its answers always come back `confident: false`.
 *
 * Pass `lastOdometer` with an escalation: it is what lets the server throw
 * away a reading that can't belong to this vehicle.
 */
export function readOdometerReading(
  imageDataUrl: string,
  options: ServerReadOptions = {},
): Promise<OdometerReadingResult> {
  return apiPost<OdometerReadingResult>("/vehicles/read-odometer/", {
    image: imageDataUrl,
    escalate: options.escalate ?? false,
    lastOdometer: options.lastOdometer,
  });
}

/**
 * Files one odometer capture for the record, and never gets in the way.
 *
 * Deliberately swallows its own failures. The guard is standing at a vehicle
 * with the barrier down; a trail entry that failed to upload is a problem for
 * later, and blocking or alarming them over it would trade the thing that
 * matters for the thing that doesn't. Nothing awaits this.
 */
export function logOdometerRead(payload: LogOdometerReadPayload): void {
  void apiPost("/odometer-reads/", payload).catch(() => {
    // Nothing to do here and nobody to tell. The reading itself travels with
    // the gate-out/gate-in/fuel call, which does surface its errors.
  });
}

export async function createAlert(payload: CreateAlertPayload): Promise<void> {
  await apiPost("/alerts/", payload);
}

export interface ClaimKioskDeviceParams {
  apiKey: string;
  installationId: string;
  /** Omitted by the merged app — it pairs for every function its key allows.
   * The standalone builds send theirs so the server can check it. */
  app?: KioskApp;
  /** A short description of this browser/device, purely for telling tablets
   * apart on the admin screen — never used to authenticate. */
  deviceLabel: string;
}

export interface ClaimKioskDeviceResult {
  name: string;
  apps: KioskApp[];
}

/** Redeems a device key, unauthenticated (that's the point — this is how a
 * device gets its credential). Succeeds once for a given key: the first
 * installation id to call this owns it from then on, and a retry from that
 * same id is a no-op success rather than an error. */
export function claimKioskDevice(params: ClaimKioskDeviceParams): Promise<ClaimKioskDeviceResult> {
  return apiPost<ClaimKioskDeviceResult>("/kiosk-devices/claim/", {
    apiKey: params.apiKey,
    installationId: params.installationId,
    app: params.app,
    deviceLabel: params.deviceLabel,
  });
}

export interface KioskDeviceSelf {
  name: string;
  apps: KioskApp[];
}

/** What this paired device is allowed to do, asked on every launch. Covers a
 * device paired before the key carried a function list, and an admin widening
 * or narrowing a key after it was claimed — neither needs a re-pair. */
export function getKioskDeviceSelf(): Promise<KioskDeviceSelf> {
  return apiGet<KioskDeviceSelf>("/kiosk-devices/me/");
}

/**
 * Unpairs this device from its fleet, given the password an administrator set.
 *
 * The key itself survives — the server only clears the install it was bound
 * to — so the same key pairs again afterwards, here or on another phone. A
 * 409 means no password has been configured and nothing can be released until
 * one is; a 403 means the password was wrong.
 */
export function releaseKioskDevice(password: string): Promise<{ detail: string }> {
  return apiPost<{ detail: string }>("/kiosk-devices/release/", { password });
}
