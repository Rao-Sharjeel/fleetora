import { KioskShell, SecondaryButton, SlideToConfirm } from "@fleetora/kiosk-core";
import { AlertTriangle } from "lucide-react";
import { useEntrySession } from "@/flows/entry/entry-session";

/**
 * Someone other than the driver who left is returning the vehicle.
 *
 * The rule is that whoever takes a vehicle out brings it back, and this screen
 * is where that rule is enforced — but not by refusing entry. A driver can
 * fall ill on the road, and a vehicle locked outside its own gate over a
 * paperwork mismatch is a worse outcome than a recorded exception. So the
 * guard accepts the hand-over in their own name and the Transport Incharge
 * hears about it (fleet.views._raise_driver_substitution_alert).
 */
export function DriverSubstitutionPage() {
  const vehicle = useEntrySession((s) => s.vehicle);
  const openTrip = useEntrySession((s) => s.openTrip);
  const substitute = useEntrySession((s) => s.substituteDriver);
  const confirm = useEntrySession((s) => s.confirmDriverSubstitution);
  const setStep = useEntrySession((s) => s.setStep);
  const reset = useEntrySession((s) => s.reset);

  if (!substitute) return null;

  return (
    <KioskShell
      onBack={() => setStep("SCAN_DRIVER")}
      footer={
        <>
          <SlideToConfirm
            label="Slide to accept this driver"
            confirmedLabel="Accepted — recorded against your name"
            onConfirm={confirm}
          />
          <SecondaryButton onClick={() => setStep("SCAN_DRIVER")}>Scan a different driver</SecondaryButton>
          <button type="button" className="text-sm text-kiosk-blue" onClick={reset}>
            Cancel
          </button>
        </>
      }
    >
      <div className="flex flex-col items-center gap-2 py-1">
        <AlertTriangle className="h-12 w-12 text-kiosk-warning" />
        <p className="text-lg font-semibold text-kiosk-warning">Different Driver Returning</p>
      </div>

      <div className="flex flex-col divide-y divide-kiosk-border rounded-2xl border border-kiosk-border bg-kiosk-panel">
        <Row label="Vehicle" value={vehicle?.registrationNumber ?? "—"} />
        <Row label="Left with" value={openTrip?.driverName ?? "—"} />
        <Row label="Driver at the gate" value={`${substitute.name} (${substitute.employeeId})`} />
      </div>

      <div className="rounded-2xl border border-kiosk-warning/40 bg-kiosk-warning/10 p-4 text-sm text-kiosk-muted">
        <p>
          <span className="text-kiosk-text">{vehicle?.registrationNumber}</span> left with{" "}
          <span className="text-kiosk-text">{openTrip?.driverName}</span>, but{" "}
          <span className="text-kiosk-text">{substitute.name}</span> is returning it.
        </p>
        <p className="mt-2">The trip stays recorded against the driver who took it out. The Transport Incharge is notified.</p>
      </div>
    </KioskShell>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between p-3 text-sm">
      <span className="text-kiosk-muted">{label}</span>
      <span className="font-medium">{value}</span>
    </div>
  );
}
