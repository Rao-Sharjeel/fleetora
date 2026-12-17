/**
 * Frame selection and cropping for the odometer capture.
 *
 * Two problems this solves, both of which were quietly costing accuracy:
 *
 * 1. The dashed capture frame was decorative — `capture()` sent the whole
 *    video frame, so the OCR was handed an entire dashboard while being told
 *    (`--psm 7`) to expect a single line of text.
 * 2. A single frame grabbed on tap is a lottery: autofocus may still be
 *    hunting, or the operator's tap may shake the tablet. The QR path already
 *    samples the live feed continuously for exactly this reason.
 * 3. On a budget phone (the Galaxy A07 the gates actually use) autofocus takes
 *    well over a second to converge, and a burst fired on the tap returns six
 *    uniformly blurred frames. Picking the sharpest of six blurs still yields a
 *    blur, so the capture now *waits* for focus to converge — see
 *    `waitForFocusToSettle` — and measures whether what it got is readable at
 *    all rather than handing mush to the recogniser.
 */

/** How many frames to sample before picking the sharpest. */
export const BURST_FRAMES = 6;

/** Gap between burst frames (ms) — long enough for autofocus to move on. */
export const BURST_INTERVAL_MS = 90;

/**
 * Maps a rectangle drawn over a video element (in CSS pixels, relative to the
 * element) onto coordinates in the video's own pixel grid.
 *
 * The video is rendered with `object-fit: cover`, so it's scaled up until it
 * fills the element and the overflow is clipped — the visible region is a
 * centred sub-rectangle of the source, not the whole thing. Cropping without
 * accounting for that would grab the wrong part of the image.
 */
export function mapOverlayToVideoRect(
  video: HTMLVideoElement,
  overlay: { left: number; top: number; width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  const { videoWidth: vw, videoHeight: vh } = video;
  const boxW = video.clientWidth;
  const boxH = video.clientHeight;

  // `cover` scales by whichever axis needs the most magnification.
  const scale = Math.max(boxW / vw, boxH / vh);
  const displayedW = vw * scale;
  const displayedH = vh * scale;
  // Overflow is split evenly on both sides, so half of it is hidden each side.
  const offsetX = (displayedW - boxW) / 2;
  const offsetY = (displayedH - boxH) / 2;

  const x = (overlay.left + offsetX) / scale;
  const y = (overlay.top + offsetY) / scale;
  const width = overlay.width / scale;
  const height = overlay.height / scale;

  // Clamp so a rounding error near the edge can't produce an out-of-bounds crop.
  const clampedX = Math.max(0, Math.min(x, vw));
  const clampedY = Math.max(0, Math.min(y, vh));
  return {
    x: clampedX,
    y: clampedY,
    width: Math.max(1, Math.min(width, vw - clampedX)),
    height: Math.max(1, Math.min(height, vh - clampedY)),
  };
}

/**
 * Maps a rectangle in the preview stream's pixels onto a captured frame's.
 *
 * A `takePhoto()` still is not simply a bigger copy of the preview. The
 * preview is requested at 16:9 and a phone sensor is 4:3, so the still
 * typically has the taller field of view and the preview's content sits
 * vertically centred inside it. Scaling by the width ratio alone — which is
 * what this code used to do — therefore lands every mapped rectangle high by
 * half the difference: on a 1920x1080 preview against a 4032x3024 still, about
 * 180 preview pixels, which on a real cluster is almost exactly the gap from
 * the odometer up to the gauges above it.
 *
 * The assumption is that the preview's whole field of view is present in the
 * frame and centred — hence the smaller of the two scale factors. Where the
 * two share an aspect ratio this reduces to a plain scale with no offset,
 * which is the burst-frame case.
 */
export function mapPreviewRectToFrame(
  preview: { width: number; height: number },
  frame: { width: number; height: number },
  rect: { x: number; y: number; width: number; height: number },
): { x: number; y: number; width: number; height: number } | null {
  if (!preview.width || !preview.height || !frame.width || !frame.height) return null;
  const scale = Math.min(frame.width / preview.width, frame.height / preview.height);
  const offsetX = (frame.width - preview.width * scale) / 2;
  const offsetY = (frame.height - preview.height * scale) / 2;

  const x = Math.max(0, Math.min(rect.x * scale + offsetX, frame.width));
  const y = Math.max(0, Math.min(rect.y * scale + offsetY, frame.height));
  return {
    x,
    y,
    width: Math.max(0, Math.min(rect.width * scale, frame.width - x)),
    height: Math.max(0, Math.min(rect.height * scale, frame.height - y)),
  };
}

/** Draws a region of the video into a new canvas at source resolution. */
export function cropVideoToCanvas(
  video: HTMLVideoElement,
  rect: { x: number; y: number; width: number; height: number },
): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(rect.width);
  canvas.height = Math.round(rect.height);
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.drawImage(
      video,
      rect.x,
      rect.y,
      rect.width,
      rect.height,
      0,
      0,
      canvas.width,
      canvas.height,
    );
  }
  return canvas;
}

