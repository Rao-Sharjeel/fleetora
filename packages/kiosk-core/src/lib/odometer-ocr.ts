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

/**
 * Index of '.' in the same charset, for odometers that show tenths.
 *
 * Plenty of clusters read like `34209.3 KM`, and with digits as the only
 * tokens the point was simply skipped: the reading came back `342093`, a
 * number ten times the truth and six digits long, so every plausibility check
 * waved it through. That is the worst shape a wrong reading can have.
 *
 * Verified rather than assumed: PP-OCR's key list is 6623 entries and the
 * decoder's index is the 1-based line number (blank occupies 0), which was
 * checked against all ten digit indices above before this one was trusted.
 */
const SEPARATOR_INDEX = 466;
const SEPARATOR = ".";
const TOKEN_TOKENS: Record<number, string> = { ...DIGIT_TOKENS, [SEPARATOR_INDEX]: SEPARATOR };
const TOKEN_INDICES = Object.keys(TOKEN_TOKENS).map(Number);

/** Digits an odometer must show before a decimal point is believable. */
const MIN_WHOLE_DIGITS = 3;

/** Tenths, or at a stretch hundredths. More than that is not an odometer. */
const MAX_FRACTION_DIGITS = 2;

const CHARSET_SIZE = 6625;

export interface DigitReading {
  digit: string;
  confidence: number;
  /** Other digits the model weighed, best first — what to offer the operator
   * when this position needs confirming. */
  alternatives: string[];
}

