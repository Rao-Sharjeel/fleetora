// The wasm-only build: the default entry drags in the 27 MB WebGPU (jsep)
// runtime, which this never uses.
import * as ort from "onnxruntime-web/wasm";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { detectTextBoxes, mergeBoxes, type TextBox } from "./text-detect";

/** Copied into public/ocr by scripts/copy-ocr-model.mjs — see that file for
 * why they can't simply be imported. */
const REC_MODEL_URL = "/ocr/ppocr-rec.onnx";
const DET_MODEL_URL = "/ocr/ppocr-det.onnx";

/**
 * On-device odometer reading (PP-OCRv4, ONNX Runtime Web).
 *
 * Measured against real dashboard photos, not rendered text — synthetic images
 * misrepresented real clusters badly enough to be misleading, scoring 27/28 on
 * a pipeline that then failed on the first real photo. On 8 real photos this
 * reads 7 correctly, gets 0 wrong, and declines 1: a mechanical drum caught
 * mid-roll, where the digit is genuinely ambiguous. The server's Tesseract
 * path reads 1 of the same 8.
 *
 * Wrong readings matter far more than declines. A decline costs the operator a
 * retake; a wrong number silently corrupts the odometer log and every
 * fuel-efficiency and service-interval figure derived from it. The choices
 * below trade hit-rate for that.
 */

/** Model input height is fixed by the architecture; width is dynamic. */
const INPUT_HEIGHT = 48;

/**
 * Longest edge the pipeline works at.
 *
 * Captures now come from the camera's photo pipeline where that exists, which
 * on a modern phone means something like 4032x3024. The recogniser benefits
 * from those pixels, but the whole-image passes here — equalise, autoContrast —
 * are per-pixel JavaScript loops, and running them over 12 MP turns a slow
 * capture into an unusable one. This keeps roughly double the old preview's
 * detail while leaving those loops bounded.
 */
const WORK_LIMIT = 2400;

/**
 * How many detected regions to actually read.
 *
 * A dashboard detects as a dozen-plus text regions — dial numbers, warning
 * text, the trip meter, badge lettering — and each one was being read at up to
 * six crop variants, three times over as the attempts escalated. Ranking them
 * by how odometer-shaped they are and reading only the best few is most of the
 * speed-up, because the odometer is reliably among the first handful.
 */
const MAX_BOXES = 5;

/**
 * Widths below this collapse repeated digits. CTC merges identical adjacent
 * labels unless a blank separates them, and at a crop's natural width there are
 * too few timesteps to emit one: "880088" came back as "88088" and "111111" as
 * "1111". Odometers repeat digits often — 385005 and 389775 are both in the
 * real sample set — so this is not an edge case.
 */
const MIN_INPUT_WIDTH = 320;

/** Beyond this the extra timesteps buy nothing and cost inference time. */
const MAX_INPUT_WIDTH = 640;

/** Per-character floor; below it the timestep is treated as blank. */
const MIN_CHAR_PROB = 0.3;

/**
 * A digit below this is offered to the operator to confirm rather than
 * accepted silently. On the one photo that read wrong, the offending digit
 * scored 0.746 while every correct digit across every photo scored at least
 * 0.993 — a wide gap to sit in — and the true digit was the runner-up.
 */
const DIGIT_CONFIRM_BELOW = 0.95;

/** An odometer is realistically 4-7 digits: fewer is a partial read, more has
 * swept in a trip meter or a dial number. */
const MIN_DIGITS = 4;
const MAX_DIGITS = 7;

/** Fraction of crop variants that must agree before a reading is trusted. */
const MIN_VARIANT_AGREEMENT = 5 / 6;

/**
 * Floor on how many variants a candidate must have been seen in, independent
 * of the ratio above. A box that only produced one usable crop satisfies
 * `agreement / variants >= MIN_VARIANT_AGREEMENT` trivially (1/1 = 100%) without
 * any actual cross-variant corroboration — on a real photo this is what let a
 * single contaminated read ("1324219" from one crop that caught a label edge)
 * through as "fully agreed" once a competing misread was merged away. Two
 * independent reads agreeing is the minimum that counts as agreement at all.
 */
const MIN_AGREEING_VARIANTS = 2;

/** Bar for the digits that *were* read in the mid-roll case. Lower than
 * DIGIT_CONFIRM_BELOW because the operator is confirming the result anyway,
 * and on a real drum the readable digits scored as low as 0.948. */
const MID_ROLL_MIN_DIGIT = 0.9;

