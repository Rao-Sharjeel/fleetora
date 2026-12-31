/** Admins can do everything; staff get their role's permissions plus any direct ones. */
export type UserType = "admin" | "staff";

/** A permission codename from the backend catalog, e.g. "drivers.edit". */
export type PermissionCode = string;

export interface PermissionDefinition {
  codename: PermissionCode;
  label: string;
}

export interface PermissionGroup {
  key: string;
  label: string;
  permissions: PermissionDefinition[];
}

export interface Role {
  id: string;
  name: string;
  description: string;
  permissions: PermissionCode[];
  isSystem: boolean;
  userCount: number;
}

export type VehicleStatus = "available" | "outside" | "workshop" | "inactive";

/** Mirrors fleet.models.VehiclePhoto.MAX_PER_VEHICLE — the backend rejects more. */
export const MAX_VEHICLE_PHOTOS = 5;

export interface VehiclePhoto {
  id: string;
  url: string;
}

export interface Vehicle {
  id: string;
  internalId: string;
  registrationNumber: string;
  company: string;
  make: string;
  model: string;
  variant?: string;
  year: number;
  colour: string;
  fuelType: "petrol" | "diesel" | "other";
  engineNumber?: string;
  chassisNumber?: string;
  departmentCostCentre?: string;
  assignedDriverId?: string;
  expectedFuelAverageKmpl: number;
  currentOdometer: number;
  status: VehicleStatus;
  /** Up to MAX_VEHICLE_PHOTOS images, any aspect ratio, in display order.
   * Absent on the list endpoint, which omits the gallery — see
   * fleet.views.VehicleViewSet.get_serializer_class. */
  photos?: VehiclePhoto[];
  /** The first gallery photo. Detail responses only, same as `photos`. */
  photoUrl?: string;
  qrCode: string;
  seatingCapacity?: number;
  transmission?: "manual" | "automatic";
  driveType?: string;
  bodyType?: string;
  fuelAverageAlertLow?: number;
  fuelAverageAlertHigh?: number;
  oilChangeKm?: number;
  tyreChangeKm?: number;
  fuelFilterChangeKm?: number;
  gearOilChangeKm?: number;
  timingBeltChangeKm?: number;
  allowedToExit: boolean;
  allowedToExitReason?: string;
  allowedToExitUpdatedBy?: string;
  allowedToExitUpdatedAt?: string;
}

/** An odometer a guard could not get read, awaiting an admin's reading.
 * Guards deliberately cannot type readings in themselves. */
export interface OdometerIssue {
  id: string;
  vehicleId: string;
  registrationNumber: string;
  tripNumber?: string | null;
  stage: "gate_out" | "gate_in" | "fuel";
  photoUrl?: string | null;
  /** Reads attempted at the gate before the guard gave up. */
  attempts: number;
  /** Seconds the live reader ran, and photo reads taken, before the report.
   *  The two separate a cluster the live reader cannot hold — reflective
   *  lens, dim backlight, digits too small — from one that defeats the model
   *  itself, which "attempts" alone cannot. */
  liveSeconds: number;
  photoReads: number;
  raisedByName?: string | null;
  raisedAt: string;
  status: "pending" | "resolved";
  reading?: number | null;
  resolvedByName?: string | null;
  resolvedAt?: string | null;
  /** The vehicle's odometer as it stands — the floor for any correction. */
  lastKnownOdometer: number;
}

/** confident/unsure = a number went forward; rejected = read cleanly but
 * refused as implausible; declined = nothing trustworthy was found. */
export type OdometerReadOutcome = "confident" | "unsure" | "declined" | "rejected";

/** One odometer capture a gate phone made, with the photo it read from.
 * See backend fleet.OdometerRead. */
