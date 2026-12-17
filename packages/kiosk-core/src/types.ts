/**
 * Minimal slice of the main app's data shapes, duplicated here intentionally.
 * Only one kiosk app exists so far — see the plan doc for why a shared
 * package isn't worth introducing yet. Keep this in sync with
 * `src/types/index.ts` and the bridge-exposed functions in the main app.
 */

export type VehicleStatus = "available" | "outside" | "workshop" | "inactive";

export interface Vehicle {
  id: string;
  internalId: string;
  registrationNumber: string;
  make: string;
  model: string;
  currentOdometer: number;
  status: VehicleStatus;
  qrCode: string;
  allowedToExit: boolean;
  allowedToExitReason?: string;
}

export interface Guard {
  id: string;
  guardId: string;
  name: string;
  department?: string;
  photoUrl?: string;
  authorizedExit: boolean;
  authorizedIn: boolean;
  status: "active" | "inactive";
}

export interface Driver {
  id: string;
  employeeId: string;
  name: string;
  companyIdCode?: string;
  licenceNumber: string;
  photoUrl?: string;
  status: "active" | "inactive";
}

/** Confirms a trip already planned by the Transport Incharge — the gate no
 * longer originates a trip's purpose/destination/etc, only that the vehicle
 * actually left. See getPlannedTripForVehicle for the plan itself. */
export interface GateOutPayload {
  vehicleId: string;
  driverId: string;
  guardId?: string;
  /** Omitted when the guard could not get a reading — send
   * `odometerIssuePhoto` instead and an admin resolves it later. */
  odometerOut?: number;
  odometerIssuePhoto?: string;
  odometerIssueAttempts?: number;
  /** Seconds the live reader ran, and photo reads taken, before the guard
   *  reported the odometer. Recorded with the issue: an administrator holding
   *  the photo needs to know which reader was struggling, and "attempts"
   *  alone stopped describing that when the live reader arrived. */
  odometerIssueLiveSeconds?: number;
  odometerIssuePhotoReads?: number;
  /** The guard's explicit agreement to let a driver other than the assigned
   * one leave. Without it the backend still refuses the mismatch outright. */
  driverSubstitutionConfirmed?: boolean;
}

export type TripStatus = "planned" | "open" | "completed" | "cancelled";

export interface Trip {
  id: string;
  tripNumber: string;
  vehicleId: string;
  vehicleRegistrationNumber: string;
  /** Whoever actually drove — the substitute, after a gate substitution. */
  driverId: string;
  driverName: string;
  /** Non-null only when a guard let a different driver leave: who the plan
   * had named. `driverName` is then the person who really went. */
  assignedDriverName?: string | null;
  /** Non-null only when someone other than the driver who left brought the
   * vehicle back. */
  returnedDriverName?: string | null;
  purpose: string;
  destination: string;
  status: TripStatus;
  /** "expired" when a planned trip's date has passed without the vehicle
   * leaving — never stored, computed by the backend on every read. */
  effectiveStatus: TripStatus | "expired";
  plannedOutTime?: string | null;
  /** null while a guard-reported unreadable odometer awaits an admin.
   * Django sends JSON null here, never an absent key. */
  odometerOut?: number | null;
  odometerIn?: number | null;
  tripKm?: number;
  outTime?: string | null;
  inTime?: string;
}

/** The gate's answer to "is this vehicle authorized to leave right now?" —
 * see GET /trips/for-vehicle/ (fleet.views.TripViewSet.for_vehicle). */
export interface OpenTripLookup {
  /** The trip this vehicle is currently out on, or null if it is not out.
   * The entry gate reads it to learn who took the vehicle, so it can tell
   * the guard when a different person is returning it. */
  trip: Trip | null;
}

export interface PlannedTripLookup {
  trip: Trip | null;
  /** True when a plan exists for this vehicle but its date has passed — lets
   * the gate tell "never planned" apart from "planned for another day". */
  expired: boolean;
}

export type ReturnCondition = "ok" | "maintenance_required" | "damage_incident";