/**
 * How far above the last reading a mid-roll candidate may imply.
 *
 * Mid-roll means the same odometer with its final digit between numbers, so
 * the true value sits just above the last recorded one. Without this bound the
 * digit-count test alone was enough: a correct 5-digit read of 84417 against a
 * 6-digit recorded 200000 was taken as "844 17_" — a complete, high-confidence
 * reading turned into a mid-roll on a vehicle it had nothing to do with, and
 * since no screen implements the mid-roll prompt it surfaced to the operator
 * as "couldn't read, try another angle".
 */
const MID_ROLL_MAX_RATIO = 1.1;

/**
 * Indices of '0'-'9' in PP-OCR's 6625-entry charset (`<blank>` + keys + ' ').
 * Scattered rather than contiguous, so looked up rather than derived from a
 * range; `assertCharsetMatches` re-checks against the model's output width.
 */
const DIGIT_TOKENS: Record<number, string> = {
  26: "0", 93: "1", 25: "2", 94: "3", 632: "4",
  631: "5", 933: "6", 29: "7", 27: "8", 1109: "9",
};
const DIGIT_INDICES = Object.keys(DIGIT_TOKENS).map(Number);
const CHARSET_SIZE = 6625;

export interface DigitReading {
  digit: string;
  confidence: number;
  /** Other digits the model weighed, best first — what to offer the operator
   * when this position needs confirming. */
  alternatives: string[];
}

export interface OdometerReading {
  /** The reading as digits, e.g. "316785". */
  reading: string;
  /** Mean confidence across the digits. */
  confidence: number;
  digits: DigitReading[];
  /** Positions (0-based) the operator should confirm. Empty means none. */
  uncertainPositions: number[];
  /** True when the digits read cleanly but one trailing digit is missing —
   * a mechanical drum caught mid-roll. The operator supplies the last digit
   * rather than retaking a photo that would look the same. */
  missingTrailingDigit: boolean;
  /** True when nothing needs confirming and the value can be prefilled. */
  confident: boolean;
  /**
   * The digits were read cleanly, but the number is below the vehicle's last
   * recorded odometer, so it can't be accepted as a new reading.
   *
   * This is reported rather than folded into "couldn't read" because the two
   * need opposite responses from the operator. A failed read wants another
   * photo; this one will give the identical answer however many times it is
   * retaken, and what it actually means is that the recorded reading is wrong,
   * the cluster has been replaced, or this is the wrong vehicle — all of which
   * belong with an administrator.
   */
  belowLastOdometer: boolean;
}

export interface ReadOdometerOptions {
  /** The vehicle's last recorded odometer. Candidates below it are rejected —
   * this is what stops a QR sticker or a dial number being accepted. */
  lastOdometer?: number;
  /** Numbers to never accept, such as the digits of the scanned vehicle QR:
   * its own label appeared as a false candidate in every real photo tested. */
  excludeValues?: number[];
  /**
   * Where the operator said the digits are, in `input`'s own pixels.
   *
   * A hint, deliberately not a crop. The capture screen used to crop the frame
   * to this region before handing it over, which meant a lock that landed on
   * the wrong thing threw away a perfectly readable photo: on a real gate, a
   * tap near the odometer locked onto the temperature/fuel gauge panel above
   * it, and the reader was handed C/H/E/F and blamed for not finding a number
   * everyone else could see. Read first and read hardest, but the whole frame
   * and the detector's own boxes are still tried behind it.
   */
  region?: { x: number; y: number; width: number; height: number };
}

let recSession: Promise<ort.InferenceSession> | null = null;
let detSession: Promise<ort.InferenceSession> | null = null;

function createSession(url: string): Promise<ort.InferenceSession> {
  // Single-threaded on purpose: multi-threaded WASM needs cross-origin
  // isolation (COOP/COEP), which the kiosk isn't served with.
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = { wasm: wasmUrl };
  return ort.InferenceSession.create(url, {
    executionProviders: ["wasm"],
    graphOptimizationLevel: "all",
  });
}

function getRecSession(): Promise<ort.InferenceSession> {
  if (!recSession) {
    // Clear on failure so the next attempt retries rather than caching it.
    recSession = createSession(REC_MODEL_URL).catch((err) => {
      recSession = null;
      throw err;
    });
  }
  return recSession;
}

function getDetSession(): Promise<ort.InferenceSession> {
  if (!detSession) {
    detSession = createSession(DET_MODEL_URL).catch((err) => {
      detSession = null;
      throw err;
    });
  }
  return detSession;
}

