/**
 * Does the on-device reader survive a steering-wheel standoff?
 *
 * The question this answers is not "which model should read the photo" but
 * "how many pixels does the reader need on a digit, and does the gate geometry
 * supply them". It runs the shipping reader — readOdometerOnDevice, unmodified
 * — over the real sample photos shrunk to the digit sizes that a phone held a
 * foot from a cluster actually produces.
 *
 * Two framings are measured, because they fail for different reasons:
 *
 *   tight   The guide box drawn snugly around the digits. The digits fill the
 *           crop, the crop is just small. This isolates pure resolution.
 *   boxed   The guide box as the UI actually draws it: a fixed 60% x 40% of the
 *           frame. At a standoff the operator cannot fill it, so the digits are
 *           a small island in a large crop. This is production.
 *
 * The simulation is deliberately optimistic: a high-quality downscale of a
 * sharp close-up has no sensor noise, no motion blur, no focus error and no
 * JPEG mush at the small size. Whatever digit height fails here fails harder
 * on a real gate.
 */
import * as ort from "onnxruntime-web/wasm";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { readOdometerOnDevice } from "../../packages/kiosk-core/src/lib/odometer-ocr";
import { detectTextBoxes, mergeBoxes, type TextBox } from "../../packages/kiosk-core/src/lib/text-detect";
import {
  decodeDigits, assertCharsetMatches,
  RECOGNISER_INPUT_HEIGHT, RECOGNISER_MIN_WIDTH, RECOGNISER_MAX_WIDTH,
  RECOGNISER_MIN_DIGITS, RECOGNISER_MAX_DIGITS,
} from "../../packages/kiosk-core/src/lib/odometer-ocr";
import { Stabiliser } from "../../packages/kiosk-core/src/lib/odometer-stabiliser";
import { CAPTURE_WIDTHS, distanceForDigitPx, digitPxAtDistance, mmToInches } from "./geometry";

const params = new URLSearchParams(location.search);
const out = document.getElementById("out")!;

async function log(line: string): Promise<void> {
  out.textContent += line + "\n";
  await fetch("/__log", { method: "POST", body: line });
}

/** The guide box as a fraction of the frame — camera-view.tsx's default. */
const GUIDE_BOX = { w: 0.6, h: 0.4 };

/** Digit heights to sweep, in pixels. Spans "unreadable" to "today's samples". */
const DIGIT_HEIGHTS = [8, 10, 12, 14, 18, 24, 32, 44, 60];