export interface OdometerRead {
  id: string;
  vehicleId: string;
  registrationNumber: string;
  stage: "gate_out" | "gate_in" | "fuel";
  /** The picture the reader actually worked from. */
  photoUrl?: string | null;
  /** Null when the reader declined. */
  reading?: number | null;
  outcome: OdometerReadOutcome;
  reader: "on_device" | "server";
  confidence?: number | null;
  /** Which attempt at this capture step this was, counting from 1. */
  attempt: number;
  durationMs?: number | null;
  /** The phone, as it was named when the picture was taken. */
  deviceName: string;
  guardName?: string | null;
  capturedAt: string;
}

export type LicenceStatus = "valid" | "expiring_soon" | "expired";

export interface Driver {
  id: string;
  employeeId: string;
  name: string;
  photoUrl?: string;
  companyIdCode: string;
  cnic: string;
  mobile: string;
  licenceNumber: string;
  licenceCategory: string;
  licenceExpiry: string;
  department: string;
  assignedVehicleId?: string;
  status: "active" | "inactive";
  emergencyContact?: string;
  fatherHusbandName?: string;
  dateOfBirth?: string;
  gender?: "Male" | "Female" | "Other";
  residentialAddress?: string;
  dateOfJoining?: string;
  totalExperienceYears?: number;
  accessLevel?: string;
  otherDetails?: {
    uniformIssued?: boolean;
    idCardIssued?: boolean;
    rfidAccessCard?: boolean;
    nightDutyAllowed?: boolean;
  };
}

export type TripStatus = "planned" | "open" | "completed" | "cancelled";
export type TripDurationStatus = "normal" | "expected_soon" | "overdue";
export type ReturnCondition = "ok" | "maintenance_required" | "damage_incident";

export interface TripStop {
  id: string;
  /** Order along the route, lowest first. Assigned by the server. */
  position: number;
  name: string;
  note: string;
  createdAt: string;
  /** True when the stop was added to a trip that had already left the gate —
   * a detour authorized after the fact, not part of the original plan. */
  addedAfterDeparture: boolean;
  addedByName: string;
}

export interface Trip {
  id: string;
  tripNumber: string;
  vehicleId: string;
  vehicleRegistrationNumber: string;
  /** Whoever actually drove. After a gate substitution this is the
   * substitute, not the driver the plan originally named. */
  driverId: string;
  driverName: string;
  /** Set only when a guard let a different driver take the vehicle out: who
   * the plan had assigned. `driverName` is then the person who really went. */
  assignedDriverName?: string | null;
  /** Set only when someone other than the driver who left brought the vehicle
   * back. The trip stays attributed to whoever drove it out. */
  returnedDriverName?: string | null;
  guardId?: string;
  /** Places the vehicle was asked to call at, in order. Empty on most trips.
   * Read-only here — stops are written through their own endpoints, because
   * one may be added long after the trip itself can no longer be edited. */
  stops: TripStop[];
  purpose: string;
  destination: string;
  requestedBy: string;
  department: string;
  approvedBy?: string;
  /** Who planned the trip — blank for a trip that predates planned trips. */
  createdByName: string;
  /** When the plan says the vehicle should leave. Set at planning time; only
   * the gate actually leaving sets outTime. */
  plannedOutTime?: string | null;
  /** Null until the vehicle actually leaves — see status/effectiveStatus. */
  outTime?: string | null;
  inTime?: string;
  /** null while a guard-reported unreadable odometer awaits an admin.
   * Django sends JSON null here, never an absent key. */
  odometerOut?: number | null;
  odometerIn?: number;
  tripKm?: number;
  status: TripStatus;
  /** "expired" when a planned trip's date passed without the vehicle leaving —
   * never stored, computed by the backend on every read. Only the gate cares
   * about the distinction at confirm time; everywhere else this is what to
   * show, since a plan that expired unused is not meaningfully still "planned". */
  effectiveStatus: TripStatus | "expired";
  returnCondition?: ReturnCondition;
  remarks?: string;
  expectedReturn?: string;
  cancelledAt?: string | null;
  cancelReason?: string;
  /** Server-computed, never stored — see fleet.serializers.TripSerializer. */
  tripDurationStatus?: TripDurationStatus;
}