/**
 * A crop drawn straight into a small canvas, for the focus sampler.
 *
 * The settle loop below runs every ~110ms on a phone whose CPU is the reason
 * this code exists, and a full-resolution crop per sample would make the wait
 * it is trying to shorten worse. Sharpness ranking survives the downscale, so
 * sampling works at preview-thumbnail size.
 */
export function cropVideoToSmallCanvas(
  video: HTMLVideoElement,
  rect: { x: number; y: number; width: number; height: number },
  maxWidth = 320,
): HTMLCanvasElement {
  const scale = Math.min(1, maxWidth / Math.max(1, rect.width));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(rect.width * scale));
  canvas.height = Math.max(1, Math.round(rect.height * scale));
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx?.drawImage(video, rect.x, rect.y, rect.width, rect.height, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/**
 * Raw and contrast-normalised sharpness for one image.
 *
 * Both come from the variance of the luminance Laplacian: a blurred photo has
 * gentle transitions between neighbouring pixels, so the gradient stays small
 * and its variance is low, while a crisp one has hard edges at every digit
 * boundary, which spreads the gradient out.
 *
 * `laplacian` is that variance as-is. It is only ever meaningful *between
 * frames of the same scene* — it scales with how much contrast the scene has,
 * so a sharp photo of a dim cluster can score below a blurred photo of a
 * sunlit one. That is all a burst needs, since every frame is the same scene.
 *
 * `normalised` divides it by the luminance variance, which cancels that
 * scaling almost exactly: on synthetic digit bands, dropping the contrast to
 * 35% moved `laplacian` by 8x and `normalised` not at all (0.9801 both times).
 * That makes it comparable across scenes and devices, which is what an
 * absolute "is this readable" judgement needs — see `FOCUS_FLOOR`.
 */
export function focusMetrics(canvas: HTMLCanvasElement): { laplacian: number; normalised: number } {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx || canvas.width < 3 || canvas.height < 3) return { laplacian: 0, normalised: 0 };

  // Score a downscaled copy: sharpness ranking is preserved, and this keeps a
  // 6-frame burst from stalling the tablet on full-resolution pixel loops.
  const w = Math.min(canvas.width, 320);
  const h = Math.max(1, Math.round((canvas.height / canvas.width) * w));
  const scratch = document.createElement("canvas");
  scratch.width = w;
  scratch.height = h;
  const sctx = scratch.getContext("2d", { willReadFrequently: true });
  if (!sctx) return { laplacian: 0, normalised: 0 };
  sctx.drawImage(canvas, 0, 0, w, h);

  const { data } = sctx.getImageData(0, 0, w, h);
  const gray = new Float32Array(w * h);
  let graySum = 0;
  let graySumSq = 0;
  for (let i = 0; i < gray.length; i++) {
    const p = i * 4;
    const v = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    gray[i] = v;
    graySum += v;
    graySumSq += v * v;
  }
  const grayVar = graySumSq / gray.length - (graySum / gray.length) ** 2;

  let sum = 0;
  let sumSq = 0;
  let count = 0;
  // 4-neighbour Laplacian: how much each pixel differs from its surroundings.
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const lap = gray[i - 1] + gray[i + 1] + gray[i - w] + gray[i + w] - 4 * gray[i];
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  if (count === 0) return { laplacian: 0, normalised: 0 };
  const mean = sum / count;
  const laplacian = sumSq / count - mean * mean;
  // A flat grey frame has no contrast to normalise against; calling that
  // "sharp" because the divisor is tiny is exactly backwards.
  return { laplacian, normalised: grayVar < 1 ? 0 : laplacian / grayVar };
}

