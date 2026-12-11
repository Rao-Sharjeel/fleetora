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
  measureStillAlignment, mapPreviewRectByCoverage,
  type OnDeviceOdometerReading, type StillAlignment,
} from "@fleetora/kiosk-core";
import { Stabiliser, createLiveOdometerWorker } from "@fleetora/kiosk-core";
import type { ReadRequest, ReadResponse, WorkerMessage } from "@fleetora/kiosk-core";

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
const BOX_WIDTH_FRACTION = 0.2;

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
const resetBtn = document.getElementById("reset") as HTMLButtonElement;
const pointRow = document.getElementById("pointrow")!;
const pointLeft = document.getElementById("pointleft") as HTMLButtonElement;
const pointRight = document.getElementById("pointright") as HTMLButtonElement;
const pointNone = document.getElementById("pointnone") as HTMLButtonElement;
const pointVal = document.getElementById("pointval")!;
const camEl = document.getElementById("camera") as HTMLSelectElement;
const probeBtn = document.getElementById("probe") as HTMLButtonElement;
const stillEl = document.getElementById("stillsrc") as HTMLSelectElement;

declare const __BUILD_STAMP__: string;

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
  const w = Math.min(width, width * BOX_WIDTH_FRACTION);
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
let stream: MediaStream | null = null;

/**
 * Lists the back cameras so one can be pinned.
 *
 * A phone with three rear lenses does not present them as one camera. Chrome
 * exposes each physical lens as its own device *and*, on some builds, a
 * logical multi-camera that switches between them by itself. facingMode:
 * "environment" picks whichever of those the browser prefers, and that choice
 * is not guaranteed to be the main lens — on several phones it is the
 * ultra-wide, whose shorter focal length puts far fewer pixels on an odometer
 * at arm's length than the main sensor would.
 *
 * Labels are only available after permission has been granted, which is why
 * this runs after getUserMedia rather than before it.
 */
async function listCameras(current: string | undefined): Promise<void> {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter((d) => d.kind === "videoinput");
    camEl.replaceChildren();
    for (const cam of cams) {
      const opt = document.createElement("option");
      opt.value = cam.deviceId;
      opt.textContent = cam.label || `camera ${cam.deviceId.slice(0, 6)}`;
      opt.selected = cam.deviceId === current;
      camEl.append(opt);
    }
    camEl.disabled = cams.length < 2;
    log(`${cams.length} video device(s): ${cams.map((c) => c.label || "unlabelled").join(" | ")}`);
  } catch (err) {
    log(`enumerateDevices failed: ${String(err)}`);
  }
}

