import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, Download, Loader2, X } from "lucide-react";
import {
  CameraView,
  FOCUS_FLOOR,
  KioskShell,
  OdometerDigits,
  PrimaryButton,
  SecondaryButton,
  focusMetrics,
  preloadOdometerModel,
  readOdometerOnDevice,
  type CaptureInfo,
  type CaptureDiagnostics,
  type LiveOdometerReading,
  type OnDeviceOdometerReading,
} from "@fleetora/kiosk-core";

/**
 * A reader test bench, for diagnosing the capture rather than using it.
 *
 * "The odometer doesn't work on this phone" is a claim about a photo, and the
 * flows deliberately make that photo hard to inspect: they show a reading or
 * an apology, the photo is only ever a thumbnail beside it, and a failed read
 * discards the frame. So a real problem — a camera that cannot focus close, a
 * stream that comes back at 640x480, digits that land on twenty pixels — is
 * indistinguishable from the recogniser being wrong.
 *
 * This screen answers that directly: the frame the reader was handed, at
 * actual pixels if asked, the numbers behind it, and whatever the reader made
 * of it. Nothing here writes to a vehicle, needs a QR scan or consumes an
 * attempt, which is what makes it usable on a cluster in the yard.
 */

type Stage = "capture" | "reading" | "result";

interface Result {
  /** The frame the reader was given, at full capture resolution. */
  canvas: HTMLCanvasElement;
  /** A screen-sized JPEG of it, for display. */
  preview: string;
  diagnostics?: CaptureDiagnostics;
  reading: OnDeviceOdometerReading | null;
  /** What the live reader had settled on when Record was pressed, or null
   *  when the frame came from photo mode. */
  live: LiveOdometerReading | null;
  /** Which button produced this frame. It changes how the numbers above
   *  should be read: the live route takes the frame already on screen, with
   *  no focus wait and no burst, so a middling focus score there is the cost
   *  of the speed rather than a fault. */
  requested: "live" | "photo";
  /** Set when the model itself failed to load or run, which is a different
   * problem from the reader declining a photo it could see. */
  error: string | null;
  elapsedMs: number;
  /** Fixed when the photo was taken, so the download filename is stable
   * across re-renders. */
  capturedAt: number;
}

/** A labelled number in the metrics grid. */
function Metric({ label, value, tone }: { label: string; value: string; tone?: "good" | "bad" | "warn" }) {
  const colour =
    tone === "good"
      ? "text-kiosk-accent"
      : tone === "bad"
        ? "text-kiosk-danger"
        : tone === "warn"
          ? "text-kiosk-warning"
          : "text-kiosk-text";
  return (
    <div className="rounded-xl border border-kiosk-border px-3 py-2 text-left">
      <dt className="text-[0.7rem] uppercase tracking-wide text-kiosk-muted">{label}</dt>
      <dd className={`text-sm font-semibold tabular-nums ${colour}`}>{value}</dd>
    </div>
  );
}