/**
 * The digit region nearest a point the operator tapped, in source pixels.
 *
 * The detector is the weak link in this pipeline — it is what fails on a
 * glare-washed cluster, and what collapses when the digits already fill the
 * frame. Letting the operator say "they are here" turns a failure into a
 * gesture: the person holding the phone can always see the odometer, and only
 * needs to point at it.
 *
 * `x`/`y` are normalised 0-1 in the source's own coordinates. A box containing
 * the point wins; failing that, the nearest box close enough to have been
 * aimed at, so a tap that lands just off the glyphs still works. Failing that
 * too, a band around the tap itself — see `bandAround`.
 *
 * Boxes are never returned on proximity alone. A dashboard is covered in text
 * a text detector is happy to box: the gauge scale's C/H and E/F lettering,
 * warning labels, badge type. On a real gate a tap on the odometer returned
 * the temperature/fuel panel sitting just above it, because that panel was the
 * nearest thing the detector had found and nothing checked whether it could
 * plausibly be a run of digits. `looksLikeDigits` is that check.
 */
export async function findDigitsNear(
  source: HTMLCanvasElement,
  x: number,
  y: number,
): Promise<TextBox | null> {
  const px = x * source.width;
  const py = y * source.height;

  const det = await getDetSession();
  const boxes = mergeBoxes([await detectTextBoxes(det, source, source.width, source.height)]);
  if (!boxes.length) return bandAround(source, px, py);

  const area = (b: TextBox) => (b.x2 - b.x1) * (b.y2 - b.y1);
  const containing = boxes.filter((b) => px >= b.x1 && px <= b.x2 && py >= b.y1 && py <= b.y2);
  // Smallest containing box that could be a number: on a cluster the digits
  // often sit inside a larger detected panel, and the tighter one is the line
  // we want — but only while it still looks like a line of digits. Smallest
  // alone picked out single glyphs of the gauge lettering.
  const plausible = containing.filter((b) => looksLikeDigits(b, source));
  if (plausible.length) return [...plausible].sort((a, b) => area(a) - area(b))[0];

  const gapX = (b: TextBox) => Math.max(b.x1 - px, 0, px - b.x2);
  const gapY = (b: TextBox) => Math.max(b.y1 - py, 0, py - b.y2);
  // Only along the line, never across it. The case this branch exists for is a
  // tap that landed just left or right of the glyphs, and allowing the same
  // slack vertically is what let a tap on the odometer lock onto the gauge
  // panel above it: on a cluster the rows are stacked close together, and
  // "near" in a straight-line sense does not mean "the row they pointed at".
  const sameLine = (b: TextBox) =>
    looksLikeDigits(b, source) &&
    gapY(b) <= (b.y2 - b.y1) * 0.3 &&
    gapX(b) <= Math.min(source.width, source.height) / 8;
  const nearest = boxes.filter(sameLine).sort((a, b) => gapX(a) - gapX(b))[0];

  return nearest ?? bandAround(source, px, py);
}

/**
 * Whether a detected box could be a run of odometer digits.
 *
 * Shape only, and deliberately loose — this rules out the things that are
 * plainly not a number, not everything that isn't one. A six-digit odometer is
 * markedly wider than it is tall, and tall enough to be worth reading; single
 * letters on a gauge scale are near-square, and a thin strip of warning text
 * spans the cluster.
 */
function looksLikeDigits(box: TextBox, source: HTMLCanvasElement): boolean {
  const width = box.x2 - box.x1;
  const height = box.y2 - box.y1;
  if (height <= 0 || width <= 0) return false;
  const aspect = width / height;
  return aspect >= 1.6 && aspect <= 14 && height >= source.height * 0.015;
}

/**
 * A band across the tap, for when the detector found nothing usable there.
 *
 * The operator pointing at the odometer is better information than anything
 * else on offer: they can see it. Handing back a band centred on their finger
 * lets the recogniser try the right part of the picture even when the detector
 * could not box it — which is the failure this whole gesture exists to route
 * around, and is common on exactly the clusters that need it, where glare or
 * digits filling the frame defeat detection. Scored 0 to mark it as the
 * operator's guess rather than a detection.
 */
function bandAround(source: HTMLCanvasElement, px: number, py: number): TextBox {
  const halfHeight = source.height * 0.06;
  const halfWidth = source.width * 0.26;
  return {
    x1: Math.max(0, px - halfWidth),
    y1: Math.max(0, py - halfHeight),
    x2: Math.min(source.width, px + halfWidth),
    y2: Math.min(source.height, py + halfHeight),
    score: 0,
  };
}

/** Warms both models so the first capture isn't waiting on a download. */
export function preloadOdometerModel(): void {
  Promise.all([getRecSession(), getDetSession()]).catch(() => {
    // Best-effort: a failure here just means falling back to the server.
  });
}

function drawTo(source: CanvasImageSource, width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Canvas 2D context unavailable.");
  // Canvas defaults to cheap smoothing, which is visibly worse than the
  // bilinear resampling the Python harness measured against — enough to flip a
  // marginal read on a low-contrast drum.
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, width, height);
  return canvas;
}

