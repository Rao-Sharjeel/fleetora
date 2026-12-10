/**
 * Reads the digits inside the guide box, once per preview frame, off the main
 * thread.
 *
 * There is no detection pass here, and that is the whole idea. The guide box
 * is small enough that the operator fills it with the digits, so the box *is*
 * the crop — which is the condition the recogniser was always best at and the
 * one the kiosk never gave it. tools/odometer-sim measured the difference: a
 * crop the digits fill reads 6/6 correctly down to 12px digits, while the same
 * digits inside the old 60% x 40% box declined or came back wrong, because the
 * detector's 960px limit shrank a 12px digit to 4.8px and the whole-frame pass
 * shrank it to 0.5px. A small box removes both resizes instead of fighting
 * them.
 *
 * One pass, no crop variants, no escalation, no deadline. That makes it fast
 * enough to run live and *less* trustworthy than readOdometerOnDevice, which
 * still does the authoritative read at capture time. The live number is an
 * aiming aid; it is not what gets logged.
 */
import * as ort from "onnxruntime-web/wasm";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import {
  decodeDigits, assertCharsetMatches, splitDecimal, formatReading,
  RECOGNISER_INPUT_HEIGHT, RECOGNISER_MIN_WIDTH, RECOGNISER_MAX_WIDTH,
  RECOGNISER_MIN_DIGITS, RECOGNISER_MAX_DIGITS,
} from "@fleetora/kiosk-core/recognise";
import type { DigitReading } from "@fleetora/kiosk-core/recognise";

export interface ReadRequest {
  bitmap: ImageBitmap;
  seq: number;
  /** A deliberate test image rather than a camera frame. Kept out of the
   *  stabiliser, since it is not evidence about any vehicle. */
  probe?: boolean;
}

/**
 * What the worker is doing before it can read anything.
 *
 * The recogniser is an 11 MB model on top of a WASM runtime, and on a phone on
 * gate wifi the first pass can be many seconds away — download, instantiate,
 * then compile on first inference. Without this the page shows a live preview,
 * a frame counter at zero and no number, which is indistinguishable from the
 * reader being broken. It is the difference between "wait" and "this does not
 * work", and the page was unable to say which.
 */
export interface StatusResponse {
  kind: "status";
  state: "loading" | "ready" | "failed";
  /** How long the model took to become usable. */
  ms?: number;
  error?: string;
}

export interface ReadResponse {
  kind: "read";
  seq: number;
  probe?: boolean;
  /** The whole-number digits, or "" when the pass found nothing plausible. */
  reading: string;
  /** Tenths as shown on the cluster, or null. */
  fraction: string | null;
  /** What to put on screen: the reading with its point, e.g. "34209.3". */
  display: string;
  /** Mean per-digit confidence. 0 when there is no reading. */
  confidence: number;
  /** Lowest per-digit confidence — one shaky digit is what goes wrong. */
  weakest: number;
  digits: number;
  /** What the recogniser was actually fed, for the stats line. */
  input: { width: number; height: number };
  ms: number;
  error?: string;
}

export type WorkerMessage = ReadResponse | StatusResponse;

let session: Promise<ort.InferenceSession> | null = null;

function post(message: WorkerMessage): void {
  (self as unknown as Worker).postMessage(message);
}

function getSession(): Promise<ort.InferenceSession> {
  if (!session) {
    const started = performance.now();
    post({ kind: "status", state: "loading" });
    // Single-threaded, like the reader: multi-threaded WASM needs COOP/COEP
    // and the kiosk is not served with them. This is the ceiling on the live
    // frame rate without that header change.
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = { wasm: wasmUrl };
    session = ort.InferenceSession.create("/ocr/ppocr-rec.onnx", {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
    }).then(
      (s) => {
        post({ kind: "status", state: "ready", ms: performance.now() - started });
        return s;
      },
      (err: unknown) => {
        session = null;
        post({ kind: "status", state: "failed", error: String(err) });
        throw err;
      },
    );
  }
  return session;
}

function mean(digits: DigitReading[]): number {
  return digits.length ? digits.reduce((a, d) => a + d.confidence, 0) / digits.length : 0;
}