function truthOf(name: string): number | null {
  const m = name.match(/_(\d+)\./);
  return m ? Number(m[1]) : null;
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

async function loadSample(name: string): Promise<HTMLCanvasElement> {
  const img = new Image();
  img.src = `/samples/${encodeURIComponent(name)}`;
  await img.decode();
  const c = canvasOf(img.naturalWidth, img.naturalHeight);
  ctxOf(c).drawImage(img, 0, 0);
  return c;
}

// ---------------------------------------------------------------------------
// Phase 1: find where the odometer is in each sample.
//
// Hand-labelled boxes were the alternative and would have been guesses. This
// instead asks the detector for candidate regions and then asks the reader
// which one yields the number in the filename — so the label is whatever the
// shipping pipeline itself identifies as the odometer, verified against truth.
// Cached in boxes.json; --locate recomputes.
// ---------------------------------------------------------------------------

function rankBoxes(boxes: TextBox[]): TextBox[] {
  // Same ordering as odometer-ocr.ts's private rankBoxes. Duplicated rather
  // than exported: this is scaffolding, and widening the reader's public
  // surface for a one-off measurement is the wrong trade.
  return [...boxes]
    .map((box) => {
      const width = box.x2 - box.x1;
      const height = box.y2 - box.y1;
      const aspect = height > 0 ? width / height : 0;
      const aspectFit = 1 / (1 + Math.abs(Math.log(Math.max(aspect, 0.01) / 4)));
      return { box, rank: aspectFit * Math.sqrt(width * height) * box.score };
    })
    .sort((a, b) => b.rank - a.rank)
    .map((e) => e.box);
}

interface Region { x: number; y: number; width: number; height: number }

async function locate(name: string, sample: HTMLCanvasElement, truth: number): Promise<Region | null> {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = { wasm: wasmUrl };
  const det = await ort.InferenceSession.create("/ocr/ppocr-det.onnx", {
    executionProviders: ["wasm"], graphOptimizationLevel: "all",
  });
  const boxes = rankBoxes(mergeBoxes([await detectTextBoxes(det, sample, sample.width, sample.height)]));
  for (const box of boxes.slice(0, 16)) {
    const width = box.x2 - box.x1;
    const height = box.y2 - box.y1;
    if (width < 24 || height < 10) continue;
    const region = { x: box.x1, y: box.y1, width, height };
    // Verified through the exact crop the sweep will use, at full scale. The
    // first attempt verified a bare box crop instead and rejected four of the
    // eight samples — PP-OCR's boxes hug the glyphs, and a crop that shaves
    // them is the known 376785-for-316785 failure. The padding is not a
    // generosity, it is the same padding the reader applies internally.
    const crop = tightCapture(sample, region, 1);
    const read = await readOdometerOnDevice(crop, {
      region: { x: 0, y: 0, width: crop.width, height: crop.height },
    });
    if (read && !read.belowLastOdometer && !read.missingTrailingDigit && read.reading === String(truth)) {
      await log(`  located ${name}: ${width}x${height} at (${box.x1},${box.y1})`);
      return region;
    }
  }
  await log(`  COULD NOT LOCATE ${name} — excluded from the sweep`);
  return null;
}

// ---------------------------------------------------------------------------
// Phase 2: shrink and read.
// ---------------------------------------------------------------------------

/** Digits filling a small crop. Best case at this pixel count. */
function tightCapture(sample: HTMLCanvasElement, region: Region, scale: number): HTMLCanvasElement {
  // Padded like the reader's own crop variants, so the digits are not shaved.
  const padX = region.width * 0.06;
  const padY = region.height * 0.4;
  const x = Math.max(0, region.x - padX);
  const y = Math.max(0, region.y - padY);
  const w = Math.min(sample.width - x, region.width + padX * 2);
  const h = Math.min(sample.height - y, region.height + padY * 2);
  const c = canvasOf(w * scale, h * scale);
  ctxOf(c).drawImage(sample, x, y, w, h, 0, 0, c.width, c.height);
  return c;
}

/**
 * The guide box as the UI draws it, over a frame taken from a standoff.
 *
 * The box is a fixed fraction of the frame, so its pixel size is set by the
 * capture resolution and nothing the operator does changes it. The digits land
 * wherever the geometry puts them, which at a standoff is a small patch in the
 * middle. Outside the shrunken photo there is black, because the sample does
 * not contain the rest of the cab — the detector finds nothing there, which is
 * also what it finds on real upholstery.
 */
function boxedCapture(
  sample: HTMLCanvasElement, region: Region, scale: number, framePx: number,
): HTMLCanvasElement {
  const frameW = framePx;
  const frameH = Math.round((framePx * 3) / 4);
  const boxW = Math.round(frameW * GUIDE_BOX.w);
  const boxH = Math.round(frameH * GUIDE_BOX.h);
  const c = canvasOf(boxW, boxH);
  const ctx = ctxOf(c);
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, boxW, boxH);
  // Centre the odometer in the box: an operator aiming at a box does get the
  // digits roughly centred, they just cannot make them bigger.
  const drawW = sample.width * scale;
  const drawH = sample.height * scale;
  const cx = (region.x + region.width / 2) * scale;
  const cy = (region.y + region.height / 2) * scale;
  ctx.drawImage(sample, boxW / 2 - cx, boxH / 2 - cy, drawW, drawH);
  return c;
}

