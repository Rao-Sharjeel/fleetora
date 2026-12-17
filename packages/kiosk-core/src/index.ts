export { configureKiosk, getKioskConfig, ODOMETER_ATTEMPT_LIMIT } from "./config";
export type { KioskApp } from "./config";

export { KioskShell, PrimaryButton, SecondaryButton } from "./components/kiosk-shell";
export { SlideToConfirm } from "./components/slide-to-confirm";
export { CameraView } from "./components/camera-view";
export type { CaptureDiagnostics, CaptureInfo, LockedRegion } from "./components/camera-view";
export { PersonCard } from "./components/person-card";
export { SuccessBadge, BlockedBadge } from "./components/status-badge";
export { ReportOdometerScreen } from "./components/report-odometer-screen";
export { ScanIdCardScreen } from "./components/scan-id-card-screen";
export { PersonIdentifiedScreen } from "./components/person-identified-screen";
export { SplashScreen } from "./components/splash-screen";
export { MobileOnlyGate } from "./components/mobile-only-gate";
export { DeviceGate } from "./components/device-gate";
export { PairingScreen } from "./components/pairing-screen";
export { InstallBanner } from "./components/install-banner";
export { BuildStamp } from "./components/build-stamp";
export { OdometerDigits } from "./components/odometer-digits";
export { CameraDiagnostics } from "./components/camera-diagnostics";
export { UpdateButton } from "./components/update-button";
export { DisconnectDialog } from "./components/disconnect-dialog";
export { checkForUpdate, hardReset } from "./lib/app-update";
export { getBuildId } from "./lib/build-info";

export { useInstallPrompt } from "./hooks/use-install-prompt";

export { decodeQr } from "./lib/barcode";
export { toStoredJpeg, toReaderJpeg, READER_MAX_EDGE, focusMetrics, FOCUS_FLOOR } from "./lib/frame-capture";
export {
  measureStillAlignment, mapPreviewRectByCoverage, STILL_ALIGNMENT_FLOOR,
} from "./lib/frame-capture";
export type { StillAlignment } from "./lib/frame-capture";
export { readOdometerOnDevice, preloadOdometerModel } from "./lib/odometer-ocr";
export { Stabiliser } from "./lib/odometer-stabiliser";
export type { Stable } from "./lib/odometer-stabiliser";
export { createLiveOdometerWorker } from "./lib/live-odometer-client";
export type { ReadRequest, ReadResponse, WorkerMessage } from "./lib/live-odometer-worker";
export { useLiveOdometer } from "./hooks/use-live-odometer";
export type { LiveOdometer, LiveOdometerReading } from "./hooks/use-live-odometer";
// Exported for the odometer lab (apps/kiosk/odo-lab.html), which needs to
// report what a given phone's camera can actually do — zoom range above all,
// since hardware zoom is the operator-side answer to a steering-wheel standoff.
export { readCapabilities, setZoom } from "./lib/camera-controls";
export type { CameraCapabilities } from "./lib/camera-controls";
export type { OdometerReading as OnDeviceOdometerReading, DigitReading, ReadOdometerOptions } from "./lib/odometer-ocr";
export { formatTimestamp } from "./lib/format";
export { ApiError } from "./lib/api-client";
export {
  getVehicleByCode,
  getGuardByCode,
  getDriverByCode,
  getPlannedTripForVehicle,
  createGateOut,
  completeGateIn,
  createFuelEntry,
  createAlert,
  getOpenTripForVehicle,
  readOdometerReading,
  logOdometerRead,
  getKioskDeviceSelf,
  releaseKioskDevice,
} from "./lib/kiosk-api";

export { useDeviceSession } from "./state/device-session";

export type {
  Vehicle,
  VehicleStatus,
  Guard,
  Driver,
  Trip,
  TripStatus,
  PlannedTripLookup,
  ReturnCondition,
  GateOutPayload,
  GateInPayload,
  CreateFuelEntryPayload,
  FuelEntry,
  AlertType,
  AlertSeverity,
  CreateAlertPayload,
  OpenTripLookup,
  OdometerReadingResult,
  ServerReadOptions,
  OdometerReadStage,
  OdometerReadOutcome,
  LogOdometerReadPayload,
} from "./types";
