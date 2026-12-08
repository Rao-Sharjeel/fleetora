/**
 * Odometer lab — measures live detection on a real gate phone.
 *
 * The simulation in tools/odometer-sim established, on shrunken sample photos,
 * that the reader starves at a steering-wheel standoff because the guide box
 * is enormous in pixels rather than because the digits are small: the detector
 * squashes a 2419px-wide box crop to 960 and a 12px digit becomes 4.8px. It
 * also suggested the fix — detect on the preview's guide-box crop, where the
 * digits keep most of their height, then crop the full-resolution still to
 * whatever that found. Two numbers in that work were not measured but scaled
 * from a laptop, and both decide whether the feature is buildable:
 *
 *   1. the per-frame detection cost on phone silicon, and
 *   2. whether a lock holds while someone holds a phone past a steering wheel.
 *
 * This page measures both, and reads the same capture two ways — cropped to
 * the lock, and cropped to the guide box as the kiosk does today — so the
 * comparison is visible side by side on the actual cluster rather than
 * inferred from eight sample photos.
 */
import {
  readOdometerOnDevice, readCapabilities, setZoom, focusMetrics,
  type OnDeviceOdometerReading,
} from "@fleetora/kiosk-core";
import type { TextBox } from "@fleetora/kiosk-core/detect";
import type { DetectResponse } from "./detect-worker";

/** The guide box, as camera-view.tsx draws it by default. */
const GUIDE_BOX = { x: 0.2, y: 0.3, width: 0.6, height: 0.4 };

/** A lock must survive this many consecutive frames before it is offered.
 *  One good frame is luck; the question is whether it holds while a hand
 *  shakes. */
const STABLE_FRAMES = 3;

/** How far a box centre may move between frames and still count as the same
 *  lock, as a fraction of the frame's smaller edge. */
const STABLE_TOLERANCE = 0.04;

const video = document.getElementById("video") as HTMLVideoElement;
const overlay = document.getElementById("overlay") as HTMLCanvasElement;
const statsEl = document.getElementById("stats")!;
const resultsEl = document.getElementById("results")!;
const logEl = document.getElementById("log")!;
const captureBtn = document.getElementById("capture") as HTMLButtonElement;
const pauseBtn = document.getElementById("pause") as HTMLButtonElement;
const retryBtn = document.getElementById("retry") as HTMLButtonElement;
const zoomEl = document.getElementById("zoom") as HTMLInputElement;
const zoomVal = document.getElementById("zoomv")!;

function log(line: string): void {
  logEl.textContent = `${new Date().toLocaleTimeString()}  ${line}\n${logEl.textContent}`;
}

function canvasOf(width: number, height: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(width));
  c.height = Math.max(1, Math.round(height));
  return c;
}

function ctxOf(c: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  return ctx;
}

interface Region { x: number; y: number; width: number; height: number }

/** The guide box in the pixels of whatever frame is passed in. */
function guideBoxIn(width: number, height: number): Region {
  return {
    x: width * GUIDE_BOX.x, y: height * GUIDE_BOX.y,
    width: width * GUIDE_BOX.width, height: height * GUIDE_BOX.height,
  };
}

/**
 * Pads and crops, the way the reader's own crop variants do.
 *
 * PP-OCR's boxes hug the glyphs, and a crop that shaves them produced the
 * known 376785-for-316785 — a wrong value *higher* than the truth, which the
 * last-odometer filter would have waved through. The padding is not
 * generosity.
 */
function cropWithPadding(source: HTMLCanvasElement, region: Region): HTMLCanvasElement {
  const padX = region.width * 0.06;
  const padY = region.height * 0.4;
  const x = Math.max(0, region.x - padX);
  const y = Math.max(0, region.y - padY);
  const w = Math.min(source.width - x, region.width + padX * 2);
  const h = Math.min(source.height - y, region.height + padY * 2);
  const c = canvasOf(w, h);
  ctxOf(c).drawImage(source, x, y, w, h, 0, 0, c.width, c.height);
  return c;
}

/**
 * How odometer-shaped a box is, and whether it sits in the guide box.
 *
 * Deliberately weaker than the harness's test, which compared against a known
 * answer — impossible on a real cluster. This is what a shipping version could
 * actually use: a short wide run of the right rough size, inside the box the
 * operator aimed. The guide box has stopped being the crop and become the
 * filter, which is what kept the Chevrolet "2040" out.
 */