type Verdict = "ok" | "wrong" | "declined" | "unsure" | "partial";

async function readIt(canvas: HTMLCanvasElement, truth: number): Promise<{ verdict: Verdict; got: string }> {
  const region = { x: 0, y: 0, width: canvas.width, height: canvas.height };
  let read;
  try {
    read = await readOdometerOnDevice(canvas, { region });
  } catch (err) {
    return { verdict: "declined", got: `error: ${String(err).slice(0, 40)}` };
  }
  if (!read) return { verdict: "declined", got: "-" };
  if (read.belowLastOdometer) return { verdict: "declined", got: "below-last" };
  const got = read.reading;
  // A mid-roll drum reports its digits minus the last one. Not a wrong answer
  // and not a decline: the operator supplies one digit. Counted separately so
  // it is never mistaken for a clean read.
  if (read.missingTrailingDigit) {
    return { verdict: String(truth).startsWith(got) ? "partial" : "wrong", got: got + "_" };
  }
  if (got !== String(truth)) return { verdict: "wrong", got };
  return { verdict: read.confident ? "ok" : "unsure", got };
}

async function main(): Promise<void> {
  const only = params.get("only");
  // The sample set is small and fixed; listing it here keeps the runner's
  // middleware to a plain file read.
  const files = [
    "odo_sample_1_653931.jpg", "sample_odo_2_84417.jpg", "sample_odo_3_196694.jpg",
    "sample_odo_4_415339.jpg", "sample_odo_5_385005.jpg", "sample_odo_6_316785.jpg",
    "sample_odo_7_389775.jpg", "sample_odo_8_129980.jpg",
  ].filter((f) => !only || f.includes(only));

  await log("Assumptions: digit cap height 6mm, main-camera HFOV 65deg, guide box 60% x 40%.");
  await log("");
  await log("What the geometry gives you, before any reading happens:");
  await log(`  ${"standoff".padEnd(12)}${"12MP still".padStart(14)}${"1080p frame".padStart(14)}`);
  for (const inches of [2, 4, 6, 9, 12, 18, 24]) {
    const a = digitPxAtDistance(inches, CAPTURE_WIDTHS["12MP still"]);
    const b = digitPxAtDistance(inches, CAPTURE_WIDTHS["1080p frame"]);
    await log(`  ${(inches + '"').padEnd(12)}${(a.toFixed(0) + "px").padStart(14)}${(b.toFixed(0) + "px").padStart(14)}`);
  }
  await log("");

  let boxes: Record<string, Region> = await (await fetch("/__boxes")).json();
  if (params.has("locate") || files.some((f) => !boxes[f])) {
    await log("Locating the odometer in each sample (cached in boxes.json)...");
    for (const name of files) {
      if (boxes[name] && !params.has("locate")) continue;
      const truth = truthOf(name)!;
      const region = await locate(name, await loadSample(name), truth);
      if (region) boxes[name] = region;
    }
    await fetch("/__boxes", { method: "POST", body: JSON.stringify(boxes, null, 2) });
    await log("");
  }

  const usable = files.filter((f) => boxes[f]);

  if (params.has("live")) {
    await live(usable, boxes);
    await fetch("/__done", { method: "POST", body: "done" });
    return;
  }

  if (params.has("realtime")) {
    await realtime(usable, boxes);
    await fetch("/__done", { method: "POST", body: "done" });
    return;
  }

  await log(`Sweeping ${usable.length} samples x ${DIGIT_HEIGHTS.length} digit heights x 3 framings.`);
  await log("");

  const framings = [
    { label: "tight", framePx: 0 },
    { label: "boxed 12MP", framePx: CAPTURE_WIDTHS["12MP still"] },
    { label: "boxed 1080p", framePx: CAPTURE_WIDTHS["1080p frame"] },
  ];

  for (const { label, framePx } of framings) {
    for (const h of DIGIT_HEIGHTS) {
      const tally: Record<Verdict, number> = { ok: 0, wrong: 0, declined: 0, unsure: 0, partial: 0 };
      const details: string[] = [];
      let skipped = 0;
      for (const name of usable) {
        const truth = truthOf(name)!;
        const sample = await loadSample(name);
        const region = boxes[name];
        // Never upscale. Enlarging a sample past its own digit height invents
        // detail no sensor could have captured, so those cells are not a
        // simulation of anything and are left out rather than reported.
        if (h > region.height) { skipped++; continue; }
        const scale = h / region.height;
        const canvas = framePx
          ? boxedCapture(sample, region, scale, framePx)
          : tightCapture(sample, region, scale);
        const { verdict, got } = await readIt(canvas, truth);
        tally[verdict]++;
        if (verdict === "wrong") details.push(`${name.slice(0, 22)} -> ${got} (truth ${truth})`);
      }
      const n = usable.length - skipped;
      if (!n) continue;

      // Why a row succeeds or fails, derived from the two resizes the reader
      // does internally. Printed rather than reasoned about after the fact,
      // because these are the numbers that explain the whole table.
      //
      //  detGrid  the digit's height once text-detect.ts has squashed the
      //           canvas to DETECT_LIMIT=960 on its long edge. Below ~6px the
      //           DB head stops finding the run at all, and a declined read is
      //           the best case.
      //  wholePass the digit's height in the always-tried whole-frame crop,
      //           which recogniseCrop resizes to INPUT_HEIGHT=48. This is the
      //           reader's fast path and it only works when the digits fill
      //           the canvas.
      const probe = framePx
        ? boxedCapture(await loadSample(usable[0]), boxes[usable[0]], h / boxes[usable[0]].height, framePx)
        : tightCapture(await loadSample(usable[0]), boxes[usable[0]], h / boxes[usable[0]].height);
      const workH = Math.max(probe.width, probe.height) > 2400
        ? probe.height * (2400 / Math.max(probe.width, probe.height))
        : probe.height;
      const detGrid = h * (960 / Math.max(probe.width, probe.height));
      const wholePass = 48 * (h / workH);
      const dist = mmToInches(distanceForDigitPx(h, framePx || CAPTURE_WIDTHS["12MP still"]));
      await log(
        `${label.padEnd(12)} digit ${String(h).padStart(3)}px  (~${dist.toFixed(0)}" away)  n=${n}  ` +
        `ok ${tally.ok}  unsure ${tally.unsure}  partial ${tally.partial}  ` +
        `declined ${tally.declined}  WRONG ${tally.wrong}` +
        `   | detGrid ${detGrid.toFixed(1)}px  wholePass ${wholePass.toFixed(1)}px` +
        (skipped ? `  [${skipped} too small to simulate]` : ""),
      );
      for (const d of details) await log(`             ${d}`);
    }
    await log("");
  }

  await fetch("/__done", { method: "POST", body: "done" });
}