export type ScheduleFrequency = "daily" | "weekly" | "monthly";

/** A trip that repeats — fixed route, driver, vehicle and time.
 * Times are the company's wall clock ("08:00"), not instants: the backend
 * combines them with each date in the fleet's own timezone. */
export interface TripSchedule {
  id: string;
  name: string;
  vehicleId: string;
  vehicleRegistrationNumber: string;
  driverId: string;
  driverName: string;
  purpose: string;
  destination: string;
  requestedBy: string;
  department: string;
  remarks?: string;
  /** "HH:mm:ss" in the fleet's timezone. */
  departureTime: string;
  expectedReturnTime?: string | null;
  frequency: ScheduleFrequency;
  /** Monday=0 … Sunday=6, matching the backend's date.weekday(). */
  weekdays: number[];
  dayOfMonth?: number | null;
  startDate: string;
  endDate?: string | null;
  isActive: boolean;
  createdByName: string;
  createdAt: string;
  exceptions: TripScheduleException[];
}

export interface TripScheduleException {
  id: string;
  date: string;
  /** "skipped" is somebody's decision; "conflict" is a date the series could
   * not claim because the vehicle or driver was already committed. */
  action: "skipped" | "conflict";
  reason: string;
  createdAt: string;
}

/** One thing on the calendar. `source` matters: a "trip" exists as a row and
 * can be edited or cancelled; a "schedule" occurrence is still only a
 * recurrence, and can only be skipped or pulled forward into a real trip. */
export interface CalendarEntry {
  source: "trip" | "schedule";
  date: string;
  trip: Trip | null;
  scheduleId: string | null;
  scheduleName: string;
  /** Present on both kinds — the one time to show for this entry. */
  departsAt: string | null;
  /** "vehicle" or "driver" when this occurrence will NOT run, because that
   * one is committed to a one-off trip the same day; "" when it will. The
   * calendar must not promise a trip that can never happen. */
  blockedBy: "" | "vehicle" | "driver";
  returnsAt?: string | null;
  vehicleId?: string;
  vehicleRegistrationNumber?: string;
  driverId?: string;
  driverName?: string;
  purpose?: string;
  destination?: string;
}

/** The 400 body when a one-off plan wants a vehicle or driver a recurring
 * trip already holds. The client turns this into the explicit "skip that date
 * and plan this instead" action — see TripPlanSerializer. */
export interface BlockingSchedule {
  id: string;
  name: string;
  date: string;
  which: "vehicle" | "driver";
  departureTime: string;
  /** Set when that occurrence had already been stamped out as a real trip. */
  tripNumber: string;
}

export interface CalendarWindow {
  from: string;
  to: string;
  entries: CalendarEntry[];
}

export interface SchedulePreviewOccurrence {
  date: string;
  departsAt: string;
  /** Empty when the date is free; otherwise why it is not. */
  conflict: string;
}

export interface SchedulePreview {
  from: string;
  to: string;
  occurrences: SchedulePreviewOccurrence[];
  total: number;
  conflictCount: number;
}

export interface FuelEntry {
  id: string;
  vehicleId: string;
  driverId: string;
  dateTime: string;
  /** null while a reported unreadable odometer awaits an admin. */
  odometer?: number | null;
  fuelType: "petrol" | "diesel" | "other";
  litres: number;
  ratePerLitre: number;
  total: number;
  fuelStation: string;
  paymentMethod: string;
  receiptNo?: string;
  fullTank: boolean;
}

export type MaintenanceCategory =
  | "engine"
  | "transmission"
  | "brakes"
  | "suspension"
  | "electrical"
  | "ac"
  | "tyres"
  | "other";