function scoreLock(box: TextBox, frame: Region): number | null {
  const width = box.x2 - box.x1;
  const height = box.y2 - box.y1;
  if (height <= 0 || width <= 0) return null;
  const centreX = (box.x1 + box.x2) / 2;
  const centreY = (box.y1 + box.y2) / 2;
  const inside =
    centreX >= frame.x && centreX <= frame.x + frame.width &&
    centreY >= frame.y && centreY <= frame.y + frame.height;
  if (!inside) return null;
  const aspect = width / height;
  if (aspect < 1.5 || aspect > 12) return null;
  // Same shape preference as the reader's private rankBoxes: peaks near 4:1.
  const aspectFit = 1 / (1 + Math.abs(Math.log(aspect / 4)));
  return aspectFit * Math.sqrt(width * height) * box.score;
}

// --- camera ----------------------------------------------------------------

let track: MediaStreamTrack | null = null;
let imageCapture: ImageCapture | null = null;

async function startCamera(): Promise<void> {
  // The kiosk's own constraints, so the preview measured here is the preview
  // the gate gets — including the 1920x1080 ideal, which is what the still
  // falls back to when ImageCapture is missing.
  const stream = await navigator.mediaDevices.getUserMedia({
    video: {
      facingMode: "environment",
      width: { ideal: 1920 },
      height: { ideal: 1080 },
      advanced: [{ focusMode: "continuous" } as MediaTrackConstraintSet],
    },
    audio: false,
  });
  video.srcObject = stream;
  await video.play();
  track = stream.getVideoTracks()[0] ?? null;

  if (track && "ImageCapture" in window) {
    try {
      imageCapture = new ImageCapture(track);
    } catch (err) {
      log(`ImageCapture unavailable: ${String(err)}`);
    }
  }

  const caps = readCapabilities(track);
  if (caps.zoom && track) {
    zoomEl.disabled = false;
    zoomEl.min = String(caps.zoom.min);
    zoomEl.max = String(caps.zoom.max);
    zoomEl.step = String(caps.zoom.step || 0.1);
    zoomEl.value = String(track.getSettings().zoom ?? caps.zoom.min);
    zoomVal.textContent = `${Number(zoomEl.value).toFixed(1)}x`;
    zoomEl.oninput = () => {
      zoomVal.textContent = `${Number(zoomEl.value).toFixed(1)}x`;
      void setZoom(track!, Number(zoomEl.value));
    };
  } else {
    zoomVal.textContent = "no hardware zoom";
  }
  log(`camera ${video.videoWidth}x${video.videoHeight}, ImageCapture ${imageCapture ? "yes" : "no"}, zoom ${caps.zoom ? `${caps.zoom.min}-${caps.zoom.max}` : "none"}`);
}

// --- detection loop --------------------------------------------------------

const worker = new Worker(new URL("./detect-worker.ts", import.meta.url), { type: "module" });

let busy = false;
let paused = false;
let seq = 0;
let lastBoxes: TextBox[] = [];
let lock: TextBox | null = null;
let stableCount = 0;
let frames = 0;
const timings: number[] = [];

worker.onmessage = (event: MessageEvent<DetectResponse>) => {
  busy = false;
  frames++;
  const { boxes, ms, error } = event.data;
  if (error) { log(`detect error: ${error}`); return; }
  timings.push(ms);
  if (timings.length > 30) timings.shift();
  lastBoxes = boxes;

  const frame = guideBoxIn(video.videoWidth, video.videoHeight);
  let best: TextBox | null = null;
  let bestScore = -Infinity;
  for (const box of boxes) {
    const score = scoreLock(box, frame);
    if (score !== null && score > bestScore) { bestScore = score; best = box; }
  }

  // Stability: the same thing, in roughly the same place, several frames running.
  const tolerance = Math.min(video.videoWidth, video.videoHeight) * STABLE_TOLERANCE;
  if (best && lock) {
    const moved = Math.hypot(
      (best.x1 + best.x2) / 2 - (lock.x1 + lock.x2) / 2,
      (best.y1 + best.y2) / 2 - (lock.y1 + lock.y2) / 2,
    );
    stableCount = moved <= tolerance ? stableCount + 1 : 1;
  } else {
    stableCount = best ? 1 : 0;
  }
  lock = best;
  captureBtn.disabled = false;
};

