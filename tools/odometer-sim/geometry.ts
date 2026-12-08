/**
 * Turning "how far away is the phone" into "how many pixels is a digit".
 *
 * This is the part the sample set cannot tell us. The photos in .odo-samples
 * are deliberate close-ups, so their digits are large; the gate problem is the
 * opposite, and the only honest way to use the samples for it is to shrink
 * them to the pixel count the real geometry gives and read the curve.
 *
 * Every number below is an assumption, and they are stated rather than buried
 * because the conclusion moves with them. Measure a real cluster and a real
 * capture before treating any of this as settled.
 */

/** Cap height of one odometer digit, millimetres.
 *
 * Measured off the sample photos by proportion rather than with a ruler: on a
 * passenger-car cluster the six-digit run sits in a window roughly a thumb
 * wide, which puts a digit at 5-7mm whether it is an LCD or a mechanical drum.
 * 6mm is the middle of that. A truck cluster runs larger and is easier; this
 * is the harder, more common case. */
export const DIGIT_HEIGHT_MM = 6;

/**
 * Horizontal field of view of a phone's main rear camera, degrees.
 *
 * Modern main cameras sit around 24-26mm equivalent. 26mm on 3:2 is ~70deg
 * horizontally, and a 4:3 still is cropped narrower than that, so 65 is a fair
 * middle. A wide/ultra-wide lens is much worse and a telephoto much better,
 * which is the point of the lens question further down.
 */
export const MAIN_CAMERA_HFOV_DEG = 65;

/** Pixels across the long edge for the capture paths that actually occur. */
export const CAPTURE_WIDTHS = {
  /** ImageCapture.takePhoto() on a 12 MP sensor, 4:3. */
  "12MP still": 4032,
  /** The fallback when ImageCapture is missing: the preview track itself,
   * which camera-view.tsx asks for at 1920x1080. */
  "1080p frame": 1920,
};

const MM_PER_INCH = 25.4;

/** How many pixels one millimetre of cluster covers, at a distance. */
export function pixelsPerMm(framePx: number, distanceMm: number, hfovDeg = MAIN_CAMERA_HFOV_DEG): number {
  const frameWidthMm = 2 * distanceMm * Math.tan((hfovDeg * Math.PI) / 360);
  return framePx / frameWidthMm;
}

/** The distance at which a digit lands on `digitPx` pixels. Inverse of above. */
export function distanceForDigitPx(digitPx: number, framePx: number, hfovDeg = MAIN_CAMERA_HFOV_DEG): number {
  const pxPerMm = digitPx / DIGIT_HEIGHT_MM;
  const frameWidthMm = framePx / pxPerMm;
  return frameWidthMm / (2 * Math.tan((hfovDeg * Math.PI) / 360));
}

export function mmToInches(mm: number): number {
  return mm / MM_PER_INCH;
}

/** Digit height in pixels for a given standoff. */
export function digitPxAtDistance(distanceInches: number, framePx: number, hfovDeg = MAIN_CAMERA_HFOV_DEG): number {
  return pixelsPerMm(framePx, distanceInches * MM_PER_INCH, hfovDeg) * DIGIT_HEIGHT_MM;
}
