import { KioskShell, SecondaryButton, SlideToConfirm } from "@fleetora/kiosk-core";
import { AlertTriangle } from "lucide-react";
import { useExitSession } from "@/flows/exit/exit-session";

/**
 * A driver who is not the one the Transport Incharge assigned has scanned in.
 *
 * This used to be a dead end. It isn't, because the situation it describes is
 * ordinary: the assigned driver is unwell or off-site, the Transport Incharge
 * cannot be reached, and a vehicle that is needed sits at the gate. The guard
 * may now let the substitute through — but only by sliding, in their own name,
 * and the dashboard is told immediately (fleet.views._raise_driver_substitution_alert).
 *
 * What it is NOT: a way to plan a trip from the gate. The trip, its purpose,
 * destination and vehicle are untouched; the only thing being changed here is
 * who is behind the wheel, and that change is recorded as an exception rather
 * than written into the plan as though it had been authorized.
 */
export function DriverSubstitutionPage() {
  const vehicle = useExitSession((s) => s.vehicle);
  const plan = useExitSession((s) => s.plan);
  const substitute = useExitSession((s) => s.substituteDriver);
  const confirm = useExitSession((s) => s.confirmDriverSubstitution);
  const setStep = useExitSession((s) => s.setStep);
  const reset = useExitSession((s) => s.reset);

  if (!substitute) return null;

  return (
    <KioskShell
      onBack={() => setStep("SCAN_DRIVER")}
      footer={
        <>
          <SlideToConfirm
            label="Slide to allow this driver"
            confirmedLabel="Allowed — recorded against your name"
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
        <p className="text-lg font-semibold text-kiosk-warning">Different Driver</p>
      </div>

      <div className="flex flex-col divide-y divide-kiosk-border rounded-2xl border border-kiosk-border bg-kiosk-panel">
        <Row label="Vehicle" value={vehicle?.registrationNumber ?? "—"} />
        <Row label="Assigned driver" value={plan?.driverName ?? "—"} />
        <Row label="Driver at the gate" value={`${substitute.name} (${substitute.employeeId})`} />
      </div>

      <div className="rounded-2xl border border-kiosk-warning/40 bg-kiosk-warning/10 p-4 text-sm text-kiosk-muted">
        <p>
          If you allow this, <span className="text-kiosk-text">{substitute.name}</span> takes{" "}
          <span className="text-kiosk-text">{vehicle?.registrationNumber}</span> out in place of{" "}
          <span className="text-kiosk-text">{plan?.driverName}</span>.
        </p>
        <p className="mt-2">
          The Transport Incharge is notified that you allowed it. The same driver must bring the vehicle back.
        </p>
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
