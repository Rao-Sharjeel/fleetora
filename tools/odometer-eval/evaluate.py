"""Score odometer OCR approaches against real photos.

Development tool, not part of the app. It exists because synthetic test images
badly misrepresented real dashboards: a rendered-text benchmark put PP-OCR at
27/28, and the first two real photos then exposed three failure modes it could
never have shown (drum separator bars read as "1", half-rolled digits, and
confident wrong answers). Anything that changes the OCR should be re-scored
here against real samples before it ships.

Usage:
    python tools/odometer-eval/evaluate.py .odo-samples/

Truth values come from the filename: any run of 4-7 digits immediately before
the extension, e.g. `hilux_night_653931.jpg` -> 653931. Files without one are
still processed, and reported as UNLABELLED so you can eyeball them.

Requires (dev only, not in requirements/base.txt):
    pip install onnxruntime opencv-python-headless
    npm install            # ships the models in @gutenye/ocr-models
"""

from __future__ import annotations

import argparse
import io
import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "backend"))
os.environ.setdefault("DJANGO_SETTINGS_MODULE", "fleetora.settings.dev")

import numpy as np  # noqa: E402
from PIL import Image, ImageEnhance, ImageOps  # noqa: E402

MODELS = REPO / "node_modules/@gutenye/ocr-models/assets"
DET_MODEL = MODELS / "ch_PP-OCRv4_det_infer.onnx"
REC_MODEL = MODELS / "ch_PP-OCRv4_rec_infer.onnx"
KEYS = MODELS / "ppocr_keys_v1.txt"

# Kept in step with packages/kiosk-core/src/lib/odometer-ocr.ts — if these
# drift, this harness stops measuring what actually ships.
REC_HEIGHT = 48
MIN_INPUT_WIDTH = 320
MAX_INPUT_WIDTH = 640
MIN_CHAR_PROB = 0.30

# An odometer is realistically 4-7 digits (fleet/services.py uses the same).
MIN_DIGITS, MAX_DIGITS = 4, 7

# Fraction of crop variants that must agree before a reading is trusted.
# Tuned on a small sample: prefer a retake over a wrong number.
MIN_VARIANT_AGREEMENT = 5 / 6

TRUTH_RE = re.compile(r"(\d{4,7})(?=\.[A-Za-z0-9]+$)")


def _overlaps(a, b, threshold: float = 0.5) -> bool:
    """Rough intersection-over-smaller, to merge boxes the detection passes
    both found rather than reading the same digits several times."""
    ix1, iy1 = max(a[0], b[0]), max(a[1], b[1])
    ix2, iy2 = min(a[2], b[2]), min(a[3], b[3])
    if ix2 <= ix1 or iy2 <= iy1:
        return False
    inter = (ix2 - ix1) * (iy2 - iy1)
    smaller = min((a[2] - a[0]) * (a[3] - a[1]), (b[2] - b[0]) * (b[3] - b[1]))
    return smaller > 0 and inter / smaller >= threshold


@dataclass
class Reading:
    text: str | None
    confidence: float


def load_charset() -> tuple[list[str], dict[int, str]]:
    keys = KEYS.read_text(encoding="utf-8").split("\n")
    if keys and keys[-1] == "":
        keys = keys[:-1]
    charset = ["<blank>"] + keys + [" "]
    digits = {charset.index(d): d for d in "0123456789"}
    return charset, digits


