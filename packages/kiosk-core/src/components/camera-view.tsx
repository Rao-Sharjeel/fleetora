import { useCallback, useEffect, useRef, useState } from "react";
import { Flashlight, FlashlightOff, Loader2, RefreshCw, ZoomIn } from "lucide-react";
import { decodeQr } from "../lib/barcode";
import {
  captureSharpestCrop,
  captureStillFrame,
  focusMetrics,
  FOCUS_FLOOR,
  mapOverlayToVideoRect,
  mapPreviewRectByCoverage,
  mapPreviewRectToFrame,
  measureStillAlignment,
  toStoredJpeg,
  waitForFocusToSettle,
  type StillAlignment,
} from "../lib/frame-capture";
import { CameraDiagnostics } from "./camera-diagnostics";
import { useLiveOdometer, type LiveOdometerReading } from "../hooks/use-live-odometer";
import {
  focusAt,
  readCapabilities,
  restoreContinuousFocus,
  setTorch,
  setZoom,
  type CameraCapabilities,
  type FocusRequest,
} from "../lib/camera-controls";

/** The guide box's region, in a frame's own pixels. */
export interface LockedRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What came out of a capture besides the picture. */
export interface CaptureInfo {
  /**
   * The guide box, in the captured frame's own pixels.
   *
   * The reader crops to this and reads nothing outside it. The frame still
   * travels whole so the capture trail keeps a picture showing how the guard
   * framed the shot — which is what makes a bad reading diagnosable — but
   * what gets read is the box, and only the box.
   */
  region: LockedRegion | null;
  diagnostics: CaptureDiagnostics;
  /**
   * What the live readout had settled on at the moment of capture, if
   * anything, with the operator's decimal point applied.
   *
   * Offered rather than imposed: this is one recogniser pass per frame with no
   * crop variants and no agreement across them, so it is weaker than the read
   * the capture screen's caller performs. A caller that wants the live value
   * as its primary answer can take it and skip its own read; one that ignores
   * this field behaves exactly as before. Either way the frame and the region
   * still travel, so the authoritative read remains available.
   */
  liveReading: LiveOdometerReading | null;
  /**
   * Which route the operator asked for.
   *
   * "live" means they accepted the number already on screen, and the frame
   * travelling with it is evidence rather than something to read — the caller
   * should take `liveReading` and not spend seconds re-reading a cluster its
   * own screen already read. "photo" means they chose the processing path, and
   * `liveReading` is then only context for the diagnostics.
   */
  requested: "live" | "photo";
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
  /** How the still's field of view compared with the preview's, when there
   *  was a still to compare. Null when ImageCapture produced nothing. */
  stillAlignment: StillAlignment | null;
  /** Why the still was not offered to the reader, when it was not. */
  stillRejected?: "unmatched" | "fewer-pixels";
  /** Pixels the guide box gets in each candidate, which is what the
   *  recogniser is actually short of. */
  pixelsOnBox?: { still: number; preview: number };
}