// ---------------------------------------------------------------------------
// Is live detection on the preview feed viable?
//
// The sweep above showed the reader starves because the guide box is huge in
// pixels, not because the digits are small. That suggests the opposite of
// what intuition says: run the detector on the *preview*, which is 1920 wide
// rather than 4032, so the digits survive DETECT_LIMIT's downscale. Then use
// the box it finds to crop the full-resolution still tightly.
//
// This measures that whole chain:
//
//   1. build a 12 MP still with the digits at a given height
//   2. derive the preview from it, exactly as the same lens would
//   3. detect on the preview, and time it — a per-frame cost above ~150ms is
//      not "real time" in any useful sense
//   4. check the detector actually locked onto the digits and not a dial
//   5. map that box back to the still, crop tight, and read it
//
// Expressed in still-digit-pixels rather than inches because that is what the
// samples can support without upscaling. A still digit of 24px is a ~31"
// standoff — further than a steering wheel forces — so a chain that works
// there works at a foot.
// ---------------------------------------------------------------------------

/** The still the photo pipeline produces: 12 MP, 4:3. */
const STILL_W = 4032;
const STILL_H = 3024;
/** The preview the same lens feeds the <video> element. */
const PREVIEW_W = 1920;

interface Scene { still: HTMLCanvasElement; digits: Region }

