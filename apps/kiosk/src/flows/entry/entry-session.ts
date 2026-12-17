import { create } from "zustand";
import type { Guard, Driver, Vehicle, Trip } from "@fleetora/kiosk-core";

export type EntryStep =
  | "SPLASH"
  | "SCAN_GUARD"
  | "GUARD_IDENTIFIED"
  | "SCAN_DRIVER"
  | "DRIVER_IDENTIFIED"
  | "SCAN_VEHICLE"
  | "CAPTURE_ODOMETER"
  | "REPORT_ODOMETER"
  | "READING_EXTRACTED"
  | "NO_OPEN_TRIP_BLOCKED"
  | "DRIVER_SUBSTITUTION"
  | "RETURN_CONDITION"
  | "CONFIRM_SAVE"
  | "RECORD_SAVED";

export type ReturnCondition = "ok" | "maintenance_required" | "damage_incident";

interface EntrySessionState {
  step: EntryStep;
  guard?: Guard;
  guardCapturedAt?: string;
  driver?: Driver;
  driverCapturedAt?: string;
  vehicle?: Vehicle;
  odometerPhoto?: string;
  odometerGuess: string;
  /** False when the OCR wasn't sure — the reading screen asks the operator to
   * check it rather than presenting a guess as if it were read cleanly. */
  odometerConfident: boolean;
  /** Positions the reader doubted. Marked on the confirmation screen so
   * the guard checks that digit against the photo rather than the whole
   * number being discarded over it. */
  odometerUncertain: number[];
  /** Reads attempted on this vehicle. After ODOMETER_ATTEMPT_LIMIT the guard
   * is offered the "can't read it" route rather than retrying forever. */
  odometerAttempts: number;
  /** Milliseconds the live reader actually ran, and photo reads taken, across
   *  every visit to the capture screen this session. Reported with an
   *  odometer issue so an administrator can tell a cluster the live reader
   *  cannot hold from one that defeats the model itself. */
  odometerLiveMs: number;
  odometerPhotoReads: number;
  /** Photo of an unreadable odometer, sent in place of a reading. */
  odometerIssuePhoto?: string;
  returnCondition: ReturnCondition;
  remarks: string;
  trip?: Trip;
  /** The open trip this vehicle is out on, read right after the vehicle scan.
   * Entry needs it for one reason: `openTrip.driverName` is who actually left,
   * which is who must bring the vehicle back. */
  openTrip?: Trip;
  /** Scanned at the gate but not the driver who left — held while the guard
   * decides whether to accept the hand-over. */
  substituteDriver?: Driver;
  /** True once the guard has slid to confirm they accept a different driver
   * returning the vehicle. Sent with gate-in; raises a dashboard alert. */
  substitutionConfirmed: boolean;

  setStep: (step: EntryStep) => void;
  setGuard: (guard: Guard) => void;
  setDriver: (driver: Driver) => void;
  setDriverMismatch: (driver: Driver) => void;
  confirmDriverSubstitution: () => void;
  setVehicle: (vehicle: Vehicle) => void;
  setOpenTrip: (trip: Trip | undefined) => void;
  setOdometerCapture: (photo: string, odometerGuess: string, confident: boolean, uncertain?: number[]) => void;
  countOdometerAttempt: () => void;
  addOdometerUsage: (usage: { liveMs: number; photoReads: number }) => void;
  setOdometerIssuePhoto: (photo: string) => void;
  setReturnCondition: (condition: ReturnCondition) => void;
  setRemarks: (value: string) => void;
  setTrip: (trip: Trip) => void;
  reset: () => void;
}

/** Same single-use contract as Exit: never persisted, fully reset after every
 * terminal state so the next driver never inherits the previous one's session. */
export const useEntrySession = create<EntrySessionState>((set) => ({
  step: "SPLASH",
  odometerGuess: "",
  odometerConfident: true,
  odometerUncertain: [],
  odometerAttempts: 0,
  odometerLiveMs: 0,
  odometerPhotoReads: 0,
  returnCondition: "ok",
  remarks: "",
  substitutionConfirmed: false,

  setStep: (step) => set({ step }),
  setGuard: (guard) => set({ guard, guardCapturedAt: new Date().toISOString(), step: "GUARD_IDENTIFIED" }),
  setDriver: (driver) => set({ driver, driverCapturedAt: new Date().toISOString(), step: "DRIVER_IDENTIFIED" }),
  setDriverMismatch: (substituteDriver) => set({ substituteDriver, step: "DRIVER_SUBSTITUTION" }),
  // The person in front of the guard becomes this session's driver, so the
  // record names who actually returned the vehicle. The trip stays attributed
  // to whoever drove it out — see Trip.returned_driver.
  confirmDriverSubstitution: () =>
    set((s) => ({
      driver: s.substituteDriver,
      driverCapturedAt: new Date().toISOString(),
      substitutionConfirmed: true,
      step: "DRIVER_IDENTIFIED",
    })),
  setVehicle: (vehicle) => set({ vehicle }),
  setOpenTrip: (openTrip) => set({ openTrip }),
  setOdometerCapture: (odometerPhoto, odometerGuess, odometerConfident, odometerUncertain = []) =>
    set({ odometerPhoto, odometerGuess, odometerConfident, odometerUncertain }),
  countOdometerAttempt: () => set((s) => ({ odometerAttempts: s.odometerAttempts + 1 })),
  // Increments, because CameraView unmounts and remounts around every read
  // and so cannot hold a running total itself.
  addOdometerUsage: ({ liveMs, photoReads }) =>
    set((s) => ({
      odometerLiveMs: s.odometerLiveMs + liveMs,
      odometerPhotoReads: s.odometerPhotoReads + photoReads,
    })),
  setOdometerIssuePhoto: (odometerIssuePhoto) => set({ odometerIssuePhoto }),
  setReturnCondition: (returnCondition) => set({ returnCondition }),
  setRemarks: (remarks) => set({ remarks }),
  setTrip: (trip) => set({ trip, step: "RECORD_SAVED" }),
  reset: () =>
    set({
      step: "SPLASH",
      guard: undefined,
      guardCapturedAt: undefined,
      driver: undefined,
      driverCapturedAt: undefined,
      vehicle: undefined,
      openTrip: undefined,
      substituteDriver: undefined,
      substitutionConfirmed: false,
      odometerPhoto: undefined,
      odometerGuess: "",
      odometerConfident: true,
  odometerUncertain: [],
      odometerAttempts: 0,
      odometerLiveMs: 0,
      odometerPhotoReads: 0,
      odometerIssuePhoto: undefined,
      returnCondition: "ok",
      remarks: "",
      trip: undefined,
    }),
}));
