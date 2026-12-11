/**
 * Reads the odometer live, inside the guide box, while the operator aims.
 *
 * This is the same recogniser the capture read uses, run once per preview
 * frame on the guide-box crop and nothing else. It exists because that crop
 * is the condition the recogniser is best at and the one the kiosk spent a
 * long time not giving it: a box the digits fill needs no resize on the way
 * in, so a well-aimed frame reads in tens of milliseconds rather than
 * seconds.
 *
 * What it is not is the authoritative read. One pass, no crop variants, no
 * contrast escalation, no agreement across variants — so it is faster and
 * weaker than readOdometerOnDevice, which still decides what gets recorded.
 * The live number's job is to tell the operator they are aimed correctly
 * before they commit, and to let them correct the decimal point, which is the
 * one part of a reading that pixels cannot settle.
 *
 * Everything here is deliberately shared with the odometer lab rather than
 * reimplemented there. The lab is where this is measured on real phones, and a
 * second copy of the decode or the stabiliser would make those measurements
 * describe something other than what the gate runs.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Stabiliser, type Stable } from "../lib/odometer-stabiliser";
import { createLiveOdometerWorker } from "../lib/live-odometer-client";
import type { ReadRequest, WorkerMessage } from "../lib/live-odometer-worker";

/** A pass that has not come back by now is not coming back. Generous, because
 *  the first one also pays for compiling the model on a cold phone. */
const PASS_TIMEOUT_MS = 20_000;

/** How often the agreement counts may re-render when the number itself has
 *  not changed. Often enough to look live, rarely enough not to matter. */
const COUNTER_REFRESH_MS = 600;

/** After this long without the recogniser becoming usable, the screen stops
 *  saying "starting" and starts saying "use photo mode". The download is
 *  11 MB and the compile is seconds on a gate phone, so this is generous —
 *  but an operator at a barrier needs a deadline after which they are told to
 *  do something else rather than left watching a word that never changes. */
const START_DEADLINE_MS = 40_000;

export interface LiveOdometerReading {
  /** The whole-number digits the frames agreed on. */
  reading: string;
  /** What to show, with the point where it belongs: e.g. "34209.3". */
  display: string;
  /** Frames agreeing, and frames that read anything. */
  agree: number;
  of: number;
  confidence: number;
  /** True when the operator moved the point rather than the reader finding it.
   *  Surfaced so an edited value never passes for a read one. */
  movedByHand: boolean;
}

/** Where the recogniser is on its way to being usable. */
export type LiveStatus =
  | "starting"
  | "downloading"
  | "preparing"
  | "ready"
  | "failed"
  /** Still not usable past the deadline — treated as failed on screen, kept
   *  apart here because it may yet arrive and a diagnostics page should not
   *  report a load that is still running as a load that errored. */
  | "slow"
  /** The guide box has no area: a layout problem, not a reader one. */
  | "no box";

export interface LiveOdometer {
  /** The settled reading, or null when nothing has earned the display. */
  value: LiveOdometerReading | null;
  /** The leading candidate while it is still short of agreement, so the UI can
   *  say "settling" instead of implying nothing is being read. */
  settling: { display: string; agree: number; needed: number } | null;
  /** "starting" | "loading" | "ready in 0.4s" | "failed" — the long form, for
   *  the diagnostics screens. */
  state: string;
  /** The same thing the UI can branch on without parsing a sentence. */
  status: LiveStatus;
  /** Fraction of the model downloaded, 0-1, or null when the size is unknown
   *  or the download is done. */
  progress: number | null;
  /** Median milliseconds per pass, for the diagnostics screens. */
  ms: number;
  /** Throw away the readout and start again. */
  reset: () => void;
  /** Move the decimal point, in digits from the right. */
  movePoint: (by: number) => void;
  /** Drop the point entirely. */
  clearPoint: () => void;
}

/** Inserts the point `places` digits from the right. */
function placePoint(digits: string, places: number): string {
  if (places <= 0 || places >= digits.length) return digits;
  return `${digits.slice(0, digits.length - places)}.${digits.slice(digits.length - places)}`;
}

/**
 * @param videoRef the preview being read.
 * @param boxRect  the guide box in the preview's own pixels, or null to pause.
 * @param enabled  false tears the worker down — the model is 11 MB and the
 *                 pass costs CPU, so screens that do not show a live number
 *                 must not pay for one.
 */