/** Sharpness for ranking frames of one scene against each other. */
export function sharpnessScore(canvas: HTMLCanvasElement): number {
  return focusMetrics(canvas).laplacian;
}

/**
 * Below this normalised score, there are no resolvable edges left in the crop
 * and the recogniser has nothing to work with.
 *
 * Set deliberately low. On synthetic digit bands this is around 12 passes of a
 * 3x3 box blur — thoroughly unreadable — while a focused band scores 0.1 to
 * 1.0, two orders of magnitude clear of it. Sensor noise on a cheap phone adds
 * high-frequency detail and so pushes real frames *up*, which makes a low
 * floor the safe direction to be wrong in: it catches the frames that cannot
 * possibly read and waves through anything arguable. The operator can override
 * it regardless, so a miscalibration costs a tap, never the capture.
 */
export const FOCUS_FLOOR = 0.01;

/** How long to let autofocus converge before giving up on it (ms). */
export const FOCUS_SETTLE_TIMEOUT_MS = 2600;

/** Gap between focus samples while waiting (ms). */
export const FOCUS_SAMPLE_INTERVAL_MS = 110;

/** Consecutive non-improving samples that count as "focus has stopped moving". */
const FOCUS_PLATEAU_SAMPLES = 3;

/** How much better a sample must be to count as focus still improving. */
const FOCUS_IMPROVEMENT_RATIO = 1.1;

/**
 * Whether a series of focus samples has stopped improving.
 *
 * Autofocus climbs: each sample is sharper than the last until the lens
 * reaches the right plane, then the score flattens (and often dips slightly as
 * the hunt overshoots and corrects). Waiting for that flattening is what makes
 * the capture track the lens rather than race it. The 10% band keeps sensor
 * noise and the operator's hand from reading as improvement forever.
 *
 * Pure, and separate from the sampling loop, so the policy can be exercised
 * without a camera.
 */
export function focusHasSettled(
  scores: number[],
  plateau = FOCUS_PLATEAU_SAMPLES,
  improvement = FOCUS_IMPROVEMENT_RATIO,
): boolean {
  if (scores.length < plateau + 1) return false;
  const recent = scores.slice(-plateau);
  const bestBefore = Math.max(...scores.slice(0, -plateau));
  // A scene with no detail at all never "improves", and would otherwise be
  // declared settled on the strength of three equally blank samples.
  if (bestBefore <= 0) return false;
  return !recent.some((score) => score > bestBefore * improvement);
}

export interface FocusWait {
  /** Whether focus actually plateaued, rather than the deadline arriving. */
  settled: boolean;
  /** Best normalised score seen while waiting. */
  best: number;
  /** Every sample, oldest first — the capture logs these on a failed read. */
  scores: number[];
}

/**
 * Waits for the camera to bring `getRect` into focus.
 *
 * This is the fix for the gate phones: `takePhoto()` and a preview burst both
 * return whatever the sensor has *now*, and on a slow-focusing phone that is a
 * frame from the middle of the hunt. Sampling the live preview until the
 * sharpness stops climbing costs under a second on a phone that focuses
 * quickly and buys a readable frame on one that doesn't.
 *
 * Works whether or not the device exposes any focus control: with
 * `single-shot` the caller triggers a refocus first and this watches it land;
 * with nothing at all, continuous autofocus is converging anyway and this
 * waits for the same plateau.
 */
