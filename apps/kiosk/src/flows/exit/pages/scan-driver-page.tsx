import { ScanIdCardScreen, getDriverByCode, type Driver } from "@fleetora/kiosk-core";
import { useExitSession } from "@/flows/exit/exit-session";

export function ScanDriverPage() {
  const plan = useExitSession((s) => s.plan);
  const setDriver = useExitSession((s) => s.setDriver);
  const setDriverMismatch = useExitSession((s) => s.setDriverMismatch);
  const setStep = useExitSession((s) => s.setStep);

  return (
    <ScanIdCardScreen<Driver>
      title="Scan Driver ID Card"
      subtitle="Scan the Fleetora ID card of the driver taking this vehicle out."
      notFoundMessage="Driver ID not recognized. Please try again."
      resolve={async (code) => {
        const driver = await getDriverByCode(code);
        return driver && driver.status === "active" ? driver : undefined;
      }}
      onResolved={(driver) => {
        // A driver other than the one the Transport Incharge planned for is
        // not turned away — the guard is asked to take responsibility for the
        // substitution on the next screen, and the dashboard is told. What the
        // gate still cannot do is change the plan itself.
        if (plan && driver.id !== plan.driverId) {
          setDriverMismatch(driver);
          return;
        }
        setDriver(driver);
      }}
      onCancel={() => setStep("TRIP_FOUND")}
      onBack={() => setStep("TRIP_FOUND")}
      devSkipCode="EMP-102"
    />
  );
}