/** A full-frame still with the odometer at `digitPx`, centred. */
function buildStill(sample: HTMLCanvasElement, region: Region, digitPx: number): Scene {
  const scale = digitPx / region.height;
  const c = canvasOf(STILL_W, STILL_H);
  const ctx = ctxOf(c);
  // Black beyond the sample, because the photo does not contain the rest of
  // the cab. This flatters the detector: real upholstery and trim give it more
  // regions to confuse the digits with, not fewer.
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, STILL_W, STILL_H);
  const cx = (region.x + region.width / 2) * scale;
  const cy = (region.y + region.height / 2) * scale;
  ctx.drawImage(sample, STILL_W / 2 - cx, STILL_H / 2 - cy, sample.width * scale, sample.height * scale);
  return {
    still: c,
    digits: {
      x: STILL_W / 2 - (region.width * scale) / 2,
      y: STILL_H / 2 - (region.height * scale) / 2,
      width: region.width * scale,
      height: region.height * scale,
    },
  };
}

/** The preview feed: the same scene, read out at 1920 wide. */
function toPreview(still: HTMLCanvasElement): HTMLCanvasElement {
  const c = canvasOf(PREVIEW_W, (PREVIEW_W * still.height) / still.width);
  ctxOf(c).drawImage(still, 0, 0, c.width, c.height);
  return c;
}

/**
 * The guide box cut out of the preview at native resolution.
 *
 * This is the variant worth building, and it wins twice over detecting on the
 * whole preview. DETECT_LIMIT=960 squashes a 1920-wide preview by half, so the
 * digits lose half their height before the detector sees them; a 1152x432 box
 * crop is squashed by only 0.83. And it is fewer input pixels than the full
 * preview, so it is also cheaper. Higher resolution for less work — the only
 * thing given up is the ability to find digits the operator did not aim at,
 * which the box already gave up on purpose.
 */
function previewBox(preview: HTMLCanvasElement): { canvas: HTMLCanvasElement; offset: { x: number; y: number } } {
  // camera-view.tsx's default overlay: x 0.2, y 0.3, w 0.6, h 0.4.
  const x = Math.round(preview.width * 0.2);
  const y = Math.round(preview.height * 0.3);
  const w = Math.round(preview.width * GUIDE_BOX.w);
  const h = Math.round(preview.height * GUIDE_BOX.h);
  const c = canvasOf(w, h);
  ctxOf(c).drawImage(preview, x, y, w, h, 0, 0, w, h);
  return { canvas: c, offset: { x, y } };
}

/** Did this box land on the digits? Containment of the digit run, not IoU:
 *  a box that covers the digits and some surround is a fine lock, a box that
 *  covers half of them is not. */
function covers(box: TextBox, digits: Region, scale: number): number {
  const d = { x1: digits.x * scale, y1: digits.y * scale,
              x2: (digits.x + digits.width) * scale, y2: (digits.y + digits.height) * scale };
  const ix = Math.max(0, Math.min(box.x2, d.x2) - Math.max(box.x1, d.x1));
  const iy = Math.max(0, Math.min(box.y2, d.y2) - Math.max(box.y1, d.y1));
  const area = (d.x2 - d.x1) * (d.y2 - d.y1);
  return area > 0 ? (ix * iy) / area : 0;
}