// Start fetching the model the moment the worker exists, rather than on the
// first frame. The download and the camera permission prompt then overlap,
// which is several seconds of the wait that nobody has to spend twice.
void getSession().catch(() => {});

self.onmessage = async (event: MessageEvent<ReadRequest>) => {
  const { bitmap, seq, probe } = event.data;
  const empty = { reading: "", fraction: null, display: "", confidence: 0, weakest: 0, digits: 0 };
  try {
    const rec = await getSession();
    const started = performance.now();

    // The recogniser's input height is fixed by the architecture; width grows
    // with the crop's aspect but is floored, because at a crop's natural width
    // there are too few CTC timesteps to separate a repeated digit and "880088"
    // comes back "88088".
    const width = Math.min(
      RECOGNISER_MAX_WIDTH,
      Math.max(
        RECOGNISER_MIN_WIDTH,
        Math.round((bitmap.width * RECOGNISER_INPUT_HEIGHT) / bitmap.height),
      ),
    );
    const canvas = new OffscreenCanvas(width, RECOGNISER_INPUT_HEIGHT);
    const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, width, RECOGNISER_INPUT_HEIGHT);
    const { data } = ctx.getImageData(0, 0, width, RECOGNISER_INPUT_HEIGHT);

    const plane = width * RECOGNISER_INPUT_HEIGHT;
    const tensor = new Float32Array(3 * plane);
    for (let i = 0; i < plane; i++) {
      const p = i * 4;
      // PaddleOCR's normalisation: 0-1, then to -1..1.
      tensor[i] = (data[p] / 255 - 0.5) / 0.5;
      tensor[plane + i] = (data[p + 1] / 255 - 0.5) / 0.5;
      tensor[2 * plane + i] = (data[p + 2] / 255 - 0.5) / 0.5;
    }

    const input = new ort.Tensor("float32", tensor, [1, 3, RECOGNISER_INPUT_HEIGHT, width]);
    const output = (await rec.run({ [rec.inputNames[0]]: input }))[rec.outputNames[0]];
    const [, timesteps, charsetSize] = output.dims as number[];
    assertCharsetMatches(charsetSize);
    // Split before anything else looks at the run: an odometer showing
    // "34209.3" decodes as seven tokens, and counting the point as a digit
    // would both fail the 4-7 digit test differently and turn the value into
    // 342093 — ten times the truth, and plausible.
    const { digits, fraction } = splitDecimal(
      decodeDigits(output.data as Float32Array, timesteps, charsetSize),
    );
    const ms = performance.now() - started;

    // An odometer is 4-7 digits. Anything else has swept in a trip meter or
    // lost a digit off the edge, and showing it would be noise for the
    // stabiliser to chew on.
    const reading = digits.map((d) => d.digit).join("");
    const fractionText = fraction.length ? fraction.map((d) => d.digit).join("") : null;
    // A leading zero means the pass invented a digit in the margin: the sweep
    // in tools/odometer-sim --live produced "0389775" for 389775 and "0196694"
    // for 196694, and both would otherwise have settled on screen as green,
    // agreed numbers. Dropped here and not in readOdometerOnDevice, because a
    // zero-padded cluster does exist and the authoritative read must not
    // silently discard one; the live aid can afford to say nothing instead.
    const plausible =
      digits.length >= RECOGNISER_MIN_DIGITS &&
      digits.length <= RECOGNISER_MAX_DIGITS &&
      reading[0] !== "0";

    post({
      kind: "read", seq, probe, ms,
      input: { width, height: RECOGNISER_INPUT_HEIGHT },
      ...(plausible
        ? {
            reading,
            fraction: fractionText,
            display: formatReading(reading, fractionText),
            confidence: mean([...digits, ...fraction]),
            weakest: Math.min(...[...digits, ...fraction].map((d) => d.confidence)),
            digits: digits.length,
          }
        : { ...empty, digits: digits.length }),
    } satisfies ReadResponse);
  } catch (err) {
    post({
      kind: "read", seq, probe, ms: 0, input: { width: 0, height: 0 }, ...empty,
      error: String(err),
    });
  } finally {
    bitmap.close();
  }
};