export interface GateInPayload {
  vehicleId: string;
  odometerIn?: number;
  odometerIssuePhoto?: string;
  odometerIssueAttempts?: number;
  /** Seconds the live reader ran, and photo reads taken, before the guard
   *  reported the odometer. Recorded with the issue: an administrator holding
   *  the photo needs to know which reader was struggling, and "attempts"
   *  alone stopped describing that when the live reader arrived. */
  odometerIssueLiveSeconds?: number;
  odometerIssuePhotoReads?: number;
  returnCondition: ReturnCondition;
  remarks?: string;
  /** Who is bringing the vehicle back, and the guard on duty. Checked against
   * the driver who actually left; a mismatch needs the confirmation below. */
  driverId?: string;
  guardId?: string;
  driverSubstitutionConfirmed?: boolean;
}

export interface CreateFuelEntryPayload {
  vehicleId: string;
  driverId: string;
  /** Omitted when the attendant could not get a reading — send
   * `odometerIssuePhoto` instead and an admin resolves it later. */
  odometer?: number;
  odometerIssuePhoto?: string;
  odometerIssueAttempts?: number;
  /** Seconds the live reader ran, and photo reads taken, before the guard
   *  reported the odometer. Recorded with the issue: an administrator holding
   *  the photo needs to know which reader was struggling, and "attempts"
   *  alone stopped describing that when the live reader arrived. */
  odometerIssueLiveSeconds?: number;
  odometerIssuePhotoReads?: number;
  fuelType: "petrol" | "diesel" | "other";
  litres: number;
  ratePerLitre: number;
  fuelStation: string;
  paymentMethod: string;
  receiptNo?: string;
  fullTank: boolean;
}

export interface FuelEntry extends CreateFuelEntryPayload {
  id: string;
  dateTime: string;
  total: number;
}

export interface OdometerReadingResult {
  reading: string | null;
  confident: boolean;
  /** Which server-side reader answered. "ai" is the paid vision model, asked
   * only about a photo the on-device reader declined, and it never answers
   * `confident` — see backend/fleet/ai_odometer.py. */
  reader?: "server" | "ai";
  /** Why the AI reader declined ("none" when it didn't), for the trail. */
  problem?: string;
}

/**
 * Options for the server-side read. Both only matter to the AI reader.
 *
 * Named for its side of the wire because odometer-ocr.ts already owns
 * `ReadOdometerOptions` for the on-device reader, and the two are unrelated:
 * that one carries a crop region and exclusions, this one asks the server
 * whether to escalate to the paid model.
 */
export interface ServerReadOptions {
  /** Ask for the paid vision model instead of Tesseract. Set only when the
   * on-device reader has already declined this photo. */
  escalate?: boolean;
  /** The vehicle's last recorded reading. Anything below it isn't this
   * odometer, and the server enforces that rather than asking the model to. */
  lastOdometer?: number;
}

export type OdometerReadStage = "gate_out" | "gate_in" | "fuel";
/** confident/unsure = a number went forward; rejected = read cleanly but
 * refused as implausible; declined = nothing trustworthy found. */
export type OdometerReadOutcome = "confident" | "unsure" | "declined" | "rejected";

/** One odometer capture, filed for the record — see backend fleet.OdometerRead.
 * Sent after every capture including the failures, which are the ones that
 * explain a gate where reading keeps going wrong. */
export interface LogOdometerReadPayload {
  vehicleId: string;
  guardId?: string;
  stage: OdometerReadStage;
  /** The photo the reader worked from, as a data URL. */
  photo: string;
  /** Omitted when nothing was read. */
  reading?: number;
  outcome: OdometerReadOutcome;
  reader: "on_device" | "server" | "ai";
  confidence?: number;
  attempt: number;
  durationMs?: number;
}

export type AlertType = "maintenance" | "tyre" | "document" | "fuel_exception" | "overdue_return" | "gate_exception";
export type AlertSeverity = "info" | "warning" | "critical";

export interface CreateAlertPayload {
  type: AlertType;
  severity: AlertSeverity;
  message: string;
  vehicleId?: string;
  driverId?: string;
}