interface CameraViewProps {
  onCapture: (canvas: HTMLCanvasElement, dataUrl: string, info?: CaptureInfo) => void;
  /** "frame" = dashed box for scanning a card/QR; "photo" = plain rounded
   * viewfinder; "odometer" = full-cluster capture for the OCR to search. */
  variant?: "frame" | "photo" | "odometer";
  /**
   * Reports how the odometer screen was used, in increments, so the caller can
   * accumulate across the mounts and unmounts a read cycle causes.
   *
   * `liveMs` counts only the time the live reader was both selected and
   * actually running: the model download is not the operator trying, and
   * counting it would make every first report look like a cluster nobody
   * could read. `photoReads` counts captures taken in photo mode.
   *
   * This exists for the issue report. "Four attempts" used to be the whole
   * story; with two readers it is not, and an administrator holding a photo
   * needs to know whether the live reader was given forty seconds or four.
   */
  onUsage?: (usage: { liveMs: number; photoReads: number }) => void;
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

/** The empty live readout: six slots, the length of a typical cluster, shown
 *  from the moment the screen opens so the number has somewhere to arrive. */
const EMPTY_SLOTS = "— — — — — —";

/**
 * How far the preview may be magnified in software when the camera offers no
 * zoom of its own.
 *
 * Four, because of what the crop is worth at the far end. The guide box is
 * 82% of the frame wide; at 4x on a 1920-wide stream it maps to roughly 390
 * source pixels, which is still above the recogniser's 320px input floor, so
 * nothing is being upscaled into the model. Past that the crop starts
 * arriving smaller than the model wants and the extra magnification is
 * invented detail — which reads worse, not better, and does it confidently.
 */
const MAX_DIGITAL_ZOOM = 4;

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


export function CameraView({
  onCapture,
  variant = "photo",
  hint,
  onDetectQr,
  blurGate = true,
  onUsage,
}: CameraViewProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  /**
   * The preview's layout box, which the magnification does not move.
   *
   * Every on-screen rectangle has to be measured against this and not against
   * the video element. getBoundingClientRect reports a *transformed* box, so
   * once the preview is magnified the video's own rect is both larger than
   * its layout box and offset from it — and measuring the guide box against
   * it applies the zoom twice, landing the crop on the wrong part of the
   * frame entirely. This div is the video's parent, fills it exactly, and
   * carries no transform.
   */
  const frameRef = useRef<HTMLDivElement>(null);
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
  /**
   * Preview magnification done by this app rather than by the camera.
   *
   * The gate device has no zoom capability — two rear lenses, but the second
   * is an auxiliary sensor Chrome cannot address, and the main one exposes no
   * zoom range — so the hardware slider never appears there. That mattered
   * more than it looks: zoom's value to the live reader was never extra
   * sensor pixels, it was a *tighter crop*. The recogniser squashes whatever
   * the guide box holds to a fixed 48px height, so a cluster occupying a
   * sixth of the box arrives about 8px tall and is unreadable, while the same
   * cluster filling the box arrives at 40px and reads. Cropping tighter fixes
   * that without the camera's help.
   *
   * It is not as good as hardware zoom, which narrows the field of view
   * before the frame is encoded and so keeps full stream resolution on the
   * part that matters. This throws away the pixels outside the crop. But the
   * pixels it keeps are the ones the recogniser was going to be given
   * anyway, so for reading digits the two are much closer than they sound.
   */
  const [digitalZoom, setDigitalZoom] = useState(1);
  const [focusPoint, setFocusPoint] = useState<FocusPoint | null>(null);
  /** The stream was acquired but no frames are arriving — a black preview. */
  const [stalled, setStalled] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  /**
   * Which reader the odometer screen is offering.
   *
   * Two modes rather than two buttons under one preview, because they want
   * opposite things from the operator. The live reader wants the phone held
   * on the digits until frames agree, and answers in tens of milliseconds
   * from the guide-box crop. The photo reader wants one steady shot, then
   * spends a focus wait, a still and several crop variants on it — seconds,
   * but with agreement across variants behind the answer. Mixing them put a
   * slow button under a fast readout and made neither obvious.
   *
   * The switch also stops the live pass: it competes for the same CPU the
   * heavy read needs, and a phone running both does the slow one slower.
   */
  const [odoMode, setOdoMode] = useState<"live" | "photo">("live");

  const track = () => streamRef.current?.getVideoTracks()[0] ?? null;

  /** Whether the one automatic restart has been spent on the current stall. */
  const healedRef = useRef(false);
  /** The pending hand-back to continuous AF from the operator's last tap. */
  const focusRef = useRef<FocusRequest | null>(null);
  /**
   * The measured fraction of the still that the preview's field of view spans,
   * for the capture in flight. Null means there is no still to map, or its
   * field of view could not be matched to the preview's.
   *
   * A ref rather than state because `regionInFrame` is called synchronously
   * from within the capture that sets it, and a re-render in between would be
   * both unnecessary and too late.
   */
  const stillCoverageRef = useRef<{ canvas: HTMLCanvasElement; coverage: number } | null>(null);
  /** `capturing` readable from a callback that may outlive the render it
   * started in — a tap's focus request can resolve after the shutter. */
  const capturingRef = useRef(false);
  const longPressRef = useRef<number | undefined>(undefined);

  const restart = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setStalled(false);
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
          setDigitalZoom(1);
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

  /** The whole frame. Captures are never cropped — see CaptureInfo.region for
   * why the guide box is a hint to the reader rather than a crop. */
  const fullFrameRect = useCallback(() => {
    const video = videoRef.current!;
    return { x: 0, y: 0, width: video.videoWidth, height: video.videoHeight };
  }, []);

  /**
   * The guide box in the video's own pixels, measured from the drawn outline.
   *
   * Measured rather than computed so there is exactly one definition of where
   * the box is — the one the guard can see. The preview is drawn with
   * `object-fit: cover`, so the visible region is a centred sub-rectangle of
   * the frame and the outline has to be mapped back the same way a crop is.
   */
  /**
   * Undoes the digital magnification, so a rectangle drawn on the magnified
   * preview is expressed in the coordinates the unmagnified element had.
   *
   * The preview is magnified with a CSS transform about its own centre, which
   * costs nothing and runs on the GPU. Everything downstream — the guide-box
   * crop, tap-to-focus, the still mapping — asks where an on-screen rectangle
   * sits in the video's pixels, and all of it would be wrong by the zoom
   * factor without this step. Doing it here, in one place, is what keeps the
   * magnification from having to be understood anywhere else: the crop the
   * reader gets is simply tighter, which is the whole point of it.
   */
  const unzoomOverlay = useCallback(
    (video: HTMLVideoElement, rect: { left: number; top: number; width: number; height: number }) => {
      if (digitalZoom <= 1) return rect;
      const cx = video.clientWidth / 2;
      const cy = video.clientHeight / 2;
      return {
        left: cx + (rect.left - cx) / digitalZoom,
        top: cy + (rect.top - cy) / digitalZoom,
        width: rect.width / digitalZoom,
        height: rect.height / digitalZoom,
      };
    },
    [digitalZoom],
  );

  const guideRect = useCallback((): LockedRegion | null => {
    const video = videoRef.current;
    const overlay = overlayRef.current;
    if (!video?.videoWidth || !overlay) return null;
    const videoBox = (frameRef.current ?? video).getBoundingClientRect();
    const overlayBox = overlay.getBoundingClientRect();
    return mapOverlayToVideoRect(
      video,
      unzoomOverlay(video, {
        left: overlayBox.left - videoBox.left,
        top: overlayBox.top - videoBox.top,
        width: overlayBox.width,
        height: overlayBox.height,
      }),
    );
  }, [unzoomOverlay]);

  /**
   * The region focus is judged on: inside the guide box.
   *
   * Scoring the whole dashboard would defeat the purpose — a sharp steering
   * wheel and a blurred cluster average out to "sharp enough", and the
   * steering wheel is not what anyone is reading. The box makes this exact
   * rather than a guess at the middle of the frame.
   */
  const focusRect = useCallback(() => {
    const video = videoRef.current!;
    const guide = guideRect();
    if (guide) return guide;
    const { videoWidth: vw, videoHeight: vh } = video;
    return { x: vw * 0.2, y: vh * 0.3, width: vw * 0.6, height: vh * 0.4 };
  }, [guideRect]);

  /**
   * The guide box in a captured frame's own coordinates.
   *
   * The box is measured on the preview, and a `takePhoto()` still is neither
   * the same size nor necessarily the same shape — see `mapPreviewRectToFrame`
   * for why the shape is the part that used to go wrong.
   */
  const regionInFrame = useCallback(
    (canvas: HTMLCanvasElement): LockedRegion | null => {
      const video = videoRef.current;
      const guide = guideRect();
      if (!guide || !video?.videoWidth) return null;
      // A still whose coverage was measured is mapped through that; the
      // preview burst shares the preview's own field of view by construction,
      // and dimensions are the right answer for it.
      // Identity, not dimensions: a still that happens to match the preview's
      // width is still a still, and may still be a different field of view.
      const measured = stillCoverageRef.current;
      const mapped = measured?.canvas === canvas
        ? mapPreviewRectByCoverage(
            { width: video.videoWidth, height: video.videoHeight },
            { width: canvas.width, height: canvas.height },
            guide,
            measured.coverage,
          )
        : mapPreviewRectToFrame(
            { width: video.videoWidth, height: video.videoHeight },
            { width: canvas.width, height: canvas.height },
            guide,
          );
      if (!mapped || mapped.width < 16 || mapped.height < 8) return null;
      return mapped;
    },
    [guideRect],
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

  /**
   * The live readout, on the odometer screen only.
   *
   * Reading every frame costs an 11 MB model download and a recogniser pass
   * per frame, so the QR and photo variants must not pay for one. It reads the
   * guide box the guard can see — the same rectangle the capture crops to — so
   * the live number and the recorded one are answers about the same pixels.
   */
  const live = useLiveOdometer(videoRef, guideRect, variant === "odometer" && odoMode === "live" && !error);

  /** Live-reader milliseconds not yet handed to the caller. */
  const liveMsRef = useRef(0);
  const onUsageRef = useRef(onUsage);
  onUsageRef.current = onUsage;

  // Accumulates while the live reader is both chosen and running. Re-running
  // on every change of either means the clock stops for a switch to photo
  // mode, for a model still downloading, and for a guide box with no size.
  useEffect(() => {
    if (variant !== "odometer" || odoMode !== "live" || live.status !== "ready") return;
    const from = performance.now();
    return () => {
      liveMsRef.current += performance.now() - from;
    };
  }, [variant, odoMode, live.status]);

  const flushUsage = useCallback((photoReads: number) => {
    const liveMs = Math.round(liveMsRef.current);
    liveMsRef.current = 0;
    if (liveMs > 0 || photoReads > 0) onUsageRef.current?.({ liveMs, photoReads });
  }, []);

  // Declared after the accumulator so that on unmount React runs that
  // cleanup — which banks the final stretch — before this one spends it.
  useEffect(() => () => flushUsage(0), [flushUsage]);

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
   * Tap the preview to refocus there.
   *
   * This used to also run the text detector and lock onto whatever it found
   * under the tap. That is gone: the detector picking the wrong line was a
   * way to lose a readable photo entirely, and aiming the digits into the
   * guide box says the same thing more reliably and without a round trip
   * through a neural net. Focus is the half worth keeping — slow autofocus on
   * the gate phones is the original complaint.
   */
  function handlePreviewTap(event: React.MouseEvent<HTMLDivElement>) {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0) return;
    const box = (frameRef.current ?? video).getBoundingClientRect();
    const left = event.clientX - box.left;
    const top = event.clientY - box.top;
    setFocusPoint({ left, top, key: Date.now() });
    setBlurred(null);

    // pointsOfInterest is in frame coordinates, and the preview is drawn with
    // object-fit: cover — so the tap has to be mapped the same way a crop is,
    // or the camera focuses on the wrong part of the scene.
    const point = mapOverlayToVideoRect(video, unzoomOverlay(video, { left, top, width: 1, height: 1 }));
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
      diagnostics
        ? { region: regionInFrame(canvas), diagnostics, liveReading: live.value, requested: "photo" }
        : undefined,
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

    /**
     * A still is only a candidate once its field of view has been checked
     * against the preview's.
     *
     * The guide box is measured on the preview and mapped onto whatever frame
     * wins. That mapping used to be derived from the two frames' dimensions,
     * which silently assumes they came from the same lens — and on a phone
     * with several rear cameras takePhoto() need not answer from the one the
     * preview is running on. When it doesn't, the box lands on a different
     * part of the dashboard, the focus score is taken from there, and the
     * reader is handed a crop of the wrong thing. Nothing in the failure says
     * so: it looks like a reader that could not read an odometer.
     *
     * So the coverage is measured, the box is mapped through the measurement,
     * and a still that cannot be matched to the preview at all is dropped in
     * favour of the burst — which is by construction a frame of the scene the
     * operator was looking at.
     */
    let alignment: StillAlignment | null = null;
    let stillRejected: CaptureDiagnostics["stillRejected"];
    let pixelsOnBox: CaptureDiagnostics["pixelsOnBox"];
    const still = videoTrack ? await captureStillFrame(videoTrack) : null;
    if (still) {
      alignment = measureStillAlignment(video, still);
      stillCoverageRef.current =
        alignment && alignment.trustworthy ? { canvas: still, coverage: alignment.coverage } : null;

      /**
       * A still is only worth having if it puts more pixels on the digits.
       *
       * It usually does — that is the whole reason for taking one — but not
       * under zoom. The zoom slider narrows the *preview's* field of view;
       * takePhoto() on these phones answers from the photo pipeline at the
       * sensor's full field of view and ignores it. So at 3x the still spreads
       * its 4032 pixels over three times as much world, and inside the guide
       * box it holds about a third of the detail the zoomed preview already
       * has. Choosing it then makes the reading worse, and the focus score
       * cannot see that: it measures sharpness, not how many pixels the digits
       * got.
       *
       * This also explains why zooming did not help the reading. It narrowed
       * the preview and widened the gap.
       */
      const guide = guideRect();
      const mapped = stillCoverageRef.current
        ? mapPreviewRectByCoverage(
            { width: video.videoWidth, height: video.videoHeight },
            { width: still.width, height: still.height },
            guide ?? { x: 0, y: 0, width: video.videoWidth, height: video.videoHeight },
            stillCoverageRef.current.coverage,
          )
        : null;
      if (guide && mapped) {
        pixelsOnBox = {
          still: Math.round(mapped.width * mapped.height),
          preview: Math.round(guide.width * guide.height),
        };
      }

      if (alignment && !alignment.trustworthy) {
        stillRejected = "unmatched";
      } else if (pixelsOnBox && pixelsOnBox.still < pixelsOnBox.preview) {
        stillRejected = "fewer-pixels";
      }
      if (!stillRejected) consider("still", still);
      if (stillRejected) stillCoverageRef.current = null;
    } else {
      stillCoverageRef.current = null;
    }
    consider("burst", await captureSharpestCrop(video, fullFrameRect));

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
      stillAlignment: alignment,
      stillRejected,
      pixelsOnBox,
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

  /**
   * Commits the frame on screen, without the focus wait or the burst.
   *
   * The live route has already got its answer, so the photograph is evidence:
   * what it has to show is the cluster the number came from. Running
   * captureOdometer here would spend a focus settle, a takePhoto and six burst
   * frames — seconds at a barrier — to improve a picture nobody is going to
   * read, and would throw away the live reading's entire advantage.
   */
  function commitLive() {
    const video = videoRef.current;
    if (!video?.videoWidth || capturing) return;
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d")?.drawImage(video, 0, 0);
    stillCoverageRef.current = null;
    const guide = guideRect();
    flushUsage(0);
    stopStream();
    onCapture(canvas, toStoredJpeg(canvas), {
      region: guide,
      diagnostics: {
        source: "burst",
        focusScore: focusMetrics(regionForScoring(canvas)).normalised,
        focusSettled: true,
        focusWaitMs: 0,
        candidates: [{ source: "burst", width: canvas.width, height: canvas.height, score: 0 }],
        stillAlignment: null,
      },
      liveReading: live.value,
      requested: "live",
    });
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
        flushUsage(1);
        await captureOdometer(video, videoTrack);
        return;
      }
      // The QR and photo paths read the live preview: a shutter round-trip and
      // a focus wait would slow them down for no gain.
      const canvas = await captureSharpestCrop(video, fullFrameRect);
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
          <div ref={frameRef} className="h-full w-full">
            {/* The magnification itself: a GPU transform about the centre,
                with the parent clipping the overflow. Nothing is resampled
                on the CPU and the stream is untouched — only which part of
                it is on screen, and therefore which part the guide box
                lands on. */}
            <video
              ref={videoRef}
              playsInline
              autoPlay
              muted
              className="h-full w-full object-cover"
              style={digitalZoom > 1 ? { transform: `scale(${digitalZoom})` } : undefined}
            />
          </div>
        </div>

        {variant === "frame" && (
          <div className="pointer-events-none absolute inset-8 rounded-xl border-2 border-dashed border-kiosk-accent/80" />
        )}
        {variant === "odometer" && (
          // The guide box. Aiming the digits into it does two jobs that the
          // old tap-to-lock did badly: it tells the reader where to look
          // without a detector that can pick the wrong line, and it keeps the
          // speedometer's dial numbers out of shot — "80" and "100" merging
          // into an odometer-shaped "80100" at 0.99 confidence is the one
          // confident wrong read in the sample set.
          //
          // Wide and short, because an odometer is. Deliberately not small:
          // a box that has to be filled from close up runs into the gate
          // phones' minimum focus distance, which fails in a way that looks
          // identical to the blur problem this all started with. The hint
          // below points at the zoom slider for that reason.
          //
          // overlayRef measures it rather than any constant: the drawn box is
          // the only definition of where it is, and it is what the guard aims
          // at, so nothing else may disagree with it.
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div
              ref={overlayRef}
              className="aspect-[4/1] w-[82%] max-h-[38%] rounded-lg border-2 border-kiosk-accent/90 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]"
            />
          </div>
        )}

        {variant === "odometer" && odoMode === "live" && (
          // The live readout, above the box it is read from.
          //
          // The slots are always on screen, blank until digits land in them.
          // An empty space says the feature is missing or broken; six dashes
          // say the reader is running and has nothing yet, and they also show
          // the operator where the number will appear and roughly how long it
          // is meant to be. The only thing dashes must not do is masquerade as
          // a reading, which is why they are dim and grey.
          //
          // Green only once several frames agree. A single pass disagrees with
          // itself constantly on a handheld preview, and showing each frame's
          // answer raw is both unreadable and misleading — an operator who
          // glances at the wrong moment has no way to know. So the candidate
          // appears in amber first, labelled as settling.
          // top-14 rather than top-3: the mode switch and the torch sit on that
          // first row, and a six-slot readout is wide enough to run under both.
          <div className="pointer-events-none absolute inset-x-0 top-14 flex flex-col items-center gap-1.5">
            <span
              className={`rounded-xl px-4 py-1.5 text-3xl font-bold tabular-nums tracking-[0.2em] ${
                live.value
                  ? "bg-emerald-950/85 text-emerald-300"
                  : live.settling
                    ? "bg-black/70 text-amber-300/80"
                    : "bg-black/70 text-white/35"
              }`}
            >
              {live.value ? (
                <>
                  {live.value.reading}
                  {/* The tenths, dimmed, because they are read but not kept.
                      Reading them is what stops 34209.3 being recorded as
                      342093 — a hundredfold error that looks like a plausible
                      mileage — so the point has to be found and shown. What it
                      must not do is promise to be stored: the odometer columns
                      are whole kilometres, and a readout that says 34209.3
                      over a record of 34209 is a discrepancy the operator has
                      no way to see. Dim is the honest middle: the reader
                      understood the cluster, and the bright part is the part
                      that gets written down. */}
                  {live.value.display.includes(".") && (
                    <span className="opacity-40">.{live.value.display.split(".")[1]}</span>
                  )}
                </>
              ) : live.settling ? (
                live.settling.display
              ) : (
                EMPTY_SLOTS
              )}
            </span>
            <span className="rounded-full bg-black/70 px-3 py-0.5 text-[0.7rem] text-white">
              {live.value
                ? `${live.value.agree}/${live.value.of} frames agree · ${(live.value.confidence * 100).toFixed(0)}%${
                    live.value.movedByHand ? " · point moved by hand" : ""
                  }${live.value.display.includes(".") ? " · tenths not recorded" : ""}`
                : live.settling
                  ? `settling — ${live.settling.agree} of ${live.settling.needed} frames`
                  : live.status === "failed" || live.status === "slow"
                    ? "Live reader didn't start — use photo mode"
                    : live.status === "no box"
                      ? "The guide box has no size — reload this page"
                      : live.status === "downloading"
                        ? live.progress === null
                          ? "Downloading the reader…"
                          : `Downloading the reader… ${Math.round(live.progress * 100)}%`
                        : live.status === "preparing"
                          ? "Preparing the reader…"
                          : live.status === "starting"
                            ? "Starting the reader…"
                            : "Fit the odometer digits inside the box"}
            </span>
          </div>
        )}

        {variant === "odometer" && odoMode === "live" && live.value && (
          // The point, and a way out of a wrong number.
          //
          // Which drum the point sits before is the one part of a reading that
          // pixels cannot settle — a cluster puts the tenths on a separate
          // drum, often behind its own window — and 3420.93 against 342093 is
          // the same digits a hundredfold apart. Reset is here because the
          // stabiliser makes a settled value deliberately hard to displace,
          // which is what stops it strobing and also means a wrong read sits
          // there while the operator waits for it to correct itself.
          <div className="absolute inset-x-3 bottom-24 flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => live.movePoint(1)}
              className="rounded-lg bg-black/70 px-3 py-2 text-xs font-semibold text-white backdrop-blur active:scale-95"
            >
              ◀ point
            </button>
            <button
              type="button"
              onClick={() => live.movePoint(-1)}
              className="rounded-lg bg-black/70 px-3 py-2 text-xs font-semibold text-white backdrop-blur active:scale-95"
            >
              point ▶
            </button>
            <button
              type="button"
              onClick={live.clearPoint}
              className="rounded-lg bg-black/70 px-3 py-2 text-xs font-semibold text-white backdrop-blur active:scale-95"
            >
              no point
            </button>
            <button
              type="button"
              onClick={live.reset}
              className="rounded-lg bg-black/70 px-3 py-2 text-xs font-semibold text-white backdrop-blur active:scale-95"
            >
              Reset
            </button>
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

        {variant === "odometer" && (
          // The way between the two readers, where it can be seen before
          // either has failed. Phrased as the destination rather than the
          // current state: a guard reading it mid-shift should not have to
          // work out whether the label names where they are or where the
          // button goes.
          <button
            type="button"
            onClick={() => setOdoMode(odoMode === "live" ? "photo" : "live")}
            disabled={capturing}
            className={`absolute left-3 top-3 rounded-full px-3 py-2 text-xs font-semibold text-white backdrop-blur active:scale-95 disabled:opacity-50 ${
              // The way out, lit up once the live reader has said it is not
              // coming. A disabled Record button over a dead readout is a
              // screen with nothing to press, and the operator has a vehicle
              // waiting.
              odoMode === "live" && (live.status === "failed" || live.status === "slow")
                ? "bg-kiosk-accent"
                : "bg-black/65"
            }`}
          >
            {odoMode === "live" ? "Use photo mode" : "Use live mode"}
          </button>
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

        {/* One slider, whichever zoom this camera can do.
            Hardware where it exists, because narrowing the field of view
            before the frame is encoded keeps the full stream resolution on
            the part that matters. Software where it does not — which on the
            gate device is always, and used to mean no slider at all. The
            operator is not asked to know the difference; the readout says
            which is in use only because when a read goes wrong it is the
            first thing worth knowing. */}
        {(caps.zoom || variant === "odometer") && (
          <div className="absolute inset-x-4 bottom-12 flex items-center gap-3 rounded-full bg-black/60 px-4 py-2 backdrop-blur">
            <ZoomIn className="h-4 w-4 shrink-0 text-white" />
            <input
              type="range"
              aria-label="Zoom"
              min={caps.zoom ? caps.zoom.min : 1}
              max={caps.zoom ? caps.zoom.max : MAX_DIGITAL_ZOOM}
              step={caps.zoom ? caps.zoom.step : 0.1}
              value={caps.zoom ? zoom : digitalZoom}
              onChange={(e) =>
                caps.zoom ? onZoomChange(Number(e.target.value)) : setDigitalZoom(Number(e.target.value))
              }
              className="h-6 w-full accent-kiosk-accent"
            />
            <span className="w-14 shrink-0 text-right text-xs text-white">
              {(caps.zoom ? zoom : digitalZoom).toFixed(1)}×{caps.zoom ? "" : " crop"}
            </span>
          </div>
        )}

        {blurred && !capturing && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/80 px-6 text-center">
            <p className="text-sm text-white">The photo came out too blurred to read.</p>
            <p className="text-xs text-kiosk-muted">
              {blurred.settled
                ? "Move back a little and zoom in instead — the digits may be closer than this camera can focus — then hold still and capture again."
                : "This camera needs a moment to focus. Rest the phone against the door frame, tap the digits to focus, and wait for the ring to settle before capturing."}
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
      {variant === "odometer" ? (
        /**
         * One button, naming what this mode does.
         *
         * In live mode it records the number already on screen: no focus
         * wait, no burst, no second read — the answer is in hand, and the
         * frame is kept as evidence of the cluster it came from. It stays
         * visible and disabled until frames agree, because a button that
         * appears only once a number settles gives the operator nothing to
         * aim at and no reason to keep holding the phone still.
         *
         * In photo mode it takes the picture and reads the guide box out of
         * it with the on-device model — the slower path, and the one that
         * survives a cluster the live reader cannot hold.
         */
        <div className="mx-auto flex w-full shrink-0 flex-col items-center gap-2 px-4">
          <button
            type="button"
            onClick={odoMode === "live" ? commitLive : capture}
            disabled={capturing || blurred !== null || (odoMode === "live" && !live.value)}
            className="w-full rounded-xl bg-kiosk-accent px-5 py-3.5 text-base font-semibold text-white active:scale-95 disabled:opacity-50"
          >
            {odoMode === "live"
              ? live.value
                ? `Record ${live.value.reading}`
                : "Record"
              : capturing
                ? "Processing…"
                : "Capture and read"}
          </button>
          <span className="text-[0.7rem] text-kiosk-muted">
            {odoMode === "live"
              ? "Reading as you aim — nothing is sent until you record"
              : "Takes a photo and reads only what is inside the box"}
          </span>
        </div>
      ) : (
        <button
          type="button"
          onClick={capture}
          aria-label="Capture"
          disabled={capturing || blurred !== null}
          className="mx-auto h-16 w-16 shrink-0 rounded-full border-4 border-kiosk-border bg-white active:scale-95 disabled:opacity-60"
        />
      )}
    </div>
  );
}
