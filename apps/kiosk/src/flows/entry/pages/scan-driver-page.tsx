import { ScanIdCardScreen, getDriverByCode, type Driver } from "@fleetora/kiosk-core";
import { useEntrySession } from "@/flows/entry/entry-session";

export function ScanDriverPage() {
  const openTrip = useEntrySession((s) => s.openTrip);
  const setDriver = useEntrySession((s) => s.setDriver);
  const setDriverMismatch = useEntrySession((s) => s.setDriverMismatch);
  const setStep = useEntrySession((s) => s.setStep);

  return (
    <ScanIdCardScreen<Driver>
      title="Scan Driver ID Card"
      subtitle="Please scan the returning Driver's Fleetora ID card."
      notFoundMessage="Driver ID not recognized. Please try again."
      resolve={async (code) => {
        const driver = await getDriverByCode(code);
        return driver && driver.status === "active" ? driver : undefined;
      }}
      onResolved={(driver) => {
        // Whoever left in this vehicle is who should be returning it. If the
        // lookup after the vehicle scan failed, openTrip is undefined and
        // there is nothing to compare against — the guard is not stopped over
        // a check the app could not perform.
        if (openTrip && driver.id !== openTrip.driverId) {
          setDriverMismatch(driver);
          return;
        }
        setDriver(driver);
      }}
      onCancel={() => setStep("SCAN_VEHICLE")}
      onBack={() => setStep("SCAN_VEHICLE")}
      devSkipCode="EMP-102"
    />
  );
}
