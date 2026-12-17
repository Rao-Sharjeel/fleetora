import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import {
  KioskShell,
  CameraView,
  readOdometerReading,
  readOdometerOnDevice,
  preloadOdometerModel,
  ODOMETER_ATTEMPT_LIMIT,
  logOdometerRead,
  type CaptureInfo,
  type OdometerReadOutcome,
} from "@fleetora/kiosk-core";
import { useEntrySession } from "@/flows/entry/entry-session";

/** Digit runs from the vehicle's own QR label. Fleetora's stickers sit on the
 * cluster and were picked up as a candidate on every real photo tested, so the
 * numbers they contain are never a valid odometer reading. */
function qrDigits(...codes: (string | undefined)[]): number[] {
  const out: number[] = [];
  for (const code of codes) {
    for (const run of code?.match(/\d{3,7}/g) ?? []) out.push(Number(run));
  }
  return out;
}

export function CaptureOdometerPage() {
  const setOdometerCapture = useEntrySession((s) => s.setOdometerCapture);
  const setStep = useEntrySession((s) => s.setStep);
  const odometerAttempts = useEntrySession((s) => s.odometerAttempts);
  const countOdometerAttempt = useEntrySession((s) => s.countOdometerAttempt);
  const addOdometerUsage = useEntrySession((s) => s.addOdometerUsage);
  const vehicle = useEntrySession((s) => s.vehicle);
  const guard = useEntrySession((s) => s.guard);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // A reading that was read cleanly and rejected for going backwards. Retaking
  // the photo cannot change it, so the report route is offered straight away
  // instead of after the usual run of failed attempts.
  const [blocked, setBlocked] = useState(false);

  // Downloading the model on the way into the screen, rather than on the first
  // capture, keeps the wait off the operator's critical path.
  useEffect(() => {
    preloadOdometerModel();
  }, []);

  async function handleCapture(canvas: HTMLCanvasElement, dataUrl: string, info?: CaptureInfo) {
    setBusy(true);
    setMessage(null);
    setBlocked(false);
    countOdometerAttempt();
    // The OCR runs on the main thread, so without giving the browser a frame
    // first the "Reading odometer…" state never gets painted — the camera
    // appeared to stay open for the whole read.
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    const startedAt = performance.now();
    // The attempt this capture is: countOdometerAttempt() above has already
    // run, but this render still holds the count from before it.
    const attempt = odometerAttempts + 1;
    // Which reader produced the verdict, and how sure it was. Set during the
    // read below and read by fileRead afterwards.
    let onDeviceRan = true;
    let onDeviceConfidence: number | undefined;
    /** Files this capture for the record. Called on every path out of the
     * read, including the failures — a trail of only the captures that
     * worked cannot explain a gate where reading keeps going wrong. Fire and
     * forget: see logOdometerRead. */
    const fileRead = (outcome: OdometerReadOutcome, value?: string) => {
      if (!vehicle?.id || !dataUrl) return;
      logOdometerRead({
        vehicleId: vehicle.id,
        guardId: guard?.id,
        stage: "gate_in",
        photo: dataUrl,
        reading: value ? Number(value) : undefined,
        outcome,
        reader: onDeviceRan ? "on_device" : "server",
        confidence: onDeviceConfidence,
        attempt,
        durationMs: Math.round(performance.now() - startedAt),
      });
    };
    /**
     * The live route: the number was read while the guard aimed, and they
     * pressed it rather than asking for a photograph to be processed.
     *
     * Taken as the reading rather than re-derived. The processing path waits
     * for autofocus, takes a still and a burst, then runs crop variants until
     * they agree — seconds, at a barrier — and it would be reading the same
     * cluster the live reader just read with the same model and the same
     * decode. Spending that to confirm a number the guard is looking at is
     * the cost the live reader exists to remove.
     *
     * Filed as `unsure` and shown for confirmation all the same. One pass with
     * no agreement across crop variants is weaker evidence than the
     * processing path, and the next screen already exists to have a person who
     * can see the real cluster check the digits. `on_device` is the honest
     * reader to record: this is the same recogniser, run on the guide box.
     */
    if (info?.requested === "live" && info.liveReading) {
      const live = info.liveReading.reading;
      onDeviceConfidence = info.liveReading.confidence;
      fileRead("unsure", live);
      setOdometerCapture(dataUrl, live, false, []);
      setStep("READING_EXTRACTED");
      return;
    }

    try {
      // On-device first: it finds and reads the digits anywhere on the
      // cluster, and needs no round trip. The server stays as the fallback for
      // devices where the model won't load.
      // A decline and a breakdown are different things, and collapsing them
      // cost seconds on every failed capture: the model declining sent the
      // photo to the server as well, where Tesseract reads roughly 1 in 8 of
      // these — a round trip that almost never changes the answer. The server
      // is the fallback for a device whose model won't load, which is what a
      // thrown error means.
      let onDevice: Awaited<ReturnType<typeof readOdometerOnDevice>> = null;
      let modelRan = true;
      try {
        onDevice = await readOdometerOnDevice(canvas, {
          // Anything below the last recorded reading isn't this odometer —
          // it's a trip meter, a dial number, or the vehicle's own QR label,
          // all of which showed up as candidates on real dashboards.
          lastOdometer: vehicle?.currentOdometer,
          excludeValues: qrDigits(vehicle?.registrationNumber, vehicle?.qrCode),
          // Where the operator tapped, if they did. A hint for the reader, not
          // a crop: the capture screen used to hand over only this region, so
          // a lock that landed on the gauge panel next to the odometer threw
          // away a photo the reader could otherwise have read.
          region: info?.region ?? undefined,
        });
      } catch {
        modelRan = false;
        onDeviceRan = false;
      }
      onDeviceConfidence = onDevice?.confidence;

      const result = onDevice ?? (modelRan ? null : await readOdometerReading(dataUrl));
      const reading = result?.reading ?? "";
      const confident = Boolean(reading) && Boolean(result?.confident);

      // onDevice, not result: the server fallback has no notion of this.
      if (onDevice?.belowLastOdometer && reading) {
        // Read perfectly well — it just can't be a new reading for this
        // vehicle. Saying "couldn't read" here sent guards back to photograph
        // the same cluster until they ran out of attempts.
        const last = vehicle?.currentOdometer?.toLocaleString() ?? "the last recorded value";
        setMessage(
          `Read ${Number(reading).toLocaleString()} km, which is below this vehicle's last recorded ${last} km. ` +
            "A new photo won't change that — report it so an administrator can check the vehicle's recorded reading.",
        );
        // Read perfectly: a data-quality problem, not a reader failure, and
        // the trail has to keep them apart or a working reader looks broken.
        fileRead("rejected", reading);
        setBlocked(true);
        setBusy(false);
        return;
      }

      if (onDevice?.missingTrailingDigit && reading) {
        // The drum is between two numbers. No screen here implements the
        // "supply the last digit" prompt the reader offers, so until one does,
        // say what was actually seen instead of sending the guard off to
        // rephotograph a drum that will look exactly the same.
        setMessage(
          `Read ${Number(reading).toLocaleString()}_ — the last digit is mid-roll and can't be read from a photo. ` +
            "Report it so an administrator can record the exact reading.",
        );
        fileRead("rejected", reading);
        setBlocked(true);
        setBusy(false);
        return;
      }

      // An on-device read that agreed across crop variants but has a digit or
      // two below the confidence bar. These used to be thrown away whole, which
      // cost correct readings over a single marginal glyph and sent the guard
      // back to rephotograph a legible cluster. They now go forward with those
      // positions marked, for a person who can see the actual odometer to
      // check. Deliberately on-device only: the server fallback is a far weaker
      // reader and its unsure answers are not worth putting in front of anyone.
      const unsureButRead =
        Boolean(onDevice?.reading) &&
        !onDevice?.confident &&
        !onDevice?.belowLastOdometer &&
        !onDevice?.missingTrailingDigit;

      if (!confident && !unsureButRead) {
        // Deliberately not "try a different angle": the angle is rarely the
        // problem, and sending the guard round the vehicle wastes an attempt.
        // What reliably helps is filling more of the frame with the digits and
        // pointing at them.
        setMessage(
          "Couldn't read the odometer. Line the digits up inside the box so they fill it, " +
            "using the zoom slider rather than moving closer, and use the light if the cluster is dim.",
        );
        // The most valuable row in the trail: the photo that defeated the
        // reader, kept so a gate that keeps failing can be looked at.
        fileRead("declined");
        setBusy(false);
        return;
      }

      fileRead(confident ? "confident" : "unsure", reading);
      setOdometerCapture(dataUrl, reading, confident, onDevice?.uncertainPositions ?? []);
      setStep("READING_EXTRACTED");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : "Something went wrong. Please try again.");
      setBusy(false);
    }
  }

  return (
    <KioskShell onBack={() => setStep("DRIVER_IDENTIFIED")}>
      <h1 className="text-lg font-semibold">Capture Odometer Reading</h1>
      <p className="text-sm text-kiosk-muted">
        Fit the odometer digits inside the box. Use the zoom slider to fill it rather than moving the phone closer,
        and the light if the cluster is dim.
      </p>
      {message && <p className="rounded-lg bg-kiosk-danger/10 p-2 text-center text-sm text-kiosk-danger">{message}</p>}
      {busy ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-kiosk-muted">
          <Loader2 className="h-8 w-8 animate-spin text-kiosk-accent" />
          Reading odometer…
        </div>
      ) : (
        <CameraView
          variant="odometer"
          hint="Zoom so the digits fill the box"
          onCapture={handleCapture}
          onUsage={addOdometerUsage}
        />
      )}
      {/* Open from the first moment, not after a quota of failures.
          Retrying is now cheap — the live reader costs a few seconds and the
          photo reader can be run as often as the guard likes — so there is no
          longer a reason to ration the way out. The old limit of two assumed
          the only route to a reading was a capture that took seconds; it
          ended up holding a guard at a barrier in front of a cluster they
          could already see was unreadable, spending attempts to earn
          permission to say so. How hard they tried is recorded with the
          report instead, which is what the number was ever for.

          Emphasised once the reader has actually failed, so it stays a quiet
          option while things are going well and becomes the obvious one when
          they are not. `blocked` is a read that was clean but went backwards:
          retaking cannot fix that, and the report is the only real route. */}
      {!busy && (
        <button
          type="button"
          onClick={() => setStep("REPORT_ODOMETER")}
          className={
            blocked || odometerAttempts >= ODOMETER_ATTEMPT_LIMIT
              ? "rounded-xl border border-kiosk-warning/50 bg-kiosk-warning/10 px-4 py-3 text-sm font-medium text-kiosk-warning"
              : "rounded-xl border border-kiosk-border px-4 py-3 text-sm font-medium text-kiosk-muted"
          }
        >
          Can&apos;t read this odometer? Report it
        </button>
      )}
      {import.meta.env.DEV && (
        <button
          type="button"
          onClick={() => {
            setOdometerCapture("", "83500", true);
            setStep("READING_EXTRACTED");
          }}
          className="text-xs text-kiosk-muted underline"
        >
          Skip (dev): use 83500km
        </button>
      )}
    </KioskShell>
  );
}