async function realtime(usable: string[], boxes: Record<string, Region>): Promise<void> {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = { wasm: wasmUrl };
  const det = await ort.InferenceSession.create("/ocr/ppocr-det.onnx", {
    executionProviders: ["wasm"], graphOptimizationLevel: "all",
  });

  await log("Live detection on the preview, then a tight crop of the still.");
  await log("Still digit px -> preview digit px is fixed by the readout ratio 1920/4032 = 0.476.");
  await log("");

  for (const mode of ["full preview", "preview guide box"] as const) {
   await log(`--- detecting on the ${mode} ---`);
   for (const stillDigit of [16, 24, 32, 44, 60]) {
    const timings: number[] = [];
    let locked = 0;
    let n = 0;
    const tally: Record<Verdict, number> = { ok: 0, wrong: 0, declined: 0, unsure: 0, partial: 0 };
    const details: string[] = [];

    for (const name of usable) {
      const region = boxes[name];
      if (stillDigit > region.height) continue;
      n++;
      const truth = truthOf(name)!;
      const sample = await loadSample(name);
      const { still, digits } = buildStill(sample, region, stillDigit);
      const preview = toPreview(still);
      const previewScale = preview.width / STILL_W;

      // Step 3: one detection pass, as a live frame would run it.
      const box = mode === "full preview" ? null : previewBox(preview);
      const input = box ? box.canvas : preview;
      const t0 = performance.now();
      const raw = mergeBoxes([await detectTextBoxes(det, input, input.width, input.height)]);
      timings.push(performance.now() - t0);
      // Box-crop coordinates are relative to the crop; put them back into
      // preview space before anything compares them to the digits.
      const found = box
        ? raw.map((b) => ({ ...b, x1: b.x1 + box.offset.x, x2: b.x2 + box.offset.x,
                                  y1: b.y1 + box.offset.y, y2: b.y2 + box.offset.y }))
        : raw;

      // Step 4: the lock. Ranked as the reader ranks, then the first box that
      // actually covers the digits — this is the check that would stop a
      // speedometer dial being handed to the recogniser.
      const lock = rankBoxes(found).find((b) => covers(b, digits, previewScale) > 0.8);
      if (!lock) { tally.declined++; details.push(`${name.slice(0, 22)}: no lock`); continue; }
      locked++;

      // Step 5: map back to the still and crop there, at full resolution.
      const inv = 1 / previewScale;
      const mapped: Region = {
        x: lock.x1 * inv, y: lock.y1 * inv,
        width: (lock.x2 - lock.x1) * inv, height: (lock.y2 - lock.y1) * inv,
      };
      const crop = tightCapture(still, mapped, 1);
      const { verdict, got } = await readIt(crop, truth);
      tally[verdict]++;
      if (verdict === "wrong") details.push(`${name.slice(0, 22)} -> ${got} (truth ${truth})`);
    }

    if (!n) continue;
    timings.sort((a, b) => a - b);
    const median = timings[Math.floor(timings.length / 2)] ?? 0;
    const preview = (stillDigit * PREVIEW_W) / STILL_W;
    const inches = mmToInches(distanceForDigitPx(stillDigit, STILL_W));
    await log(
      `still ${String(stillDigit).padStart(3)}px / preview ${preview.toFixed(0).padStart(2)}px  (~${inches.toFixed(0)}" away)  n=${n}  ` +
      `locked ${locked}/${n}  detect ${median.toFixed(0)}ms  ` +
      `| ok ${tally.ok}  unsure ${tally.unsure}  declined ${tally.declined}  WRONG ${tally.wrong}`,
    );
    for (const d of details) await log(`      ${d}`);
   }
   await log("");
  }
}


