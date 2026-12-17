"""Paid vision-model fallback for reading an odometer photo.

Where this sits in the chain
----------------------------
1. **On-device PP-OCRv4** (``packages/kiosk-core/src/lib/odometer-ocr.ts``) —
   the normal path, free, and on the 8-photo real-sample set it reads 7 and
   gets 0 wrong.
2. **This module** — called only for the photos step 1 *declined*, and only
   when ``ODOMETER_AI_ENABLED`` is on. Those declines used to go nowhere: the
   guard retook the photo until the attempt limit ran out and then filed a
   report for an administrator. One paid call is cheaper than that.
3. **Tesseract** (``services.extract_odometer_reading``) — still the fallback
   for a device whose on-device model won't *load* at all. It reads 1 of the
   same 8 photos, so it is not worth a round trip for a mere decline.

Why a cloud read is never returned as confident
-----------------------------------------------
The rule the rest of this pipeline is built on: a decline costs the operator a
retake, a wrong number silently corrupts the odometer log and every
fuel-efficiency and service-interval figure derived from it. A model that
answers in prose has no per-digit confidence to gate on, and the eval set
already contains a 5-of-6-digit misread that scored 0.97 on a reader that
*does* have one. So every reading from here comes back ``confident=False``,
which routes it to the kiosk's existing "I've checked it — this is correct"
screen: the number shown beside the photo, for a person who can see the real
cluster to confirm. Nothing from this module reaches the odometer log without
a human having looked at it.

The vehicle's last recorded reading is deliberately **not** put in the prompt.
It is the single strongest plausibility filter available, and handing it to the
model invites it to anchor on, or round towards, a number it was told to
expect. It is applied here in code instead, after the answer comes back.
"""

import base64
import io
import json
import logging
from dataclasses import dataclass

from django.conf import settings
from PIL import Image, ImageOps

from fleet.services import MAX_IMAGE_BYTES, MAX_DIGITS, MIN_DIGITS, OdometerImageTooLarge

logger = logging.getLogger(__name__)

#: Longest edge the image is scaled to before it is sent. A backstop, not the
#: main event: the kiosk now sends a crop of the guide box taken from the
#: full-resolution capture (see toReaderJpeg in kiosk-core), which on a real
#: cluster photographed from arm's length arrives well under this and is sent
#: untouched. Above roughly this size the model's own preprocessing scales the
#: image down again, so the extra pixels are paid for twice and read no better.
#:
#: Nothing here ever upscales. Where the digits are genuinely only a few dozen
#: pixels across — a steering wheel in the way and no optical zoom left —
#: interpolating does not put detail back, it just makes an unreadable photo
#: expensive. Declining is the honest answer to that photo.
UPLOAD_LONGEST_EDGE = 1568

#: Re-encode quality. Below ~80, JPEG ringing starts to close up the gaps in
#: 8s and 9s, which is the exact failure this reader exists to avoid.
UPLOAD_JPEG_QUALITY = 85

#: What the model is asked to decide. `readable` is the real output: `reading`
#: is only consulted when it is true, and `problem` exists so a gate that keeps
#: failing can be diagnosed from the trail rather than guessed at.
RESPONSE_SCHEMA = {
    "type": "object",
    "properties": {
        "readable": {
            "type": "boolean",
            "description": (
                "True only if every digit of the total-distance odometer is "
                "legible and unambiguous in this photo."
            ),
        },
        "reading": {
            "type": "string",
            "description": (
                "The total-distance odometer, digits only, no separators and "
                "no tenths. Empty string when readable is false."
            ),
        },
        "problem": {
            "type": "string",
            "enum": [
                "none",
                "not_visible",
                "glare",
                "obscured",
                "cropped",
                "mid_roll",
                "ambiguous_digit",
            ],
            "description": "Why it is not readable, or 'none'.",
        },
        "notes": {
            "type": "string",
            "description": "One short sentence for a human reading the audit trail.",
        },
    },
    "required": ["readable", "reading", "problem", "notes"],
    "additionalProperties": False,
}