export async function waitForFocusToSettle(
  video: HTMLVideoElement,
  getRect: () => { x: number; y: number; width: number; height: number },
  options: {
    timeoutMs?: number;
    intervalMs?: number;
    /** Checked between samples, so a cancelled capture stops sampling. */
    isCancelled?: () => boolean;
  } = {},
): Promise<FocusWait> {
  const timeoutMs = options.timeoutMs ?? FOCUS_SETTLE_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? FOCUS_SAMPLE_INTERVAL_MS;
  const deadline = Date.now() + timeoutMs;
  const scores: number[] = [];

  while (Date.now() < deadline) {
    if (options.isCancelled?.() || video.videoWidth === 0) break;
    scores.push(focusMetrics(cropVideoToSmallCanvas(video, getRect())).normalised);
    if (focusHasSettled(scores)) {
      return { settled: true, best: Math.max(...scores), scores };
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  return { settled: false, best: scores.length ? Math.max(...scores) : 0, scores };
}

/**
 * Grabs several crops in quick succession and returns the sharpest, so a frame
 * caught mid-autofocus or during the tap's wobble doesn't decide the reading.
 */
export async function captureSharpestCrop(
  video: HTMLVideoElement,
  getRect: () => { x: number; y: number; width: number; height: number },
  frames = BURST_FRAMES,
  intervalMs = BURST_INTERVAL_MS,
): Promise<HTMLCanvasElement | null> {
  let best: HTMLCanvasElement | null = null;
  let bestScore = -Infinity;

  for (let i = 0; i < frames; i++) {
    if (video.videoWidth === 0) break;
    const canvas = cropVideoToCanvas(video, getRect());
    const score = sharpnessScore(canvas);
    if (score > bestScore) {
      bestScore = score;
      best = canvas;
    }
    if (i < frames - 1) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  }
  return best;
}

/**
 * A still at the camera's *photo* resolution rather than the preview's.
 *
 * The preview stream is typically 1920x1080 even on a phone whose sensor will
 * produce 12 MP, and on a dashboard shot the odometer occupies a small part of
 * the frame — so the digits survive as a few dozen pixels, get downscaled again
 * by the detector's 960px limit, and arrive at the recogniser as mush. A full
 * still gives the same digits several times the pixels.
 *
 * ImageCapture is Android Chrome only; everywhere else this returns null and
 * the caller falls back to the preview burst. takePhoto() also fails on some
 * devices that advertise it, which is why the whole thing is wrapped.
 */
const STILL_TIMEOUT_MS = 1500;

export async function captureStillFrame(track: MediaStreamTrack): Promise<HTMLCanvasElement | null> {
  const Ctor = (globalThis as { ImageCapture?: new (t: MediaStreamTrack) => { takePhoto: () => Promise<Blob> } })
    .ImageCapture;
  if (!Ctor) return null;
  try {
    // Some devices take a full autofocus/exposure cycle over this, or never
    // settle at all. The preview burst is a perfectly good capture, so a slow
    // shutter is not worth waiting out — the whole complaint being addressed
    // here is how long a reading takes.
    const blob = await Promise.race([
      new Ctor(track).takePhoto(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), STILL_TIMEOUT_MS)),
    ]);
    if (!blob) return null;
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    bitmap.close();
    // A still that came back smaller than the preview is no use — some devices
    // answer takePhoto() from the preview pipeline.
    return canvas.width >= 640 ? canvas : null;
  } catch {
    return null;
  }
}

/**
 * A JPEG data URL of a capture, bounded in size.
 *
 * The canvas handed to the OCR is now whatever the camera's photo pipeline
 * produced, which can be 12 MP. Encoding that straight to a data URL yields
 * several megabytes of base64 that is then held in session state and uploaded
 * as the odometer photo — so the stored copy is scaled down first. This is
 * evidence for a human looking at a disputed reading, not something the models
 * ever see again.
 */
export function toStoredJpeg(canvas: HTMLCanvasElement, maxEdge = 1600, quality = 0.9): string {
  const longest = Math.max(canvas.width, canvas.height);
  if (longest <= maxEdge) return canvas.toDataURL("image/jpeg", quality);
  const scale = maxEdge / longest;
  const out = document.createElement("canvas");
  out.width = Math.round(canvas.width * scale);
  out.height = Math.round(canvas.height * scale);
  const ctx = out.getContext("2d");
  if (!ctx) return canvas.toDataURL("image/jpeg", quality);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(canvas, 0, 0, out.width, out.height);
  return out.toDataURL("image/jpeg", quality);
}