export interface OdometerReading {
  /** The whole-number reading, e.g. "316785". This is what gets stored: every
   *  odometer field in the backend is an integer. */
  reading: string;
  /** Tenths as shown on the cluster, e.g. "3" for 34209.3, or null when the
   *  odometer showed none. Carried for display and for the operator to
   *  confirm; never folded into `reading`. */
  fraction: string | null;
  /** `reading` with the point put back, e.g. "34209.3" — what to show. */
  display: string;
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
   * Where the digits are, in `input`'s own pixels. Everything outside it is
   * discarded before any reading happens — see `cropToRegion` at the top of
   * readOdometerOnDevice.
   *
   * This comment used to say the opposite: "a hint, deliberately not a crop".
   * That was true of the tap-to-lock era, when a lock that landed on the
   * gauge panel above the odometer would otherwise have thrown away a readable
   * photo, so the region was read first and hardest while the whole frame
   * stayed in play behind it. The guide box replaced the lock, and with it the
   * region became an instruction rather than a guess — the operator is holding
   * the digits inside a drawn box, and anything else in the frame is what the
   * box exists to exclude. The code changed; this comment did not, and a stale
   * comment on a safety-relevant option is worse than none, because it is
   * believed. The speedometer's "80" and "100" merging into an
   * odometer-shaped "80100" at 0.99 confidence is what the crop prevents.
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
 * The guide box as its own image — everything else is discarded.
 *
 * This is the whole contract of the box: what the guard framed is what gets
 * read, and nothing outside it is ever looked at. Letting the reader fall
 * back to the rest of the frame produced exactly the failure the box exists
 * to prevent — a cluster whose box was filled with 105407 came back 2040,
 * which is the speedometer's "20" and "40" dial markings read as one number.
 * A confident wrong reading is far more expensive than a decline: a decline
 * costs a retake, a wrong number silently corrupts the odometer log and every
 * figure derived from it.
 *
 * Cropped from the original pixels, before toWorkingSize, so framing the
 * digits buys resolution rather than being resampled twice.
 */
function cropToRegion(
  input: HTMLCanvasElement,
  region: { x: number; y: number; width: number; height: number } | undefined,
): HTMLCanvasElement | null {
  if (!region || !input.width || !input.height) return null;
  const x = Math.max(0, Math.round(region.x));
  const y = Math.max(0, Math.round(region.y));
  const width = Math.min(input.width - x, Math.round(region.width));
  const height = Math.min(input.height - y, Math.round(region.height));
  if (width < 16 || height < 8) return null;
  const cropped = document.createElement("canvas");
  cropped.width = width;
  cropped.height = height;
  const ctx = cropped.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(input, x, y, width, height, 0, 0, width, height);
  return cropped;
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
/**
 * Exported for live reading — a recogniser pass on every preview frame, which
 * has to run in a Worker and cannot use the escalating, 12-second pipeline
 * below.
 *
 * Only the CTC decode and the shapes it depends on are shared, and
 * deliberately so: the decode is where a live readout and the authoritative
 * read would drift apart if they were written twice, and drift there means the
 * number an operator watches on screen is not the number that gets logged. The
 * resize and tensor normalisation are left to the caller, since a Worker must
 * build them on an OffscreenCanvas.
 */
export { decode as decodeDigits };
export const RECOGNISER_INPUT_HEIGHT = INPUT_HEIGHT;
export const RECOGNISER_MIN_WIDTH = MIN_INPUT_WIDTH;
export const RECOGNISER_MAX_WIDTH = MAX_INPUT_WIDTH;
export const RECOGNISER_MIN_DIGITS = MIN_DIGITS;
export const RECOGNISER_MAX_DIGITS = MAX_DIGITS;
export const RECOGNISER_CONFIRM_BELOW = DIGIT_CONFIRM_BELOW;
export { assertCharsetMatches };
export const RECOGNISER_SEPARATOR = SEPARATOR;

export interface SplitReading {
  /** The whole-number digits. Everything downstream works on these alone. */
  digits: DigitReading[];
  /** The fractional digits, or empty when there is no believable point. */
  fraction: DigitReading[];
}

/**
 * Separates a decoded run into whole and fractional parts.
 *
 * A point is only believed where it sits like an odometer's: one of them, at
 * least MIN_WHOLE_DIGITS in front, and one or two digits behind. Anything else
 * is treated as a mark the model found on the glass rather than a separator,
 * and dropped — the digits are kept, because `3.42093` read from a dirty
 * cluster should still yield 342093 rather than nothing, and because a
 * separator believed in the wrong place moves the decimal by a factor of ten.
 *
 * Dropping is deliberately the default. A missed point costs the tenths, which
 * no odometer field here can store anyway; a wrongly placed one costs three
 * orders of magnitude and reads as a plausible number.
 */
export function splitDecimal(tokens: DigitReading[]): SplitReading {
  const at = tokens.reduce<number[]>((acc, t, i) => (t.digit === SEPARATOR ? [...acc, i] : acc), []);
  const digitsOnly = tokens.filter((t) => t.digit !== SEPARATOR);
  if (at.length !== 1) return { digits: digitsOnly, fraction: [] };

  const [index] = at;
  const whole = tokens.slice(0, index);
  const after = tokens.slice(index + 1);
  const believable =
    whole.length >= MIN_WHOLE_DIGITS &&
    after.length >= 1 &&
    after.length <= MAX_FRACTION_DIGITS &&
    !after.some((t) => t.digit === SEPARATOR);
  return believable ? { digits: whole, fraction: after } : { digits: digitsOnly, fraction: [] };
}

/** The digits as a string, e.g. "34209" and "3" -> "34209.3". */
export function formatReading(reading: string, fraction: string | null): string {
  return fraction ? `${reading}${SEPARATOR}${fraction}` : reading;
}

function decode(probs: Float32Array, timesteps: number, charsetSize: number): DigitReading[] {
  const digits: DigitReading[] = [];
  let previous = -1;

  for (let t = 0; t < timesteps; t++) {
    const row = t * charsetSize;
    let bestIndex = -1;
    let bestProb = 0;
    for (const index of TOKEN_INDICES) {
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
      // Alternatives stay digits-only: they exist to offer the operator
      // something to tap when a position needs confirming, and "." is never a
      // useful answer to "which digit is this?".
      const ranked = [...DIGIT_INDICES].sort((a, b) => probs[row + b] - probs[row + a]);
      digits.push({
        digit: TOKEN_TOKENS[bestIndex],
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
  /** Tenths, where the cluster showed them. Never part of `value`: every
   *  odometer field in the backend is an integer, and the whole-number part is
   *  what the plausibility checks and the stored reading are about. */
  fraction: string | null;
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
  const counts = new Map<number, { digits: DigitReading[]; fraction: string | null; count: number }>();
  let variants = 0;

  for (const crop of cropVariants(source, box, withContrast)) {
    const { digits, fraction } = splitDecimal(await recogniseCrop(rec, crop));
    if (digits.length < MIN_DIGITS || digits.length > MAX_DIGITS + 1) continue;
    // Compared as a number, not a string: padding sometimes drags a label edge
    // into the crop and it decodes as a leading zero ("0389775" for 389775),
    // which is the same odometer value.
    const value = Number(digits.map((d) => d.digit).join(""));
    const fractionText = fraction.length ? fraction.map((d) => d.digit).join("") : null;
    variants++;
    const entry = counts.get(value);
    if (entry) {
      entry.count++;
      // Variants disagree about the tenths far more than about the whole
      // number — the last drum is often mid-roll and the point itself is one
      // or two pixels. The first variant that saw tenths keeps them, and a
      // variant that saw none does not erase them.
      entry.fraction ??= fractionText;
    } else {
      counts.set(value, { digits, fraction: fractionText, count: 1 });
    }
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
  for (const [value, { digits, fraction, count }] of counts) {
    const text = String(value);
    if (text.length < MIN_DIGITS || text.length > MAX_DIGITS) continue;
    if (excluded.has(value)) continue;
    // Deliberately NOT filtered against lastOdometer here: a mid-roll drum
    // reads one digit short, so 65393 against a last reading of 653000 looks
    // too small and would be dropped before the mid-roll check could see it.
    // The comparison happens in pickBest instead.
    out.push({ value, digits, fraction, agreement: count, variants });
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
    fraction: best.fraction,
    display: formatReading(String(best.value), best.fraction),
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
      // A drum caught mid-roll is exactly the case where the tenths are
      // moving, so they are not offered as fact.
      fraction: null,
      display: text,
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
    fraction: best.fraction,
    display: formatReading(String(best.value), best.fraction),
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
  // Everything below works on the guide box alone when the capture screen
  // supplied one. Detection, the whole-frame pass and every crop variant are
  // therefore all inside the box by construction — see cropToRegion.
  const framed = cropToRegion(input, options.region) ?? input;
  const source = toWorkingSize(framed);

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
    const boxes = [wholeFrame, ...rankBoxes(mergeBoxes(detected)).slice(0, MAX_BOXES)];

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
      const withContrast = attempt.withContrast || box === wholeFrame;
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
