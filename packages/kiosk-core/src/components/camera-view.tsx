import { useCallback, useEffect, useRef, useState } from "react";
import { Crosshair, Flashlight, FlashlightOff, Loader2, RefreshCw, X, ZoomIn } from "lucide-react";
import { decodeQr } from "../lib/barcode";
import {
  captureSharpestCrop,
  captureStillFrame,
  cropVideoToCanvas,
  focusMetrics,
  FOCUS_FLOOR,
  mapOverlayToVideoRect,
  mapPreviewRectToFrame,
  regionZoomTransform,
  toStoredJpeg,
  waitForFocusToSettle,
} from "../lib/frame-capture";
import { findDigitsNear } from "../lib/odometer-ocr";
import { CameraDiagnostics } from "./camera-diagnostics";
import {
  focusAt,
  readCapabilities,
  restoreContinuousFocus,
  setTorch,
  setZoom,
  type CameraCapabilities,
  type FocusRequest,
} from "../lib/camera-controls";

/** A digit region the operator has locked onto, in the video's own pixels. */
export interface LockedRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What came out of a capture besides the picture. */
export interface CaptureInfo {
  /**
   * Where the operator said the digits are, in the captured frame's own
   * pixels, or null if they never tapped.
   *
   * Passed on to the reader as a hint. The capture used to crop the frame to
   * this region itself, which made a misplaced lock fatal — the reader never
   * saw the rest of a photo it could have read.
   */
  region: LockedRegion | null;
  diagnostics: CaptureDiagnostics;
}

/**
 * What the capture had to work with, for the odometer tester.
 *
 * None of the flows use this — they only need the frame and the region. It
 * exists because "the odometer doesn't work on this phone" is a claim about
 * the photo, and answering it needs the numbers behind the photo: whether
 * focus converged, which candidate won and by how much.
 */
export interface CaptureDiagnostics {
  /** Which candidate won: the camera's photo pipeline, or the preview burst. */
  source: "still" | "burst";
  /** Contrast-normalised sharpness of the winning frame — see FOCUS_FLOOR. */
  focusScore: number;
  /** Whether autofocus plateaued, rather than the deadline arriving first. */
  focusSettled: boolean;
  /** How long the capture spent waiting for focus (ms). */
  focusWaitMs: number;
  /** Every candidate's score, so the still can be compared with the burst. */
  candidates: { source: "still" | "burst"; width: number; height: number; score: number }[];
}

interface CameraViewProps {
  onCapture: (canvas: HTMLCanvasElement, dataUrl: string, info?: CaptureInfo) => void;
  /** "frame" = dashed box for scanning a card/QR; "photo" = plain rounded
   * viewfinder; "odometer" = full-cluster capture for the OCR to search. */
  variant?: "frame" | "photo" | "odometer";
  hint?: string;
  /**
   * When set, polls the live video feed for a QR code instead of waiting for a
   * manual capture tap — a phone's camera app scans continuously until the code
   * locks in, and a single frame grabbed at the moment of a tap misses far more
   * often (autofocus mid-hunt, motion blur, code not quite in frame yet). The
   * capture button still works as a manual fallback.
   */
  onDetectQr?: (value: string) => void;
  /**
   * Whether a frame too blurred to read is held back for the operator to
   * retake (the default) or passed straight through.
   *
   * The flows want it held: a mush frame there costs one of a few attempts and
   * comes back with advice about the wrong problem. The odometer tester wants
   * it through, because a frame that fails this check is precisely what
   * someone diagnosing a phone has come to look at; it reports the same
   * verdict next to the photo instead.
   */
  blurGate?: boolean;
}

/** How often (ms) to sample a frame from the live video while onDetectQr is
 * active. Frequent enough to feel instant, spaced out enough to not pin a
 * kiosk tablet's CPU running full-frame QR decode every tick. */
const QR_SCAN_INTERVAL_MS = 300;

/**
 * Low-res default streams (some Android WebViews land on ~640x480) make both
 * the QR decoder and the odometer OCR miss far more often than a phone's own
 * camera app, which always requests a high-res stream — so ask for one too.
 * `focusMode` isn't in TS's DOM lib (non-standard, but widely supported on
 * Android Chrome and silently ignored where it isn't); cast past that gap
 * rather than widening the whole constraints type.
 */
