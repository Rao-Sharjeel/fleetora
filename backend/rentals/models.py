import uuid

from django.conf import settings
from django.db import models

from common.models import Sequence


class VehicleRental(models.Model):
    """A vehicle hired in from outside — staff pick & drop, or a one-off run.

    Deliberately NOT a fleet Vehicle. A rented car has no internal id, no QR
    label, no odometer history, and never reaches a gate kiosk. Modelling it
    as a Vehicle would put an ownership filter on every KPI, alert and gate
    query in the system to buy nothing, because none of what hangs off a
    Vehicle (fuel averages, tyres, service intervals, document expiry) applies
    to a car somebody else owns for three weeks.

    One table covers both shapes the office actually uses:

      TRIP   one run, the whole rent agreed once up front. Usually keyed in
             *after* it happened, which is why it saves as COMPLETED.
      DAILY  a standing hire at a rate per day — the staff van — open-ended
             or until end_date.

    Only seven fields are required (basis, vendor, registration_number,
    with_driver, purpose, start_date, rate). Everything else is optional on
    purpose: whoever fills this in is usually copying a WhatsApp message from
    the hire company, and a form that demands a chassis number is a form that
    gets left empty.
    """

    class Basis(models.TextChoices):
        TRIP = "trip", "Whole trip"
        DAILY = "daily", "Per day"

    class Status(models.TextChoices):
        ACTIVE = "active"
        COMPLETED = "completed"
        CANCELLED = "cancelled"

    class FuelPaidBy(models.TextChoices):
        VENDOR = "vendor"
        COMPANY = "company"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    rental_number = models.CharField(max_length=30, unique=True, editable=False)

    # What the money means. Worth storing from day one even though phase 1
    # only ever multiplies: adding a second billing shape later would be a
    # migration plus a backfill of every existing row, and this costs nothing.
    basis = models.CharField(max_length=10, choices=Basis.choices)

    # Free text, the same call as MaintenanceRecord.workshop — a hire company
    # is not a Fleetora user, and making the office set up a master record
    # before it can note down a rent is one screen too many. A vendor master
    # can promote this later without touching the rows already written.
    vendor = models.CharField(max_length=120)

    # Not unique, and not validated against any format: the same plate is let
    # again next month, and plates arrive half-remembered ("LEA 42 something").
    registration_number = models.CharField(max_length=32)

    #: The with/without-driver split this whole feature exists for. Changes
    #: nothing structurally — it decides which optional driver fields the form
    #: offers, and how cost is read later (a self-drive hire usually means the
    #: company is buying the fuel too).
    with_driver = models.BooleanField()

    purpose = models.CharField(max_length=120, default="Staff pick & drop")

    # TRIP: the whole rent, once. DAILY: the rate per day.
    # One field rather than two nullable ones — `basis` already says which it
    # is, and two columns would let a row claim both at once.
    rate = models.DecimalField(max_digits=12, decimal_places=2)

    start_date = models.DateField()
    #: Blank means: for TRIP, a single-day run; for DAILY, open-ended until
    #: somebody closes it. Both read naturally as "nothing more to say yet".
    end_date = models.DateField(null=True, blank=True)

    # --- everything below is optional ---

    department = models.CharField(max_length=120, blank=True, default="")
    destination = models.CharField(max_length=120, blank=True, default="")

    #: One line, not make/model/year/seats as four columns: "Toyota Hiace
    #: 2019, 14-seater" is how the hire company says it and how the office
    #: repeats it. Nothing computes against a rented car's specification.
    vehicle_description = models.CharField(max_length=160, blank=True, default="")

    #: Who drove. Both are optional and neither excludes the other — a
    #: self-drive hire may be taken by one of our drivers (FK, so their
    #: history is joinable), by several over a month (leave both blank), or
    #: the vendor sends their own man (name/mobile, who is not a Driver row
    #: and must never become one).
    driver = models.ForeignKey(
        "fleet.Driver", null=True, blank=True, on_delete=models.SET_NULL, related_name="rentals"
    )
    vendor_driver_name = models.CharField(max_length=120, blank=True, default="")
    vendor_driver_mobile = models.CharField(max_length=20, blank=True, default="")

    #: Python's weekday numbering (Monday=0 … Sunday=6), matching
    #: TripSchedule.weekdays so the two never need translating between them.
    #: Empty means every day, which is also what a TRIP rental always is.
    operating_weekdays = models.JSONField(default=list, blank=True)

    fuel_paid_by = models.CharField(max_length=10, choices=FuelPaidBy.choices, blank=True, default="")

    status = models.CharField(max_length=10, choices=Status.choices, default=Status.ACTIVE)
    #: Why it ended or was cancelled. Only ever set alongside a status move.
    closed_reason = models.CharField(max_length=255, blank=True, default="")
    remarks = models.TextField(blank=True, default="")

    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL, related_name="+"
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-start_date", "-created_at"]
        constraints = [
            models.CheckConstraint(
                condition=models.Q(end_date__isnull=True) | models.Q(end_date__gte=models.F("start_date")),
                name="rental_ends_after_it_starts",
            ),
            models.CheckConstraint(condition=models.Q(rate__gt=0), name="rental_rate_is_positive"),
        ]

    def save(self, *args, **kwargs):
        if not self.rental_number:
            year = self.start_date.year
            self.rental_number = f"RNT-{year}-{Sequence.next('rental_number', year):04d}"
        super().save(*args, **kwargs)

    @property
    def billable_days(self) -> int:
        """How many days this hire is charged for, to today.

        Zero for a TRIP rental — there is nothing to count, the rent was
        agreed whole. For a DAILY hire it is the operating days between
        start and end (or today, while it is still running).
        """
        from rentals.billing import billable_days

        return billable_days(self)

    @property
    def total_amount(self):
        """What this rental has cost so far.

        A running open-ended hire's total grows with the calendar, which is
        why this is derived and never stored: a column would be stale the day
        after it was written.
        """
        if self.basis == self.Basis.TRIP:
            return self.rate
        return self.rate * self.billable_days

    def __str__(self) -> str:
        return f"{self.rental_number} — {self.registration_number}"


