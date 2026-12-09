/**
 * Odometer lab — a small guide box, read live.
 *
 * The box is deliberately small and odometer-shaped, and it is the crop: the
 * operator fills it with the digits, the box goes straight to the recogniser
 * every frame, and the number appears above it. No detection pass, no
 * whole-frame pass, no resize that shrinks the digits on the way in.
 *
 * That is the conclusion tools/odometer-sim reached. The reader never lacked
 * pixels at a steering-wheel standoff — at 12" a 12 MP still puts a digit on
 * ~62px, and a crop the digits fill reads correctly down to 12px. What starved
 * it was the old 60% x 40% box: DETECT_LIMIT=960 turned a 12px digit into
 * 4.8px for the detector, and the always-tried whole-frame crop turned it into
 * 0.5px for the recogniser. Across that sweep, tight crops produced 0 wrong
 * readings in 45 reads and the big box produced 8 in 90. A small box is the
 * cheapest way to make every read a tight one.
 *
 * What this page is for is the two things the simulation could only guess at,
 * because it ran on a laptop against eight shrunken photos:
 *
 *   - what a recogniser pass costs on real phone silicon, and
 *   - whether a number holds steady while someone reaches past a steering
 *     wheel, which is what the stabiliser exists to answer.
 *
 * The live number is an aiming aid and nothing more. Capture still runs
 * readOdometerOnDevice, with its crop variants and agreement checks, and that
 * is the only read that would ever be logged.
 */
import {
  readOdometerOnDevice, readCapabilities, setZoom, focusMetrics,
  type OnDeviceOdometerReading,
} from "@fleetora/kiosk-core";
import { Stabiliser } from "./stabilise";
import type { ReadRequest, ReadResponse } from "./read-worker";

/**
 * The box's shape. Six digits sit in a run about five times wider than tall,
 * and matching it means a box the operator can actually fill — a square box
 * over an odometer is mostly cluster, which is the problem being fixed.
 */
const BOX_ASPECT = 5;

/**
 * Box width as a fraction of the frame.
 *
 * 20% is not a guess. The recogniser's input is 48 rows tall with its width
 * floored at 320, so a 5:1 crop of *any* size arrives as 320x48 and what
 * survives is decided purely by how much of the box the digits occupy.
 * tools/odometer-sim --live measured it at a 12" standoff, ten jittered frames
 * a cell through this page's own Stabiliser:
 *
 *   box  8% (154px)  digits fill 73%   6 settled,  5 correct,  1 WRONG
 *   box 10% (192px)  digits fill 58%   6 settled,  5 correct,  1 WRONG
 *   box 14% (269px)  digits fill 42%   4 settled,  4 correct,  0 wrong
 *   box 20% (384px)  digits fill 29%   5 settled,  5 correct,  0 wrong
 *   box 28% (538px)  digits fill 21%   1 settled,  1 correct,  0 wrong
 *   box 45% (864px)  digits fill 13%   0 settled
 *
 * So there is a real optimum with a cliff on either side of it. Too wide and
 * the digits are a few pixels tall in the tensor and nothing settles at all.
 * Too tight and the crop shaves a leading digit — 316785 came back 176785 and
 * 6785 — which is the expensive failure, not the cheap one. 20% read every
 * sample it settled on and got none wrong.
 *
 * It stays adjustable because the optimum moves with standoff: at ~18" the
 * same sweep put 20% at 0 correct and 1 wrong while 8-10% read 4-5 correctly.
 * A fixed box therefore cannot be right at every distance, which is a finding
 * about the design rather than a gap in this page — it argues for a box the
 * operator can resize, or for leaning on the zoom slider to bring the digits
 * up to the box instead of sizing the box down to the digits.
 */
let boxWidthFraction = 0.2;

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
const sizeEl = document.getElementById("boxsize") as HTMLInputElement;
const sizeVal = document.getElementById("boxsizev")!;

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

/**
 * The guide box, centred, in the pixels of whatever frame is passed in.
 *
 * Centred rather than the old box's offset position because there is no longer
 * any reason to bias it: the operator aims the box at the digits, and a
 * centred box is the one a hand reaching past a steering wheel can place.
 */
function guideBoxIn(width: number, height: number): Region {
  const w = Math.min(width, width * boxWidthFraction);
  const h = Math.min(height * 0.6, w / BOX_ASPECT);
  return { x: (width - w) / 2, y: (height - h) / 2, width: w, height: h };
}

/**
 * Pads and crops, the way the reader's own crop variants do.
 *
 * PP-OCR's boxes hug the glyphs and a crop that shaves them produced the known
 * 376785-for-316785 — a wrong value *higher* than the truth, which the
 * last-odometer filter would have waved through. Here the box is the
 * operator's, not the detector's, so the padding guards against aiming
 * slightly tight rather than against the detector.
 */