function mapGrey(canvas: HTMLCanvasElement, lut: (grey: number) => number): HTMLCanvasElement {
  const out = drawTo(canvas, canvas.width, canvas.height);
  const ctx = out.getContext("2d", { willReadFrequently: true })!;
  const image = ctx.getImageData(0, 0, out.width, out.height);
  const data = image.data;
  for (let i = 0; i < data.length; i += 4) {
    const grey = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0;
    const mapped = lut(grey);
    data[i] = data[i + 1] = data[i + 2] = mapped;
  }
  ctx.putImageData(image, 0, 0);
  return out;
}

/**
 * Grayscale histogram equalisation.
 *
 * A glare-washed truck gauge hid its odometer from the detector completely —
 * nine regions found across the cluster, none covering the digits, though they
 * read fine once cropped by hand. Detecting over an equalised copy finds them.
 */
function equalise(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const histogram = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 4) {
    histogram[(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0]++;
  }
  const lut = new Uint8Array(256);
  const pixels = canvas.width * canvas.height;
  let cumulative = 0;
  for (let v = 0; v < 256; v++) {
    cumulative += histogram[v];
    lut[v] = Math.round((cumulative / pixels) * 255);
  }
  return mapGrey(canvas, (grey) => lut[grey]);
}

/** Linear contrast stretch to the full range. */
function autoContrast(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  let lo = 255;
  let hi = 0;
  for (let i = 0; i < data.length; i += 4) {
    const grey = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0;
    if (grey < lo) lo = grey;
    if (grey > hi) hi = grey;
  }
  const span = Math.max(1, hi - lo);
  return mapGrey(canvas, (grey) => Math.max(0, Math.min(255, ((grey - lo) / span) * 255)));
}

/** Multiplies contrast about mid-grey, keeping colour. */
function boostContrast(canvas: HTMLCanvasElement, factor: number): HTMLCanvasElement {
  const out = drawTo(canvas, canvas.width, canvas.height);
  const ctx = out.getContext("2d", { willReadFrequently: true })!;
  const image = ctx.getImageData(0, 0, out.width, out.height);
  const data = image.data;
  for (let i = 0; i < data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      data[i + c] = Math.max(0, Math.min(255, (data[i + c] - 128) * factor + 128));
    }
  }
  ctx.putImageData(image, 0, 0);
  return out;
}

/** Downscales to WORK_LIMIT if needed; returns the original when it already
 * fits, so the common preview-sized capture costs nothing. */
function toWorkingSize(source: HTMLCanvasElement): HTMLCanvasElement {
  const longest = Math.max(source.width, source.height);
  if (longest <= WORK_LIMIT) return source;
  const scale = WORK_LIMIT / longest;
  return drawTo(source, Math.round(source.width * scale), Math.round(source.height * scale));
}

/**
 * The operator's locked region as a box in the working image's coordinates.
 *
 * Two things to get right. The region arrives in the captured frame's pixels
 * and `toWorkingSize` may have shrunk that frame, so it has to be rescaled or
 * it points somewhere else entirely. And it is clamped: a region that has
 * drifted off the frame is dropped rather than read as a sliver of edge.
 */
function regionBox(
  input: HTMLCanvasElement,
  source: HTMLCanvasElement,
  region: { x: number; y: number; width: number; height: number } | undefined,
): TextBox | null {
  if (!region || !input.width) return null;
  const scale = source.width / input.width;
  const x1 = Math.max(0, Math.round(region.x * scale));
  const y1 = Math.max(0, Math.round(region.y * scale));
  const x2 = Math.min(source.width, Math.round((region.x + region.width) * scale));
  const y2 = Math.min(source.height, Math.round((region.y + region.height) * scale));
  if (x2 - x1 < 8 || y2 - y1 < 6) return null;
  return { x1, y1, x2, y2, score: 1 };
}

/**
 * Orders detected regions by how much they look like an odometer.
 *
 * An odometer is a short, wide run of digits occupying a meaningful part of the
 * cluster. Dial numbers are small and near-square; warning text is long and
 * thin. This is only an ordering — nothing is discarded on shape alone, the cap
 * does that — so a misjudged box costs position, not the reading.
 */
function rankBoxes(boxes: TextBox[]): TextBox[] {
  return [...boxes]
    .map((box) => {
      const width = box.x2 - box.x1;
      const height = box.y2 - box.y1;
      const aspect = height > 0 ? width / height : 0;
      // Peaks around 4:1 and falls away either side.
      const aspectFit = 1 / (1 + Math.abs(Math.log(Math.max(aspect, 0.01) / 4)));
      return { box, rank: aspectFit * Math.sqrt(width * height) * box.score };
    })
    .sort((a, b) => b.rank - a.rank)
    .map((entry) => entry.box);
}

