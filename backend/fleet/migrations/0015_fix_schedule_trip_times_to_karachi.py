"""Re-stamp planned trips that were expanded under the old UTC fleet clock.

Until the fleet timezone became a fixed constant (common.models.FLEET_TIMEZONE =
"Asia/Karachi"), FleetSettings.timezone defaulted to "UTC" and was easy to leave
unset. A schedule's wall-clock departure ("17:00") was then combined with UTC
instead of Karachi, so every materialized PLANNED trip's planned_out_time landed
five hours late — a 17:00 shuttle stored as 17:00Z (22:00 in Karachi) rather than
12:00Z. The calendar and the gate both read that instant, so the departures were
genuinely wrong, not just mislabelled on screen.

This corrects the trips already written. It touches only a trip that still matches
the buggy formula exactly — status PLANNED, linked to a schedule, and whose stored
time equals combine(occurrence_date, schedule.departure_time) read as UTC. Any trip
whose time was since edited by hand will not match and is left untouched. The fix
re-labels the stored wall clock from UTC to Karachi, which undoes the error whatever
the historical offset was. OPEN/COMPLETED trips are left alone: their real gate times
are correct, and their planned time is now history.
"""

from datetime import datetime
from zoneinfo import ZoneInfo

from django.db import migrations

UTC = ZoneInfo("UTC")
KARACHI = ZoneInfo("Asia/Karachi")


def _relabel(instant):
    """Reads `instant`'s UTC wall clock and returns that same clock in Karachi —
    exactly reversing a departure that was combined with UTC instead of Karachi."""
    wall = instant.astimezone(UTC)
    return datetime(wall.year, wall.month, wall.day, wall.hour, wall.minute, wall.second, wall.microsecond, tzinfo=KARACHI)


def forwards(apps, schema_editor):
    Trip = apps.get_model("fleet", "Trip")
    candidates = Trip.objects.filter(
        status="planned", schedule__isnull=False, occurrence_date__isnull=False, planned_out_time__isnull=False
    ).select_related("schedule")

    for trip in candidates.iterator():
        schedule = trip.schedule
        # The exact value the buggy expansion would have produced for this date.
        buggy = datetime.combine(trip.occurrence_date, schedule.departure_time, tzinfo=UTC)
        if trip.planned_out_time != buggy:
            continue  # hand-edited or otherwise not a clean UTC materialization — leave it
        trip.planned_out_time = _relabel(trip.planned_out_time)
        if trip.expected_return is not None:
            trip.expected_return = _relabel(trip.expected_return)
        trip.save(update_fields=["planned_out_time", "expected_return"])


def backwards(apps, schema_editor):
    """Re-label Karachi back to UTC for the same set, so the migration reverses."""
    Trip = apps.get_model("fleet", "Trip")
    candidates = Trip.objects.filter(
        status="planned", schedule__isnull=False, occurrence_date__isnull=False, planned_out_time__isnull=False
    ).select_related("schedule")

    for trip in candidates.iterator():
        schedule = trip.schedule
        correct = datetime.combine(trip.occurrence_date, schedule.departure_time, tzinfo=KARACHI)
        if trip.planned_out_time != correct:
            continue
        trip.planned_out_time = datetime(
            trip.planned_out_time.astimezone(KARACHI).year,
            trip.planned_out_time.astimezone(KARACHI).month,
            trip.planned_out_time.astimezone(KARACHI).day,
            trip.planned_out_time.astimezone(KARACHI).hour,
            trip.planned_out_time.astimezone(KARACHI).minute,
            tzinfo=UTC,
        )
        if trip.expected_return is not None:
            r = trip.expected_return.astimezone(KARACHI)
            trip.expected_return = datetime(r.year, r.month, r.day, r.hour, r.minute, tzinfo=UTC)
        trip.save(update_fields=["planned_out_time", "expected_return"])


class Migration(migrations.Migration):

    dependencies = [
        ("fleet", "0014_trip_stops"),
        ("common", "0005_remove_fleetsettings_timezone"),
    ]

    operations = [
        migrations.RunPython(forwards, backwards),
    ]