SYSTEM_PROMPT = """\
You read the total-distance odometer from a photo of a vehicle's instrument \
cluster, for a fleet gate log.

Report only the cumulative total-distance odometer. Never report:
- a trip meter (often labelled TRIP, ODO A/B, or shown with a decimal tenth),
- the speedometer, tachometer, fuel or temperature gauge, a clock, an outside \
temperature, a service-interval countdown, or a range-to-empty figure,
- any number printed on a sticker, barcode or QR label stuck to the cluster.

Report whole kilometres only. If the total odometer shows a decimal tenth, \
drop it.

Declining is the correct answer far more often than you expect, and it is \
cheap: the operator is standing at the vehicle and can retake the photo. A \
wrong number is not cheap — it is written into the vehicle's permanent \
odometer history and silently corrupts every fuel-efficiency and \
service-interval figure derived from it. So set readable to false, rather \
than giving your best guess, whenever:
- any digit is washed out by glare, blurred, cut off by the edge of the frame, \
or hidden behind a reflection, a wiper, or a hand,
- a mechanical drum is caught mid-roll between two numbers, even if only the \
last digit is (losing the last digit of an odometer is a 10x error),
- you can see a number but cannot tell whether it is the total odometer or a \
trip meter,
- you are choosing between two readings of the same glyph.

Do not reason about what the number ought to be. Plausibility, round figures, \
and what a vehicle of that age would likely have driven are not evidence \
about these pixels. Read the glyphs or decline.
"""

USER_PROMPT = (
    "Read the total-distance odometer in this photo of a vehicle's "
    "instrument cluster."
)


@dataclass
class AiOdometerReading:
    """Outcome of one paid read.

    ``reading`` is a digit string or None. There is no ``confident`` field on
    purpose — see the module docstring; a cloud read is never trusted without a
    person confirming it, so the caller hands it onward as unsure.
    """

    reading: str | None
    #: "none" when read, otherwise why not — the model's own reason, or one of
    #: the codes this module adds when it refuses the model's answer.
    problem: str
    notes: str = ""


def ai_reading_available() -> bool:
    """Whether a paid read can be attempted at all.

    Checked before the daily cap so a deployment that never configured this
    can't be told it is out of budget.

    ODOMETER_AI_ENABLED alone is the gate. The key is deliberately not part of
    it: the SDK resolves a credential from the environment when none is passed,
    which is how a developer signed in with `ant auth login` can run the eval
    harness without putting a key in .env. Nothing spends money by accident
    either way — ODOMETER_AI_ENABLED is off by default and has to be set on
    purpose.
    """
    return bool(settings.ODOMETER_AI_ENABLED)


def ai_credentials_problem() -> str | None:
    """A one-line reason the credential won't work, or None if it will.

    Lists models, which costs no tokens, because the SDK resolves credentials
    at request time rather than at construction — a client that builds fine
    still fails on the first real call. Worth having separately so a tool can
    say "there is no key" once instead of once per photo, and so a run that
    cannot work sends no images at all.
    """
    try:
        _client().models.list(limit=1)
    except Exception as exc:
        return str(exc)
    return None


def read_odometer_with_ai(image_bytes: bytes, last_odometer: int | None = None) -> AiOdometerReading:
    """Reads an odometer photo with the configured vision model.

    Raises nothing for an API failure: a gate with a dead network or an expired
    key must behave exactly like a gate whose photo was unreadable, which is a
    path the kiosk already handles. Only an oversized payload raises, matching
    ``services.extract_odometer_reading``.
    """
    if len(image_bytes) > MAX_IMAGE_BYTES:
        raise OdometerImageTooLarge(f"Image exceeds {MAX_IMAGE_BYTES} bytes.")

    jpeg = _prepare_upload(image_bytes)

    try:
        payload = _ask_model(jpeg)
    except Exception:
        # Deliberately broad. Every failure mode here — no credit, revoked key,
        # rate limit, DNS, a refusal, malformed JSON — has the same correct
        # consequence at a gate: this photo was not read. Logged at exception
        # level because an operator retaking photos will never report it.
        logger.exception("AI odometer read failed")
        return AiOdometerReading(reading=None, problem="reader_error")

    if payload is None:
        return AiOdometerReading(reading=None, problem="reader_error")

    notes = str(payload.get("notes") or "")[:300]
    problem = str(payload.get("problem") or "none")

    if not payload.get("readable"):
        return AiOdometerReading(reading=None, problem=problem or "declined", notes=notes)

    # Everything below re-checks the answer rather than trusting it. The model
    # was told the rules; these verify them.
    digits = "".join(ch for ch in str(payload.get("reading") or "") if ch.isdigit())
    if not digits:
        return AiOdometerReading(reading=None, problem="empty_reading", notes=notes)

    if not MIN_DIGITS <= len(digits) <= MAX_DIGITS:
        # Below 4 digits it is a partial read; above 7 a trip meter or a
        # speedometer number has been swept in alongside the odometer.
        return AiOdometerReading(reading=None, problem="implausible_length", notes=notes)

    if last_odometer is not None and int(digits) < last_odometer:
        # Not this odometer: a trip meter, a dial number, or the vehicle's own
        # QR label, all of which showed up as candidates on real dashboards.
        # Kept separate from a decline — the reader did its job, the number is
        # the problem.
        return AiOdometerReading(reading=None, problem="below_last_odometer", notes=notes)

    return AiOdometerReading(reading=digits, problem="none", notes=notes)