function assertCharsetMatches(charsetSize: number): void {
  if (charsetSize !== CHARSET_SIZE) {
    throw new Error(
      `Unexpected charset size ${charsetSize} (expected ${CHARSET_SIZE}) — DIGIT_TOKENS no longer matches the model.`,
    );
  }
}

/**
 * Greedy CTC decode restricted to digits.
 *
 * Only blank and 0-9 can be emitted, so the model can't offer "S" where it
 * means 5, and unit text like "km" inside the crop drops out instead of being
 * forced into a number.
 */
function decode(probs: Float32Array, timesteps: number, charsetSize: number): DigitReading[] {
  const digits: DigitReading[] = [];
  let previous = -1;

  for (let t = 0; t < timesteps; t++) {
    const row = t * charsetSize;
    let bestIndex = -1;
    let bestProb = 0;
    for (const index of DIGIT_INDICES) {
      const p = probs[row + index];
      if (p > bestProb) {
        bestProb = p;
        bestIndex = index;
      }
    }
    if (bestIndex < 0 || bestProb < MIN_CHAR_PROB || probs[row] > bestProb) {
      previous = 0; // blank — also what lets a repeated digit be emitted twice
      continue;
    }
    if (bestIndex !== previous) {
      const ranked = [...DIGIT_INDICES].sort((a, b) => probs[row + b] - probs[row + a]);
      digits.push({
        digit: DIGIT_TOKENS[bestIndex],
        confidence: bestProb,
        alternatives: ranked.slice(1, 4).map((i) => DIGIT_TOKENS[i]),
      });
    }
    previous = bestIndex;
  }
  return digits;
}

async function recogniseCrop(session: ort.InferenceSession, crop: HTMLCanvasElement): Promise<DigitReading[]> {
  if (crop.width < 4 || crop.height < 4) return [];
  const width = Math.min(
    MAX_INPUT_WIDTH,
    Math.max(MIN_INPUT_WIDTH, Math.round((crop.width * INPUT_HEIGHT) / crop.height)),
  );
  const scratch = drawTo(crop, width, INPUT_HEIGHT);
  const ctx = scratch.getContext("2d", { willReadFrequently: true })!;
  const { data } = ctx.getImageData(0, 0, width, INPUT_HEIGHT);

  const plane = width * INPUT_HEIGHT;
  const tensor = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const p = i * 4;
    // PaddleOCR's normalisation: 0-1, then to -1..1.
    tensor[i] = (data[p] / 255 - 0.5) / 0.5;
    tensor[plane + i] = (data[p + 1] / 255 - 0.5) / 0.5;
    tensor[2 * plane + i] = (data[p + 2] / 255 - 0.5) / 0.5;
  }

  const input = new ort.Tensor("float32", tensor, [1, 3, INPUT_HEIGHT, width]);
  const output = (await session.run({ [session.inputNames[0]]: input }))[session.outputNames[0]];
  const [, timesteps, charsetSize] = output.dims as number[];
  assertCharsetMatches(charsetSize);
  // The exported graph ends in a softmax, so these are already probabilities.
  return decode(output.data as Float32Array, timesteps, charsetSize);
}

/**
 * Crops of one detected box at several paddings and contrasts.
 *
 * PP-OCR's boxes hug the glyphs, and one that shaved the digits read 376785 for
 * 316785 at 0.95 confidence — a wrong value *higher* than the true one, so the
 * last-odometer filter would have passed it. Padding fixes that. And when a
 * crop sits near a decision boundary the answer flips under small changes,
 * which is exactly when it shouldn't be trusted — so disagreement is a signal.
 */
function cropVariants(source: HTMLCanvasElement, box: TextBox, withContrast: boolean): HTMLCanvasElement[] {
  const width = box.x2 - box.x1;
  const height = box.y2 - box.y1;
  const out: HTMLCanvasElement[] = [];
  for (const [padX, padY] of [[0.02, 0.1], [0.04, 0.25], [0.06, 0.4]]) {
    const x1 = Math.max(0, Math.round(box.x1 - width * padX));
    const y1 = Math.max(0, Math.round(box.y1 - height * padY));
    const x2 = Math.min(source.width, Math.round(box.x2 + width * padX));
    const y2 = Math.min(source.height, Math.round(box.y2 + height * padY));
    if (x2 - x1 < 4 || y2 - y1 < 4) continue;

    const crop = document.createElement("canvas");
    crop.width = x2 - x1;
    crop.height = y2 - y1;
    const ctx = crop.getContext("2d", { willReadFrequently: true });
    if (!ctx) continue;
    ctx.drawImage(source, x1, y1, crop.width, crop.height, 0, 0, crop.width, crop.height);
    out.push(crop);
    if (withContrast) out.push(boostContrast(crop, 2.0));
  }
  return out;
}

