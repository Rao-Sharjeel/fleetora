/**
 * Holds a steady number out of a noisy per-frame stream.
 *
 * A single recogniser pass on a handheld preview disagrees with itself
 * constantly — a digit flickers as the exposure shifts, a frame catches motion
 * blur, the drum edge reads as a 1. Showing each frame's answer raw makes the
 * readout strobe between two or three values, which is both unreadable and
 * actively misleading: an operator who glances at the moment it is wrong has
 * no way to know.
 *
 * So a value has to earn the display. It must appear in several of the last
 * couple of seconds' frames, and once something is on screen a rival has to
 * beat it by more than one frame to take its place. That hysteresis is the
 * difference between a number that settles and one that oscillates between two
 * candidates that each win alternate frames.
 *
 * Nothing here decides what gets logged. The authoritative read still happens
 * once, at capture, through readOdometerOnDevice.
 */

/** How far back frames count towards agreement. Long enough to collect several
 *  passes at ~3-8/s, short enough that moving to a different vehicle clears. */
const WINDOW_MS = 2000;

/** Frames that must agree before a value is shown at all. */
const MIN_AGREEING = 3;

/** A rival needs this many more agreeing frames than what is displayed before
 *  it replaces it. 1 would let two candidates trade places every frame. */
const USURP_MARGIN = 2;

/** With nothing agreeing for this long, the display clears rather than leaving
 *  a stale number under a cluster the phone is no longer pointed at. */
const STALE_MS = 1500;

/** Below this mean confidence a pass is not evidence of anything. */
const MIN_CONFIDENCE = 0.5;

interface Sample { reading: string; confidence: number; at: number }

export interface Stable {
  reading: string;
  /** Frames in the window that read this same value. */
  agree: number;
  /** Frames in the window that read anything plausible. */
  of: number;
  confidence: number;
}

export class Stabiliser {
  private samples: Sample[] = [];
  private shown: Stable | null = null;
  private lastAgreedAt = 0;

  /** Feed one pass. `reading` empty means the pass found nothing plausible —
   *  still recorded, because a run of nothing is how the display goes stale. */
  push(reading: string, confidence: number, now = Date.now()): void {
    if (reading && confidence >= MIN_CONFIDENCE) {
      this.samples.push({ reading, confidence, at: now });
    }
    this.prune(now);

    const tally = new Map<string, { n: number; conf: number }>();
    for (const s of this.samples) {
      const e = tally.get(s.reading) ?? { n: 0, conf: 0 };
      e.n++;
      e.conf += s.confidence;
      tally.set(s.reading, e);
    }

    let best: Stable | null = null;
    for (const [value, e] of tally) {
      if (e.n < MIN_AGREEING) continue;
      // Count first, mean confidence only to break ties: five agreeing frames
      // at 0.90 are better evidence than three at 0.99.
      const better =
        !best || e.n > best.agree ||
        (e.n === best.agree && e.conf / e.n > best.confidence);
      if (better) best = { reading: value, agree: e.n, of: this.samples.length, confidence: e.conf / e.n };
    }

    if (best) {
      if (!this.shown || best.reading === this.shown.reading) {
        this.shown = best;
      } else if (best.agree >= this.shown.agree + USURP_MARGIN) {
        this.shown = best;
      }
    }
    if (this.shown && tally.has(this.shown.reading)) {
      // Keep the displayed value's own count current even while a rival leads,
      // so the margin is measured against what is actually still being seen.
      const e = tally.get(this.shown.reading)!;
      this.shown = { reading: this.shown.reading, agree: e.n, of: this.samples.length, confidence: e.conf / e.n };
      this.lastAgreedAt = now;
    } else if (this.shown && now - this.lastAgreedAt > STALE_MS) {
      this.shown = null;
    }
  }

  /** The number to show, or null to show nothing. */
  value(): Stable | null {
    return this.shown;
  }

  reset(): void {
    this.samples = [];
    this.shown = null;
    this.lastAgreedAt = 0;
  }

  private prune(now: number): void {
    while (this.samples.length && now - this.samples[0].at > WINDOW_MS) this.samples.shift();
  }
}
