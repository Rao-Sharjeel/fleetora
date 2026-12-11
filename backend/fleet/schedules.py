"""Turning a recurring trip schedule into real dates, and real dates into trips.

This module is the single source of truth for "when does this schedule run".
The calendar screen, the dry-run preview, the nightly command and the gate's
own lookup all expand occurrences through `occurrences()` here, so none of
them can show or honour a date the others would not.

Two rules worth stating once, because everything else follows from them:

1. A schedule's times are wall clock in the company's own timezone
   (FleetSettings.tz()). `settings.TIME_ZONE` is UTC for the whole deployment
   and says nothing about where a tenant operates, so expansion must combine a
   local date with a local time and only then convert to UTC. Doing it the
   other way — storing a UTC time-of-day — would shift every departure by an
   hour the moment the local zone changed offset.

2. Nothing in the future is written to the database. Occurrences are computed
   on demand for display, and a Trip row appears only when that date has
   actually arrived (or when somebody edits that one occurrence). Pre-creating
   months of PLANNED trips would bury the trip register in rows that mostly
   expire unused, and would make the one-plan-per-vehicle-per-day rule in
   TripPlanSerializer fire against trips nobody had asked for yet.
"""

from __future__ import annotations

import calendar
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta

from django.db import IntegrityError, transaction
from django.db.models import Q
from django.utils import timezone as dj_timezone

from common.models import FleetSettings
from fleet.models import Trip, TripSchedule, TripScheduleException

# A window wider than this is refused rather than served: expanding an
# open-ended daily schedule over an arbitrary range is unbounded work, and no
# screen needs more than a few months at a time.
MAX_WINDOW_DAYS = 120

# How far ahead the nightly command materializes. One day is enough for the
# gate, but a couple of days means a missed run is not a locked gate.
DEFAULT_HORIZON_DAYS = 2


@dataclass(frozen=True)
class Occurrence:
    """One date a schedule runs. `trip` is the real row if this occurrence has
    already been materialized, None while it is still only a plan on paper."""

    schedule: TripSchedule
    date: date
    trip: Trip | None = None

    @property
    def departs_at(self) -> datetime:
        return local_datetime(self.date, self.schedule.departure_time)

    @property
    def returns_at(self) -> datetime | None:
        if self.schedule.expected_return_time is None:
            return None
        # A return time earlier in the day than the departure means the trip
        # runs past midnight (a night haul leaving 22:00, back 06:00), so the
        # return belongs to the next date.
        day = self.date
        if self.schedule.expected_return_time <= self.schedule.departure_time:
            day = day + timedelta(days=1)
        return local_datetime(day, self.schedule.expected_return_time)


def local_datetime(day: date, time_of_day) -> datetime:
    """Combines a local date and a local time into an aware datetime in the
    company's timezone. The result is a real instant, correct to convert to
    UTC for storage."""
    return datetime.combine(day, time_of_day, tzinfo=FleetSettings.tz())


def local_day_bounds(day: date) -> tuple[datetime, datetime]:
    """The half-open instant range [start, end) of one local calendar day.

    Used in place of Django's `__date` lookup, which answers in
    settings.TIME_ZONE (UTC here) and so disagrees with the company's own
    notion of a day for any trip near midnight. Comparing instants to instants
    has no such ambiguity.
    """
    return local_datetime(day, time.min), local_datetime(day + timedelta(days=1), time.min)


def today_local() -> date:
    """The company's today — not the server's. `timezone.localdate()` answers
    in UTC here, which is a different date for part of every day in any zone
    east or west of it."""
    return dj_timezone.now().astimezone(FleetSettings.tz()).date()


def matches(schedule: TripSchedule, day: date) -> bool:
    """Whether the recurrence pattern itself covers this date, ignoring
    exceptions and anything already in the database."""
    if day < schedule.start_date:
        return False
    if schedule.end_date and day > schedule.end_date:
        return False

    if schedule.frequency == TripSchedule.Frequency.DAILY:
        return True
    if schedule.frequency == TripSchedule.Frequency.WEEKLY:
        return day.weekday() in set(schedule.weekdays or [])
    if schedule.frequency == TripSchedule.Frequency.MONTHLY:
        if not schedule.day_of_month:
            return False
        # A schedule set to the 31st genuinely has no February occurrence. It
        # is not moved to the 28th: "the 31st" was a choice, and quietly
        # shifting it would invent a departure nobody authorized.
        last = calendar.monthrange(day.year, day.month)[1]
        return day.day == schedule.day_of_month and schedule.day_of_month <= last
    return False


