import { useState } from "react";
import { KioskShell, PrimaryButton, completeGateIn } from "@fleetora/kiosk-core";
import { useEntrySession } from "@/flows/entry/entry-session";

const CONDITION_LABELS: Record<string, string> = {
  ok: "OK",
  maintenance_required: "Maintenance Required",
  damage_incident: "Damage / Incident",
};

export function ConfirmSavePage() {
  const guard = useEntrySession((s) => s.guard);
  const driver = useEntrySession((s) => s.driver);
  const vehicle = useEntrySession((s) => s.vehicle);
  const odometerGuess = useEntrySession((s) => s.odometerGuess);
  const odometerIssuePhoto = useEntrySession((s) => s.odometerIssuePhoto);
  const odometerAttempts = useEntrySession((s) => s.odometerAttempts);
  const odometerLiveMs = useEntrySession((s) => s.odometerLiveMs);
  const odometerPhotoReads = useEntrySession((s) => s.odometerPhotoReads);
  const openTrip = useEntrySession((s) => s.openTrip);
  const substitutionConfirmed = useEntrySession((s) => s.substitutionConfirmed);
  const returnCondition = useEntrySession((s) => s.returnCondition);
  const remarks = useEntrySession((s) => s.remarks);
  const setTrip = useEntrySession((s) => s.setTrip);
  const reset = useEntrySession((s) => s.reset);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!guard || !driver || !vehicle) return null;

  async function handleConfirm() {
    if (!vehicle || !driver || !guard) return;
    setBusy(true);
    setError(null);
    try {
      const trip = await completeGateIn({
        vehicleId: vehicle.id,
        // Who is returning it, and the guard on duty — until now entry sent
        // neither, so a vehicle could come back with anyone at the wheel and
        // the record would not show it.
        driverId: driver.id,
        guardId: guard.id,
        // Only ever true because this guard slid to confirm it. Without it the
        // backend refuses a returning driver who is not the one who left.
        ...(substitutionConfirmed ? { driverSubstitutionConfirmed: true } : {}),
        // Either a reading or a photo goes up, never both: an unreadable
        // odometer is recorded as absent and resolved by an admin.
        ...(odometerIssuePhoto
          ? {
              odometerIssuePhoto,
              odometerIssueAttempts: odometerAttempts,
              odometerIssueLiveSeconds: Math.round(odometerLiveMs / 1000),
              odometerIssuePhotoReads: odometerPhotoReads,
            }
          : { odometerIn: Number(odometerGuess) }),
        returnCondition,
        remarks,
      });
      setTrip(trip);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the entry record. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <KioskShell
      footer={
        <>
          <PrimaryButton onClick={handleConfirm} disabled={busy}>
            {busy ? "Saving…" : "Confirm & Save"}
          </PrimaryButton>
          <button type="button" className="text-sm text-kiosk-blue" onClick={reset}>
            Cancel
          </button>
        </>
      }
    >
      <h1 className="text-lg font-semibold">Confirm & Save Entry Record</h1>
      <p className="text-sm text-kiosk-muted">Please review the details before saving the entry record.</p>
      {error && <p className="rounded-lg bg-kiosk-danger/10 p-2 text-center text-sm text-kiosk-danger">{error}</p>}
      {substitutionConfirmed && (
        <p className="rounded-lg border border-kiosk-warning/40 bg-kiosk-warning/10 p-2 text-center text-sm text-kiosk-warning">
          A different driver is returning this vehicle. The Transport Incharge will be notified.
        </p>
      )}
      <div className="flex flex-col divide-y divide-kiosk-border rounded-2xl border border-kiosk-border bg-kiosk-panel">
        <Row label="Guard" value={`${guard.name} (${guard.guardId})`} />
        <Row label="Driver" value={`${driver.name} (${driver.employeeId})`} />
        {substitutionConfirmed && <Row label="Left with" value={openTrip?.driverName ?? "—"} />}
        <Row label="Vehicle No." value={vehicle.registrationNumber} />
        <Row
          label="Closing Odometer"
          value={odometerIssuePhoto ? "Reported — an admin will enter it" : `${Number(odometerGuess).toLocaleString()} km`}
        />
        <Row label="Condition" value={CONDITION_LABELS[returnCondition]} />
        <Row label="Date & Time" value={new Date().toLocaleString()} />
        <Row label="Location" value="Main Gate - Entry" />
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
