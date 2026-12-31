"""How many days a hire is charged for.

Kept apart from the model so it stays a pure function of dates: phase 2 adds
day exceptions (the van never came, it ran on a Sunday) by subtracting from
exactly this count, without touching anything that calls it.
"""

from datetime import date, timedelta
from decimal import Decimal

from fleet.schedules import today_local


def operating_dates(rental, upto: date | None = None) -> list[date]:
    """Every date this hire is expected to run, from its start to `upto`.

    `upto` defaults to the earlier of the hire's end date and today — a
    rental that ran for a week in March must not keep accruing days in
    December, and one still running must not bill into next week.
    """
    if rental.basis != rental.Basis.TRIP and not rental.end_date:
        last = upto or today_local()
    else:
        last = rental.end_date or rental.start_date
        if upto and upto < last:
            last = upto

    if last < rental.start_date:
        return []

    # Empty means every day — the common case for a hire that runs seven days
    # a week, and the only sensible reading for a one-off trip.
    weekdays = set(rental.operating_weekdays or [])

    days: list[date] = []
    day = rental.start_date
    while day <= last:
        if not weekdays or day.weekday() in weekdays:
            days.append(day)
        day += timedelta(days=1)
    return days


def billable_days(rental, upto: date | None = None) -> int:
    """Charged days for a per-day hire. Zero for a whole-trip rent, which is
    not counted in days at all."""
    if rental.basis == rental.Basis.TRIP:
        return 0
    return len(operating_dates(rental, upto))


def cost_between(rental, period_start: date, period_end: date):
    """What this rental cost inside a reporting window.

    Lives here rather than in the Reports screen so the day rule has exactly
    one implementation: when phase 2 starts subtracting days the van never
    came, every figure that quotes a rental cost follows without being
    changed.

    A cancelled hire costs nothing — it was arranged and never ran. A
    whole-trip rent is attributed to the day the run started rather than
    spread across it: the rent was agreed as one figure for one journey, and
    splitting it over a month boundary would invent a precision the agreement
    never had.
    """
    if rental.status == rental.Status.CANCELLED:
        return Decimal("0")

    if rental.basis == rental.Basis.TRIP:
        if period_start <= rental.start_date <= period_end:
            return rental.rate
        return Decimal("0")

    days = [d for d in operating_dates(rental, upto=period_end) if period_start <= d <= period_end]
    return rental.rate * len(days)