const CAMERA_CONSTRAINTS: MediaStreamConstraints = {
  video: {
    facingMode: "environment",
    width: { ideal: 1920 },
    height: { ideal: 1080 },
    advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet],
  },
  audio: false,
};

/** Where a tap-to-focus ring is showing, in element CSS pixels. */
interface FocusPoint {
  left: number;
  top: number;
  key: number;
}


export function CameraView({ onCapture, variant = "photo", hint, onDetectQr, blurGate = true }: CameraViewProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [capturing, setCapturing] = useState(false);
  /** What the capture is doing, so the overlay can say "Focusing" before
   * "Capturing" — on the gate phones the focus wait is the longer half. */
  const [captureStage, setCaptureStage] = useState<"focusing" | "capturing">("focusing");
  /** A capture that came back too blurred to read, held for the override. */
  const [blurred, setBlurred] = useState<{
    canvas: HTMLCanvasElement;
    settled: boolean;
    diagnostics: CaptureDiagnostics;
  } | null>(null);
  const [caps, setCaps] = useState<CameraCapabilities>({ torch: false, zoom: null, tapToFocus: false });
  const [torchOn, setTorchOn] = useState(false);
  const [zoom, setZoomValue] = useState(1);
  const [focusPoint, setFocusPoint] = useState<FocusPoint | null>(null);
  const [locked, setLocked] = useState<LockedRegion | null>(null);
  /** Whether the lock came from the detector or is just a band around the tap
   * — worth saying, because one of them is a guess. */
  const [lockDetected, setLockDetected] = useState(true);
  const [lockZoom, setLockZoom] = useState<{ transform: string; transformOrigin: string } | undefined>();
  const [locking, setLocking] = useState(false);
  const [lockMissed, setLockMissed] = useState(false);
  /** The stream was acquired but no frames are arriving — a black preview. */
  const [stalled, setStalled] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  const track = () => streamRef.current?.getVideoTracks()[0] ?? null;

  /** Whether the one automatic restart has been spent on the current stall. */
  const healedRef = useRef(false);
  /** The pending hand-back to continuous AF from the operator's last tap. */
  const focusRef = useRef<FocusRequest | null>(null);
  /** `capturing` readable from a callback that may outlive the render it
   * started in — a tap's focus request can resolve after the shutter. */
  const capturingRef = useRef(false);
  const longPressRef = useRef<number | undefined>(undefined);

  const restart = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setStalled(false);
    setLocked(null);
    setLockDetected(true);
    setLockZoom(undefined);
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function start() {
      setError(null);
      try {
        const stream = await navigator.mediaDevices.getUserMedia(CAMERA_CONSTRAINTS);
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }
        // Read after play(): some Android builds report empty capabilities
        // until the track is actually producing frames.
        const videoTrack = stream.getVideoTracks()[0] ?? null;
        const available = readCapabilities(videoTrack);
        if (!cancelled) {
          setCaps(available);
          setZoomValue(available.zoom?.min ?? 1);
          setTorchOn(false);
        }
      } catch {
        if (!cancelled) setError("Camera access is required to continue. Please allow camera access and try again.");
      }
    }

    start();
    return () => {
      cancelled = true;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
  }, [attempt]);

  /**
   * Watches a stream that started successfully for having quietly died.
   *
   * getUserMedia resolving is not the same as frames arriving. In a kiosk
   * browser the camera is routinely taken away mid-session — the launcher
   * grabs it, the device sleeps and resumes, another app opens — and what the
   * operator sees is a black rectangle with no error, because nothing failed
   * in a way the promise could report. The track reports `mute`/`ended` for
   * some of those, and for the rest the only symptom is currentTime refusing
   * to advance.
   */
  useEffect(() => {
    if (error) return;
    let last = -1;
    let strikes = 0;

    const check = () => {
      const video = videoRef.current;
      const videoTrack = track();
      if (!video || !videoTrack) return;
      const dead = videoTrack.readyState === "ended" || videoTrack.muted;
      const frozen = video.videoWidth === 0 || video.currentTime === last;
      last = video.currentTime;
      // Two consecutive misses, so a single slow tick doesn't cry wolf.
      strikes = dead || frozen ? strikes + 1 : 0;
      if (strikes >= 2) {
        setStalled(true);
      } else if (!dead && !frozen) {
        setStalled(false);
        healedRef.current = false;
      }
    };

    const timer = window.setInterval(check, 1500);
    const videoTrack = track();
    const onDead = () => setStalled(true);
    videoTrack?.addEventListener("ended", onDead);
    videoTrack?.addEventListener("mute", onDead);

    // Coming back from the launcher or a locked screen is the single most
    // common way this happens, and it is also the one moment we can react to
    // directly rather than waiting for the poll.
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      const t = track();
      if (!t || t.readyState === "ended" || t.muted) setStalled(true);
    };
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      window.clearInterval(timer);
      videoTrack?.removeEventListener("ended", onDead);
      videoTrack?.removeEventListener("mute", onDead);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [attempt, error]);

  /**
   * One silent restart before saying anything.
   *
   * Most stalls are a camera that was taken away and handed back, and
   * re-acquiring the stream fixes them outright. Asking the operator to press
   * something for a problem the app can fix itself is a worse gate experience
   * than a half-second flicker. If it stalls again the overlay appears, and
   * from then on it is the operator's call.
   */
  useEffect(() => {
    if (!stalled || healedRef.current) return;
    healedRef.current = true;
    restart();
  }, [stalled, restart]);

  useEffect(() => {
    if (!locked) return;
    const recompute = () => {
      const video = videoRef.current;
      if (video) setLockZoom(regionZoomTransform(video, locked) ?? undefined);
    };
    window.addEventListener("resize", recompute);
    window.addEventListener("orientationchange", recompute);
    return () => {
      window.removeEventListener("resize", recompute);
      window.removeEventListener("orientationchange", recompute);
    };
  }, [locked]);

  useEffect(() => {
    if (!onDetectQr) return;
    let cancelled = false;
    let busy = false;

    const timer = window.setInterval(async () => {
      if (busy || cancelled) return;
      const video = videoRef.current;
      if (!video || video.videoWidth === 0) return;
      busy = true;
      try {
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const value = await decodeQr(canvas);
        if (value && !cancelled) onDetectQr(value);
      } finally {
        busy = false;
      }
    }, QR_SCAN_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [onDetectQr]);

  /** The region the dashed frame is drawn over, in the video's own pixels.
   * Falls back to the whole frame when there's no frame overlay to measure. */
  const currentCropRect = useCallback(() => {
    const video = videoRef.current!;
    const overlay = overlayRef.current;
    // No measured overlay (QR/photo variants) means capture the full frame,
    // exactly as before — only the odometer band opts into cropping.
    if (!overlay) return { x: 0, y: 0, width: video.videoWidth, height: video.videoHeight };
    const videoBox = video.getBoundingClientRect();
    const overlayBox = overlay.getBoundingClientRect();
    return mapOverlayToVideoRect(video, {
      left: overlayBox.left - videoBox.left,
      top: overlayBox.top - videoBox.top,
      width: overlayBox.width,
      height: overlayBox.height,
    });
  }, []);

  /**
   * The region focus is judged on: the locked digits if the operator has
   * pointed at them, otherwise the middle of the frame.
   *
   * Scoring the whole dashboard would defeat the purpose — a sharp steering
   * wheel and a blurred cluster average out to "sharp enough", and the
   * steering wheel is not what anyone is reading.
   */
  const focusRect = useCallback(() => {
    const video = videoRef.current!;
    if (locked) return locked;
    const { videoWidth: vw, videoHeight: vh } = video;
    return { x: vw * 0.2, y: vh * 0.3, width: vw * 0.6, height: vh * 0.4 };
  }, [locked]);

  /**
   * The locked region in a captured frame's own coordinates.
   *
   * The lock is measured on the preview, and a `takePhoto()` still is neither
   * the same size nor necessarily the same shape — see `mapPreviewRectToFrame`
   * for why the shape is the part that used to go wrong.
   */
  const regionInFrame = useCallback(
    (canvas: HTMLCanvasElement): LockedRegion | null => {
      const video = videoRef.current;
      if (!locked || !video?.videoWidth) return null;
      const mapped = mapPreviewRectToFrame(
        { width: video.videoWidth, height: video.videoHeight },
        { width: canvas.width, height: canvas.height },
        locked,
      );
      if (!mapped || mapped.width < 16 || mapped.height < 8) return null;
      return mapped;
    },
    [locked],
  );

  /**
   * The part of a frame that focus is judged on.
   *
   * Only ever for scoring — never what gets handed to the reader. Averaging
   * sharpness across a whole dashboard hides a blurred odometer behind a
   * crisply focused steering wheel, so when there is a lock, the score is of
   * the digits.
   */
  const regionForScoring = useCallback(
    (canvas: HTMLCanvasElement): HTMLCanvasElement => {
      const region = regionInFrame(canvas);
      if (!region) return canvas;
      const cropped = document.createElement("canvas");
      cropped.width = Math.round(region.width);
      cropped.height = Math.round(region.height);
      cropped
        .getContext("2d")
        ?.drawImage(canvas, region.x, region.y, region.width, region.height, 0, 0, cropped.width, cropped.height);
      return cropped;
    },
    [regionInFrame],
  );

  function stopStream() {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }

  async function toggleTorch() {
    const videoTrack = track();
    if (!videoTrack) return;
    const next = !torchOn;
    if (await setTorch(videoTrack, next)) setTorchOn(next);
  }

  function onZoomChange(next: number) {
    setZoomValue(next);
    const videoTrack = track();
    if (videoTrack) void setZoom(videoTrack, next);
  }

  /**
   * Tap the preview: refocus there, and on the odometer screen, lock onto the
   * digits under the tap.
   *
   * The detector is what fails on a hard cluster — glare, an unusual layout,
   * digits already filling the frame. The operator can always see the
   * odometer, so letting them point at it turns the pipeline's weakest step
   * into a gesture.
   */
  async function handlePreviewTap(event: React.MouseEvent<HTMLDivElement>) {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0) return;
    const box = video.getBoundingClientRect();
    const left = event.clientX - box.left;
    const top = event.clientY - box.top;
    setFocusPoint({ left, top, key: Date.now() });
    setBlurred(null);

    // pointsOfInterest is in frame coordinates, and the preview is drawn with
    // object-fit: cover — so the tap has to be mapped the same way a crop is,
    // or the camera focuses on the wrong part of the scene.
    const point = mapOverlayToVideoRect(video, { left, top, width: 1, height: 1 });
    const videoTrack = track();
    if (videoTrack && caps.tapToFocus) {
      focusRef.current?.cancelRestore();
      void focusAt(videoTrack, point.x / video.videoWidth, point.y / video.videoHeight).then((request) => {
        // applyConstraints can take a few hundred ms on these phones, which is
        // easily long enough for the operator to tap and then press the
        // shutter. A capture manages focus itself, so this request's restore
        // timer would hand the camera back to continuous AF in the middle of
        // the capture's focus wait — restarting the very hunt it is waiting on.
        if (capturingRef.current) request.cancelRestore();
        else focusRef.current = request;
      });
    }

    if (variant !== "odometer" || locking) return;
    setLocking(true);
    setLockMissed(false);
    try {
      const frame = cropVideoToCanvas(video, {
        x: 0,
        y: 0,
        width: video.videoWidth,
        height: video.videoHeight,
      });
      const found = await findDigitsNear(frame, point.x / video.videoWidth, point.y / video.videoHeight);
      if (found) {
        const region = {
          x: found.x1,
          y: found.y1,
          width: found.x2 - found.x1,
          height: found.y2 - found.y1,
        };
        setLocked(region);
        // Score 0 is findDigitsNear's marker for a band around the tap rather
        // than a detected line of text.
        setLockDetected(found.score > 0);
        setLockZoom(regionZoomTransform(video, region) ?? undefined);
      } else {
        // Leave any existing lock alone rather than dropping it on a stray tap.
        setLockMissed(true);
      }
    } catch {
      setLockMissed(true);
    } finally {
      setLocking(false);
    }
  }

  function clearLock() {
    setBlurred(null);
    setLocked(null);
    setLockDetected(true);
    setLockZoom(undefined);
    setLockMissed(false);
  }

  /**
   * Hands a finished capture to the caller and releases the camera.
   *
   * Release happens the moment the frames are in hand. What follows — OCR —
   * can take seconds, and leaving the stream live keeps the camera indicator
   * on and the preview moving as though nothing was captured.
   */
  function commit(canvas: HTMLCanvasElement, diagnostics?: CaptureDiagnostics) {
    stopStream();
    // Full canvas to the OCR, a bounded copy for storage and upload.
    onCapture(
      canvas,
      toStoredJpeg(canvas),
      diagnostics ? { region: regionInFrame(canvas), diagnostics } : undefined,
    );
  }

  /**
   * The odometer capture: focus first, then take the sharpest frame going.
   *
   * The gate phones (Galaxy A07) take well over a second to converge, and the
   * old path grabbed a still the instant the shutter was pressed — so on that
   * phone every capture was a frame from the middle of the focus hunt, and the
   * reader was being blamed for a photo no reader could have read. Three
   * changes, in order of how much they matter:
   *
   * 1. Wait for focus. A single-shot refocus on the digits where the device
   *    supports it, then sample the preview until the sharpness plateaus.
   * 2. Judge the still against the burst instead of trusting it. A
   *    `takePhoto()` has several times the pixels, which is exactly what the
   *    recogniser is short of — but only while it is in focus, and on a slow
   *    phone it often isn't when the preview already is.
   * 3. Refuse mush, out loud. A frame with no resolvable edges used to go to
   *    the OCR, burn an attempt, and come back "couldn't read it clearly, try
   *    a different angle" — which blames the angle for a focus problem and
   *    sends the guard round the vehicle for nothing.
   */
  async function captureOdometer(video: HTMLVideoElement, videoTrack: MediaStreamTrack | null) {
    const startedAt = Date.now();
    setCaptureStage("focusing");
    // The tap's pending hand-back to continuous AF would restart the hunt
    // halfway through this wait. The explicit restore below replaces it.
    focusRef.current?.cancelRestore();
    focusRef.current = null;

    let focusRequest: FocusRequest | null = null;
    if (videoTrack && caps.tapToFocus) {
      const rect = focusRect();
      focusRequest = await focusAt(
        videoTrack,
        (rect.x + rect.width / 2) / video.videoWidth,
        (rect.y + rect.height / 2) / video.videoHeight,
        // No timer: this capture restores continuous focus itself, once it has
        // its frames, rather than racing a timeout it cannot see.
        0,
      );
    }
    const wait = await waitForFocusToSettle(video, focusRect);

    setCaptureStage("capturing");
    // Both candidates are full frames, and stay that way — only the score is
    // taken from the locked digits, because a sharp dashboard would otherwise
    // outscore a sharp odometer. Cropping the frame itself is what made a
    // misplaced lock unrecoverable; the region travels alongside the picture
    // now, and the reader decides what to do with it.
    const candidates: { source: "still" | "burst"; canvas: HTMLCanvasElement; score: number }[] = [];
    const consider = (source: "still" | "burst", canvas: HTMLCanvasElement | null) => {
      if (!canvas) return;
      candidates.push({ source, canvas, score: focusMetrics(regionForScoring(canvas)).normalised });
    };
    if (videoTrack) consider("still", await captureStillFrame(videoTrack));
    consider("burst", await captureSharpestCrop(video, currentCropRect));

    if (videoTrack && focusRequest?.ok) void restoreContinuousFocus(videoTrack);
    if (candidates.length === 0) return;

    // >=, so that on a tie the later candidate — the preview burst, which is
    // the one guaranteed to be a real frame of the live scene — wins.
    const best = candidates.reduce((winner, c) => (c.score >= winner.score ? c : winner));
    const diagnostics: CaptureDiagnostics = {
      source: best.source,
      focusScore: best.score,
      focusSettled: wait.settled,
      focusWaitMs: Date.now() - startedAt,
      candidates: candidates.map((c) => ({
        source: c.source,
        width: c.canvas.width,
        height: c.canvas.height,
        score: c.score,
      })),
    };

    if (blurGate && best.score < FOCUS_FLOOR) {
      // Deliberately not committed: this would cost the operator one of their
      // few attempts and come back with misleading advice. The stream stays
      // live so the retry is a single tap, and the frame is kept so an
      // operator who disagrees can send it anyway.
      setBlurred({ canvas: best.canvas, settled: wait.settled, diagnostics });
      return;
    }

    commit(best.canvas, diagnostics);
  }

  async function capture() {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0 || capturing) return;
    capturingRef.current = true;
    setCapturing(true);
    setBlurred(null);
    try {
      const videoTrack = track();
      if (variant === "odometer") {
        await captureOdometer(video, videoTrack);
        return;
      }
      // The QR and photo paths read the live preview: a shutter round-trip and
      // a focus wait would slow them down for no gain.
      const canvas = await captureSharpestCrop(video, currentCropRect);
      if (canvas) commit(canvas);
    } finally {
      capturingRef.current = false;
      setCapturing(false);
    }
  }

  if (error) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 rounded-2xl border border-kiosk-border bg-kiosk-panel p-6 text-center">
        <p className="text-sm text-kiosk-muted">{error}</p>
        <button
          type="button"
          onClick={() => setAttempt((n) => n + 1)}
          className="rounded-xl bg-kiosk-accent px-5 py-2.5 text-sm font-semibold text-white active:scale-95"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div className="relative min-h-0 flex-1 overflow-hidden rounded-2xl bg-black">
        {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions */}
        <div className="absolute inset-0 overflow-hidden" onClick={handlePreviewTap}>
          {/* The transform goes on a wrapper, never on the <video> itself.
              Android WebViews commonly render video through a hardware overlay,
              and transforming or compositing that element is a known way to get
              a black rectangle with the stream running perfectly behind it —
              which is indistinguishable, on the phone, from the camera failing
              to start. `autoPlay` is belt-and-braces next to the explicit
              play(): some WebViews never honour the call on a freshly attached
              srcObject. */}
          <div className="h-full w-full transition-transform duration-300" style={lockZoom ?? undefined}>
            <video ref={videoRef} playsInline autoPlay muted className="h-full w-full object-cover" />
          </div>
        </div>

        {variant === "frame" && (
          <div className="pointer-events-none absolute inset-8 rounded-xl border-2 border-dashed border-kiosk-accent/80" />
        )}
        {variant === "odometer" && !locked && (
          // No crop box by default: the reader finds the digits itself,
          // wherever they sit. A fixed band had to be aimed, and on real
          // dashboards the odometer turned up bottom-right, mid-left and dead
          // centre. This outline is guidance only; nothing is cropped to it
          // unless the operator taps to lock on.
          <div className="pointer-events-none absolute inset-4 rounded-xl border border-dashed border-kiosk-accent/40" />
        )}

        {variant === "odometer" && locked && (
          <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center">
            <span className="flex items-center gap-1.5 rounded-full bg-kiosk-accent/90 px-3 py-1 text-xs font-medium text-white">
              <Crosshair className="h-3.5 w-3.5" />
              {lockDetected ? "Locked on these digits" : "Reading where you tapped"}
            </span>
          </div>
        )}

        {variant === "odometer" && locked && (
          <button
            type="button"
            onClick={clearLock}
            aria-label="Clear the locked region"
            className="absolute left-3 top-3 flex h-10 w-10 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur active:scale-95"
          >
            <X className="h-4 w-4" />
          </button>
        )}

        {locking && (
          <div className="pointer-events-none absolute inset-x-0 top-14 flex justify-center">
            <span className="flex items-center gap-2 rounded-full bg-black/70 px-3 py-1 text-xs text-white">
              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Finding the digits…
            </span>
          </div>
        )}

        {lockMissed && !locking && (
          <div className="pointer-events-none absolute inset-x-0 top-14 flex justify-center">
            <span className="rounded-full bg-black/70 px-3 py-1 text-xs text-white">
              No digits found there — tap directly on them.
            </span>
          </div>
        )}

        {focusPoint && (
          <span
            key={focusPoint.key}
            className="pointer-events-none absolute h-16 w-16 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full border-2 border-kiosk-accent"
            style={{ left: focusPoint.left, top: focusPoint.top, animationIterationCount: 1 }}
            onAnimationEnd={() => setFocusPoint(null)}
          />
        )}

        <button
          type="button"
          onClick={restart}
          onPointerDown={() => {
            longPressRef.current = window.setTimeout(() => setShowDiagnostics(true), 700);
          }}
          onPointerUp={() => window.clearTimeout(longPressRef.current)}
          onPointerLeave={() => window.clearTimeout(longPressRef.current)}
          onContextMenu={(e) => e.preventDefault()}
          aria-label="Restart the camera (hold for diagnostics)"
          className={`absolute right-3 flex h-11 w-11 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur active:scale-95 ${
            caps.torch ? "top-[4.25rem]" : "top-3"
          }`}
        >
          <RefreshCw className="h-4 w-4" />
        </button>

        {caps.torch && (
          <button
            type="button"
            onClick={toggleTorch}
            aria-label={torchOn ? "Turn flashlight off" : "Turn flashlight on"}
            aria-pressed={torchOn}
            className={`absolute right-3 top-3 flex h-12 w-12 items-center justify-center rounded-full backdrop-blur active:scale-95 ${
              torchOn ? "bg-kiosk-accent text-white" : "bg-black/60 text-white"
            }`}
          >
            {torchOn ? <Flashlight className="h-5 w-5" /> : <FlashlightOff className="h-5 w-5" />}
          </button>
        )}

        {caps.zoom && (
          <div className="absolute inset-x-4 bottom-12 flex items-center gap-3 rounded-full bg-black/60 px-4 py-2 backdrop-blur">
            <ZoomIn className="h-4 w-4 shrink-0 text-white" />
            <input
              type="range"
              aria-label="Zoom"
              min={caps.zoom.min}
              max={caps.zoom.max}
              step={caps.zoom.step}
              value={zoom}
              onChange={(e) => onZoomChange(Number(e.target.value))}
              className="h-6 w-full accent-kiosk-accent"
            />
            <span className="w-10 shrink-0 text-right text-xs text-white">{zoom.toFixed(1)}×</span>
          </div>
        )}

        {blurred && !capturing && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/80 px-6 text-center">
            <p className="text-sm text-white">The photo came out too blurred to read.</p>
            <p className="text-xs text-kiosk-muted">
              {blurred.settled
                ? "Move back a little — the digits may be closer than this camera can focus — then hold still and tap the digits again."
                : "This camera needs a moment to focus. Rest the phone against the door frame, tap the digits, and wait for the ring to settle before capturing."}
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => setBlurred(null)}
                className="rounded-xl bg-kiosk-accent px-5 py-2.5 text-sm font-semibold text-white active:scale-95"
              >
                Try again
              </button>
              {/* An escape hatch, not a recommendation. The blur floor is a
                  judgement about a photo, and a guard looking at the real
                  cluster is better placed to make it than this threshold is. */}
              <button
                type="button"
                onClick={() => {
                  const { canvas, diagnostics } = blurred;
                  setBlurred(null);
                  commit(canvas, diagnostics);
                }}
                className="rounded-xl border border-kiosk-border px-5 py-2.5 text-sm font-medium text-white active:scale-95"
              >
                Use it anyway
              </button>
            </div>
          </div>
        )}

        {stalled && !capturing && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/80 px-6 text-center">
            <p className="text-sm text-white">The camera isn't sending a picture.</p>
            <p className="text-xs text-kiosk-muted">
              Something else may have taken it — close any other camera app, then restart.
            </p>
            <button
              type="button"
              onClick={restart}
              className="flex items-center gap-2 rounded-xl bg-kiosk-accent px-5 py-2.5 text-sm font-semibold text-white active:scale-95"
            >
              <RefreshCw className="h-4 w-4" /> Restart camera
            </button>
          </div>
        )}

        {showDiagnostics && (
          <CameraDiagnostics
            stream={streamRef.current}
            video={videoRef.current}
            stalled={stalled}
            onClose={() => setShowDiagnostics(false)}
          />
        )}

        {capturing && captureStage === "focusing" && (
          // Deliberately not a dimming overlay: the operator should be able to
          // watch the picture sharpen, both because it tells them the wait is
          // doing something and because it shows them when to stop moving.
          // Saying so matters — someone who thinks the app has hung shifts the
          // phone, which is the one thing that restarts the focus hunt.
          <div className="pointer-events-none absolute inset-x-0 top-1/2 flex -translate-y-1/2 justify-center">
            <span className="flex items-center gap-2 rounded-full bg-black/70 px-4 py-2 text-sm text-white">
              <Loader2 className="h-4 w-4 animate-spin text-kiosk-accent" /> Focusing — hold still
            </span>
          </div>
        )}

        {capturing && captureStage === "capturing" && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/70">
            <Loader2 className="h-8 w-8 animate-spin text-kiosk-accent" />
            <span className="text-sm text-white">Capturing…</span>
          </div>
        )}
        {hint && (
          <div className="absolute inset-x-0 bottom-3 flex justify-center">
            <span className="rounded-full bg-black/60 px-3 py-1 text-xs text-white">{hint}</span>
          </div>
        )}
      </div>
      <button
        type="button"
        onClick={capture}
        aria-label="Capture"
        disabled={capturing || blurred !== null}
        className="mx-auto h-16 w-16 shrink-0 rounded-full border-4 border-kiosk-border bg-white active:scale-95 disabled:opacity-60"
      />
    </div>
  );
}