def occurrence_dates(schedule: TripSchedule, from_date: date, to_date: date) -> list[date]:
    """Every date in the window this schedule's pattern covers, exceptions
    excluded. Pure: touches no trips."""
    if to_date < from_date:
        return []
    if (to_date - from_date).days > MAX_WINDOW_DAYS:
        raise ValueError(f"Window wider than {MAX_WINDOW_DAYS} days.")

    excepted = set(
        TripScheduleException.objects.filter(
            schedule=schedule, date__gte=from_date, date__lte=to_date
        ).values_list("date", flat=True)
    )

    start = max(from_date, schedule.start_date)
    end = min(to_date, schedule.end_date) if schedule.end_date else to_date

    days: list[date] = []
    day = start
    while day <= end:
        if day not in excepted and matches(schedule, day):
            days.append(day)
        day += timedelta(days=1)
    return days


def occurrences(schedules, from_date: date, to_date: date) -> list[Occurrence]:
    """Occurrences for several schedules over one window, each already paired
    with its materialized trip where one exists.

    One query for the trips rather than one per occurrence — a month of a
    handful of daily schedules is a few hundred dates.
    """
    schedules = list(schedules)
    if not schedules:
        return []

    existing = {
        (trip.schedule_id, trip.occurrence_date): trip
        for trip in Trip.objects.select_related("vehicle", "driver", "created_by").filter(
            schedule__in=schedules, occurrence_date__gte=from_date, occurrence_date__lte=to_date
        )
    }

    result: list[Occurrence] = []
    for schedule in schedules:
        for day in occurrence_dates(schedule, from_date, to_date):
            result.append(Occurrence(schedule=schedule, date=day, trip=existing.get((schedule.id, day))))
    result.sort(key=lambda occurrence: occurrence.departs_at)
    return result


def _is_senior(other: TripSchedule, schedule: TripSchedule) -> bool:
    """Whether `other` outranks `schedule` for a slot they both want: the one
    created earlier keeps it, with the primary key as a stable tie-break. A
    schedule still being drafted (no created_at yet) ranks youngest, so its
    preview yields to every saved schedule.

    Making the clash asymmetric this way is what lets the calendar, the preview
    and materialization all agree on *which* of two colliding recurrences runs,
    rather than it falling out of the order materialization happens to visit
    them in (which left the newer schedule winning — the opposite of what an
    operator expects from an established route).
    """
    self_created = getattr(schedule, "created_at", None)
    if self_created is None:
        return True
    other_created = getattr(other, "created_at", None)
    if other_created is None:
        return False
    if other_created != self_created:
        return other_created < self_created
    return str(other.pk) < str(schedule.pk)


def _conflict_hits(schedule: TripSchedule, days, exclude_schedule_pk=None):
    """Yields (date, which, reason) for every day in `days` this schedule
    cannot claim — `which` is "vehicle" or "driver". A one-off booking always
    wins; a clashing recurrence wins only when it is senior (see _is_senior).

    The shared core of conflicts_for (the preview and materialization) and
    occurrence_blocks (the calendar), so all three judge a clash identically.
    """
    wanted = set(days)
    if not wanted:
        return
    window_start, window_end = min(wanted), max(wanted)
    own_pk = exclude_schedule_pk or schedule.pk

    # Any real plan already holding this vehicle or driver that day blocks the
    # occurrence — a one-off booking or another schedule's stamped-out trip —
    # so materialization never double-books. The one plan it must NOT count is
    # this schedule's own (schedule_id == own_pk): reading that back as a clash
    # against itself is what made every date of an edited schedule's preview
    # look taken. Django keeps the one-off rows (schedule_id IS NULL) in an
    # exclude() like this, so those still block.
    committed = (
        Trip.objects.filter(status__in=(Trip.Status.PLANNED, Trip.Status.OPEN))
        .filter(_vehicle_or_driver_q(schedule))
        .exclude(schedule_id=own_pk)
        .values_list("planned_out_time", "occurrence_date", "vehicle_id", "trip_number")
    )
    for planned_out_time, occurrence_date, vehicle_id, trip_number in committed:
        day = occurrence_date or (
            planned_out_time.astimezone(FleetSettings.tz()).date() if planned_out_time else None
        )
        if day is None or day not in wanted:
            continue
        which = "vehicle" if vehicle_id == schedule.vehicle_id else "driver"
        yield day, which, f"{trip_number} already has this {which} that day"

    others = (
        TripSchedule.objects.filter(is_active=True)
        .filter(_vehicle_or_driver_q(schedule))
        .exclude(pk=own_pk)
    )
    for other in others:
        if not _is_senior(other, schedule):
            continue
        which = "vehicle" if other.vehicle_id == schedule.vehicle_id else "driver"
        for day in occurrence_dates(other, window_start, window_end):
            if day in wanted:
                yield day, which, f"“{other.name}” already has this {which} that day"