/**
 * A JPEG of just the digits, at the pixels the sensor actually captured.
 *
 * This is the payload for a *reader*, and it is a different thing from
 * `toStoredJpeg` above, which produces evidence for a human. The distinction
 * matters because of how these photos get taken: a steering wheel stops the
 * phone getting near the cluster, so the odometer occupies a small part of a
 * wide frame. Scaling that whole frame to 1600px — which is right for a stored
 * copy, where the subject is "what did the camera see" — takes digits that
 * were 60px across and leaves 24px of mush. Nothing reads that, on-device or
 * in a datacentre.
 *
 * So: crop to the guide box first, at source resolution, and only then bound
 * the result. The same order `readOdometerOnDevice` uses, and for the same
 * reason. A cluster photographed from arm's length yields a crop well under
 * the limit, which travels untouched — the digits arrive at whatever size the
 * sensor managed, which is the most that can be asked of it.
 *
 * `region` is in `canvas`'s own pixels (CaptureInfo.region). With none, this
 * falls back to the bounded whole frame, because a reader given a dashboard is
 * still better off than one given nothing.
 */
export function toReaderJpeg(
  canvas: HTMLCanvasElement,
  region: { x: number; y: number; width: number; height: number } | null,
  maxEdge = READER_MAX_EDGE,
  quality = 0.92,
): string {
  const source = region ? cropWithPadding(canvas, region) : canvas;
  const longest = Math.max(source.width, source.height);
  // Never upscaled. Interpolation invents no detail, and it would cost upload
  // bytes and image tokens to say the same thing less sharply.
  if (longest <= maxEdge) return source.toDataURL("image/jpeg", quality);

  const scale = maxEdge / longest;
  const out = document.createElement("canvas");
  out.width = Math.round(source.width * scale);
  out.height = Math.round(source.height * scale);
  const ctx = out.getContext("2d");
  if (!ctx) return source.toDataURL("image/jpeg", quality);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, out.width, out.height);
  return out.toDataURL("image/jpeg", quality);
}

/**
 * Longest edge of a reader payload.
 *
 * Above roughly this, a vision model's own preprocessing scales the image down
 * again, so the extra pixels buy nothing and are paid for twice — in upload
 * time from a phone on gate wifi, and in image tokens.
 */
export const READER_MAX_EDGE = 1568;

/**
 * Margin added around the guide box, as a fraction of its size per side.
 *
 * The box is aimed by a person holding a phone at a windscreen, and one that
 * clips a leading digit is the expensive kind of wrong: `376785` for `316785`
 * is a plausible number nothing downstream can catch. The eval set has exactly
 * that failure from a box that shaved the glyphs. Padding is cheap insurance —
 * a little cluster around the digits costs a few tokens and gives the reader
 * the context to see where the number starts and ends.
 */
const REGION_PADDING = 0.18;

function cropWithPadding(
  canvas: HTMLCanvasElement,
  region: { x: number; y: number; width: number; height: number },
): HTMLCanvasElement {
  const padX = region.width * REGION_PADDING;
  const padY = region.height * REGION_PADDING;
  const x = Math.max(0, Math.round(region.x - padX));
  const y = Math.max(0, Math.round(region.y - padY));
  const width = Math.min(canvas.width - x, Math.round(region.width + padX * 2));
  const height = Math.min(canvas.height - y, Math.round(region.height + padY * 2));
  if (width < 1 || height < 1) return canvas;

  const out = document.createElement("canvas");
  out.width = width;
  out.height = height;
  const ctx = out.getContext("2d");
  if (!ctx) return canvas;
  ctx.drawImage(canvas, x, y, width, height, 0, 0, width, height);
  return out;
}

/**
 * The CSS transform that makes a region of the video fill its container.
 *
 * The camera's own zoom magnifies about the sensor centre, so zooming in on an
 * odometer sitting bottom-right of the cluster pushes it out of frame
 * entirely. Transforming the preview instead magnifies wherever the digits
 * actually are. The capture still crops from the full-resolution frame, so
 * this only changes what the operator sees, never what the reader is given.
 *
 * `region` is in the video's own pixels. Returns the `transform` and
 * `transformOrigin` for the <video>, or null when there is nothing to do.
 */