class Engine:
    """PP-OCR detection + recognition, mirroring the on-device pipeline."""

    IMAGENET_MEAN = np.array([0.485, 0.456, 0.406], np.float32)
    IMAGENET_STD = np.array([0.229, 0.224, 0.225], np.float32)

    def __init__(self) -> None:
        import onnxruntime as ort

        self.charset, self.digit_tokens = load_charset()
        self.det = ort.InferenceSession(str(DET_MODEL), providers=["CPUExecutionProvider"])
        self.rec = ort.InferenceSession(str(REC_MODEL), providers=["CPUExecutionProvider"])
        self.det_in = self.det.get_inputs()[0].name
        self.det_out = self.det.get_outputs()[0].name
        self.rec_in = self.rec.get_inputs()[0].name
        self.rec_out = self.rec.get_outputs()[0].name

    def recognise(self, crop: Image.Image, digits_only: bool = True) -> Reading:
        crop = crop.convert("RGB")
        if crop.width < 4 or crop.height < 4:
            return Reading(None, 0.0)
        width = min(
            MAX_INPUT_WIDTH,
            max(MIN_INPUT_WIDTH, round(crop.width * REC_HEIGHT / crop.height)),
        )
        arr = np.asarray(crop.resize((width, REC_HEIGHT), Image.BILINEAR)).astype(np.float32) / 255
        arr = ((arr - 0.5) / 0.5).transpose(2, 0, 1)[None]
        probs = self.rec.run([self.rec_out], {self.rec_in: arr})[0][0]

        out: list[str] = []
        confs: list[float] = []
        previous = -1
        for step in probs:
            if digits_only:
                index = max(self.digit_tokens, key=lambda i: step[i])
                prob = float(step[index])
                if prob < MIN_CHAR_PROB or step[0] > prob:
                    previous = 0
                    continue
                char = self.digit_tokens[index]
            else:
                index = int(np.argmax(step))
                prob = float(step[index])
                if index == 0:
                    previous = 0
                    continue
                char = self.charset[index]
            if index != previous:
                out.append(char)
                confs.append(prob)
            previous = index
        if not out:
            return Reading(None, 0.0)
        return Reading("".join(out), sum(confs) / len(confs))

    def detect(self, img: Image.Image, limit: int = 960) -> list[tuple[int, int, int, int, float]]:
        """Text-line boxes in original-image coordinates."""
        import cv2

        w0, h0 = img.size
        scale = limit / max(w0, h0)
        w = max(32, int(round(w0 * scale / 32)) * 32)
        h = max(32, int(round(h0 * scale / 32)) * 32)
        arr = np.asarray(img.convert("RGB").resize((w, h), Image.BILINEAR)).astype(np.float32) / 255
        arr = ((arr - self.IMAGENET_MEAN) / self.IMAGENET_STD).transpose(2, 0, 1)[None]
        prob = self.det.run([self.det_out], {self.det_in: arr})[0][0, 0]

        mask = (prob > 0.3).astype(np.uint8)
        contours, _ = cv2.findContours(mask, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
        boxes = []
        for contour in contours:
            if cv2.contourArea(contour) < 20:
                continue
            rect = cv2.minAreaRect(contour)
            poly = cv2.boxPoints(rect)
            scored = np.zeros(prob.shape, np.uint8)
            cv2.fillPoly(scored, [poly.astype(np.int32)], 1)
            if scored.sum() == 0:
                continue
            score = float(prob[scored == 1].mean())
            if score < 0.5:
                continue
            # PP-OCR "unclip": grow the box so glyph edges aren't shaved off.
            (cx, cy), (bw, bh), angle = rect
            grown = cv2.boxPoints(((cx, cy), (bw * 1.8, bh * 1.8), angle))
            x1 = max(0, grown[:, 0].min() / w * w0)
            x2 = min(w0, grown[:, 0].max() / w * w0)
            y1 = max(0, grown[:, 1].min() / h * h0)
            y2 = min(h0, grown[:, 1].max() / h * h0)
            if x2 - x1 < 8 or y2 - y1 < 8:
                continue
            boxes.append((int(x1), int(y1), int(x2), int(y2), score))
        return boxes

    def detect_all(self, img: Image.Image) -> list[tuple[int, int, int, int, float]]:
        """Detection over the original and contrast-boosted copies, merged.

        A glare-washed truck gauge hid its odometer from the detector entirely:
        of nine regions found on the original, none covered the digits, even
        though they read correctly once cropped by hand. Equalising the image
        first makes the same detector find them. The extra passes cost inference
        time but turn a decline into a reading.
        """
        grey = img.convert("L")
        passes = [
            img,
            ImageOps.equalize(grey).convert("RGB"),
            ImageOps.autocontrast(grey).convert("RGB"),
        ]
        found: list[tuple[int, int, int, int, float]] = []
        for variant in passes:
            found.extend(self.detect(variant))
        # Largest first: a box that contains another is the better crop, and
        # merging in detection order would instead drop it as a duplicate of
        # the smaller one — which cost a photo its leading digits.
        found.sort(key=lambda b: -((b[2] - b[0]) * (b[3] - b[1])))
        merged: list[tuple[int, int, int, int, float]] = []
        for box in found:
            if not any(_overlaps(box, kept) for kept in merged):
                merged.append(box)
        return merged

    def crop_variants(self, img: Image.Image, box: tuple[int, int, int, int]) -> list[Image.Image]:
        """Several readings of the same box, at different padding and contrast.

        Two measured reasons. The detector's boxes hug the glyphs, and one that
        shaved the digits turned a "1" into a "7" at 0.95 confidence — padding
        fixes that. And when the crop sits near a decision boundary the answer
        flips under small changes, so disagreement between variants is a usable
        signal that the read shouldn't be trusted.
        """
        x1, y1, x2, y2 = box
        w, h = x2 - x1, y2 - y1
        W, H = img.size
        out = []
        for pad_x, pad_y in ((0.02, 0.10), (0.04, 0.25), (0.06, 0.40)):
            crop = img.crop(
                (
                    max(0, int(x1 - w * pad_x)),
                    max(0, int(y1 - h * pad_y)),
                    min(W, int(x2 + w * pad_x)),
                    min(H, int(y2 + h * pad_y)),
                )
            )
            out.append(crop)
            out.append(ImageEnhance.Contrast(crop).enhance(2.0))
        return out

    def read_by_detection(self, img: Image.Image, last_odometer: int | None) -> tuple[Reading, list]:
        """Find every text line, then choose the one that looks like an odometer.

        Removes the dependency on where the operator aims: on a digital cluster
        it picked the odometer out of a QR sticker, a range readout and an
        outside-temperature readout.
        """
        from collections import Counter

        candidates: list[Reading] = []
        scored: list[tuple[int, float, int, int]] = []
        for x1, y1, x2, y2, _score in self.detect_all(img):
            values: list[int] = []
            confidences: dict[int, float] = {}
            for variant in self.crop_variants(img, (x1, y1, x2, y2)):
                reading = self.recognise(variant)
                if not reading.text or not MIN_DIGITS <= len(reading.text) <= MAX_DIGITS + 1:
                    continue
                # Compared as numbers, not strings: padding sometimes drags a
                # label edge into the crop and it decodes as a leading zero
                # ("0389775" for 389775), which is the same odometer value.
                value = int(reading.text)
                values.append(value)
                confidences[value] = max(confidences.get(value, 0.0), reading.confidence)
            if not values:
                continue
            best, agreement = Counter(values).most_common(1)[0]
            candidates.append(Reading(str(best), confidences[best]))
            scored.append((best, confidences[best], agreement, len(values)))

        plausible = [
            s
            for s in scored
            if MIN_DIGITS <= len(str(s[0])) <= MAX_DIGITS
            and (last_odometer is None or s[0] >= last_odometer)
        ]
        # Agreement first, confidence only as a tie-break: on one photo two
        # speedo dial numbers merged into an odometer-shaped "120140" that beat
        # nothing but scored 0.9958 against the true value's 0.9984.
        plausible.sort(key=lambda s: (-s[2], -s[1]))
        if not plausible:
            return Reading(None, 0.0), candidates
        value, confidence, agreement, total = plausible[0]
        if total and agreement / total < MIN_VARIANT_AGREEMENT:
            return Reading(None, 0.0), candidates
        return Reading(str(value), confidence), candidates


def tesseract_reading(img: Image.Image) -> Reading:
    import django

    django.setup()
    from fleet.services import extract_odometer_reading

    buf = io.BytesIO()
    img.convert("RGB").save(buf, format="JPEG", quality=92)
    try:
        result = extract_odometer_reading(buf.getvalue())
    except Exception:
        # Tesseract is a system binary, and a machine that lacks it should
        # still be able to score the readers that matter. This column is a
        # baseline, not the subject.
        return Reading(None, 0.0)
    return Reading(result.reading, 1.0 if result.confident else 0.0)


def ai_reading(img: Image.Image, last_odometer: int | None) -> Reading:
    """The paid vision-model fallback, scored on the same photos.

    Costs real money per photo, which is why it is behind --ai. Only ever
    called in production for a capture the on-device reader declined, so the
    column to read is how it does on the `declined` rows — on the rest it is
    being asked a question production never asks it.
    """
    import django

    django.setup()
    from fleet.ai_odometer import read_odometer_with_ai

    buf = io.BytesIO()
    img.convert("RGB").save(buf, format="JPEG", quality=92)
    result = read_odometer_with_ai(buf.getvalue(), last_odometer=last_odometer)
    # No confidence by design: a cloud read always goes to a person to confirm.
    # A decline shows why in the cell rather than leaving it blank — on this
    # set the reason is the most useful thing it produces.
    return Reading(result.reading or f"({result.problem})", 0.0)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path, help="folder of odometer photos")
    parser.add_argument(
        "--last-odometer-margin",
        type=float,
        default=0.98,
        help="stand-in for the vehicle's last recorded reading, as a fraction "
        "of the truth (the kiosk knows the real one; this approximates it)",
    )
    parser.add_argument("--show-candidates", action="store_true", help="list every detected text line")
    parser.add_argument(
        "--ai",
        action="store_true",
        help="also score the paid vision-model fallback (backend/fleet/ai_odometer.py) "
        "on the photos the on-device reader declined — what production actually "
        "pays for. Spends money. Needs ODOMETER_AI_ENABLED=1 and a key.",
    )
    parser.add_argument(
        "--ai-all",
        action="store_true",
        help="score the vision model on EVERY photo, not just the declines. More "
        "expensive and not production-shaped, but the only way to see its own "
        "hit rate and — the number that matters — whether it ever reads one wrong.",
    )
    parser.add_argument(
        "--ai-model",
        default=None,
        help="override ODOMETER_AI_MODEL for this run, to compare models on the same photos",
    )
    args = parser.parse_args()
    want_ai = args.ai or args.ai_all

    images = sorted(
        p for p in args.folder.iterdir() if p.suffix.lower() in {".jpg", ".jpeg", ".png", ".heic", ".webp"}
    )
    if not images:
        print(f"No images found in {args.folder}")
        return 1
    if not REC_MODEL.exists():
        print(f"Models missing at {MODELS} — run `npm install` first.")
        return 1

    if want_ai:
        import django

        django.setup()
        from django.conf import settings

        from fleet.ai_odometer import ai_credentials_problem, ai_reading_available

        if args.ai_model:
            settings.ODOMETER_AI_MODEL = args.ai_model
        if not ai_reading_available():
            print(
                "The vision reader is switched off. Re-run with ODOMETER_AI_ENABLED=1.\n"
                "Nothing was called, so nothing was billed."
            )
            return 1
        # Checked up front rather than discovered ten identical errors later,
        # and before a single photo is sent.
        problem = ai_credentials_problem()
        if problem:
            print(
                f"No API credential resolves: {problem}\n\n"
                "Either sign in (`ant auth login`) or put ANTHROPIC_API_KEY in\n"
                "backend/.env, then run again. Nothing was billed."
            )
            return 1
        print(f"Vision reader: {settings.ODOMETER_AI_MODEL} — this run spends money.")

    engine = Engine()
    rows = []
    for path in images:
        match = TRUTH_RE.search(path.name)
        truth = match.group(1) if match else None
        img = Image.open(path)
        last_odo = int(int(truth) * args.last_odometer_margin) if truth else None

        detected, candidates = engine.read_by_detection(img, last_odo)
        tess = tesseract_reading(img)
        # Only where production would pay for it: a photo the on-device reader
        # declined. Scoring it on the ones already read would bill for an
        # answer the gate never asks for.
        ask_ai = args.ai_all or (args.ai and not detected.text)
        ai = ai_reading(img, last_odo) if ask_ai else Reading(None, 0.0)
        rows.append((path.name, truth, detected, tess, ai, candidates))

    ai_label = "ai(every photo)" if args.ai_all else "ai(on decline)"
    ai_header = f" {ai_label:20}" if want_ai else ""
    print(f"\n{'file':34} {'truth':9} {'detect+pick':12} {'conf':6} {'tesseract(full)':16}{ai_header}")
    print("-" * (88 + (21 if want_ai else 0)))
    labelled = det_ok = tess_ok = det_wrong = 0
    ai_asked = ai_ok = ai_wrong = 0
    for name, truth, detected, tess, ai, candidates in rows:
        got = detected.text or "(declined)"
        if truth:
            labelled += 1
            det_ok += detected.text == truth
            tess_ok += tess.text == truth
            det_wrong += bool(detected.text) and detected.text != truth
            mark = "OK" if detected.text == truth else ("WRONG" if detected.text else "declined")
        else:
            mark = "UNLABELLED"
        if args.ai_all or (args.ai and not detected.text):
            ai_asked += 1
            if truth:
                ai_ok += ai.text == truth
                ai_wrong += bool(ai.text) and ai.text.isdigit() and ai.text != truth
        ai_cell = f" {(ai.text or '-'):20}" if want_ai else ""
        print(
            f"{name[:33]:34} {(truth or '?'):9} {got:12} "
            f"{detected.confidence:<6.2f} {(tess.text or '(none)'):16}{ai_cell} {mark}"
        )
        if args.show_candidates:
            for c in sorted(candidates, key=lambda c: -c.confidence)[:8]:
                print(f"{'':34} candidate {c.text:10} conf={c.confidence:.2f}")

    if labelled:
        print(f"\nLabelled photos: {labelled}")
        print(f"  detection+pick correct : {det_ok}/{labelled}")
        print(f"  ...wrong (not declined): {det_wrong}   <- the number that matters most")
        print(f"  tesseract on full photo: {tess_ok}/{labelled}")
    if want_ai:
        # The question the AI column answers: of the photos it was asked about,
        # how many did it read, and did any come back wrong? One wrong number
        # here is worse than all of the declines put together.
        scope = "every photo" if args.ai_all else "declines only"
        print(f"\nPaid reads ({scope}): {ai_asked}")
        print(f"  read correctly         : {ai_ok}/{ai_asked}")
        print(f"  ...wrong (not declined): {ai_wrong}   <- the number that matters most")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