def conflicts_for(schedule: TripSchedule, days: list[date], exclude_schedule_pk=None) -> dict[date, str]:
    """Which of these dates this schedule could not claim, and why — the first
    reason found per date. Used by the form's dry-run preview and by
    materialization, so a schedule is never saved in a state that will quietly
    fail to produce trips.
    """
    found: dict[date, str] = {}
    for day, _which, reason in _conflict_hits(schedule, list(days), exclude_schedule_pk):
        found.setdefault(day, reason)
    return found


def occurrence_blocks(schedules, from_date: date, to_date: date) -> dict[tuple, str]:
    """For the calendar: which (schedule_id, date) occurrences will not run
    because the vehicle or driver is already spoken for — by a one-off booking
    or by a senior schedule. The value is "vehicle" or "driver".

    Without this the calendar promised every active schedule's occurrence, even
    the ones materialization would quietly skip for a clash with another
    recurrence — so a day could show two trips it could never actually run.
    """
    blocks: dict[tuple, str] = {}
    for schedule in schedules:
        days = occurrence_dates(schedule, from_date, to_date)
        for day, which, _reason in _conflict_hits(schedule, days, exclude_schedule_pk=schedule.pk):
            blocks.setdefault((schedule.id, day), which)
    return blocks


def _vehicle_or_driver_q(schedule: TripSchedule) -> Q:
    """The clash predicate shared by both halves of the conflict check above:
    this schedule's vehicle or its driver, committed to something else."""
    return Q(vehicle_id=schedule.vehicle_id) | Q(driver_id=schedule.driver_id)


def materialize(schedule: TripSchedule, upto: date, from_date: date | None = None) -> list[Trip]:
    """Creates the real PLANNED trips for this schedule's occurrences up to
    `upto`, and records a CONFLICT exception for any date it could not claim.

    Idempotent by the unique constraint on (schedule, occurrence_date), not by
    checking first: the gate, the nightly command and a user clicking an
    occurrence can all arrive at once, and only one of them may win. The
    IntegrityError below is the normal outcome of that race, not a fault.
    """
    start = from_date or today_local()
    days = occurrence_dates(schedule, start, upto)
    if not days:
        return []

    already = set(
        Trip.objects.filter(schedule=schedule, occurrence_date__in=days).values_list(
            "occurrence_date", flat=True
        )
    )
    pending = [day for day in days if day not in already]
    if not pending:
        return []

    clashes = conflicts_for(schedule, pending)
    created: list[Trip] = []

    for day in pending:
        if day in clashes:
            TripScheduleException.objects.get_or_create(
                schedule=schedule,
                date=day,
                defaults={"action": TripScheduleException.Action.CONFLICT, "reason": clashes[day]},
            )
            continue
        try:
            with transaction.atomic():
                created.append(
                    Trip.objects.create(
                        vehicle=schedule.vehicle,
                        driver=schedule.driver,
                        purpose=schedule.purpose,
                        destination=schedule.destination,
                        requested_by=schedule.requested_by,
                        department=schedule.department,
                        remarks=schedule.remarks,
                        planned_out_time=local_datetime(day, schedule.departure_time),
                        expected_return=Occurrence(schedule, day).returns_at,
                        status=Trip.Status.PLANNED,
                        created_by=schedule.created_by,
                        schedule=schedule,
                        occurrence_date=day,
                    )
                )
        except IntegrityError:
            # Someone else materialized this same occurrence first. That is
            # the constraint doing its job; the trip they created is the one.
            continue
    return created


def materialize_due(upto: date | None = None, from_date: date | None = None) -> list[Trip]:
    """Every active schedule's occurrences through `upto` (default: a short
    horizon from today). What the nightly command and the gate both call."""
    start = from_date or today_local()
    horizon = upto or start + timedelta(days=DEFAULT_HORIZON_DAYS)
    created: list[Trip] = []
    for schedule in TripSchedule.objects.select_related("vehicle", "driver").filter(is_active=True):
        created.extend(materialize(schedule, horizon, from_date=start))
    return created