def _prepare_upload(image_bytes: bytes) -> bytes:
    """Bounded-size JPEG of the capture, right side up."""
    image = Image.open(io.BytesIO(image_bytes))
    image = ImageOps.exif_transpose(image)  # phone photos carry rotation in EXIF, not pixels
    # Colour is kept, unlike the Tesseract path: a red LCD on a dark cluster
    # and glare on chrome are both easier to tell apart in colour.
    image = image.convert("RGB")

    longest = max(image.size)
    if longest > UPLOAD_LONGEST_EDGE:
        scale = UPLOAD_LONGEST_EDGE / longest
        image = image.resize(
            (max(1, round(image.width * scale)), max(1, round(image.height * scale))),
            Image.LANCZOS,
        )

    buffer = io.BytesIO()
    image.save(buffer, format="JPEG", quality=UPLOAD_JPEG_QUALITY)
    return buffer.getvalue()


def _client():
    import anthropic  # imported here so an unconfigured deployment never needs the package

    return anthropic.Anthropic(
        # None, not "": that is what makes the SDK fall back to resolving a
        # credential from the environment (ANTHROPIC_API_KEY, or an
        # `ant auth login` profile). Production sets the key explicitly.
        api_key=settings.ODOMETER_AI_API_KEY or None,
        # A guard is holding a phone at a barrier. Past this point the retake
        # they would have done anyway is faster than waiting.
        timeout=settings.ODOMETER_AI_TIMEOUT,
        max_retries=1,
    )


def _ask_model(jpeg: bytes) -> dict | None:
    """One Messages request. Returns the parsed JSON object, or None."""
    client = _client()

    response = client.beta.messages.create(
        model=settings.ODOMETER_AI_MODEL,
        max_tokens=16000,
        betas=["server-side-fallback-2026-07-01"],
        # A dashboard photo is not the kind of request a safety classifier
        # declines, but an unanswered gate capture costs a retake, so the
        # server-side fallback is on.
        fallbacks="default",
        system=SYSTEM_PROMPT,
        output_config={
            # A misread digit here is written into a permanent log, so this is
            # worth more thinking than the default medium.
            "effort": "high",
            "format": {"type": "json_schema", "schema": RESPONSE_SCHEMA},
        },
        messages=[
            {
                "role": "user",
                "content": [
                    {
                        "type": "image",
                        "source": {
                            "type": "base64",
                            "media_type": "image/jpeg",
                            "data": base64.standard_b64encode(jpeg).decode("ascii"),
                        },
                    },
                    {"type": "text", "text": USER_PROMPT},
                ],
            }
        ],
    )

    if response.stop_reason == "refusal":
        logger.warning("AI odometer read refused: %s", response.stop_details)
        return None

    text = next((block.text for block in response.content if block.type == "text"), None)
    if not text:
        return None
    try:
        payload = json.loads(text)
    except ValueError:
        # Truncation (max_tokens) lands here. Safe: the caller treats it as a
        # photo that wasn't read.
        logger.warning("AI odometer read returned unparseable output")
        return None
    return payload if isinstance(payload, dict) else None


def claim_ai_read() -> bool:
    """Reserves one paid read against today's ceiling, or returns False.

    Claimed *before* the request goes out, not after it succeeds: the point of
    the ceiling is to bound money spent, and a call that times out has already
    been billed. A refused claim is not an error — the caller falls back to the
    behaviour from before this reader existed.
    """
    from django.db import transaction
    from django.utils import timezone

    from fleet.models import AiOdometerUsage

    limit = settings.ODOMETER_AI_DAILY_LIMIT
    today = timezone.localdate()
    with transaction.atomic():
        usage, _ = AiOdometerUsage.objects.get_or_create(day=today)
        # Locked rather than F()-incremented: F() can't refuse, and two gates
        # declining a photo at the same moment would both pass the ceiling.
        usage = AiOdometerUsage.objects.select_for_update().get(pk=usage.pk)
        if limit and usage.calls >= limit:
            logger.warning("AI odometer read refused: daily limit of %s reached", limit)
            return False
        usage.calls += 1
        usage.save(update_fields=["calls"])
    return True


def record_ai_answer() -> None:
    """Counts a paid read that came back with a usable number."""
    from django.db.models import F
    from django.utils import timezone

    from fleet.models import AiOdometerUsage

    AiOdometerUsage.objects.filter(day=timezone.localdate()).update(answered=F("answered") + 1)