interface BoxCandidate {
  value: number;
  digits: DigitReading[];
  agreement: number;
  variants: number;
}

/** Reads one detected region across its crop variants and returns whatever
 * plausible odometer values they agreed on. */
async function readBox(
  rec: ort.InferenceSession,
  source: HTMLCanvasElement,
  box: TextBox,
  withContrast: boolean,
  options: ReadOdometerOptions,
): Promise<BoxCandidate[]> {
  const counts = new Map<number, { digits: DigitReading[]; count: number }>();
  let variants = 0;

  for (const crop of cropVariants(source, box, withContrast)) {
    const digits = await recogniseCrop(rec, crop);
    if (digits.length < MIN_DIGITS || digits.length > MAX_DIGITS + 1) continue;
    // Compared as a number, not a string: padding sometimes drags a label edge
    // into the crop and it decodes as a leading zero ("0389775" for 389775),
    // which is the same odometer value.
    const value = Number(digits.map((d) => d.digit).join(""));
    variants++;
    const entry = counts.get(value);
    if (entry) entry.count++;
    else counts.set(value, { digits, count: 1 });
  }
  if (!variants) return [];

  // Merge a spurious edge digit into its one-digit-shorter counterpart.
  // Padding sometimes drags in a neighbouring label — an "ODO" caption sitting
  // right above the digit row is enough — and it decodes as one extra digit
  // at either end: 324219 comes back as 1324219 on some variants and 324219 on
  // others. Comparing as numbers already collapses a leading-zero version of
  // the same read, but a non-zero extra digit is a different number and splits
  // the vote instead, so neither form reaches the agreement bar even though
  // most variants found the same physical reading. When the shorter form is
  // *also* independently seen, that is strong evidence the edge digit came
  // from outside the odometer, so its votes are credited to the shorter read
  // rather than left to compete against it.
  for (const [value, entry] of [...counts]) {
    const text = String(value);
    if (text.length <= MIN_DIGITS) continue;
    for (const strippedText of [text.slice(1), text.slice(0, -1)]) {
      if (strippedText.length < MIN_DIGITS) continue;
      const target = counts.get(Number(strippedText));
      if (target) {
        target.count += entry.count;
        counts.delete(value);
        break;
      }
    }
  }

  const excluded = new Set(options.excludeValues ?? []);
  const out: BoxCandidate[] = [];
  for (const [value, { digits, count }] of counts) {
    const text = String(value);
    if (text.length < MIN_DIGITS || text.length > MAX_DIGITS) continue;
    if (excluded.has(value)) continue;
    // Deliberately NOT filtered against lastOdometer here: a mid-roll drum
    // reads one digit short, so 65393 against a last reading of 653000 looks
    // too small and would be dropped before the mid-roll check could see it.
    // The comparison happens in pickBest instead.
    out.push({ value, digits, agreement: count, variants });
  }
  return out;
}

/** Best of a set of candidates: agreement first, digit confidence as tie-break.
 *
 * Agreement leads because confidence alone is too thin a discriminator — on one
 * photo two speedo dial numbers merged into an odometer-shaped "120140" scoring
 * 0.9958 against the true value's 0.9984. */
function pickBest(candidates: BoxCandidate[], lastOdometer: number | undefined): BoxCandidate | null {
  let best: BoxCandidate | null = null;
  for (const candidate of candidates) {
    // A reading below the vehicle's last odometer is some other number on the
    // cluster — a trip meter, a dial marking, or the QR sticker.
    if (lastOdometer !== undefined && candidate.value < lastOdometer) continue;
    if (
      !best ||
      candidate.agreement > best.agreement ||
      (candidate.agreement === best.agreement && meanConfidence(candidate.digits) > meanConfidence(best.digits))
    ) {
      best = candidate;
    }
  }
  return best;
}

/** Whether a candidate's cross-variant agreement is strong enough to trust —
 * both the ratio and an absolute floor, since a 1-of-1 "agreement" is really
 * a sample size of one. */
function hasAgreement(candidate: BoxCandidate): boolean {
  return candidate.variants >= MIN_AGREEING_VARIANTS && candidate.agreement / candidate.variants >= MIN_VARIANT_AGREEMENT;
}

function meanConfidence(digits: DigitReading[]): number {
  return digits.reduce((sum, d) => sum + d.confidence, 0) / digits.length;
}

function toReading(best: BoxCandidate): OdometerReading {
  const uncertainPositions = best.digits
    .map((d, i) => (d.confidence < DIGIT_CONFIRM_BELOW ? i : -1))
    .filter((i) => i >= 0);
  return {
    reading: String(best.value),
    confidence: meanConfidence(best.digits),
    digits: best.digits,
    uncertainPositions,
    missingTrailingDigit: false,
    confident: uncertainPositions.length === 0,
    belowLastOdometer: false,
  };
}