def materialize_one(schedule: TripSchedule, day: date) -> Trip:
    """Pulls a single occurrence forward into a real trip — what "edit just
    this date" needs before there is anything to edit. Raises ValueError if
    the schedule does not actually run that day, so a hand-typed date cannot
    conjure a trip the calendar never offered."""
    if not matches(schedule, day):
        raise ValueError("That schedule does not run on that date.")
    if TripScheduleException.objects.filter(schedule=schedule, date=day).exists():
        raise ValueError("That date has been skipped for this schedule.")

    existing = Trip.objects.filter(schedule=schedule, occurrence_date=day).first()
    if existing:
        return existing

    clashes = conflicts_for(schedule, [day])
    if day in clashes:
        raise ValueError(clashes[day])

    try:
        with transaction.atomic():
            return Trip.objects.create(
                vehicle=schedule.vehicle,
                driver=schedule.driver,
                purpose=schedule.purpose,
                destination=schedule.destination,
                requested_by=schedule.requested_by,
                department=schedule.department,
                remarks=schedule.remarks,
                planned_out_time=local_datetime(day, schedule.departure_time),
                expected_return=Occurrence(schedule, day).returns_at,
                status=Trip.Status.PLANNED,
                created_by=schedule.created_by,
                schedule=schedule,
                occurrence_date=day,
            )
    except IntegrityError:
        return Trip.objects.get(schedule=schedule, occurrence_date=day)


@dataclass(frozen=True)
class Blocker:
    """A recurring commitment standing in the way of a one-off plan.

    `trip` is set when that occurrence has already been stamped out, None when
    it is still only a recurrence. The distinction is an implementation detail
    to the person planning — both are "the shuttle runs that day" — so both
    are reported and displaced the same way.
    """

    schedule: TripSchedule
    date: date
    which: str  # "vehicle" or "driver" — which of the two is already committed
    trip: Trip | None = None


def blocking_occurrences(
    vehicle_id, driver_id, day: date, exclude_trip_pk=None
) -> list[Blocker]:
    """Which recurring trips already claim this vehicle or driver on this date.

    This is the check a one-off plan needs and could not previously make: a
    future occurrence is not a row, so querying trips finds nothing and the
    one-off used to be accepted silently, quietly costing the series that day.
    """
    blockers: list[Blocker] = []
    candidates = TripSchedule.objects.select_related("vehicle", "driver").filter(
        Q(vehicle_id=vehicle_id) | Q(driver_id=driver_id), is_active=True
    )
    for schedule in candidates:
        if not matches(schedule, day):
            continue
        if TripScheduleException.objects.filter(schedule=schedule, date=day).exists():
            continue  # already skipped for that date — it is not running after all
        trip = Trip.objects.filter(schedule=schedule, occurrence_date=day).first()
        if trip is not None:
            if exclude_trip_pk and trip.pk == exclude_trip_pk:
                continue  # this *is* the trip being edited
            if trip.status in (Trip.Status.CANCELLED, Trip.Status.COMPLETED):
                continue
        blockers.append(
            Blocker(
                schedule=schedule,
                date=day,
                which="vehicle" if schedule.vehicle_id == vehicle_id else "driver",
                trip=trip,
            )
        )
    return blockers


def displace(blockers: list[Blocker], reason: str, user=None) -> None:
    """Takes each blocking occurrence out of its series for that one date, so a
    one-off can have the vehicle instead.

    Recorded as a SKIPPED exception attributed to whoever did it, not as a
    CONFLICT: this was somebody's decision, and the series needs to say so
    afterwards. Any plan already stamped out for that date is cancelled with
    the same reason, so the two cases leave the same trail.
    """
    for blocker in blockers:
        TripScheduleException.objects.update_or_create(
            schedule=blocker.schedule,
            date=blocker.date,
            defaults={
                "action": TripScheduleException.Action.SKIPPED,
                "reason": reason,
                "created_by": user,
            },
        )
        if blocker.trip is not None and blocker.trip.status == Trip.Status.PLANNED:
            Trip.objects.filter(pk=blocker.trip.pk).update(
                status=Trip.Status.CANCELLED,
                cancelled_at=dj_timezone.now(),
                cancel_reason=reason,
            )


def describe_blockers(blockers: list[Blocker]) -> str:
    """The refusal a person reads. Names the series, the date and what it has
    taken, because "that vehicle is busy" gives them nothing to act on."""
    if not blockers:
        return ""
    when = blockers[0].date.strftime("%-d %b")
    parts = []
    for blocker in blockers:
        subject = "vehicle" if blocker.which == "vehicle" else "driver"
        parts.append(
            f"“{blocker.schedule.name}” has this {subject} on {when} "
            f"at {blocker.schedule.departure_time.strftime('%H:%M')}"
        )
    if len(parts) == 1:
        return f"{parts[0]}. Skip that date on the series if this trip should take its place."
    return (
        "; ".join(parts)
        + ". Skip those dates on the series if this trip should take their place."
    )
