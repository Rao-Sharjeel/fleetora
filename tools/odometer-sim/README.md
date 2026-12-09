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

## How small the box has to be (`--live`)

`--live` sweeps the guide box width against a single recogniser pass — the one
`apps/kiosk/src/lab/read-worker.ts` runs on every preview frame, sharing this
repo's decoder so the two cannot drift — with ten jittered frames per cell fed
through the page's real `Stabiliser`.

The recogniser's input is 48 rows tall with its width floored at 320, so a 5:1
box crop of *any* size arrives as 320x48. Nothing about the box size survives
except how much of it the digits occupy, and that decides everything. At a 12"
standoff on a 1920-wide preview:

| box width | digits fill | settled | correct | wrong |
|---|---|---|---|---|
| 8% (154px) | 73% | 6 | 5 | **1** |
| 14% (269px) | 42% | 4 | 4 | 0 |
| 20% (384px) | 29% | 5 | 5 | 0 |
| 45% (864px) | 13% | 0 | 0 | 0 |

A cliff on either side. Too wide and the digits are a few pixels tall in the
tensor and nothing settles. Too tight and the crop shaves a leading digit —
316785 read 176785 — which is the expensive failure, not the cheap one. The old
60% x 40% box sits far off the right-hand end of that table, which is the same
finding the sweep above reached by a different route.

The optimum moves with standoff: at ~18" the same sweep put 20% at 0 correct
and 1 wrong, while 8-10% read 4-5 correctly. **A fixed box cannot be right at
every distance.** Either the operator resizes it, or the zoom slider brings the
digits up to the box instead.

One guard came out of this. A leading zero means the pass invented a digit in
the margin — "0389775" for 389775, "0196694" for 196694 — and both would have
settled on screen as agreed numbers. The live reader drops them;
`readOdometerOnDevice` does not, because a zero-padded cluster exists and the
authoritative read must not silently discard one.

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
