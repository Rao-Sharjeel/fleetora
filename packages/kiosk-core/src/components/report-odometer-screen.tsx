import { useState } from "react";
import { AlertTriangle } from "lucide-react";
import { KioskShell, PrimaryButton } from "./kiosk-shell";
import { CameraView } from "./camera-view";

interface ReportOdometerScreenProps {
  /** How many reads were attempted before giving up — recorded with the issue
   * so a cluster that always fails, or a bad camera, is visible later. */
  attempts: number;
  /** Seconds the live reader spent running, and photo reads taken, both
   *  recorded with the issue. Zero for either is a fact worth having: a
   *  report filed without trying is a different event from one filed after a
   *  minute of aiming. */
  liveSeconds?: number;
  photoReads?: number;
  /** Called with the captured photo as a data URL once the guard confirms it. */
  onSubmit: (photoDataUrl: string) => void;
  onBack: () => void;
}

/**
 * Hands an unreadable odometer to an admin instead of to the guard.
 *
 * Guards deliberately cannot type a reading in — a typed number is exactly the
 * thing scanning is meant to remove. So when the reader keeps failing, the
 * guard photographs the cluster, the gate flow continues, and the reading is
 * filled in from the desk against the photo.
 */
export function ReportOdometerScreen({
  attempts,
  liveSeconds = 0,
  photoReads = 0,
  onSubmit,
  onBack,
}: ReportOdometerScreenProps) {
  const [photo, setPhoto] = useState<string | null>(null);

  if (photo) {
    return (
      <KioskShell
        onBack={() => setPhoto(null)}
        footer={
          <>
            <PrimaryButton onClick={() => onSubmit(photo)}>Send for review</PrimaryButton>
            <button type="button" className="text-sm text-kiosk-blue" onClick={() => setPhoto(null)}>
              Retake photo
            </button>
          </>
        }
      >
        <h1 className="text-lg font-semibold">Check the photo</h1>
        <p className="text-sm text-kiosk-muted">
          The digits must be readable by someone who isn't standing at the vehicle.
        </p>
        <img src={photo} alt="Odometer" className="max-h-72 w-full rounded-2xl border border-kiosk-border object-contain" />
      </KioskShell>
    );
  }

  return (
    <KioskShell onBack={onBack}>
      <div className="flex items-start gap-2 rounded-2xl border border-kiosk-warning/40 bg-kiosk-warning/10 p-3">
        <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-kiosk-warning" />
        {/* No longer "N attempts failed": this route is open from the first
            moment on the capture screen, so it is reached with no attempts at
            all as often as after several. What it says instead is what it
            costs, which is the thing a guard deciding whether to take it needs
            to know. */}
        <p className="text-sm text-kiosk-warning">
          Take one clear photo and an administrator will enter the reading from it. The vehicle
          isn&apos;t held up.
          {attempts > 0 || liveSeconds > 0 ? (
            <>
              {" "}
              What you tried is recorded with it
              {liveSeconds > 0 ? ` — ${liveSeconds}s on the live reader` : ""}
              {photoReads > 0 ? `${liveSeconds > 0 ? "," : " — "} ${photoReads} photo read${photoReads === 1 ? "" : "s"}` : ""}.
            </>
          ) : null}
        </p>
      </div>
      <h1 className="text-lg font-semibold">Photograph the odometer</h1>
      <p className="text-sm text-kiosk-muted">
        Get as close as the digits allow. This photo is the only record of the reading.
      </p>
      {/* variant="photo", not "odometer": nothing here is read, so running
          the live recogniser would download an 11 MB model and spend the
          phone's CPU on a number no one will look at. */}
      <CameraView variant="photo" hint="Fill the frame with the odometer" onCapture={(_c, dataUrl) => setPhoto(dataUrl)} />
    </KioskShell>
  );
}
