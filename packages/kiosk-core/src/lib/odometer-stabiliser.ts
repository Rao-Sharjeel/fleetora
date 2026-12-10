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
 * So a value has to earn the display. It must appear in several of the recent
 * frames, and once something is on screen a rival has to beat it by more than
 * one frame to take its place. That hysteresis is the difference between a
 * number that settles and one that oscillates between two candidates that each
 * win alternate frames.
 *
 * Nothing here decides what gets logged. The authoritative read still happens
 * once, at capture, through readOdometerOnDevice.
 */

/**
 * How far back frames count towards agreement, when frames are plentiful.
 *
 * This was the whole window, and on a slow phone that made the readout
 * unreachable rather than merely strict. A time-only window of 2s needs three
 * agreeing passes inside it, so anything slower than ~1.5 passes/s can never
 * settle however steady the hand or the number: the third frame arrives after
 * the first has already been pruned. The laptop that measured 63ms/pass never
 * came near that floor; phone silicon at 400-900ms/pass sits squarely below
 * it. So the window is now "recent frames" with a time bound, not the reverse.
 */
const WINDOW_MS = 2500;

/** Kept regardless of age, so a slow camera still accumulates evidence. */
const MIN_SAMPLES_KEPT = 5;

/** Nothing counts past this, however slow the passes. Beyond it the phone has
 *  almost certainly been pointed somewhere else since. */
const HARD_AGE_MS = 8000;

/** Frames that must agree before a value is shown at all. Relaxed to
 *  AGREE_SPARSE while there is little to go on, because on a slow phone the
 *  alternative is showing nothing at all — but never below 2, since one frame
 *  is exactly the raw strobe this class exists to prevent. */
const AGREE_PLENTIFUL = 3;
const AGREE_SPARSE = 2;
const PLENTIFUL = 5;

/** A rival needs this many more agreeing frames than what is displayed before
 *  it replaces it. 1 would let two candidates trade places every frame. */
const USURP_MARGIN = 2;

/** With nothing agreeing for this long *and* this many passes, the display
 *  clears rather than leaving a stale number under a cluster the phone is no
 *  longer pointed at. Both conditions, because either alone misfires at one
 *  end of the speed range: 1.5s is two passes on a slow phone, and four passes
 *  is a fifth of a second on a fast one. */
const STALE_MS = 1500;
const STALE_PASSES = 4;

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
  private pushesSinceAgreed = 0;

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

    const needed = this.samples.length >= PLENTIFUL ? AGREE_PLENTIFUL : AGREE_SPARSE;
    let best: Stable | null = null;
    for (const [value, e] of tally) {
      if (e.n < needed) continue;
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
      this.pushesSinceAgreed = 0;
    } else if (this.shown) {
      this.pushesSinceAgreed++;
      if (now - this.lastAgreedAt > STALE_MS && this.pushesSinceAgreed >= STALE_PASSES) {
        this.shown = null;
      }
    }
  }

  /** The number to show, or null to show nothing. */
  value(): Stable | null {
    return this.shown;
  }

  /** How close the leading candidate is to being shown, for the stats line.
   *  Without this a page that settles on nothing looks identical whether the
   *  recogniser is silent or merely one frame short of agreement. */
  pending(): { reading: string; agree: number; needed: number } | null {
    const tally = new Map<string, number>();
    for (const s of this.samples) tally.set(s.reading, (tally.get(s.reading) ?? 0) + 1);
    let lead: { reading: string; agree: number } | null = null;
    for (const [reading, n] of tally) if (!lead || n > lead.agree) lead = { reading, agree: n };
    if (!lead) return null;
    return { ...lead, needed: this.samples.length >= PLENTIFUL ? AGREE_PLENTIFUL : AGREE_SPARSE };
  }

  reset(): void {
    this.samples = [];
    this.shown = null;
    this.lastAgreedAt = 0;
    this.pushesSinceAgreed = 0;
  }

  private prune(now: number): void {
    while (this.samples.length && now - this.samples[0].at > HARD_AGE_MS) this.samples.shift();
    while (this.samples.length > MIN_SAMPLES_KEPT && now - this.samples[0].at > WINDOW_MS) {
      this.samples.shift();
    }
  }
}
