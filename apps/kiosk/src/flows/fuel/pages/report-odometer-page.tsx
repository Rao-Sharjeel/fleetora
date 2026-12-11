import { ReportOdometerScreen } from "@fleetora/kiosk-core";
import { useFuelSession } from "@/flows/fuel/fuel-session";

export function ReportOdometerPage() {
  const attempts = useFuelSession((s) => s.odometerAttempts);
  const liveMs = useFuelSession((s) => s.odometerLiveMs);
  const photoReads = useFuelSession((s) => s.odometerPhotoReads);
  const setOdometerIssuePhoto = useFuelSession((s) => s.setOdometerIssuePhoto);
  const setStep = useFuelSession((s) => s.setStep);

  return (
    <ReportOdometerScreen
      attempts={attempts}
      liveSeconds={Math.round(liveMs / 1000)}
      photoReads={photoReads}
      onBack={() => setStep("CAPTURE_ODOMETER")}
      onSubmit={(photo) => {
        setOdometerIssuePhoto(photo);
        // Straight on with the flow — the reading is the only thing missing,
        // and holding the vehicle at the gate for a desk response is worse
        // than a trip whose odometer is filled in shortly afterwards.
        setStep("CONFIRM_SAVE");
      }}
    />
  );
}