export function OdometerTesterPage({ onClose }: { onClose: () => void }) {
  const [stage, setStage] = useState<Stage>("capture");
  const [result, setResult] = useState<Result | null>(null);
  /** Showing the frame at 1:1 instead of fitted to the screen. */
  const [actualPixels, setActualPixels] = useState(false);
  /** The full-resolution JPEG, built only if the 1:1 view is asked for — on a
   * 12 MP frame it is several megabytes of base64. */
  const fullSizeRef = useRef<string | null>(null);
  const [fullSize, setFullSize] = useState<string | null>(null);

  useEffect(() => {
    preloadOdometerModel();
  }, []);

  async function handleCapture(canvas: HTMLCanvasElement, dataUrl: string, info?: CaptureInfo) {
    setStage("reading");
    fullSizeRef.current = null;
    setFullSize(null);
    setActualPixels(false);
    // The OCR runs on the main thread, so without yielding a frame first the
    // "Reading…" state never gets painted.
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));

    const startedAt = performance.now();
    let reading: OnDeviceOdometerReading | null = null;
    let error: string | null = null;
    try {
      // No lastOdometer and no excluded QR digits: there is no vehicle here, so
      // the reader is being tested on what it can see rather than on what this
      // vehicle's history allows. That means a trip meter or a dial number can
      // win, which is itself worth seeing — in a flow those are filtered out.
      // The tapped region goes in as a hint, exactly as the flows pass it,
      // so what this screen reports is what the gate would have got.
      reading = await readOdometerOnDevice(canvas, { region: info?.region ?? undefined });
    } catch (err) {
      error = err instanceof Error ? err.message : "The on-device model failed to load.";
    }
    setResult({
      canvas,
      preview: dataUrl,
      diagnostics: info?.diagnostics,
      reading,
      live: info?.liveReading ?? null,
      requested: info?.requested ?? "photo",
      error,
      elapsedMs: performance.now() - startedAt,
      capturedAt: Date.now(),
    });
    setStage("result");
  }

  function showActualPixels() {
    if (!result) return;
    if (!fullSizeRef.current) {
      fullSizeRef.current = result.canvas.toDataURL("image/jpeg", 0.92);
      setFullSize(fullSizeRef.current);
    }
    setActualPixels(true);
  }

  if (stage === "capture") {
    return (
      <KioskShell onBack={onClose}>
        <h1 className="text-lg font-semibold">Odometer reader test</h1>
        <p className="text-sm text-kiosk-muted">
          Aim at any odometer. Nothing is saved and no vehicle is touched. It opens on the live reader; switch to
          photo mode to test the slower path that takes a picture and reads the guide box out of it.
        </p>
        {/* blurGate off: a frame the flows would reject is the main thing
            worth looking at here. The verdict is reported beside the photo
            instead of standing between you and it. */}
        <CameraView
          variant="odometer"
          hint="Zoom so the digits fill the box"
          onCapture={handleCapture}
          blurGate={false}
        />
      </KioskShell>
    );
  }

  if (stage === "reading" || !result) {
    return (
      <KioskShell>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-kiosk-muted">
          <Loader2 className="h-8 w-8 animate-spin text-kiosk-accent" />
          Reading odometer…
        </div>
      </KioskShell>
    );
  }

  const { canvas, preview, diagnostics, reading, live, requested, capturedAt } = result;
  const { error, elapsedMs } = result;
  const megapixels = (canvas.width * canvas.height) / 1_000_000;
  // Recomputed rather than taken from the diagnostics, so this screen still
  // reports a focus score when the capture came from a path that has none.
  const focus = diagnostics?.focusScore ?? focusMetrics(canvas).normalised;
  // Two bands above the floor. These are judgement calls on a scale where a
  // focused digit band sits around 0.1 to 1.0 and the floor is 0.01, not
  // thresholds the pipeline enforces — only the floor is enforced.
  const focusTone = focus < FOCUS_FLOOR ? "bad" : focus < 0.04 ? "warn" : "good";
  const focusVerdict = focus < FOCUS_FLOOR ? "too blurred" : focus < 0.04 ? "soft" : "sharp";

  return (
    <KioskShell
      onBack={() => setStage("capture")}
      footer={
        <>
          <PrimaryButton onClick={() => setStage("capture")}>Test another photo</PrimaryButton>
          <SecondaryButton onClick={onClose}>Done</SecondaryButton>
        </>
      }
    >
      <h1 className="text-lg font-semibold">What the reader was given</h1>

      <p className="text-xs text-kiosk-muted">
        {requested === "live"
          ? "Recorded from the live reader: the frame already on screen, with no focus wait and no burst. The focus and candidate numbers below describe that frame — a middling score here is the price of answering in milliseconds, not a fault."
          : "Taken in photo mode: autofocus was waited out, a still and a preview burst were compared, and the sharpest of them was read."}
      </p>

      {/* The photo first and large: every other number on this screen is a
          summary of it, and a person can see "that is out of focus" faster
          than they can read a score for it. */}
      <div className="overflow-hidden rounded-xl border border-kiosk-border bg-black">
        <img src={preview} alt="The captured frame" className="max-h-72 w-full object-contain" />
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={showActualPixels}
          className="rounded-lg border border-kiosk-border px-3 py-1.5 text-xs font-medium text-kiosk-text active:scale-95"
        >
          View actual pixels (1:1)
        </button>
        {/* A frame worth arguing about is worth sending to someone. */}
        <a
          href={preview}
          download={`odometer-test-${capturedAt}.jpg`}
          className="flex items-center gap-1.5 rounded-lg border border-kiosk-border px-3 py-1.5 text-xs font-medium text-kiosk-text active:scale-95"
        >
          <Download className="h-3.5 w-3.5" /> Save photo
        </a>
      </div>

      <dl className="grid grid-cols-2 gap-2">
        <Metric label="Reader was given" value={`${canvas.width}×${canvas.height}`} />
        <Metric label="That is" value={`${megapixels.toFixed(1)} MP`} />
        <Metric label="Focus" value={`${focus.toFixed(3)} — ${focusVerdict}`} tone={focusTone} />
        <Metric label="Read took" value={`${(elapsedMs / 1000).toFixed(1)} s`} />
        {diagnostics && (
          <>
            <Metric
              label="Frame came from"
              value={diagnostics.source === "still" ? "photo pipeline" : "preview burst"}
            />
            <Metric
              label="Focus wait"
              value={`${(diagnostics.focusWaitMs / 1000).toFixed(1)} s${diagnostics.focusSettled ? "" : " (timed out)"}`}
              tone={diagnostics.focusSettled ? undefined : "warn"}
            />
          </>
        )}
      </dl>

      {diagnostics?.stillAlignment && (
        // Whether the photo pipeline answered from the same lens as the
        // preview. It need not: a phone with several rear cameras exposes each
        // as its own device, and a still from a different one covers a
        // different field of view — so the guide box, which is placed as a
        // fraction of the frame, lands on a different part of the dashboard.
        // The coverage is measured and the box mapped through it, but the
        // measurement is worth showing, because a phone that does this is
        // worth knowing about before it is sent to a gate.
        <div className="rounded-xl border border-kiosk-border p-3 text-left">
          <p className="mb-1.5 text-[0.7rem] uppercase tracking-wide text-kiosk-muted">Photo pipeline vs preview</p>
          {diagnostics.stillRejected && (
            <p className="mb-1 text-xs text-kiosk-danger">
              {diagnostics.stillRejected === "unmatched"
                ? "The still was not a picture of what the preview showed, so it was dropped and the preview burst used."
                : "The still put fewer pixels on the guide box than the preview already had, so it was dropped — this is what zoom does to the photo pipeline."}
            </p>
          )}
          {diagnostics.pixelsOnBox && (
            <p className="mb-1 text-xs tabular-nums text-kiosk-muted">
              Pixels on the box — preview {diagnostics.pixelsOnBox.preview.toLocaleString()}, still{" "}
              {diagnostics.pixelsOnBox.still.toLocaleString()} (
              {(diagnostics.pixelsOnBox.still / Math.max(1, diagnostics.pixelsOnBox.preview)).toFixed(2)}×)
            </p>
          )}
          <p className="text-xs tabular-nums text-kiosk-muted">
            The preview covers {(diagnostics.stillAlignment.coverage * 100).toFixed(0)}% of the still
            {" "}(match {diagnostics.stillAlignment.correlation.toFixed(2)}).{" "}
            {!diagnostics.stillAlignment.trustworthy
              ? "Too different to match — the still was dropped and the preview burst used."
              : diagnostics.stillAlignment.asExpected
                ? "Consistent with one lens; the box maps straight across."
                : `Expected ${(diagnostics.stillAlignment.expectedCoverage * 100).toFixed(0)}% from the frame sizes, so this phone photographs a different field of view than it previews. The box was mapped through the measurement.`}
          </p>
        </div>
      )}

      {diagnostics && diagnostics.candidates.length > 1 && (
        // Which candidate won, and by how much, is the fastest way to tell a
        // phone whose photo pipeline is the problem from one whose focus is.
        <div className="rounded-xl border border-kiosk-border p-3 text-left">
          <p className="mb-1.5 text-[0.7rem] uppercase tracking-wide text-kiosk-muted">Candidates</p>
          <ul className="space-y-1 text-xs text-kiosk-muted">
            {diagnostics.candidates.map((candidate, i) => (
              <li key={i} className="flex items-center justify-between gap-2 tabular-nums">
                <span>{candidate.source === "still" ? "Photo pipeline" : "Preview burst"}</span>
                <span>
                  {candidate.width}×{candidate.height} · focus {candidate.score.toFixed(3)}
                  {candidate.source === diagnostics.source ? " · used" : ""}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {focus < FOCUS_FLOOR && (
        <p className="rounded-lg bg-kiosk-danger/10 p-2 text-left text-xs text-kiosk-danger">
          In a gate flow this capture would have been held back before reaching the reader, with a prompt to retake it —
          there are no resolvable edges left in the frame. Whatever the reader says below, it is guessing.
        </p>
      )}

      {diagnostics && !diagnostics.focusSettled && (
        <p className="rounded-lg bg-kiosk-warning/10 p-2 text-left text-xs text-kiosk-warning">
          Autofocus never settled within {(diagnostics.focusWaitMs / 1000).toFixed(1)}s. On this phone that usually
          means the digits are closer than its camera can focus — try standing back and using the lock-on zoom.
        </p>
      )}

      {live && (
        // What the live reader had settled on, kept beside what the slow path
        // made of the same frame.
        //
        // This is the comparison the bench exists for now that there are two
        // readers. Without it, pressing Record showed only the processing
        // read of a frame that was never meant for it — no focus wait, no
        // burst — and the live reader looked worse than it is while its own
        // answer, the one that would have been recorded, went unreported.
        <>
          <h2 className="text-base font-semibold">What the live reader settled on</h2>
          <div className="space-y-2 rounded-xl border border-kiosk-border p-3 text-left">
            <OdometerDigits reading={live.reading} uncertainPositions={[]} />
            {live.display.includes(".") && (
              <p className="text-xs text-kiosk-muted">
                Cluster showed <span className="font-semibold text-kiosk-text">{live.display}</span> — the tenths are
                read but not stored, so the recorded value is {live.reading}.
              </p>
            )}
            <dl className="grid grid-cols-2 gap-2">
              <Metric label="Frames agreeing" value={`${live.agree} of ${live.of}`} />
              <Metric label="Mean confidence" value={`${(live.confidence * 100).toFixed(1)}%`} />
            </dl>
            {live.movedByHand && (
              <p className="text-xs text-kiosk-warning">
                The decimal point was placed by hand, not found by the reader — which digits are whole kilometres is
                the operator&apos;s judgement on this reading.
              </p>
            )}
          </div>
        </>
      )}

      <h2 className="text-base font-semibold">
        {live ? "What the processing reader made of the same frame" : "What the reader made of it"}
      </h2>

      {error ? (
        <div className="flex items-start gap-2 rounded-xl border border-kiosk-danger/40 bg-kiosk-danger/10 p-3 text-left">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-kiosk-danger" />
          <div>
            <p className="text-sm font-medium text-kiosk-danger">The on-device model didn&apos;t run</p>
            <p className="text-xs text-kiosk-muted">{error}</p>
            <p className="mt-1 text-xs text-kiosk-muted">
              In a real flow this is the case that falls back to the server reader.
            </p>
          </div>
        </div>
      ) : !reading ? (
        <div className="rounded-xl border border-kiosk-border p-3 text-left">
          <p className="text-sm font-medium text-kiosk-text">Declined — no reading</p>
          <p className="text-xs text-kiosk-muted">
            The model ran and found nothing it would accept as an odometer: either no digits were detected, or none
            formed a 4–7 digit number its crop variants agreed on.
          </p>
        </div>
      ) : (
        <div className="space-y-2 rounded-xl border border-kiosk-border p-3 text-left">
          <OdometerDigits reading={reading.reading} uncertainPositions={reading.uncertainPositions} />
          {reading.fraction && (
            // The tenths are read but never stored: every odometer field in
            // the backend is an integer. Showing them separately keeps that
            // honest rather than implying a precision the record will not
            // keep.
            <p className="text-xs text-kiosk-muted">
              Cluster showed <span className="font-semibold text-kiosk-text">{reading.display}</span> — the tenths are
              read but not stored, so the recorded value is {reading.reading}.
            </p>
          )}
          <dl className="grid grid-cols-2 gap-2">
            <Metric label="Mean confidence" value={`${(reading.confidence * 100).toFixed(1)}%`} />
            <Metric
              label="Verdict"
              value={reading.confident ? "confident" : "needs checking"}
              tone={reading.confident ? "good" : "warn"}
            />
          </dl>

          {/* Per-digit, because a reading is only ever as good as its weakest
              glyph and the mean hides exactly that. */}
          <ul className="flex flex-wrap gap-1.5">
            {reading.digits.map((digit, i) => (
              <li
                key={i}
                className={`rounded-lg border px-2 py-1 text-center text-xs tabular-nums ${
                  reading.uncertainPositions.includes(i)
                    ? "border-kiosk-warning/50 text-kiosk-warning"
                    : "border-kiosk-border text-kiosk-muted"
                }`}
              >
                <span className="block text-sm font-bold text-kiosk-text">{digit.digit}</span>
                {(digit.confidence * 100).toFixed(1)}%
                {digit.alternatives.length > 0 && (
                  <span className="block text-[0.65rem]">or {digit.alternatives.slice(0, 2).join(" / ")}</span>
                )}
              </li>
            ))}
          </ul>

          {reading.missingTrailingDigit && (
            <p className="rounded-lg bg-kiosk-warning/10 p-2 text-xs text-kiosk-warning">
              Last digit is mid-roll — a mechanical drum between two numbers, which no photo can resolve.
            </p>
          )}
          {reading.uncertainPositions.length > 0 && (
            <p className="text-xs text-kiosk-muted">
              Marked positions scored below the confirm threshold; in a flow these reach the guard for checking rather
              than being discarded.
            </p>
          )}
          {reading.confident && (
            <p className="flex items-center gap-1.5 text-xs text-kiosk-accent">
              <Check className="h-3.5 w-3.5" /> Would be accepted without asking the guard to check it.
            </p>
          )}
        </div>
      )}

      {live && (
        // Do the two readers agree? This is the number worth taking away from
        // a bench run, and the one neither card can state on its own.
        //
        // Disagreement is not automatically the live reader being wrong. The
        // frame it is judged on was taken without a focus wait, because the
        // live route does not need one — so the processing read here is
        // working from a worse photograph than photo mode would have given
        // it. What a disagreement does mean is that this cluster is one to
        // photograph rather than to trust at a glance.
        <div
          className={`rounded-xl border p-3 text-left text-xs ${
            reading && reading.reading === live.reading
              ? "border-kiosk-accent/40 bg-kiosk-accent/10 text-kiosk-accent"
              : "border-kiosk-warning/40 bg-kiosk-warning/10 text-kiosk-warning"
          }`}
        >
          {!reading
            ? `The live reader settled on ${live.reading}; the processing reader declined this frame entirely. On the live route that is common and not a failure — the frame was never focused for it.`
            : reading.reading === live.reading
              ? `Both readers say ${live.reading}.`
              : `They disagree: live ${live.reading}, processing ${reading.reading}. Photograph this cluster in photo mode before trusting either.`}
        </div>
      )}

      {actualPixels && fullSize && (
        // Fitted to the screen, a 12 MP frame is downscaled by a factor of
        // five, and downscaling hides blur — the thing this screen exists to
        // show. At 1:1 in a scrollable box the digits are as sharp, or as
        // soft, as the reader actually saw them.
        <div className="fixed inset-0 z-50 flex flex-col bg-black">
          <div className="flex shrink-0 items-center justify-between gap-3 px-4 py-3">
            <span className="text-xs text-white">
              {canvas.width}×{canvas.height} · scroll to pan · actual pixels
            </span>
            <button
              type="button"
              onClick={() => setActualPixels(false)}
              aria-label="Close the full-size view"
              className="flex h-10 w-10 items-center justify-center rounded-full bg-white/10 text-white active:scale-95"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            <img src={fullSize} alt="The captured frame at actual pixels" className="max-w-none" />
          </div>
        </div>
      )}
    </KioskShell>
  );
}
