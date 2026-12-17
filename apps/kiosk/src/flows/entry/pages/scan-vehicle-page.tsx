import { ScanIdCardScreen, getVehicleByCode, getOpenTripForVehicle, type Vehicle } from "@fleetora/kiosk-core";
import { useEntrySession } from "@/flows/entry/entry-session";

export function ScanVehiclePage() {
  const setVehicle = useEntrySession((s) => s.setVehicle);
  const setOpenTrip = useEntrySession((s) => s.setOpenTrip);
  const setStep = useEntrySession((s) => s.setStep);
  const reset = useEntrySession((s) => s.reset);

  return (
    <ScanIdCardScreen<Vehicle>
      title="Scan Vehicle QR Code"
      subtitle="Scan the QR code on the vehicle to identify it."
      notFoundMessage="This QR code is not linked to a registered vehicle."
      resolve={getVehicleByCode}
      onResolved={async (vehicle) => {
        setVehicle(vehicle);
        // A vehicle that isn't marked "outside" has no open trip to close — the
        // mirror image of Exit's double-exit block. Checked before the driver
        // is scanned rather than after, which is the one behaviour the
        // reordering changes: a vehicle with no open trip now stops the guard
        // immediately instead of after a driver scan that was never going to
        // be used.
        if (vehicle.status !== "outside") {
          setStep("NO_OPEN_TRIP_BLOCKED");
          return;
        }
        // Who took this vehicle out — the driver who must bring it back.
        // Deliberately not fatal if it fails: a lookup that cannot be reached
        // must not strand a vehicle at the gate, so entry falls back to the
        // old behaviour of accepting any active driver.
        try {
          const { trip } = await getOpenTripForVehicle(vehicle.id);
          setOpenTrip(trip ?? undefined);
        } catch {
          setOpenTrip(undefined);
        }
        setStep("SCAN_DRIVER");
      }}
      onCancel={reset}
      onBack={() => setStep("GUARD_IDENTIFIED")}
      devSkipCode="QR-VEH-002"
    />
  );
}