export function regionZoomTransform(
  video: HTMLVideoElement,
  region: { x: number; y: number; width: number; height: number },
  maxScale = 6,
): { transform: string; transformOrigin: string } | null {
  const boxW = video.clientWidth;
  const boxH = video.clientHeight;
  const { videoWidth: vw, videoHeight: vh } = video;
  if (!boxW || !boxH || !vw || !vh || region.width < 1 || region.height < 1) return null;

  // object-fit: cover — the same mapping mapOverlayToVideoRect inverts.
  const cover = Math.max(boxW / vw, boxH / vh);
  const offsetX = (vw * cover - boxW) / 2;
  const offsetY = (vh * cover - boxH) / 2;

  // How much further to magnify so the region fills the container, with a
  // little margin so the digits are not flush against the edges.
  const scale = Math.min(maxScale, Math.max(1, Math.min(boxW / (region.width * cover), boxH / (region.height * cover)) * 0.85));

  const centreX = (region.x + region.width / 2) * cover - offsetX;
  const centreY = (region.y + region.height / 2) * cover - offsetY;
  const tx = boxW / 2 - centreX * scale;
  const ty = boxH / 2 - centreY * scale;

  return { transform: `translate(${tx}px, ${ty}px) scale(${scale})`, transformOrigin: "0 0" };
}

/**
 * How much of a still the preview's field of view actually covers, measured
 * rather than assumed.
 *
 * `mapPreviewRectToFrame` above assumes the preview's whole field of view is
 * present in the still and centred, and derives the scale from the two frames'
 * dimensions. That is right for a 16:9 preview cropped from one sensor's 4:3
 * output, which is the common case and the case it was written for. It is
 * wrong whenever the still comes from a *different lens* than the preview —
 * and on a phone with several rear cameras that is not exotic. Chrome exposes
 * each physical lens as its own device and, on some builds, a logical
 * multi-camera that switches between them on its own; `facingMode:
 * "environment"` picks whichever it prefers, and `takePhoto()` is not obliged
 * to answer from the same one the preview is running on.
 *
 * When it does not, nothing about the two frames' pixel dimensions reveals it.
 * An ultra-wide still and a main-lens still of the same scene are both 4032
 * wide; what differs is how much world is inside them. The guide box is placed
 * as a fraction of the frame, so mapping it by dimensions lands it on a
 * different part of the dashboard — and a crop of the wrong part of the
 * dashboard is indistinguishable, downstream, from a reader that failed. This
 * was reported from a gate phone as exactly that: the preview and the still
 * "look like different cameras".
 *
 * So measure it. Both frames show the same scene a moment apart, so the
 * coverage can be recovered by trying candidate fractions of the still and
 * keeping whichever one correlates best with the preview. Thumbnail
 * resolution is plenty — this is recovering one number, not registering an
 * image — which keeps the whole search cheaper than a single focus sample.
 *
 * Returns null when there is nothing to measure against: a blank or
 * featureless preview has no structure to correlate, and a confident answer
 * from one would be noise dressed as a measurement.
 */

/** Thumbnail width the correlation runs at. */
const ALIGN_THUMB_WIDTH = 64;

/** Coverage fractions tried, coarse then refined around the winner. */
const ALIGN_COARSE_STEP = 0.05;
const ALIGN_MIN_COVERAGE = 0.3;

/**
 * Below this correlation the still is not trusted at all.
 *
 * Not a tuning knob so much as a floor on "these two pictures are of the same
 * thing". Same lens, a tenth of a second apart, lands well above it even
 * handheld; the cases that fall below are a still that came back black, one
 * taken while the phone was being moved, and a scene with no structure to
 * match. All three are reasons to prefer the preview burst, which is the
 * frame guaranteed to be of the live scene.
 */
export const STILL_ALIGNMENT_FLOOR = 0.45;

/** Below this luminance variance the preview has no structure to match. */
const ALIGN_MIN_VARIANCE = 25;

export interface StillAlignment {
  /** Fraction of the still's width the preview's field of view spans. */
  coverage: number;
  /** Normalised correlation at that coverage, -1 to 1. */
  correlation: number;
  /** What the dimensions alone would have predicted. */
  expectedCoverage: number;
  /** Whether the measurement agrees with that prediction. */
  asExpected: boolean;
  /** Whether the still can be trusted to be the scene the preview showed. */
  trustworthy: boolean;
}