class RentalDayException(models.Model):
    """One day a per-day hire did not go as the pattern says.

    A standing hire's operating weekdays ARE its usage record: a van that
    turns up every weekday needs nothing keyed in, and 26 hand-entered rows a
    month is why nobody fills these systems in. Only the days that deviated
    are rows here — the same bargain TripScheduleException strikes with
    TripSchedule, and for the same reason.

    `NOT_PROVIDED` is the one that earns the table. The van did not come,
    staff were left standing, and it must not be billed; without somewhere to
    say so the only options were to pay for it or to quietly edit the hire's
    dates and lose the fact it happened.

    `SUBSTITUTE_VEHICLE` is why a swapped car needs no table of its own: the
    hire ran and is charged exactly as it would have been, against a different
    plate for that one day.
    """

    class Action(models.TextChoices):
        NOT_PROVIDED = "not_provided", "Vehicle not provided"
        HALF_DAY = "half_day", "Half day"
        EXTRA_DAY = "extra_day", "Extra day"
        SUBSTITUTE_VEHICLE = "substitute", "Different vehicle"

    #: What each action charges for that one day, as a share of the daily
    #: rate. Read by rentals/billing.py, which asks every date in a window
    #: what fraction of a day it is owed for — so a day's charge is decided in
    #: exactly one place rather than by a chain of if-statements per caller.
    #: SUBSTITUTE_VEHICLE is absent on purpose: it changes the plate, not the
    #: money, so it falls through to whatever the pattern already said.
    CHARGED_FRACTION = {
        Action.NOT_PROVIDED: 0,
        Action.HALF_DAY: 0.5,
        Action.EXTRA_DAY: 1,
    }

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    rental = models.ForeignKey(VehicleRental, on_delete=models.CASCADE, related_name="exceptions")
    date = models.DateField()
    action = models.CharField(max_length=15, choices=Action.choices)
    #: Only meaningful with SUBSTITUTE_VEHICLE. Free text like the hire's own
    #: registration_number, and just as half-remembered.
    substitute_registration_number = models.CharField(max_length=32, blank=True, default="")
    #: Why. Usually the whole value of the row in a dispute, so it is asked
    #: for — but never required, because a day that went unrecorded for want
    #: of a sentence is worse than a day recorded without one.
    reason = models.CharField(max_length=255, blank=True, default="")
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL, related_name="+"
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-date"]
        constraints = [
            # A day either went a certain way or it didn't. Two rows for one
            # date would make the charge depend on which was read first.
            models.UniqueConstraint(fields=["rental", "date"], name="unique_rental_exception_per_day"),
        ]

    def __str__(self) -> str:
        return f"{self.rental.rental_number} — {self.date} {self.action}"