function pump(): void {
  requestAnimationFrame(pump);
  draw();
  if (busy || paused || !video.videoWidth) return;
  busy = true;

  // Only the guide box goes to the detector, at the preview's native scale.
  // This is the finding the simulation turned up: it is both sharper and
  // cheaper than sending the whole preview, because DETECT_LIMIT=960 halves a
  // 1920-wide frame but barely touches a 1152-wide crop.
  const box = guideBoxIn(video.videoWidth, video.videoHeight);
  const crop = canvasOf(box.width, box.height);
  ctxOf(crop).drawImage(video, box.x, box.y, box.width, box.height, 0, 0, crop.width, crop.height);
  void createImageBitmap(crop).then((bitmap) => {
    worker.postMessage({ bitmap, offset: { x: box.x, y: box.y }, seq: seq++ }, [bitmap]);
  });
}

function draw(): void {
  if (!video.videoWidth) return;
  if (overlay.width !== video.videoWidth) {
    overlay.width = video.videoWidth;
    overlay.height = video.videoHeight;
  }
  const ctx = overlay.getContext("2d")!;
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  const edge = Math.max(2, overlay.width / 400);

  const box = guideBoxIn(overlay.width, overlay.height);
  ctx.strokeStyle = "rgba(255,255,255,0.45)";
  ctx.lineWidth = edge;
  ctx.setLineDash([edge * 4, edge * 4]);
  ctx.strokeRect(box.x, box.y, box.width, box.height);
  ctx.setLineDash([]);

  for (const b of lastBoxes) {
    if (b === lock) continue;
    ctx.strokeStyle = "rgba(138,180,255,0.5)";
    ctx.lineWidth = edge * 0.7;
    ctx.strokeRect(b.x1, b.y1, b.x2 - b.x1, b.y2 - b.y1);
  }
  if (lock) {
    const held = stableCount >= STABLE_FRAMES;
    ctx.strokeStyle = held ? "#4ade80" : "#fbbf24";
    ctx.lineWidth = edge * 1.6;
    ctx.strokeRect(lock.x1, lock.y1, lock.x2 - lock.x1, lock.y2 - lock.y1);
  }
  paintStats();
}

function paintStats(): void {
  const median = timings.length
    ? [...timings].sort((a, b) => a - b)[Math.floor(timings.length / 2)]
    : 0;
  const digitPx = lock ? lock.y2 - lock.y1 : 0;
  const box = guideBoxIn(video.videoWidth || 1, video.videoHeight || 1);
  // What the detector actually saw, which is the number the simulation showed
  // explains every success and failure.
  const detGrid = digitPx * (960 / Math.max(box.width, box.height));
  const chips: Array<[string, string]> = [
    ["preview", `${video.videoWidth}x${video.videoHeight}`],
    ["detect", `${median.toFixed(0)}ms`],
    ["rate", median ? `${(1000 / median).toFixed(1)}/s` : "—"],
    ["frames", String(frames)],
    ["boxes", String(lastBoxes.length)],
    ["lock", lock ? `${(lock.x2 - lock.x1).toFixed(0)}x${digitPx.toFixed(0)}` : "none"],
    ["detGrid", lock ? `${detGrid.toFixed(1)}px` : "—"],
    ["stable", `${stableCount}${stableCount >= STABLE_FRAMES ? " ✓" : ""}`],
  ];
  statsEl.innerHTML = chips
    .map(([k, v]) => `<span class="stat">${k} <b>${v}</b></span>`)
    .join("");
}

// --- capture ---------------------------------------------------------------

/** The full-resolution still, the way frame-capture.ts gets it. */
async function grabStill(): Promise<HTMLCanvasElement> {
  if (imageCapture) {
    try {
      const blob = await imageCapture.takePhoto();
      const bitmap = await createImageBitmap(blob);
      const c = canvasOf(bitmap.width, bitmap.height);
      ctxOf(c).drawImage(bitmap, 0, 0);
      bitmap.close();
      return c;
    } catch (err) {
      log(`takePhoto failed, using the preview frame: ${String(err)}`);
    }
  }
  const c = canvasOf(video.videoWidth, video.videoHeight);
  ctxOf(c).drawImage(video, 0, 0);
  return c;
}

