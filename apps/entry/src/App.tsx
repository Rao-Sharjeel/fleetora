import type { ReactElement } from "react";
import { useEntrySession, type EntryStep } from "@/state/entry-session";
import { SplashPage } from "@/pages/splash-page";
import { ScanGuardPage } from "@/pages/scan-guard-page";
import { GuardIdentifiedPage } from "@/pages/guard-identified-page";
import { ScanDriverPage } from "@/pages/scan-driver-page";
import { DriverIdentifiedPage } from "@/pages/driver-identified-page";
import { ScanVehiclePage } from "@/pages/scan-vehicle-page";
import { CaptureOdometerPage } from "@/pages/capture-odometer-page";
import { ReportOdometerPage } from "@/pages/report-odometer-page";
import { ReadingExtractedPage } from "@/pages/reading-extracted-page";
import { NoOpenTripBlockedPage } from "@/pages/no-open-trip-blocked-page";
import { DriverSubstitutionPage } from "@/pages/driver-substitution-page";
import { ReturnConditionPage } from "@/pages/return-condition-page";
import { ConfirmSavePage } from "@/pages/confirm-save-page";
import { RecordSavedPage } from "@/pages/record-saved-page";

// Guard → Vehicle → Driver → Odometer → Condition → Confirm.
//
// The same scan order as Exit, deliberately. It used to scan the driver
// first, on the reasoning that the returning driver is the person standing
// at the window — but a guard who works both gates then had to remember
// which way round this one went, and the cost of getting it wrong is a
// scan taken twice with a vehicle waiting. Matching Exit is worth more
// than the half-step it saves.
//
// It also moves the open-trip check earlier: a vehicle that was never
// marked Outside now stops the guard at the vehicle scan, instead of
// after a driver scan that was always going to be discarded.
const STEP_PAGES: Record<EntryStep, () => ReactElement | null> = {
  SPLASH: SplashPage,
  SCAN_GUARD: ScanGuardPage,
  GUARD_IDENTIFIED: GuardIdentifiedPage,
  SCAN_DRIVER: ScanDriverPage,
  DRIVER_IDENTIFIED: DriverIdentifiedPage,
  SCAN_VEHICLE: ScanVehiclePage,
  CAPTURE_ODOMETER: CaptureOdometerPage,
  REPORT_ODOMETER: ReportOdometerPage,
  READING_EXTRACTED: ReadingExtractedPage,
  NO_OPEN_TRIP_BLOCKED: NoOpenTripBlockedPage,
  DRIVER_SUBSTITUTION: DriverSubstitutionPage,
  RETURN_CONDITION: ReturnConditionPage,
  CONFIRM_SAVE: ConfirmSavePage,
  RECORD_SAVED: RecordSavedPage,
};

export default function App() {
  const step = useEntrySession((s) => s.step);
  const Page = STEP_PAGES[step];
  return <Page />;
}
