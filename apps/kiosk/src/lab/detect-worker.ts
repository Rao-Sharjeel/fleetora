/**
 * Live odometer detection, off the main thread.
 *
 * One PP-OCRv4 detection pass per message. The pass costs a few hundred
 * milliseconds and the <video> element stutters visibly if that runs on the
 * main thread, so the preview loop posts frames here and keeps drawing.
 *
 * Only detection lives here. Recognition still happens on the main thread at
 * capture time, where a one-off second of work is already expected and already
 * has a progress indicator in front of it.
 */
import * as ort from "onnxruntime-web/wasm";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { detectTextBoxes, mergeBoxes, type TextBox } from "@fleetora/kiosk-core/detect";

export interface DetectRequest {
  bitmap: ImageBitmap;
  /** Where the bitmap was cut from the frame, so boxes can be put back. */
  offset: { x: number; y: number };
  seq: number;
}

export interface DetectResponse {
  boxes: TextBox[];
  /** Wall-clock cost of the pass, which is the number the UX decision rests on. */
  ms: number;
  seq: number;
  error?: string;
}

let session: Promise<ort.InferenceSession> | null = null;

function getSession(): Promise<ort.InferenceSession> {
  if (!session) {
    // Matching odometer-ocr.ts: single-threaded because multi-threaded WASM
    // needs COOP/COEP and the kiosk isn't served with them. This is the
    // ceiling on how fast live detection can go without that header change.
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = { wasm: wasmUrl };
    session = ort.InferenceSession.create("/ocr/ppocr-det.onnx", {
      executionProviders: ["wasm"],
      graphOptimizationLevel: "all",
    }).catch((err) => {
      session = null;
      throw err;
    });
  }
  return session;
}

self.onmessage = async (event: MessageEvent<DetectRequest>) => {
  const { bitmap, offset, seq } = event.data;
  try {
    const det = await getSession();
    const started = performance.now();
    const raw = mergeBoxes([await detectTextBoxes(det, bitmap, bitmap.width, bitmap.height)]);
    const ms = performance.now() - started;
    // Back into frame coordinates before anyone draws or maps them.
    const boxes = raw.map((b) => ({
      ...b,
      x1: b.x1 + offset.x, x2: b.x2 + offset.x,
      y1: b.y1 + offset.y, y2: b.y2 + offset.y,
    }));
    (self as unknown as Worker).postMessage({ boxes, ms, seq } satisfies DetectResponse);
  } catch (err) {
    (self as unknown as Worker).postMessage({
      boxes: [], ms: 0, seq, error: String(err),
    } satisfies DetectResponse);
  } finally {
    bitmap.close();
  }
};
