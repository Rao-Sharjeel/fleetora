# Odometer distance simulation

Answers one question: **does the reader fail at a steering-wheel standoff
because the digits are too few pixels, or for some other reason?**

The sample photos in `.odo-samples/` are deliberate close-ups, so they cannot
answer it directly. This shrinks them to the digit sizes the real geometry
produces and runs the shipping reader — `readOdometerOnDevice`, unmodified, in
a real headless Chromium with the real ONNX models — over the result.

```bash
node tools/odometer-sim/run.mjs            # the resolution sweep
node tools/odometer-sim/run.mjs --locate   # re-find the odometer in each sample
node tools/odometer-sim/run.mjs --realtime # live-detection-on-preview chain
```

Needs a Chromium: it uses Playwright's cached browser if present, otherwise
Google Chrome. Nothing is installed.

## What it found

**The digits are not the problem.** At a 12" standoff a 12 MP still puts a
digit on ~62px, and a crop the digits *fill* reads 6/6 correctly down to 12px —
the digit size you would get at 62 inches. There is roughly 5x the resolution
needed.

**The guide box is the problem.** It is a fixed 60% x 40% of the frame, so at a
standoff the digits are a small island in a 2419x1209 crop. Same photo, same
digit height, framing the only difference:

| framing | digit | ok | declined | wrong |
|---|---|---|---|---|
| tight | 12px | 6 | 0 | 0 |
| guide box, 12 MP | 12px | 1 | 4 | 1 |

Across the whole sweep: **0 wrong readings in 45 tight reads, 8 in 90 boxed
reads.** Two numbers the harness prints explain all of it:

- `detGrid` — the digit's height after `text-detect.ts` squashes the canvas to
  `DETECT_LIMIT = 960`. A 12px digit in a 2419px-wide box becomes **4.8px**, and
  the detection head finds nothing.
- `wholePass` — the digit's height in the always-tried whole-frame crop, which
  `recogniseCrop` resizes to `INPUT_HEIGHT = 48`. Tight: 26px. Boxed: **0.5px**.

The confirmation is counterintuitive: at equal digit height a **1080p** capture
beats a 12 MP one, because its box is only 1152x432 so the digits survive the
resize. More megapixels made it worse. It is the digits-to-box ratio that
matters, nothing else.

`--realtime` then measures the fix — detect on the preview's guide-box crop,
map the box to the full-resolution still, crop tight, read. Locks hold at 12",
detection costs ~250ms a frame on a laptop, and it produced 1 wrong read in 46
against the boxed path's 8 in 90.

## What not to conclude

- Six of the eight samples. Two could not be auto-located and are excluded, so
  these are counts, not rates.
- Optimistic throughout. A high-quality downscale of a sharp close-up has no
  sensor noise, no motion blur and no focus error, and the boxed framing
  surrounds the digits with black rather than a real cab interior. Reality is
  worse than every number here.
- The distances assume a 6mm digit cap height and a 65-degree lens
  (`geometry.ts`). Those move the inches, not the pixel findings. Measure one
  real cluster before trusting them.
- Timings are laptop timings. The per-frame cost on gate-phone silicon is what
  `apps/kiosk/odo-lab.html` exists to measure.