/**
 * A read that is one digit short of what the vehicle's history implies.
 *
 * Both photos this pipeline declines are mechanical drums caught mid-roll,
 * where the last digit sits between two numbers. The other digits read
 * correctly — sample 1 gives 65393 against a true 653931 — so declining throws
 * away five correct digits and asks for a retake that cannot help, because the
 * drum is still between numbers. Offering the trailing position instead turns
 * it into one tap, on the digit a person standing at the vehicle can read
 * better than any model.
 */
function asMissingTrailingDigit(
  candidates: BoxCandidate[],
  lastOdometer: number | undefined,
): OdometerReading | null {
  if (lastOdometer === undefined) return null;
  const expectedDigits = String(lastOdometer).length;

  for (const candidate of candidates.sort((a, b) => b.agreement - a.agreement)) {
    const text = String(candidate.value);
    if (text.length !== expectedDigits - 1) continue;
    // Every digit that *was* read has to be solid, or this is just a bad read.
    if (candidate.digits.some((d) => d.confidence < MID_ROLL_MIN_DIGIT)) continue;
    // With any trailing digit, does it land at or above the last reading?
    if (Number(text + "9") < lastOdometer) continue;
    // ...and not absurdly above it. The same drum a little further on, not a
    // different odometer entirely.
    if (Number(text + "0") > lastOdometer * MID_ROLL_MAX_RATIO) continue;
    return {
      reading: text,
      confidence: meanConfidence(candidate.digits),
      digits: candidate.digits,
      uncertainPositions: [text.length],
      missingTrailingDigit: true,
      confident: false,
      belowLastOdometer: false,
    };
  }
  return null;
}

/**
 * A clean read that only failed the "must not go backwards" test.
 *
 * pickBest drops these, and without this they surface as "couldn't read" — so
 * the operator retakes the same photo until the attempt limit, and nobody
 * learns that the number was read perfectly and rejected on plausibility.
 */
function asBelowLastOdometer(
  candidates: BoxCandidate[],
  lastOdometer: number | undefined,
): OdometerReading | null {
  if (lastOdometer === undefined) return null;
  const expectedDigits = String(lastOdometer).length;
  const below = candidates
    .filter(
      (c) =>
        c.value < lastOdometer &&
        String(c.value).length >= MIN_DIGITS &&
        // Within a digit of the recorded reading's magnitude. Two or more
        // short is not "this odometer went backwards", it is some other
        // number on the cluster — on the mid-roll sample it surfaced the
        // vehicle's own registration from a sticker (1131 against 640852),
        // and announcing that as a rejected odometer reading is worse than
        // saying nothing.
        Math.abs(String(c.value).length - expectedDigits) <= 1,
    )
    // Same ordering pickBest uses, so this names the reading that would have
    // won had the floor not excluded it.
    .sort((a, b) => b.agreement - a.agreement || meanConfidence(b.digits) - meanConfidence(a.digits));
  const best = below[0];
  if (!best || !hasAgreement(best)) return null;
  return {
    reading: String(best.value),
    confidence: meanConfidence(best.digits),
    digits: best.digits,
    uncertainPositions: [],
    missingTrailingDigit: false,
    confident: false,
    belowLastOdometer: true,
  };
}

/**
 * Reads the odometer from a dashboard capture.
 *
 * Returns null when nothing trustworthy was found, which the caller treats as
 * "ask the operator" rather than as an error.
 */