export interface MaintenanceRecord {
  id: string;
  vehicleId: string;
  date: string;
  odometer: number;
  workshop: string;
  categories: MaintenanceCategory[];
  totalCost: number;
  nextDueOdometer?: number;
  nextDueDate?: string;
  remarks?: string;
  /** Server-computed, never stored — see maintenance.serializers.MaintenanceRecordSerializer. */
  remainingKm?: number;
  maintenanceAlertStatus?: MaintenanceAlertStatus;
}

export type MaintenanceAlertStatus = "normal" | "due_soon" | "urgent" | "overdue";

export interface Tyre {
  id: string;
  tyreCode: string;
  brand: string;
  size: string;
  serialNumber: string;
  vehicleId?: string;
  wheelPosition?: string;
  installDate?: string;
  installOdometer?: number;
  expectedLifeKm: number;
  status: "in_use" | "spare" | "scrap" | "store";
  /** Server-computed, never stored — see maintenance.serializers.TyreSerializer. */
  mileage?: number;
  remainingKm?: number;
}

export type DocumentAlertStatus = "ok" | "expiring_soon" | "expired";

export interface DocumentRecord {
  id: string;
  ownerType: "vehicle" | "driver";
  ownerId: string;
  /** FK into masterdata DocumentTypeMaster — resolve a display name from there, not a label string. */
  documentTypeId: string;
  documentNumber?: string;
  issueDate?: string;
  expiryDate: string;
  /** Server-computed, never stored — see documents.serializers.DocumentRecordSerializer. */
  daysUntil?: number;
  documentAlertStatus?: DocumentAlertStatus;
}

export interface Requisition {
  id: string;
  requisitionNumber: string;
  requestedBy: string;
  department: string;
  vehicleId?: string;
  purpose: string;
  destination: string;
  requiredDateTime: string;
  expectedReturn?: string;
  approver?: string;
  status: "pending" | "approved" | "rejected" | "fulfilled";
}

/** How the rent was agreed: once for the whole run, or per day. */
export type RentalBasis = "trip" | "daily";

export type RentalStatus = "active" | "completed" | "cancelled";

/** What happened on a day a per-day hire did not run to its pattern. */
export type RentalDayAction = "not_provided" | "half_day" | "extra_day" | "substitute";

/**
 * One day a per-day hire deviated. The hire's operating weekdays are the
 * usage record, so only the days that went differently are rows — normal
 * days are keyed in nowhere.
 */
export interface RentalDayException {
  id: string;
  date: string;
  action: RentalDayAction;
  /** Only ever set with action "substitute". */
  substituteRegistrationNumber?: string;
  reason?: string;
  createdAt: string;
}

/**
 * A vehicle hired in from outside — the staff pick & drop van, or a one-off
 * run whose rent was settled in one figure.
 *
 * Not a Vehicle: a rented car has no internal id, no QR label and never
 * reaches a gate kiosk, so none of the fleet machinery (fuel averages, tyres,
 * service intervals, document expiry) applies to it.
 *
 * Only the first seven fields are required by the API. The rest are optional
 * because whoever fills this in is usually copying a message from the hire
 * company.
 */
export interface VehicleRental {
  id: string;
  rentalNumber: string;
  basis: RentalBasis;
  vendor: string;
  registrationNumber: string;
  withDriver: boolean;
  purpose: string;
  /** Whole-trip rent when basis is "trip"; the per-day rate when "daily". */
  rate: number;
  startDate: string;
  /** Absent means a single-day run, or an open-ended hire still going. */
  endDate?: string | null;
  department?: string;
  destination?: string;
  /** One line as the hire company gives it: "Toyota Hiace 2019, 14-seater". */
  vehicleDescription?: string;
  /** Set only when one of our own drivers takes a self-drive hire. */
  driverId?: string | null;
  vendorDriverName?: string;
  vendorDriverMobile?: string;
  /** Monday=0 … Sunday=6, matching TripSchedule.weekdays. Empty = every day. */
  operatingWeekdays: number[];
  fuelPaidBy?: "vendor" | "company" | "";
  status: RentalStatus;
  closedReason?: string;
  remarks?: string;
  /** Server-derived, never sent: 0 for a whole-trip rent, which isn't counted
   * in days. Fractional — a half day is a real thing a vendor bills for. */
  billableDays: number;
  /** The days that deviated. Normal days are not listed, because they are
   * not recorded: the operating weekdays say them. */
  exceptions: RentalDayException[];
  /** Server-derived: the rent itself for a trip, rate x days for a daily hire. */
  totalAmount: number;
  createdAt: string;
}

