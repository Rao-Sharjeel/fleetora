"""What a hire is charged for, day by day.

Kept apart from the models so it stays a pure function of dates and
exceptions: every figure that quotes a rental cost — the list screen, the
Reports KPI, anything later — comes through here, so the day rule is decided
once instead of being re-derived per caller.

The whole calculation is one idea: ask every date in the window what fraction
of a day's rate it is owed, and add the answers up. A date's fraction comes
from its exception if it has one, and otherwise from whether the hire's
pattern expected it at all. That is why a half day, a van that never came, a
Sunday that was worked and a swapped car all fall out of the same loop rather
than needing a rule each.
"""

from datetime import date, timedelta
from decimal import Decimal


def _last_charged_day(rental, upto: date | None = None) -> date:
    """The last date this hire can be charged for.

    An open-ended hire runs to today and no further — a van hired in March
    must not still be accruing days in December because nobody closed it, and
    one still running must not bill into next week.
    """
    from fleet.schedules import today_local

    if rental.basis != rental.Basis.TRIP and not rental.end_date:
        return upto or today_local()
    last = rental.end_date or rental.start_date
    return min(last, upto) if upto else last


def expected_on(rental, day: date) -> bool:
    """Whether the hire's own pattern says a vehicle was due on this date,
    before any exception is considered.

    Empty operating_weekdays means every day — the common case for a van that
    runs seven days a week, and the only sensible reading for a one-off trip.
    """
    if day < rental.start_date or day > _last_charged_day(rental):
        return False
    weekdays = set(rental.operating_weekdays or [])
    return not weekdays or day.weekday() in weekdays


def charged_fraction(rental, day: date, exception=None) -> Decimal:
    """What share of a day's rate this date is owed, 0 to 1.

    An exception speaks for its date; without one the pattern does. A
    substitute vehicle has no entry in CHARGED_FRACTION precisely so it falls
    through to the pattern: a different plate turned up and the hire ran, so
    it is charged exactly as it would have been.
    """
    from rentals.models import RentalDayException

    if exception is not None:
        override = RentalDayException.CHARGED_FRACTION.get(exception.action)
        if override is not None:
            return Decimal(str(override))
    return Decimal("1") if expected_on(rental, day) else Decimal("0")


def charged_days(rental, period_start: date, period_end: date) -> Decimal:
    """Days charged inside a window, exceptions applied. Fractional, because
    a half day is a real thing a hire company bills for."""
    if period_end < period_start:
        return Decimal("0")

    # rental.exceptions.all() rather than a filtered query, so a caller that
    # has prefetched them (the list and cost endpoints both do) pays no extra
    # query per rental.
    by_date = {e.date: e for e in rental.exceptions.all()}

    total = Decimal("0")
    day = max(period_start, rental.start_date)
    last = min(period_end, _last_charged_day(rental))
    while day <= last:
        total += charged_fraction(rental, day, by_date.get(day))
        day += timedelta(days=1)
    return total


def billable_days(rental, upto: date | None = None) -> Decimal:
    """Everything this hire has been charged for, start to finish.

    Zero for a whole-trip rent: it is not counted in days at all, the rent was
    agreed as one figure for one journey.
    """
    if rental.basis == rental.Basis.TRIP:
        return Decimal("0")
    return charged_days(rental, rental.start_date, _last_charged_day(rental, upto))


def cost_between(rental, period_start: date, period_end: date) -> Decimal:
    """What this rental cost inside a reporting window.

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

    return rental.rate * charged_days(rental, period_start, period_end)