function describe(read: OnDeviceOdometerReading | null): string {
  if (!read) return `<span class="big bad">declined</span>`;
  if (read.belowLastOdometer) return `<span class="big warn">${read.reading}</span> below last`;
  const cls = read.confident ? "ok" : "warn";
  const flags = [
    read.confident ? "confident" : "needs confirming",
    read.missingTrailingDigit ? "mid-roll, last digit missing" : "",
    read.uncertainPositions.length ? `uncertain at ${read.uncertainPositions.join(",")}` : "",
  ].filter(Boolean);
  return `<span class="big ${cls}">${read.reading}</span><br>conf ${read.confidence.toFixed(2)} — ${flags.join("; ")}`;
}

async function readAndShow(
  title: string, still: HTMLCanvasElement, region: Region, note: string,
): Promise<void> {
  const crop = cropWithPadding(still, region);
  const card = document.createElement("div");
  card.className = "result";
  card.innerHTML = `<h3>${title}</h3><div>reading…</div>`;
  resultsEl.append(card);

  const started = performance.now();
  let read: OnDeviceOdometerReading | null = null;
  let failure = "";
  try {
    read = await readOdometerOnDevice(crop, {
      region: { x: 0, y: 0, width: crop.width, height: crop.height },
    });
  } catch (err) {
    failure = String(err);
  }
  const ms = performance.now() - started;
  const focus = focusMetrics(crop);
  card.innerHTML =
    `<h3>${title}</h3>` +
    `<div>${failure ? `<span class="bad">error: ${failure}</span>` : describe(read)}</div>` +
    `<div style="margin-top:6px;color:#94a3b8">crop ${crop.width}x${crop.height} — ` +
    `read ${ms.toFixed(0)}ms — sharpness ${focus.normalised.toFixed(3)} (lap ${focus.laplacian.toFixed(0)}) — ${note}</div>`;
  const img = document.createElement("img");
  img.src = crop.toDataURL("image/png");
  card.append(img);
}

captureBtn.onclick = async () => {
  captureBtn.disabled = true;
  paused = true;
  const held = lock;
  const heldStable = stableCount >= STABLE_FRAMES;
  resultsEl.replaceChildren();
  try {
    const still = await grabStill();
    const scale = still.width / video.videoWidth;
    log(`still ${still.width}x${still.height} (preview x${scale.toFixed(2)})`);

    // The proposed path: crop the still to what live detection locked onto.
    if (held) {
      await readAndShow(
        "locked crop (proposed)",
        still,
        { x: held.x1 * scale, y: held.y1 * scale,
          width: (held.x2 - held.x1) * scale, height: (held.y2 - held.y1) * scale },
        `digit ~${((held.y2 - held.y1) * scale).toFixed(0)}px in the still, lock ${heldStable ? "stable" : "UNSTABLE"}`,
      );
    } else {
      const card = document.createElement("div");
      card.className = "result";
      card.innerHTML = `<h3>locked crop (proposed)</h3><div class="bad">no lock — nothing to crop to</div>`;
      resultsEl.append(card);
    }

    // The path the kiosk ships today, for comparison on the same capture.
    const box = guideBoxIn(still.width, still.height);
    await readAndShow("guide-box crop (today)", still, box, "the whole box, as capture-odometer-page sends it");
  } catch (err) {
    log(`capture failed: ${String(err)}`);
  } finally {
    paused = false;
    captureBtn.disabled = false;
  }
};

pauseBtn.onclick = () => {
  paused = !paused;
  pauseBtn.textContent = paused ? "Resume detect" : "Pause detect";
};

/**
 * Starting the camera is retried by hand rather than assumed to work.
 *
 * getUserMedia fails transiently for reasons that have nothing to do with this
 * page — another app holding the camera, a permission prompt answered late,
 * the track dying when the phone is unlocked again. A diagnostic page that
 * shows a dead panel in those cases sends someone back to the office for no
 * reason, so the failure offers a way out.
 */
let pumping = false;

async function begin(): Promise<void> {
  retryBtn.disabled = true;
  statsEl.innerHTML = `<span class="stat">starting camera…</span>`;
  try {
    await startCamera();
    retryBtn.hidden = true;
    if (!pumping) { pumping = true; pump(); }
  } catch (err) {
    log(`camera failed: ${String(err)}`);
    statsEl.innerHTML = `<span class="stat bad">camera unavailable — ${String(err)}</span>`;
    retryBtn.hidden = false;
    retryBtn.disabled = false;
  }
}

retryBtn.onclick = () => { void begin(); };
void begin();