export interface Alert {
  id: string;
  type: "maintenance" | "tyre" | "document" | "fuel_exception" | "overdue_return" | "gate_exception";
  severity: "info" | "warning" | "critical";
  message: string;
  vehicleId?: string;
  driverId?: string;
  createdAt: string;
}

export interface AuditLogEntry {
  id: string;
  user: string;
  timestamp: string;
  transaction: string;
  previousValue?: string;
  newValue?: string;
  reason?: string;
}

export interface AppUser {
  id: string;
  name: string;
  email: string;
  userType: UserType;
  roleId: string | null;
  roleName: string | null;
  directPermissions: PermissionCode[];
  effectivePermissions: PermissionCode[];
  active: boolean;
}

export type MasterStatus = "active" | "inactive";

interface MasterBase {
  id: string;
  code: string;
  name: string;
  status: MasterStatus;
}

export interface VehicleTypeMaster extends MasterBase {
  description?: string;
}

export interface VehicleMakeMaster extends MasterBase {
  country?: string;
  description?: string;
}

export interface VehicleModelMaster extends MasterBase {
  makeId: string;
  vehicleTypeId: string;
  yearFrom?: number;
}

export interface DepartmentMaster extends MasterBase {
  description?: string;
}

export interface VehiclePurposeMaster extends MasterBase {
  useType: "Official" | "Personal";
  approvalLevel: string;
}

export interface MaintenanceServiceTypeMaster extends MasterBase {
  category: string;
  defaultBasis: "Mileage" | "Time" | "Mileage / Time";
}

export interface EngineOilMaster extends MasterBase {
  brand: string;
  grade: string;
  oilType: "Synthetic" | "Semi Synthetic" | "Mineral";
  packSize: string;
  defaultKm: number;
}

export interface PartConsumableMaster extends MasterBase {
  category: string;
  unit: string;
  defaultLifeKm?: number;
}

export interface WorkshopVendorMaster extends MasterBase {
  vendorType: string;
  contactPerson?: string;
  phone?: string;
}

export interface CostCenterMaster extends MasterBase {
  departmentId: string;
  description?: string;
}

export interface DrivingLicenceTypeMaster extends MasterBase {
  description?: string;
  defaultValidityYears?: number;
}

export interface FuelTypeMaster extends MasterBase {
  unit: string;
  description?: string;
}

export interface GearOilTypeMaster extends MasterBase {
  description?: string;
}

export interface TyreTypeMaster extends MasterBase {
  brand: string;
  size: string;
  typePattern: string;
  plyLoad?: string;
  stdLifeKm?: number;
}

export interface DocumentTypeMaster extends MasterBase {
  category: string;
  defaultAlertDays?: number;
  mandatory: boolean;
}

export interface LocationSiteMaster extends MasterBase {
  address?: string;
}

export interface GateMaster extends MasterBase {
  locationId: string;
  description?: string;
}

export interface Guard {
  id: string;
  guardId: string;
  name: string;
  companyIdCode: string;
  cnic: string;
  mobile: string;
  department?: string;
  assignedGateId?: string;
  dutyShift?: string;
  guardType: string;
  authorizedExit: boolean;
  authorizedIn: boolean;
  status: "active" | "inactive";
  photoUrl?: string;
}