/** Zero-mean, unit-variance luminance thumbnail, or null if featureless. */
function alignThumb(
  source: HTMLCanvasElement | HTMLVideoElement,
  sx: number, sy: number, sw: number, sh: number,
  width: number, height: number,
): Float32Array | null {
  const scratch = document.createElement("canvas");
  scratch.width = width;
  scratch.height = height;
  const ctx = scratch.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, width, height);
  const { data } = ctx.getImageData(0, 0, width, height);

  const out = new Float32Array(width * height);
  let sum = 0;
  for (let i = 0; i < out.length; i++) {
    const p = i * 4;
    const v = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    out[i] = v;
    sum += v;
  }
  const mean = sum / out.length;
  let variance = 0;
  for (let i = 0; i < out.length; i++) {
    out[i] -= mean;
    variance += out[i] * out[i];
  }
  variance /= out.length;
  if (variance < ALIGN_MIN_VARIANCE) return null;
  const sd = Math.sqrt(variance);
  for (let i = 0; i < out.length; i++) out[i] /= sd;
  return out;
}

function correlate(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum / a.length;
}

export function measureStillAlignment(
  preview: HTMLCanvasElement | HTMLVideoElement,
  still: HTMLCanvasElement,
): StillAlignment | null {
  const pw = "videoWidth" in preview ? preview.videoWidth : preview.width;
  const ph = "videoHeight" in preview ? preview.videoHeight : preview.height;
  if (!pw || !ph || !still.width || !still.height) return null;

  const tw = ALIGN_THUMB_WIDTH;
  const th = Math.max(8, Math.round((ph / pw) * tw));
  const previewThumb = alignThumb(preview, 0, 0, pw, ph, tw, th);
  if (!previewThumb) return null;

  // What the old dimension-only assumption would say: the preview's field of
  // view scaled until it fits inside the still, centred.
  const fit = Math.min(still.width / pw, still.height / ph);
  const expectedCoverage = (pw * fit) / still.width;

  const score = (coverage: number): number => {
    const w = still.width * coverage;
    const h = w * (ph / pw);
    if (w < 16 || h < 16 || h > still.height) return -1;
    const thumb = alignThumb(
      still, (still.width - w) / 2, (still.height - h) / 2, w, h, tw, th,
    );
    return thumb ? correlate(previewThumb, thumb) : -1;
  };

  // Coarse sweep, then a finer one around the winner. A single fine sweep
  // would cost four times as much to tell us the same thing.
  let best = { coverage: expectedCoverage, correlation: score(expectedCoverage) };
  for (let c = ALIGN_MIN_COVERAGE; c <= 1.0001; c += ALIGN_COARSE_STEP) {
    const correlation = score(c);
    if (correlation > best.correlation) best = { coverage: c, correlation };
  }
  for (let d = -ALIGN_COARSE_STEP; d <= ALIGN_COARSE_STEP; d += ALIGN_COARSE_STEP / 4) {
    const c = best.coverage + d;
    if (c < ALIGN_MIN_COVERAGE || c > 1.0001) continue;
    const correlation = score(c);
    if (correlation > best.correlation) best = { coverage: c, correlation };
  }

  return {
    coverage: best.coverage,
    correlation: best.correlation,
    expectedCoverage,
    asExpected: Math.abs(best.coverage - expectedCoverage) <= 0.06,
    trustworthy: best.correlation >= STILL_ALIGNMENT_FLOOR,
  };
}

/**
 * `mapPreviewRectToFrame` with the coverage supplied rather than assumed.
 *
 * With `coverage` from `measureStillAlignment`, this maps the guide box onto a
 * still whose field of view is not the preview's — the different-lens case the
 * dimension-only version cannot see. Passing the expected coverage reproduces
 * that version exactly.
 */
export function mapPreviewRectByCoverage(
  preview: { width: number; height: number },
  frame: { width: number; height: number },
  rect: { x: number; y: number; width: number; height: number },
  coverage: number,
): { x: number; y: number; width: number; height: number } | null {
  if (!preview.width || !preview.height || !frame.width || !frame.height) return null;
  const scale = (frame.width * coverage) / preview.width;
  const offsetX = (frame.width - preview.width * scale) / 2;
  const offsetY = (frame.height - preview.height * scale) / 2;
  const x = Math.max(0, Math.min(rect.x * scale + offsetX, frame.width));
  const y = Math.max(0, Math.min(rect.y * scale + offsetY, frame.height));
  return {
    x,
    y,
    width: Math.max(0, Math.min(rect.width * scale, frame.width - x)),
    height: Math.max(0, Math.min(rect.height * scale, frame.height - y)),
  };
}