function cropWithPadding(source: HTMLCanvasElement, region: Region, padY = 0.15): HTMLCanvasElement {
  const padX = region.width * 0.03;
  const padTop = region.height * padY;
  const x = Math.max(0, region.x - padX);
  const y = Math.max(0, region.y - padTop);
  const w = Math.min(source.width - x, region.width + padX * 2);
  const h = Math.min(source.height - y, region.height + padTop * 2);
  const c = canvasOf(w, h);
  ctxOf(c).drawImage(source, x, y, w, h, 0, 0, c.width, c.height);
  return c;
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
    zoomVal.textContent = "none";
  }
  log(`camera ${video.videoWidth}x${video.videoHeight}, ImageCapture ${imageCapture ? "yes" : "no"}, zoom ${caps.zoom ? `${caps.zoom.min}-${caps.zoom.max}` : "none"}`);
}

// --- live reading ----------------------------------------------------------

const worker = new Worker(new URL("./read-worker.ts", import.meta.url), { type: "module" });
const stabiliser = new Stabiliser();

let busy = false;
let paused = false;
let seq = 0;
let frames = 0;
let lastPass: ReadResponse | null = null;
const timings: number[] = [];

worker.onmessage = (event: MessageEvent<ReadResponse>) => {
  busy = false;
  frames++;
  const pass = event.data;
  if (pass.error) { log(`read error: ${pass.error}`); return; }
  lastPass = pass;
  timings.push(pass.ms);
  if (timings.length > 30) timings.shift();
  stabiliser.push(pass.reading, pass.confidence);
};