export async function readOdometerOnDevice(
  input: HTMLCanvasElement,
  options: ReadOdometerOptions = {},
): Promise<OdometerReading | null> {
  const [det, rec] = await Promise.all([getDetSession(), getRecSession()]);
  const source = toWorkingSize(input);

  // Escalating rather than doing everything up front. Running all three
  // detection passes and all six crop variants took ~6s per capture in the
  // browser, which is far too slow for a gate. Most dashboards are read on the
  // first pass; the expensive work now only happens when the cheap attempt
  // comes back empty or unconvincing.
  const attempts: Array<{ extraPasses: () => HTMLCanvasElement[]; withContrast: boolean }> = [
    { extraPasses: () => [], withContrast: false },
    { extraPasses: () => [], withContrast: true },
    { extraPasses: () => [equalise(source), autoContrast(source)], withContrast: true },
  ];

  // Escalation stops here even if untried passes remain. Measured in-browser on
  // real photos: an easy dashboard finishes in ~2.1-2.6s, and the hard ones run
  // up to ~16s. The budget is set above that ceiling deliberately — a rare long
  // wait is preferred to handing the operator a keypad on a reading the
  // pipeline would have got right. The capture screen shows progress
  // throughout, so the wait is visible rather than a frozen screen.
  // Was 22s, which is far too long to stand at a gate holding a phone up to a
  // windscreen — long enough that operators assumed it had hung. Ranking and
  // capping the boxes above cut the per-attempt cost enough that the ceiling
  // can come down with it; a capture that still hasn't resolved by here is one
  // the operator is better off typing than waiting on.
  const DEADLINE_MS = 12000;
  const startedAt = Date.now();

  let allCandidates: BoxCandidate[] = [];
  // Kept across attempts, unlike allCandidates. A mid-roll drum reads cleanly
  // on the cheap first pass and then degrades once contrast is pushed — the
  // separator bars start decoding as 1s — so the good short read has to
  // survive the later attempts that overwrite it.
  const seenCandidates: BoxCandidate[] = [];
  let detected: Awaited<ReturnType<typeof detectTextBoxes>>[] = [];
  for (const [index, attempt] of attempts.entries()) {
    if (index > 0 && Date.now() - startedAt > DEADLINE_MS) break;

    const extra = attempt.extraPasses();
    if (index === 0 || extra.length) {
      // Only re-detect when there is a new pass to run — attempts 1 and 2
      // share one box set and differ only in how hard they read it.
      detected = detected.concat(
        await Promise.all(
          (index === 0 ? [source] : extra).map((pass) =>
            detectTextBoxes(det, pass, source.width, source.height),
          ),
        ),
      );
    }
    // The whole frame, always tried first and never subject to MAX_BOXES.
    //
    // The detector finds text lines *within* a scene, and falls apart when the
    // text is the scene: on captures cropped tight to the digits it returns
    // zero boxes, or splits the run in two, and a reading that the recogniser
    // gets at 1.00 confidence is thrown away. Measured on the sample set
    // (tools/odometer-eval), digit-filling crops went 2/5 -> 4/5 with this,
    // while the full-dashboard photos stayed at 7/8 and nothing read wrong —
    // on a wide scene the whole-frame pass simply finds no valid digit run and
    // contributes nothing.
    //
    // It is first because it is also the fast path: a well-aimed capture now
    // resolves on one box in the cheapest attempt instead of working through
    // a dashboard's worth of detected regions.
    const wholeFrame: TextBox = { x1: 0, y1: 0, x2: source.width, y2: source.height, score: 1 };
    // The operator's own region first where there is one. It is the best prior
    // available — the person holding the phone can see the odometer — but it is
    // only a prior: the whole frame and the detected boxes follow it, so a lock
    // that missed costs a few hundred milliseconds instead of the reading.
    const tapped = regionBox(input, source, options.region);
    const boxes = [...(tapped ? [tapped] : []), wholeFrame, ...rankBoxes(mergeBoxes(detected)).slice(0, MAX_BOXES)];

    allCandidates = [];
    for (const box of boxes) {
      // Checked per box, not just per attempt: one attempt across several boxes
      // could already outrun the budget on its own, and the whole point of the
      // deadline is that the operator gets an answer either way.
      if (Date.now() - startedAt > DEADLINE_MS) break;
      // Contrast variants are forced for the whole-frame box. Its paddings all
      // clamp to the same rectangle, so without them its "variants" are three
      // identical crops and the agreement check — the thing that catches a
      // confident wrong read — passes vacuously. This matches what was
      // measured in tools/odometer-eval, where every box gets a contrast pass.
      const withContrast = attempt.withContrast || box === wholeFrame || box === tapped;
      allCandidates.push(...(await readBox(rec, source, box, withContrast, options)));
    }
    seenCandidates.push(...allCandidates);

    const best = pickBest(allCandidates, options.lastOdometer);
    if (best && hasAgreement(best)) {
      return toReading(best);
    }

    // Escalating won't fix a drum that is physically between two numbers, so
    // once a confident short read appears, stop and let the operator supply
    // the digit. Not on the first pass, which is the cheapest and least sure.
    if (index > 0) {
      const midRoll = asMissingTrailingDigit(seenCandidates, options.lastOdometer);
      if (midRoll) return midRoll;
    }
  }

  // Nothing agreed. Before giving up, check whether this is the mid-roll case:
  // a solid read that is simply one digit short.
  const midRoll = asMissingTrailingDigit(seenCandidates, options.lastOdometer);
  if (midRoll) return midRoll;

  // Last: a read that was fine except for going backwards. Reported so the
  // operator is told that, rather than being sent to retake a photo that will
  // keep producing the same rejected number.
  return asBelowLastOdometer(seenCandidates, options.lastOdometer);
}