async function startCamera(deviceId?: string): Promise<void> {
  // The kiosk's own constraints, so the preview measured here is the preview
  // the gate gets — including the 1920x1080 ideal, which is what the still
  // falls back to when ImageCapture is missing.
  for (const t of stream?.getTracks() ?? []) t.stop();
  stream = await navigator.mediaDevices.getUserMedia({
    video: {
      // A pinned device wins over facingMode, so a phone that defaults to the
      // wrong lens can be aimed at the right one by hand.
      ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: "environment" }),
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

  const settings = track?.getSettings() ?? {};
  await listCameras(settings.deviceId);
  camEl.onchange = () => { void begin(camEl.value); };

  // Which lens this actually is, in the page rather than only in a devtools
  // session that nobody has attached to a gate phone.
  log(
    `track "${track?.label ?? "?"}" ${settings.width}x${settings.height}` +
    `@${settings.frameRate ? Number(settings.frameRate).toFixed(0) : "?"}fps` +
    (settings.deviceId ? ` id ${settings.deviceId.slice(0, 8)}` : ""),
  );
  // A track that ends silently is indistinguishable from a reader that never
  // produces a digit, and both have happened on this page.
  if (track) track.onended = () => log("camera track ended");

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

// The gate's worker, not a copy of it: this page exists to measure what the
// gate runs, and a second implementation would measure something else.
const worker = createLiveOdometerWorker();
const stabiliser = new Stabiliser();

let busy = false;
let paused = false;
let seq = 0;
let frames = 0;
let lastPass: ReadResponse | null = null;
let sentAt = 0;
let stalls = 0;
const timings: number[] = [];

/**
 * The last few raw per-frame answers.
 *
 * Without this the page cannot tell apart the two reasons a number fails to
 * appear — the recogniser returning nothing, and the stabiliser refusing to
 * show what it returns — and those call for opposite fixes. The first is about
 * the box, the lens or the focus; the second is about thresholds.
 */
const raw: string[] = [];

/**
 * How long a single pass may be outstanding before the loop gives up on it.
 *
 * `busy` is what stops frames piling up behind a slow recogniser, and a
 * response that never arrives therefore stops the loop dead: no frames, no
 * number, no error. Every path that can lose a response now clears it, and
 * this is the backstop for the ones that have not been thought of. Generous,
 * because the first pass on a cold phone also pays for compiling the model.
 */
const PASS_TIMEOUT_MS = 20_000;

function finishPass(): void {
  busy = false;
  sentAt = 0;
}

/**
 * Where the decimal point sits, counted in digits from the right.
 *
 * 0 is no point at all. null means "whatever the reader saw", which is the
 * starting state and the only one that is not the operator's opinion.
 *
 * This exists because the point is the one part of the reading that pixels
 * cannot settle. A cluster showing 34209.3 puts the tenths on a separate drum,
 * often a different colour, sometimes behind its own window — and the reader
 * either sees the mark or it doesn't. Getting it wrong is not a small error:
 * 3420.93 and 342093 are the same digits and a factor of a hundred apart. So
 * the reading is offered with the point where it was read, and moving it is
 * two taps rather than a retake.
 */
let pointFromRight: number | null = null;

/** A settled reading with the operator's point applied instead of the
 *  reader's. Takes the display string the stabiliser agreed on. */
function withPoint(display: string): string {
  const digits = display.replace(/\D/g, "");
  const asRead = display.includes(".") ? display.split(".")[1].length : 0;
  const places = pointFromRight ?? asRead;
  if (places <= 0 || places >= digits.length) return digits;
  return `${digits.slice(0, digits.length - places)}.${digits.slice(digits.length - places)}`;
}

let workerState = "starting";
let probeResult = "";

worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
  if (event.data.kind === "status") {
    const status = event.data;
    workerState =
      status.state === "ready" ? `ready in ${(status.ms! / 1000).toFixed(1)}s` : status.state;
    log(
      status.state === "loading"
        ? status.total
          ? `downloading the recogniser model… ${Math.round(((status.loaded ?? 0) / status.total) * 100)}%`
          : "downloading the recogniser model…"
        : status.state === "preparing"
          ? "model downloaded — instantiating and compiling…"
          : status.state === "ready"
            ? `recogniser ready in ${(status.ms! / 1000).toFixed(1)}s`
            : `RECOGNISER FAILED TO LOAD: ${status.error}`,
    );
    return;
  }

  const pass = event.data;
  if (pass.probe) {
    finishProbe(pass);
    return;
  }
  finishPass();
  frames++;
  if (pass.error) { log(`read error: ${pass.error}`); return; }
  lastPass = pass;
  timings.push(pass.ms);
  if (timings.length > 30) timings.shift();
  raw.unshift(pass.display || `·${pass.digits}d`);
  if (raw.length > 6) raw.pop();
  // The display string, not the whole number: "34209.3" and "342093" are
  // different readings and must not be allowed to vote for each other.
  stabiliser.push(pass.display, pass.confidence);
};

// A module worker that fails to load — a missing chunk, a bad MIME type, an
// import that resolves in dev and not in the build — fires this and never a
// message. Unhandled, that is the quietest possible version of "no digits
// appear": the page looks alive, the preview runs, and the counter sits at 0.
worker.onerror = (event: ErrorEvent) => {
  finishPass();
  log(`WORKER FAILED: ${event.message || "load or runtime error"} ${event.filename ?? ""}`);
};
worker.onmessageerror = () => {
  finishPass();
  log("worker could not deserialise a frame");
};

function pump(): void {
  requestAnimationFrame(pump);
  draw();
  if (probing) return;
  if (busy && sentAt && performance.now() - sentAt > PASS_TIMEOUT_MS) {
    stalls++;
    log(`pass ${seq - 1} never came back after ${PASS_TIMEOUT_MS / 1000}s — restarting the loop`);
    finishPass();
  }
  if (busy || paused || !video.videoWidth) return;
  busy = true;
  sentAt = performance.now();

  // The box, at the preview's native scale, straight to the recogniser. No
  // downscale on the way in: a small box needs none, which is the entire
  // reason it is small.
  const box = guideBoxIn(video.videoWidth, video.videoHeight);
  const crop = canvasOf(box.width, box.height);
  ctxOf(crop).drawImage(video, box.x, box.y, box.width, box.height, 0, 0, crop.width, crop.height);
  createImageBitmap(crop).then(
    (bitmap) => {
      worker.postMessage({ bitmap, seq: seq++ } satisfies ReadRequest, [bitmap]);
    },
    (err: unknown) => {
      // Rejects while the page is backgrounded, and on a track that has just
      // ended. Leaving `busy` set here froze the loop for good.
      finishPass();
      log(`frame grab failed: ${String(err)}`);
    },
  );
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
  // The point is only editable once there is something to move it in.
  pointRow.hidden = !stable;
  if (stable) {
    const shown = withPoint(stable.reading);
    const places = shown.includes(".") ? shown.split(".")[1].length : 0;
    pointVal.innerHTML = `<b>${shown}</b>${pointFromRight === null ? " (as read)" : ""}` +
      `${places ? ` · ${places} decimal${places > 1 ? "s" : ""}` : " · whole number"}`;
  }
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

  // A dim candidate rather than a row of dashes while frames are still
  // agreeing. Dashes say "nothing is being read", which is a different and
  // much worse fact than "two of three frames so far agree", and confusing
  // them sends someone looking for a camera fault that is not there.
  const settling = stable ? null : stabiliser.pending();
  const text = stable
    ? withPoint(stable.reading)
    : settling
      ? withPoint(settling.reading)
      : "— — — — — —";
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

  ctx.fillStyle = stable ? "#4ade80" : settling ? "rgba(251,191,36,0.75)" : "rgba(255,255,255,0.5)";
  ctx.fillText(text, overlay.width / 2, baseline);

  if (settling) {
    ctx.font = `600 ${size * 0.3}px ui-monospace, Menlo, monospace`;
    ctx.fillStyle = "rgba(253,230,138,0.8)";
    ctx.fillText(
      `settling — ${settling.agree} of ${settling.needed} frames`,
      overlay.width / 2,
      baseline + size * 0.42,
    );
  }

  if (stable) {
    // How much agreement is behind it, so a number that is merely winning a
    // noisy vote does not look as settled as one every frame agrees on.
    ctx.font = `600 ${size * 0.3}px ui-monospace, Menlo, monospace`;
    ctx.fillStyle = "rgba(209,250,229,0.85)";
    ctx.fillText(
      `${stable.agree}/${stable.of} frames agree · conf ${stable.confidence.toFixed(2)}` +
        (pointFromRight !== null ? " · point moved by hand" : ""),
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
    ["worker", workerState],
    ["rec input", lastPass ? `${lastPass.input.width}x${lastPass.input.height}` : "—"],
    // The raw stream, newest first. "·6d" means the pass decoded six digits
    // that were then rejected as implausible, which looks nothing like a run
    // of blanks even though both show an empty readout.
    ["raw", raw.length ? raw.join(" ") : "—"],
  ];
  if (stalls) chips.push(["stalls", String(stalls)]);
  if (probeResult) chips.push(["self-test", probeResult]);
  chips.push(["build", typeof __BUILD_STAMP__ === "string" ? __BUILD_STAMP__ : "?"]);
  statsEl.innerHTML = chips
    .map(([k, v]) => `<span class="stat">${k} <b>${v}</b></span>`)
    .join("");
}

/**
 * Reads a number this page drew itself, with the camera out of the loop.
 *
 * When no number appears there are two unrelated explanations — the
 * recogniser path is broken on this device, or the camera path is not giving
 * it anything readable — and from the outside they look identical. Every
 * remedy for one is useless against the other, and a gate phone is an
 * expensive place to guess. This settles it: the pixels are synthetic, sized
 * and placed exactly as a well-aimed box would be, and they go through the
 * same worker, the same model and the same decode as a live frame.
 *
 * A pass means the reader works and the question is the camera, the aim or the
 * focus. A failure means the number was never going to appear whatever it was
 * pointed at.
 */
// A decimal on purpose: it exercises the recogniser, the separator token and
// the split in one pass, and the separator is the newest and least proven part
// of the path.
const PROBE_DIGITS = "34209.3";
let probing = false;

function probeImage(): HTMLCanvasElement {
  // The same shape and proportion as the guide box on a 1920 preview at the
  // default 20%, so the probe exercises the real geometry rather than an
  // easier one: digits filling about a third of the crop's width.
  const c = canvasOf(384, 77);
  const ctx = ctxOf(c);
  ctx.fillStyle = "#101010";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.fillStyle = "#f0f0f0";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `700 ${Math.round(c.height * 0.62)}px ui-monospace, Menlo, monospace`;
  ctx.fillText(PROBE_DIGITS, c.width / 2, c.height / 2);
  return c;
}

function finishProbe(pass: ReadResponse): void {
  probing = false;
  probeBtn.disabled = false;
  const got = pass.display || `nothing (${pass.digits} digits decoded)`;
  const ok = pass.display === PROBE_DIGITS;
  probeResult = ok ? `pass ${pass.ms.toFixed(0)}ms` : `READ "${got}"`;
  log(
    pass.error
      ? `self-test ERROR: ${pass.error}`
      : ok
        ? `self-test passed: read ${PROBE_DIGITS} in ${pass.ms.toFixed(0)}ms — ` +
          `the recogniser works on this device, so a missing live number is the camera, the aim or the focus`
        : `self-test FAILED: expected ${PROBE_DIGITS}, read ${got} — ` +
          `the recogniser is not reading on this device, and no amount of aiming will fix that`,
  );
  const card = document.createElement("div");
  card.className = "result";
  card.innerHTML =
    `<h3>self-test · no camera involved</h3>` +
    `<div class="big ${ok ? "ok" : "bad"}">${got}</div>` +
    `<div style="color:#94a3b8">expected ${PROBE_DIGITS} — ${pass.ms.toFixed(0)}ms — ` +
    `fed to the recogniser at ${pass.input.width}x${pass.input.height}</div>`;
  card.append(probeImage());
  resultsEl.prepend(card);
}

/**
 * Checks that the coverage measurement recovers an answer it is given.
 *
 * The measurement is what decides where the guide box lands in a still, so if
 * it is wrong the capture is wrong in a way that still produces a confident
 * number. Here a scene is built, a "still" is the whole of it, and a "preview"
 * is a known fraction of its middle — so the right answer is known in advance
 * and the check is whether it comes back.
 *
 * Camera-free and deterministic, but run on the device rather than in a test
 * runner, because it is canvas rendering that it depends on and that is the
 * part that varies between a laptop and a phone.
 */
const PROBE_COVERAGE = 0.6;

function alignmentSelfTest(): { ok: boolean; line: string } {
  const scene = canvasOf(1200, 900);
  const ctx = ctxOf(scene);
  ctx.fillStyle = "#1b1b22";
  ctx.fillRect(0, 0, scene.width, scene.height);
  // Structure at several scales, so the correlation has something to lock on
  // to the way a dashboard's dials and edges do.
  for (let i = 0; i < 90; i++) {
    const x = (i * 137) % scene.width;
    const y = (i * 241) % scene.height;
    ctx.fillStyle = `hsl(${(i * 47) % 360} 55% ${28 + ((i * 13) % 50)}%)`;
    ctx.fillRect(x, y, 20 + ((i * 7) % 90), 14 + ((i * 11) % 70));
  }
  ctx.fillStyle = "#f4f4f5";
  ctx.font = "700 90px ui-monospace, Menlo, monospace";
  ctx.textAlign = "center";
  ctx.fillText("428317", scene.width / 2, scene.height / 2);

  const pw = scene.width * PROBE_COVERAGE;
  const ph = pw * (9 / 16);
  const preview = canvasOf(640, 360);
  ctxOf(preview).drawImage(
    scene, (scene.width - pw) / 2, (scene.height - ph) / 2, pw, ph,
    0, 0, preview.width, preview.height,
  );

  const measured = measureStillAlignment(preview, scene);
  if (!measured) return { ok: false, line: "alignment self-test: no measurement at all" };
  const error = Math.abs(measured.coverage - PROBE_COVERAGE);
  const ok = error <= 0.05 && measured.trustworthy;
  return {
    ok,
    line:
      `alignment self-test ${ok ? "passed" : "FAILED"}: ` +
      `measured ${(measured.coverage * 100).toFixed(0)}% of a known ${PROBE_COVERAGE * 100}% ` +
      `(match ${measured.correlation.toFixed(2)}, expected-from-sizes ${(measured.expectedCoverage * 100).toFixed(0)}%)`,
  };
}

probeBtn.onclick = () => {
  const align = alignmentSelfTest();
  log(align.line);
  resultsEl.prepend(
    Object.assign(document.createElement("div"), {
      className: "result",
      innerHTML:
        `<h3>self-test · lens alignment maths</h3>` +
        `<div class="${align.ok ? "ok" : "bad"}">${align.line}</div>`,
    }),
  );
  probing = true;
  probeBtn.disabled = true;
  probeResult = "running…";
  log("self-test: reading a number this page drew, with no camera in the path");
  void createImageBitmap(probeImage()).then(
    (bitmap) => worker.postMessage({ bitmap, seq: -1, probe: true } satisfies ReadRequest, [bitmap]),
    (err: unknown) => { probing = false; probeBtn.disabled = false; log(`self-test could not start: ${String(err)}`); },
  );
};

// --- capture ---------------------------------------------------------------

/** The current preview frame, whole. */
function grabPreview(): HTMLCanvasElement {
  const c = canvasOf(video.videoWidth, video.videoHeight);
  ctxOf(c).drawImage(video, 0, 0);
  return c;
}

/** The full-resolution still, the way frame-capture.ts gets it. */
async function grabPhoto(): Promise<HTMLCanvasElement | null> {
  if (!imageCapture) return null;
  try {
    const blob = await imageCapture.takePhoto();
    const bitmap = await createImageBitmap(blob);
    const c = canvasOf(bitmap.width, bitmap.height);
    ctxOf(c).drawImage(bitmap, 0, 0);
    bitmap.close();
    return c;
  } catch (err) {
    log(`takePhoto failed: ${String(err)}`);
    return null;
  }
}

/** A small view of a whole frame, for comparing one against the other. */
function thumbOf(source: HTMLCanvasElement, width = 320): HTMLImageElement {
  const c = canvasOf(width, (source.height / source.width) * width);
  ctxOf(c).drawImage(source, 0, 0, c.width, c.height);
  const img = document.createElement("img");
  img.src = c.toDataURL("image/jpeg", 0.8);
  img.style.imageRendering = "auto";
  return img;
}

/**
 * Whether the still and the preview plausibly came from the same lens.
 *
 * takePhoto() is not obliged to photograph what the preview shows. On a phone
 * with several rear cameras the browser may serve the preview off one physical
 * sensor and the still off another, and even on a single sensor the still is
 * commonly the full 4:3 frame while the preview is a 16:9 crop of it. Either
 * way the guide box stops meaning what the operator aimed it at, because the
 * box is placed as a fraction of the frame and a fraction of a different field
 * of view is a different part of the world.
 *
 * Aspect alone cannot prove a lens change — a 4:3 still off the same sensor is
 * both legitimate and common — so this reports what it can measure and leaves
 * the verdict to the two thumbnails beside it. The box mapping assumes a
 * shared centre and a shared horizontal field of view, which is what holds for
 * a 16:9 preview cropped from a 4:3 sensor; it does not hold across lenses,
 * and that is exactly the case worth seeing.
 */
/** The alignment measurement, in words. */
function describeAlignment(alignment: StillAlignment | null): string {
  if (!alignment) return `<span class="warn">nothing in the preview to match against — too dark or too flat</span>`;
  const pct = (alignment.coverage * 100).toFixed(0);
  const expected = (alignment.expectedCoverage * 100).toFixed(0);
  if (!alignment.trustworthy) {
    return `<span class="bad">the still could not be matched to the preview at all ` +
      `(best ${alignment.correlation.toFixed(2)}) — it is not a picture of what you were aiming at</span>`;
  }
  if (alignment.asExpected) {
    return `<span class="ok">same field of view: the preview covers ${pct}% of the still ` +
      `(match ${alignment.correlation.toFixed(2)}), which is what the frame sizes predict</span>`;
  }
  return `<span class="warn">DIFFERENT LENS: the preview covers ${pct}% of the still, ` +
    `not the ${expected}% the frame sizes predict (match ${alignment.correlation.toFixed(2)}). ` +
    `The box has been mapped through the measurement; without that it would have read the wrong part of the dashboard.</span>`;
}

function compareFrames(preview: HTMLCanvasElement, still: HTMLCanvasElement): string {
  const pa = preview.width / preview.height;
  const sa = still.width / still.height;
  const ratio = still.width / preview.width;
  const parts = [
    `preview ${preview.width}x${preview.height} (${pa.toFixed(2)}:1)`,
    `still ${still.width}x${still.height} (${sa.toFixed(2)}:1)`,
    `x${ratio.toFixed(2)} wider`,
  ];
  if (Math.abs(pa - sa) > 0.02) {
    parts.push(
      `<span class="warn">different aspect — the box maps by horizontal field of view, ` +
      `so a still that is not a vertical crop of the preview will be aimed wrong</span>`,
    );
  }
  return parts.join(" · ");
}

function describe(read: OnDeviceOdometerReading | null): string {
  if (!read) return `<span class="big bad">declined</span>`;
  if (read.belowLastOdometer) return `<span class="big warn">${read.display}</span> below last`;
  const cls = read.confident ? "ok" : "warn";
  const flags = [
    read.confident ? "confident" : "needs confirming",
    read.missingTrailingDigit ? "mid-roll, last digit missing" : "",
    read.uncertainPositions.length ? `uncertain at ${read.uncertainPositions.join(",")}` : "",
  ].filter(Boolean);
  return `<span class="big ${cls}">${read.display}</span><br>conf ${read.confidence.toFixed(2)} — ${flags.join("; ")}`;
}

/** One crop, read by the authoritative reader, reported as a card. */
async function readCrop(
  label: string, whole: HTMLCanvasElement, note: string, region?: Region,
): Promise<{ card: HTMLElement; read: OnDeviceOdometerReading | null }> {
  const box = region ?? guideBoxIn(whole.width, whole.height);
  const crop = cropWithPadding(whole, box);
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

  const card = document.createElement("div");
  card.className = "result";
  card.innerHTML =
    `<h3>${label}</h3>` +
    `<div>${failure ? `<span class="bad">error: ${failure}</span>` : describe(read)}</div>` +
    `<div style="margin-top:4px;color:#94a3b8">${note}<br>` +
    `crop ${crop.width}x${crop.height} — read ${ms.toFixed(0)}ms — ` +
    `sharpness ${focus.normalised.toFixed(3)} (lap ${focus.laplacian.toFixed(0)}) — ` +
    `digit height is the box height, ~${box.height.toFixed(0)}px</div>`;
  const img = document.createElement("img");
  img.src = crop.toDataURL("image/png");
  card.append(img);
  return { card, read };
}

/**
 * Capture reads the preview frame and the still, and reports both.
 *
 * It used to read only the still, which made the lens question invisible: a
 * still from a different camera than the preview produces a crop of the wrong
 * part of the scene, and a crop of the wrong part of the scene is
 * indistinguishable from a reader that simply failed. Reading both separates
 * those, and because resolution was never the binding constraint — a crop the
 * digits fill reads correctly down to 12px digits — the preview frame is a
 * legitimate answer here, not a degraded fallback.
 */
captureBtn.onclick = async () => {
  captureBtn.disabled = true;
  paused = true;
  const live = stabiliser.value();
  resultsEl.replaceChildren();

  try {
    const preview = grabPreview();
    const wantPhoto = stillEl.value !== "preview";
    const still = wantPhoto ? await grabPhoto() : null;

    // The preview first, because it is the frame the live readout was reading
    // and the only one whose framing is certainly what the operator saw.
    const previewRead = await readCrop(
      "preview frame · the box as aimed", preview,
      `${preview.width}x${preview.height} — the same pixels the live readout used`,
    );
    resultsEl.append(previewRead.card);

    if (still) {
      // Where the box actually points in the still, measured rather than
      // assumed. Mapping it by the two frames' dimensions is only right when
      // both came from the same lens, and the whole reason this card exists is
      // that on some phones they do not.
      const alignment = measureStillAlignment(preview, still);
      const previewBox = guideBoxIn(preview.width, preview.height);
      const mapped =
        alignment && alignment.trustworthy
          ? mapPreviewRectByCoverage(
              { width: preview.width, height: preview.height },
              { width: still.width, height: still.height },
              previewBox,
              alignment.coverage,
            )
          : null;
      const stillRead = await readCrop(
        "still via takePhoto", still,
        `${compareFrames(preview, still)}<br>${describeAlignment(alignment)}`,
        mapped ?? undefined,
      );
      resultsEl.append(stillRead.card);

      // Two whole frames, side by side. If the still came off another lens the
      // field of view differs visibly here, which is a thing to see rather
      // than to infer from numbers.
      const cmp = document.createElement("div");
      cmp.className = "result";
      cmp.innerHTML = `<h3>same lens? whole frames, preview then still</h3>`;
      const pair = document.createElement("div");
      pair.className = "row";
      pair.append(thumbOf(preview), thumbOf(still));
      cmp.append(pair);
      const verdict =
        previewRead.read && stillRead.read && previewRead.read.display !== stillRead.read.display
          ? `<span class="bad">the two frames read differently (${previewRead.read.display} vs ${stillRead.read.display})</span>`
          : previewRead.read && !stillRead.read
            ? `<span class="warn">the preview read and the still declined — the still is not framed where the box was aimed</span>`
            : `<span>both frames agree, or both declined</span>`;
      cmp.insertAdjacentHTML("beforeend", `<div style="margin-top:6px">${verdict}</div>`);
      resultsEl.append(cmp);
      log(`still ${still.width}x${still.height} vs preview ${preview.width}x${preview.height}`);
    } else if (wantPhoto) {
      resultsEl.insertAdjacentHTML(
        "beforeend",
        `<div class="result"><h3>still via takePhoto</h3><div class="warn">unavailable on this browser — the preview frame is the capture</div></div>`,
      );
    }

    // Whether the live aid and the authoritative read agree is the single most
    // useful thing this page reports: a live number that is reliably right is
    // worth building on, and one that is confidently wrong is a reason not to
    // put it in front of an operator at all.
    const authoritative = previewRead.read;
    const agreement = !live
      ? `<span class="warn">no live number was settled</span>`
      : authoritative && authoritative.display === withPoint(live.reading)
        ? `<span class="ok">live readout agreed (${withPoint(live.reading)})</span>`
        : `<span class="bad">live said ${withPoint(live.reading)}, reader said ${authoritative?.display ?? "declined"}</span>`;
    resultsEl.insertAdjacentHTML(
      "afterbegin", `<div class="result"><h3>live vs reader</h3><div>${agreement}</div></div>`,
    );
  } catch (err) {
    log(`capture failed: ${String(err)}`);
    resultsEl.insertAdjacentHTML(
      "beforeend", `<div class="result bad">capture failed: ${String(err)}</div>`,
    );
  } finally {
    paused = false;
    captureBtn.disabled = false;
  }
};

/**
 * Throws away everything the readout is standing on.
 *
 * A wrong number that has settled is sticky by design — the stabiliser makes a
 * displayed value hard to displace, which is what stops it strobing, and it
 * also means a bad read sits there while the operator waits for it to correct
 * itself. Clearing by hand is faster than waiting out the staleness timer, and
 * on a vehicle whose digits are hard to read it is the difference between
 * aiming again and giving up on the live number.
 */
function resetReading(): void {
  stabiliser.reset();
  pointFromRight = null;
  timings.length = 0;
  raw.length = 0;
  log("readout reset");
}

resetBtn.onclick = resetReading;

pointLeft.onclick = () => {
  const stable = stabiliser.value();
  const digits = stable ? stable.reading.replace(/\D/g, "").length : 6;
  pointFromRight = Math.min((pointFromRight ?? 0) + 1, digits - 1);
};
pointRight.onclick = () => {
  pointFromRight = Math.max((pointFromRight ?? 0) - 1, 0);
};
pointNone.onclick = () => { pointFromRight = 0; };

pauseBtn.onclick = () => {
  paused = !paused;
  pauseBtn.textContent = paused ? "Resume" : "Pause";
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

async function begin(deviceId?: string): Promise<void> {
  retryBtn.disabled = true;
  stabiliser.reset();
  timings.length = 0;
  raw.length = 0;
  statsEl.innerHTML = `<span class="stat">starting camera…</span>`;
  try {
    await startCamera(deviceId);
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
void begin();