// ---------------------------------------------------------------------------
// How small must the guide box be before the live readout works?
//
// "Make the box small" is not by itself a specification, and the sweep above
// shows why it matters so much: what the recogniser can read is set by how
// much of its input the digits occupy, and its input is a fixed 48 rows tall
// with the width floored at 320. A 5:1 box crop of any size becomes 320x48. So
// a box twice as wide as the digits halves their height in the tensor, and a
// box ten times as wide leaves them 5px tall and unreadable — however many
// megapixels the sensor has.
//
// This sweeps the box width as a fraction of the preview, at a standoff a
// steering wheel actually forces, and runs the same single pass the live
// worker runs — the shared decode, the same resize and normalisation. Each
// measurement feeds ten jittered frames through the real Stabiliser, because a
// handheld preview never shows the same image twice and a number that is right
// on one frame and wrong on the next is worse than no number.
// ---------------------------------------------------------------------------

/** Matches apps/kiosk/src/lab/main.ts. Six digits are about 5x wider than tall. */
const LAB_BOX_ASPECT = 5;

/** Frames per measurement, jittered. Enough for the stabiliser's 3-frame floor
 *  to mean something without making the sweep take all afternoon. */
const JITTER_FRAMES = 10;

/** A single live pass: exactly what read-worker.ts does. */
async function livePass(
  rec: ort.InferenceSession, crop: HTMLCanvasElement,
): Promise<{ reading: string; confidence: number }> {
  const width = Math.min(
    RECOGNISER_MAX_WIDTH,
    Math.max(RECOGNISER_MIN_WIDTH, Math.round((crop.width * RECOGNISER_INPUT_HEIGHT) / crop.height)),
  );
  const scratch = canvasOf(width, RECOGNISER_INPUT_HEIGHT);
  ctxOf(scratch).drawImage(crop, 0, 0, width, RECOGNISER_INPUT_HEIGHT);
  const { data } = ctxOf(scratch).getImageData(0, 0, width, RECOGNISER_INPUT_HEIGHT);
  const plane = width * RECOGNISER_INPUT_HEIGHT;
  const tensor = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const p = i * 4;
    tensor[i] = (data[p] / 255 - 0.5) / 0.5;
    tensor[plane + i] = (data[p + 1] / 255 - 0.5) / 0.5;
    tensor[2 * plane + i] = (data[p + 2] / 255 - 0.5) / 0.5;
  }
  const input = new ort.Tensor("float32", tensor, [1, 3, RECOGNISER_INPUT_HEIGHT, width]);
  const output = (await rec.run({ [rec.inputNames[0]]: input }))[rec.outputNames[0]];
  const [, timesteps, charsetSize] = output.dims as number[];
  assertCharsetMatches(charsetSize);
  const digits = decodeDigits(output.data as Float32Array, timesteps, charsetSize);
  const reading = digits.map((d) => d.digit).join("");
  // Same plausibility gate as read-worker.ts, leading-zero guard included, so
  // this sweep measures what the page actually shows.
  if (
    digits.length < RECOGNISER_MIN_DIGITS ||
    digits.length > RECOGNISER_MAX_DIGITS ||
    reading[0] === "0"
  ) {
    return { reading: "", confidence: 0 };
  }
  return {
    reading,
    confidence: digits.reduce((a, d) => a + d.confidence, 0) / digits.length,
  };
}

/** The preview a phone would show at this standoff, digits centred. */
function buildPreview(
  sample: HTMLCanvasElement, region: Region, digitPx: number, frameW: number,
): HTMLCanvasElement {
  const scale = digitPx / region.height;
  const c = canvasOf(frameW, (frameW * 9) / 16);
  const ctx = ctxOf(c);
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, c.width, c.height);
  const cx = (region.x + region.width / 2) * scale;
  const cy = (region.y + region.height / 2) * scale;
  ctx.drawImage(sample, c.width / 2 - cx, c.height / 2 - cy, sample.width * scale, sample.height * scale);
  return c;
}