export function useLiveOdometer(
  videoRef: React.RefObject<HTMLVideoElement | null>,
  boxRect: () => { x: number; y: number; width: number; height: number } | null,
  enabled: boolean,
): LiveOdometer {
  const workerRef = useRef<Worker | null>(null);
  const stabiliserRef = useRef(new Stabiliser());
  const busyRef = useRef(false);
  const sentAtRef = useRef(0);
  const pointRef = useRef<number | null>(null);
  const timingsRef = useRef<number[]>([]);
  /** The "it should have started by now" timer. */
  const deadlineRef = useRef<number | undefined>(undefined);
  /**
   * What was last put on screen, so an unchanged readout does not re-render.
   *
   * Passes arrive at up to ~16/s and every one of them used to set state,
   * which re-renders the whole capture screen — on the gate phones this code
   * exists for, that is a steady cost for a number that mostly has not
   * changed. The agreement counts do change constantly, so those are let
   * through on a timer rather than per frame.
   */
  const shownRef = useRef<{ display: string; at: number }>({ display: "", at: 0 });
  /** The last state pushed, and the worker's own readiness, kept apart so a
   *  layout problem can be reported without losing what the worker said. */
  const stateRef = useRef("");
  const readyRef = useRef("starting");
  const boxRectRef = useRef(boxRect);
  boxRectRef.current = boxRect;

  const [state, setState] = useState("starting");
  const [status, setStatus] = useState<LiveStatus>("starting");
  const [progress, setProgress] = useState<number | null>(null);
  /** The worker's own progress, separate from the layout-level "no box" so
   *  neither overwrites the other. */
  const statusRef = useRef<LiveStatus>("starting");
  const [value, setValue] = useState<LiveOdometerReading | null>(null);
  const [settling, setSettling] = useState<LiveOdometer["settling"]>(null);
  const [ms, setMs] = useState(0);

  const publish = useCallback((force = false) => {
    const stable: Stable | null = stabiliserRef.current.value();
    const now = performance.now();
    if (!stable) {
      const pending = stabiliserRef.current.pending();
      const next = pending ? pending.reading : "";
      if (!force && next === shownRef.current.display && now - shownRef.current.at < COUNTER_REFRESH_MS) return;
      shownRef.current = { display: next, at: now };
      setValue(null);
      setSettling(pending ? { display: pending.reading, agree: pending.agree, needed: pending.needed } : null);
      return;
    }
    const digits = stable.reading.replace(/\D/g, "");
    const asRead = stable.reading.includes(".") ? stable.reading.split(".")[1].length : 0;
    const places = pointRef.current ?? asRead;
    const display = placePoint(digits, places);
    if (!force && display === shownRef.current.display && now - shownRef.current.at < COUNTER_REFRESH_MS) return;
    shownRef.current = { display, at: now };
    setSettling(null);
    setValue({
      reading: display.split(".")[0],
      display,
      agree: stable.agree,
      of: stable.of,
      confidence: stable.confidence,
      movedByHand: pointRef.current !== null,
    });
  }, []);

  useEffect(() => {
    if (!enabled) {
      workerRef.current?.terminate();
      workerRef.current = null;
      stabiliserRef.current.reset();
      busyRef.current = false;
      window.clearTimeout(deadlineRef.current);
      setValue(null);
      setSettling(null);
      setState("off");
      setStatus("starting");
      setProgress(null);
      return;
    }

    const worker = createLiveOdometerWorker();
    workerRef.current = worker;
    statusRef.current = "starting";
    setStatus("starting");
    setProgress(null);
    deadlineRef.current = window.setTimeout(() => {
      if (statusRef.current !== "ready") {
        statusRef.current = "slow";
        setStatus("slow");
      }
    }, START_DEADLINE_MS);
    let frame = 0;
    let seq = 0;
    let stopped = false;

    const finish = () => {
      busyRef.current = false;
      sentAtRef.current = 0;
    };

    worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
      if (event.data.kind === "status") {
        const update = event.data;
        const pct =
          update.state === "loading" && update.total
            ? Math.min(1, (update.loaded ?? 0) / update.total)
            : null;
        setProgress(pct);
        statusRef.current =
          update.state === "loading"
            ? "downloading"
            : update.state === "preparing"
              ? "preparing"
              : update.state === "ready"
                ? "ready"
                : "failed";
        if (statusRef.current === "ready") window.clearTimeout(deadlineRef.current);
        readyRef.current =
          update.state === "ready"
            ? `ready in ${((update.ms ?? 0) / 1000).toFixed(1)}s`
            : update.state === "loading" && pct !== null
              ? `loading ${Math.round(pct * 100)}%`
              : update.state;
        if (stateRef.current !== "no box") {
          stateRef.current = readyRef.current;
          setState(readyRef.current);
          setStatus(statusRef.current);
        }
        return;
      }
      finish();
      const pass = event.data;
      if (pass.error) return;
      const timings = timingsRef.current;
      timings.push(pass.ms);
      if (timings.length > 30) timings.shift();
      setMs([...timings].sort((a, b) => a - b)[Math.floor(timings.length / 2)] ?? 0);
      stabiliserRef.current.push(pass.display, pass.confidence);
      publish();
    };
    // A module worker that fails to load fires this and never a message.
    // Unhandled it is silent, and silence here looks exactly like a reader
    // that cannot read.
    worker.onerror = () => {
      finish();
      window.clearTimeout(deadlineRef.current);
      statusRef.current = "failed";
      setState("failed");
      setStatus("failed");
    };
    worker.onmessageerror = () => { finish(); };

    const pump = () => {
      if (stopped) return;
      frame = requestAnimationFrame(pump);
      const video = videoRef.current;
      if (busyRef.current && sentAtRef.current && performance.now() - sentAtRef.current > PASS_TIMEOUT_MS) {
        finish();
      }
      if (busyRef.current || !video?.videoWidth) return;
      const box = boxRectRef.current();
      if (!box || box.width < 8 || box.height < 8) {
        // A guide box with no area reads nothing, and used to do so in
        // silence — which is indistinguishable from a broken recogniser and
        // sent me looking in the wrong place for an afternoon. It happens for
        // layout reasons rather than camera ones: a collapsed flex parent, a
        // stylesheet that did not load, a preview measured before it had a
        // size. Saying so is the difference between a CSS bug and a hunt
        // through the reader.
        busyRef.current = false;
        sentAtRef.current = 0;
        if (stateRef.current !== "no box") {
          stateRef.current = "no box";
          setState("no box");
          setStatus("no box");
        }
        return;
      }
      if (stateRef.current === "no box") {
        stateRef.current = "";
        setState(readyRef.current);
        setStatus(statusRef.current);
      }

      busyRef.current = true;
      sentAtRef.current = performance.now();
      // The box at the preview's native scale, with no downscale on the way
      // in: a box small enough to fill needs none, which is the whole reason
      // it is small.
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(box.width);
      canvas.height = Math.round(box.height);
      canvas
        .getContext("2d")
        ?.drawImage(video, box.x, box.y, box.width, box.height, 0, 0, canvas.width, canvas.height);
      createImageBitmap(canvas).then(
        (bitmap) => {
          if (stopped) { bitmap.close(); return; }
          worker.postMessage({ bitmap, seq: seq++ } satisfies ReadRequest, [bitmap]);
        },
        () => { finish(); },
      );
    };
    frame = requestAnimationFrame(pump);

    return () => {
      stopped = true;
      window.clearTimeout(deadlineRef.current);
      cancelAnimationFrame(frame);
      worker.terminate();
      workerRef.current = null;
      busyRef.current = false;
    };
  }, [enabled, publish, videoRef]);

  const reset = useCallback(() => {
    stabiliserRef.current.reset();
    pointRef.current = null;
    shownRef.current = { display: "", at: 0 };
    setValue(null);
    setSettling(null);
  }, []);

  const movePoint = useCallback((by: number) => {
    const stable = stabiliserRef.current.value();
    const length = stable ? stable.reading.replace(/\D/g, "").length : 6;
    const next = (pointRef.current ?? 0) + by;
    pointRef.current = Math.max(0, Math.min(next, length - 1));
    publish(true);
  }, [publish]);

  const clearPoint = useCallback(() => {
    pointRef.current = 0;
    publish(true);
  }, [publish]);

  return { value, settling, state, status, progress, ms, reset, movePoint, clearPoint };
}
