import { create } from "zustand";
import type { Guard, Driver, Vehicle, Trip } from "@fleetora/kiosk-core";

export type ExitStep =
  | "SPLASH"
  | "SCAN_GUARD"
  | "GUARD_IDENTIFIED"
  | "SCAN_VEHICLE"
  | "NOT_ALLOWED_BLOCKED"
  | "DOUBLE_EXIT_BLOCKED"
  | "NO_PLAN_BLOCKED"
  | "PLAN_EXPIRED_BLOCKED"
  | "TRIP_FOUND"
  | "SCAN_DRIVER"
  | "DRIVER_SUBSTITUTION"
  | "DRIVER_IDENTIFIED"
  | "CAPTURE_ODOMETER"
  | "REPORT_ODOMETER"
  | "READING_EXTRACTED"
  | "CONFIRM_SAVE"
  | "RECORD_SAVED";

interface ExitSessionState {
  step: ExitStep;
  guard?: Guard;
  guardCapturedAt?: string;
  vehicle?: Vehicle;
  /** The trip the Transport Incharge planned for this vehicle today — found
   * right after the vehicle scan. Nothing at the gate can be typed into it;
   * the guard only confirms the driver matches and captures the odometer. */
  plan?: Trip;
  driver?: Driver;
  driverCapturedAt?: string;
  /** A driver who scanned successfully but isn't the one the plan named.
   * Held while the guard decides whether to allow the substitution; on
   * confirmation they become `driver` and the plan's driver is reported to
   * the backend as the one replaced. */
  substituteDriver?: Driver;
  /** True once the guard has slid to confirm that they are knowingly letting
   * a different driver leave. Sent with the gate-out call — the backend
   * refuses the mismatch without it — and it is what makes the dashboard
   * alert appear against this guard's name. */
  substitutionConfirmed: boolean;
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
  trip?: Trip;
  error?: string;

  setStep: (step: ExitStep) => void;
  setGuard: (guard: Guard) => void;
  setVehicle: (vehicle: Vehicle) => void;
  setPlan: (plan: Trip) => void;
  setDriver: (driver: Driver) => void;
  setDriverMismatch: (driver: Driver) => void;
  /** The guard's own decision, taken at the gate, to allow the scanned driver
   * out in place of the assigned one. */
  confirmDriverSubstitution: () => void;
  setOdometerCapture: (photo: string, odometerGuess: string, confident: boolean, uncertain?: number[]) => void;
  countOdometerAttempt: () => void;
  addOdometerUsage: (usage: { liveMs: number; photoReads: number }) => void;
  setOdometerIssuePhoto: (photo: string) => void;
  setTrip: (trip: Trip) => void;
  setError: (message: string | undefined) => void;
  reset: () => void;
}

/**
 * Deliberately NOT persisted (no zustand `persist` middleware) — a kiosk session is valid
 * for exactly one exit transaction. `reset()` is called after every terminal state
 * (success or blocked) so the next operator never sees leftover identity/photo data.
 */
export const useExitSession = create<ExitSessionState>((set) => ({
  step: "SPLASH",
  odometerGuess: "",
  odometerConfident: true,
  odometerUncertain: [],
  odometerAttempts: 0,
  odometerLiveMs: 0,
  odometerPhotoReads: 0,
  substitutionConfirmed: false,

  setStep: (step) => set({ step }),
  setGuard: (guard) => set({ guard, guardCapturedAt: new Date().toISOString(), step: "GUARD_IDENTIFIED" }),
  setVehicle: (vehicle) => set({ vehicle }),
  setPlan: (plan) => set({ plan, step: "TRIP_FOUND" }),
  setDriver: (driver) => set({ driver, driverCapturedAt: new Date().toISOString(), step: "DRIVER_IDENTIFIED" }),
  setDriverMismatch: (substituteDriver) => set({ substituteDriver, step: "DRIVER_SUBSTITUTION" }),
  // The substitute becomes the trip's driver from here on, so every later
  // screen, the odometer capture and the saved record all name the person who
  // is actually taking the vehicle out. `plan.driverName` still holds who was
  // assigned, which is what the confirmation screen and the alert quote.
  confirmDriverSubstitution: () =>
    set((s) => ({
      driver: s.substituteDriver,
      driverCapturedAt: new Date().toISOString(),
      substitutionConfirmed: true,
      step: "DRIVER_IDENTIFIED",
    })),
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
  setTrip: (trip) => set({ trip, step: "RECORD_SAVED" }),
  setError: (error) => set({ error }),
  reset: () =>
    set({
      step: "SPLASH",
      guard: undefined,
      guardCapturedAt: undefined,
      vehicle: undefined,
      plan: undefined,
      driver: undefined,
      driverCapturedAt: undefined,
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
      trip: undefined,
      error: undefined,
    }),
}));