function pump(): void {
  requestAnimationFrame(pump);
  draw();
  if (busy || paused || !video.videoWidth) return;
  busy = true;

  // The box, at the preview's native scale, straight to the recogniser. No
  // downscale on the way in: a small box needs none, which is the entire
  // reason it is small.
  const box = guideBoxIn(video.videoWidth, video.videoHeight);
  const crop = canvasOf(box.width, box.height);
  ctxOf(crop).drawImage(video, box.x, box.y, box.width, box.height, 0, 0, crop.width, crop.height);
  void createImageBitmap(crop).then((bitmap) => {
    worker.postMessage({ bitmap, seq: seq++ } satisfies ReadRequest, [bitmap]);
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

  const box = guideBoxIn(overlay.width, overlay.height);
  const unit = overlay.width / 400;
  const stable = stabiliser.value();

  // Dim everything outside the box. It is the honest picture of what the
  // reader gets: the rest of the frame is not looked at.
  ctx.fillStyle = "rgba(6,10,20,0.55)";
  ctx.beginPath();
  ctx.rect(0, 0, overlay.width, overlay.height);
  ctx.rect(box.x, box.y, box.width, box.height);
  ctx.fill("evenodd");

  ctx.strokeStyle = stable ? "#4ade80" : "rgba(255,255,255,0.8)";
  ctx.lineWidth = unit * 1.4;
  ctx.strokeRect(box.x, box.y, box.width, box.height);

  // Corner ticks, so the box reads as something to fill rather than a frame
  // that happens to be drawn on the screen.
  const tick = Math.min(box.width, box.height) * 0.22;
  ctx.lineWidth = unit * 3;
  ctx.lineCap = "round";
  for (const [cx, cy, dx, dy] of [
    [box.x, box.y, 1, 1], [box.x + box.width, box.y, -1, 1],
    [box.x, box.y + box.height, 1, -1], [box.x + box.width, box.y + box.height, -1, -1],
  ]) {
    ctx.beginPath();
    ctx.moveTo(cx + dx * tick, cy);
    ctx.lineTo(cx, cy);
    ctx.lineTo(cx, cy + dy * tick);
    ctx.stroke();
  }

  drawReadout(ctx, box, unit, stable);
  paintStats();
}

/** The number, above the box. */
function drawReadout(
  ctx: CanvasRenderingContext2D, box: Region, unit: number,
  stable: ReturnType<Stabiliser["value"]>,
): void {
  const size = Math.max(box.height * 0.8, overlay.width * 0.045);
  ctx.font = `700 ${size}px ui-monospace, Menlo, monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";

  const text = stable ? stable.reading : "— — — — — —";
  const baseline = box.y - unit * 9;
  const metrics = ctx.measureText(text);
  const padX = unit * 6;
  const padY = unit * 4;

  ctx.fillStyle = stable ? "rgba(10,40,22,0.82)" : "rgba(6,10,20,0.7)";
  ctx.beginPath();
  ctx.roundRect(
    overlay.width / 2 - metrics.width / 2 - padX,
    baseline - size - padY,
    metrics.width + padX * 2,
    size + padY * 2,
    unit * 3,
  );
  ctx.fill();

  ctx.fillStyle = stable ? "#4ade80" : "rgba(255,255,255,0.5)";
  ctx.fillText(text, overlay.width / 2, baseline);

  if (stable) {
    // How much agreement is behind it, so a number that is merely winning a
    // noisy vote does not look as settled as one every frame agrees on.
    ctx.font = `600 ${size * 0.3}px ui-monospace, Menlo, monospace`;
    ctx.fillStyle = "rgba(209,250,229,0.85)";
    ctx.fillText(
      `${stable.agree}/${stable.of} frames agree · conf ${stable.confidence.toFixed(2)}`,
      overlay.width / 2,
      baseline + size * 0.42,
    );
  }
}

function paintStats(): void {
  const median = timings.length
    ? [...timings].sort((a, b) => a - b)[Math.floor(timings.length / 2)]
    : 0;
  const box = guideBoxIn(video.videoWidth || 1, video.videoHeight || 1);
  const chips: Array<[string, string]> = [
    ["preview", `${video.videoWidth}x${video.videoHeight}`],
    ["box", `${box.width.toFixed(0)}x${box.height.toFixed(0)}`],
    ["read", `${median.toFixed(0)}ms`],
    ["rate", median ? `${(1000 / median).toFixed(1)}/s` : "—"],
    ["frames", String(frames)],
    ["pass", lastPass?.reading || (lastPass ? `${lastPass.digits}d` : "—")],
    ["conf", lastPass?.confidence ? lastPass.confidence.toFixed(2) : "—"],
    ["weakest", lastPass?.weakest ? lastPass.weakest.toFixed(2) : "—"],
    ["rec input", lastPass ? `${lastPass.input.width}x${lastPass.input.height}` : "—"],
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

captureBtn.onclick = async () => {
  captureBtn.disabled = true;
  paused = true;
  const live = stabiliser.value();
  resultsEl.replaceChildren();

  const card = document.createElement("div");
  card.className = "result";
  card.innerHTML = `<h3>full reader on the box crop</h3><div>reading…</div>`;
  resultsEl.append(card);

  try {
    const still = await grabStill();
    const scale = still.width / video.videoWidth;
    const box = guideBoxIn(still.width, still.height);
    const crop = cropWithPadding(still, box);
    log(`still ${still.width}x${still.height} (preview x${scale.toFixed(2)}), box crop ${crop.width}x${crop.height}`);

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

    // Whether the live aid and the authoritative read agree is the single most
    // useful thing this page reports: a live number that is reliably right is
    // worth building on, and one that is confidently wrong is a reason not to
    // put it in front of an operator at all.
    const agreement = !live
      ? `<span class="warn">no live number was settled</span>`
      : read && read.reading === live.reading
        ? `<span class="ok">live readout agreed (${live.reading})</span>`
        : `<span class="bad">live said ${live.reading}, reader said ${read?.reading ?? "declined"}</span>`;

    card.innerHTML =
      `<h3>full reader on the box crop</h3>` +
      `<div>${failure ? `<span class="bad">error: ${failure}</span>` : describe(read)}</div>` +
      `<div style="margin-top:6px">${agreement}</div>` +
      `<div style="margin-top:4px;color:#94a3b8">crop ${crop.width}x${crop.height} — ` +
      `read ${ms.toFixed(0)}ms — sharpness ${focus.normalised.toFixed(3)} (lap ${focus.laplacian.toFixed(0)}) — ` +
      `digit height is the box height, ~${box.height.toFixed(0)}px in the still</div>`;
    const img = document.createElement("img");
    img.src = crop.toDataURL("image/png");
    card.append(img);
  } catch (err) {
    log(`capture failed: ${String(err)}`);
    card.innerHTML = `<h3>full reader on the box crop</h3><div class="bad">${String(err)}</div>`;
  } finally {
    paused = false;
    captureBtn.disabled = false;
  }
};

pauseBtn.onclick = () => {
  paused = !paused;
  pauseBtn.textContent = paused ? "Resume" : "Pause";
};

sizeEl.oninput = () => {
  boxWidthFraction = Number(sizeEl.value) / 100;
  sizeVal.textContent = `${sizeEl.value}%`;
  // The crop changed shape, so everything buffered was read from a different
  // image. Keeping it would let the old box's answer sit over the new one.
  stabiliser.reset();
  timings.length = 0;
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
    captureBtn.disabled = false;
    if (!pumping) { pumping = true; pump(); }
  } catch (err) {
    log(`camera failed: ${String(err)}`);
    statsEl.innerHTML = `<span class="stat bad">camera unavailable — ${String(err)}</span>`;
    retryBtn.hidden = false;
    retryBtn.disabled = false;
  }
}

retryBtn.onclick = () => { void begin(); };
sizeVal.textContent = `${Math.round(boxWidthFraction * 100)}%`;
sizeEl.value = String(Math.round(boxWidthFraction * 100));
void begin();