/** The centred guide box, with a hand's worth of jitter applied. */
function jitteredBoxCrop(
  preview: HTMLCanvasElement, widthFraction: number, jitter: number,
): HTMLCanvasElement {
  const w = preview.width * widthFraction;
  const h = Math.min(preview.height * 0.6, w / LAB_BOX_ASPECT);
  // Sub-pixel drift plus a brightness wobble: a handheld phone resamples the
  // scene differently every frame and the exposure hunts. Without this every
  // "frame" is byte-identical and the stabiliser is being handed a certainty
  // it would never have in a hand.
  const dx = (Math.random() - 0.5) * jitter * w;
  const dy = (Math.random() - 0.5) * jitter * h;
  const x = Math.max(0, Math.min(preview.width - w, (preview.width - w) / 2 + dx));
  const y = Math.max(0, Math.min(preview.height - h, (preview.height - h) / 2 + dy));
  const c = canvasOf(w, h);
  const ctx = ctxOf(c);
  ctx.filter = `brightness(${(0.94 + Math.random() * 0.12).toFixed(3)})`;
  ctx.drawImage(preview, x, y, w, h, 0, 0, c.width, c.height);
  return c;
}

async function live(usable: string[], boxes: Record<string, Region>): Promise<void> {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = { wasm: wasmUrl };
  const rec = await ort.InferenceSession.create("/ocr/ppocr-rec.onnx", {
    executionProviders: ["wasm"], graphOptimizationLevel: "all",
  });

  await log("Live single-pass read inside a centred guide box, on a 1920-wide preview.");
  await log(`${JITTER_FRAMES} jittered frames per cell, through the real Stabiliser.`);
  await log("");

  for (const previewDigit of [30, 20]) {
    const inches = mmToInches(distanceForDigitPx(previewDigit, 1920));
    await log(`--- digits ${previewDigit}px in the preview (~${inches.toFixed(0)}" standoff) ---`);
    await log(`${"box width".padEnd(22)}${"digits fill".padStart(12)}  settled  correct  WRONG  none`);

    for (const fraction of [0.08, 0.10, 0.14, 0.20, 0.28, 0.45]) {
      let settled = 0, correct = 0, wrong = 0, none = 0, n = 0;
      const wrongExamples: string[] = [];

      for (const name of usable) {
        const region = boxes[name];
        if (previewDigit > region.height) continue;
        n++;
        const truth = String(truthOf(name)!);
        const sample = await loadSample(name);
        const preview = buildPreview(sample, region, previewDigit, 1920);

        const stabiliser = new Stabiliser();
        let now = Date.now();
        for (let f = 0; f < JITTER_FRAMES; f++) {
          const crop = jitteredBoxCrop(preview, fraction, 0.04);
          const pass = await livePass(rec, crop);
          // Advance a notional clock rather than sleeping: the stabiliser's
          // window is in milliseconds and the frames would otherwise all land
          // on the same instant.
          now += 150;
          stabiliser.push(pass.reading, pass.confidence, now);
        }
        const value = stabiliser.value();
        if (!value) { none++; continue; }
        settled++;
        if (value.reading === truth) correct++;
        else { wrong++; wrongExamples.push(`${name.slice(0, 20)} -> ${value.reading} (truth ${truth})`); }
      }

      if (!n) continue;
      // How much of the recogniser's own input the digits end up occupying —
      // the quantity that actually decides this.
      const boxW = 1920 * fraction;
      const digitRunW = previewDigit * 0.62 * 6;
      const fill = digitRunW / boxW;
      await log(
        `${(`${(fraction * 100).toFixed(0)}% (${boxW.toFixed(0)}px)`).padEnd(22)}` +
        `${`${(fill * 100).toFixed(0)}%`.padStart(12)}  ` +
        `${String(settled).padStart(7)}  ${String(correct).padStart(7)}  ${String(wrong).padStart(5)}  ${String(none).padStart(4)}  (n=${n})`,
      );
      for (const w of wrongExamples) await log(`      ${w}`);
    }
    await log("");
  }
}

main().catch(async (err) => {
  await log(`FATAL: ${String(err)}\n${(err as Error)?.stack ?? ""}`);
  await fetch("/__done", { method: "POST", body: "fatal" });
});
