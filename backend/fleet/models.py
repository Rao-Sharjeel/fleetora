import uuid

from django.conf import settings
from django.db import connection, models
from django.dispatch import receiver
from django.utils import timezone

from common.models import Sequence


def driver_photo_path(instance, filename):
    # B2 is one shared bucket across every tenant — prefix by schema so
    # tenants' photos can never collide or be listed together.
    return f"drivers/{connection.schema_name}/{instance.id}/{filename}"


def guard_photo_path(instance, filename):
    return f"guards/{connection.schema_name}/{instance.id}/{filename}"


def vehicle_photo_path(instance, filename):
    return f"vehicles/{connection.schema_name}/{instance.vehicle_id}/{filename}"


def odometer_issue_photo_path(instance, filename):
    return f"odometer-issues/{connection.schema_name}/{instance.vehicle_id}/{filename}"


def odometer_read_photo_path(instance, filename):
    # Dated folders, unlike the other photo paths: this is the one bucket
    # prefix that grows with every gate movement rather than with the fleet,
    # and a retention sweep needs to be able to find a month without listing
    # every vehicle.
    return (
        f"odometer-reads/{connection.schema_name}/"
        f"{timezone.now():%Y/%m}/{instance.vehicle_id}/{filename}"
    )


class Driver(models.Model):
    class Status(models.TextChoices):
        ACTIVE = "active"
        INACTIVE = "inactive"

    class Gender(models.TextChoices):
        MALE = "Male"
        FEMALE = "Female"
        OTHER = "Other"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    employee_id = models.CharField(max_length=20, unique=True, editable=False)
    name = models.CharField(max_length=120)
    photo = models.ImageField(upload_to=driver_photo_path, null=True, blank=True)
    company_id_code = models.CharField(max_length=40, unique=True)
    cnic = models.CharField(max_length=20)
    mobile = models.CharField(max_length=20)
    licence_number = models.CharField(max_length=40)
    licence_category = models.CharField(max_length=20)
    licence_expiry = models.DateField()
    department = models.CharField(max_length=120)
    assigned_vehicle = models.ForeignKey(
        "fleet.Vehicle", null=True, blank=True, on_delete=models.SET_NULL, related_name="+"
    )
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.ACTIVE)
    emergency_contact = models.CharField(max_length=40, blank=True, default="")
    father_husband_name = models.CharField(max_length=120, blank=True, default="")
    date_of_birth = models.DateField(null=True, blank=True)
    gender = models.CharField(max_length=10, choices=Gender.choices, blank=True, default="")
    residential_address = models.TextField(blank=True, default="")
    date_of_joining = models.DateField(null=True, blank=True)
    total_experience_years = models.PositiveSmallIntegerField(null=True, blank=True)
    access_level = models.CharField(max_length=40, blank=True, default="")
    uniform_issued = models.BooleanField(default=False)
    id_card_issued = models.BooleanField(default=False)
    rfid_access_card = models.BooleanField(default=False)
    night_duty_allowed = models.BooleanField(default=False)

    def save(self, *args, **kwargs):
        if not self.employee_id:
            self.employee_id = f"EMP-{100 + Sequence.next('driver_employee_id', 0)}"
        super().save(*args, **kwargs)

    def __str__(self) -> str:
        return f"{self.employee_id} — {self.name}"


class Guard(models.Model):
    class Status(models.TextChoices):
        ACTIVE = "active"
        INACTIVE = "inactive"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    guard_id = models.CharField(max_length=20, unique=True)  # user-supplied at creation, not generated
    name = models.CharField(max_length=120)
    company_id_code = models.CharField(max_length=40, unique=True)
    cnic = models.CharField(max_length=20)
    mobile = models.CharField(max_length=20)
    department = models.CharField(max_length=120, blank=True, default="")
    assigned_gate = models.ForeignKey(
        "masterdata.GateMaster", null=True, blank=True, on_delete=models.SET_NULL, related_name="guards"
    )
    duty_shift = models.CharField(max_length=80, blank=True, default="")
    guard_type = models.CharField(max_length=60)
    authorized_exit = models.BooleanField(default=True)
    authorized_in = models.BooleanField(default=True)
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.ACTIVE)
    photo = models.ImageField(upload_to=guard_photo_path, null=True, blank=True)

    def __str__(self) -> str:
        return f"{self.guard_id} — {self.name}"


class Vehicle(models.Model):
    class Status(models.TextChoices):
        AVAILABLE = "available"
        OUTSIDE = "outside"
        WORKSHOP = "workshop"
        INACTIVE = "inactive"

    class FuelType(models.TextChoices):
        PETROL = "petrol"
        DIESEL = "diesel"
        OTHER = "other"

    class Transmission(models.TextChoices):
        MANUAL = "manual"
        AUTOMATIC = "automatic"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    internal_id = models.CharField(max_length=20, unique=True, editable=False)
    registration_number = models.CharField(max_length=32, unique=True)
    company = models.CharField(max_length=120)
    make = models.CharField(max_length=80)
    model = models.CharField(max_length=80)
    variant = models.CharField(max_length=80, blank=True, default="")
    year = models.PositiveIntegerField()
    colour = models.CharField(max_length=40)
    fuel_type = models.CharField(max_length=10, choices=FuelType.choices)
    engine_number = models.CharField(max_length=80, blank=True, default="")
    chassis_number = models.CharField(max_length=80, blank=True, default="")
    department_cost_centre = models.CharField(max_length=120, blank=True, default="")
    assigned_driver = models.ForeignKey(
        Driver, null=True, blank=True, on_delete=models.SET_NULL, related_name="assigned_vehicle_of"
    )
    expected_fuel_average_kmpl = models.FloatField()
    current_odometer = models.PositiveIntegerField()
    status = models.CharField(max_length=12, choices=Status.choices, default=Status.AVAILABLE)
    qr_code = models.CharField(max_length=30, unique=True, editable=False)
    seating_capacity = models.PositiveSmallIntegerField(null=True, blank=True)
    transmission = models.CharField(max_length=10, choices=Transmission.choices, blank=True, default="")
    drive_type = models.CharField(max_length=20, blank=True, default="")
    body_type = models.CharField(max_length=40, blank=True, default="")
    fuel_average_alert_low = models.FloatField(null=True, blank=True)
    fuel_average_alert_high = models.FloatField(null=True, blank=True)
    oil_change_km = models.PositiveIntegerField(null=True, blank=True)
    tyre_change_km = models.PositiveIntegerField(null=True, blank=True)
    fuel_filter_change_km = models.PositiveIntegerField(null=True, blank=True)
    gear_oil_change_km = models.PositiveIntegerField(null=True, blank=True)
    timing_belt_change_km = models.PositiveIntegerField(null=True, blank=True)

    allowed_to_exit = models.BooleanField(default=True)
    allowed_to_exit_reason = models.CharField(max_length=255, blank=True, default="")
    allowed_to_exit_updated_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL, related_name="+"
    )
    allowed_to_exit_updated_at = models.DateTimeField(null=True, blank=True)

    def save(self, *args, **kwargs):
        if not self.internal_id:
            self.internal_id = f"VEH-{Sequence.next('vehicle_internal_id', 0):03d}"
        if not self.qr_code:
            self.qr_code = f"QR-{self.internal_id}"
        super().save(*args, **kwargs)

    def __str__(self) -> str:
        return f"{self.registration_number} ({self.internal_id})"


class VehiclePhoto(models.Model):
    """One of up to MAX_PER_VEHICLE photos of a vehicle.

    Unlike driver/guard headshots these are not cropped to a square — a vehicle
    is photographed from whatever angle and aspect ratio the camera gives.
    """

    MAX_PER_VEHICLE = 5

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    vehicle = models.ForeignKey(Vehicle, on_delete=models.CASCADE, related_name="photos")
    image = models.ImageField(upload_to=vehicle_photo_path)
    # Display order in the gallery; the first photo doubles as the vehicle's
    # thumbnail wherever a single image is needed.
    position = models.PositiveSmallIntegerField(default=0)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["position", "created_at"]

    def __str__(self) -> str:
        return f"Photo {self.position} of {self.vehicle_id}"


@receiver(models.signals.post_delete, sender=VehiclePhoto)
def delete_vehicle_photo_file(sender, instance, **kwargs):
    """Swapping a vehicle's photos is routine, so the replaced files would pile
    up in the bucket forever if the row's deletion didn't take the file with it.
    `save=False` because the row is already gone.
    """
    if instance.image:
        instance.image.delete(save=False)


class TripSchedule(models.Model):
    """A trip that repeats: fixed route, fixed driver, fixed vehicle, fixed
    time. The template a recurring plan is stamped out from.

    Deliberately a mirror of the fields TripPlanSerializer writes, because an
    occurrence is a straight copy of this row onto one date — nothing about a
    materialized trip is decided anywhere else, so the calendar and the gate
    can never disagree about what was authorized.

    Times are *wall clock* in the company's own timezone (FleetSettings.tz()),
    not UTC: "the 08:00 shuttle" stays the 08:00 shuttle across a DST boundary,
    which a stored UTC offset would not. See fleet/schedules.py, which is the
    only place these fields are turned into real datetimes.
    """

    class Frequency(models.TextChoices):
        DAILY = "daily"
        WEEKLY = "weekly"
        MONTHLY = "monthly"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    name = models.CharField(max_length=120)
    vehicle = models.ForeignKey(Vehicle, on_delete=models.PROTECT, related_name="trip_schedules")
    driver = models.ForeignKey(Driver, on_delete=models.PROTECT, related_name="trip_schedules")
    purpose = models.CharField(max_length=120)
    destination = models.CharField(max_length=120)
    requested_by = models.CharField(max_length=120)
    department = models.CharField(max_length=120)
    remarks = models.TextField(blank=True, default="")

    departure_time = models.TimeField()
    expected_return_time = models.TimeField(null=True, blank=True)

    frequency = models.CharField(max_length=10, choices=Frequency.choices, default=Frequency.WEEKLY)
    # Python's weekday numbering (Monday=0 ... Sunday=6), to match
    # date.weekday() so expansion needs no translation layer. Only read when
    # frequency=WEEKLY.
    weekdays = models.JSONField(default=list, blank=True)
    # Only read when frequency=MONTHLY. A schedule set to 31 simply has no
    # occurrence in a month that short — see fleet/schedules.py.
    day_of_month = models.PositiveSmallIntegerField(null=True, blank=True)

    start_date = models.DateField()
    # Null means open-ended: it runs until somebody deactivates it.
    end_date = models.DateField(null=True, blank=True)
    is_active = models.BooleanField(default=True)

    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL, related_name="+"
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["name"]

    def __str__(self) -> str:
        return self.name


class TripScheduleException(models.Model):
    """One date a schedule does not run as written.

    SKIPPED is a decision ("public holiday", or the vehicle is in the workshop
    that week). CONFLICT is the record of materialization finding that date
    already taken — kept rather than silently dropped, because "why did the
    Tuesday shuttle not appear?" is otherwise unanswerable.
    """

    class Action(models.TextChoices):
        SKIPPED = "skipped"
        CONFLICT = "conflict"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    schedule = models.ForeignKey(TripSchedule, on_delete=models.CASCADE, related_name="exceptions")
    date = models.DateField()
    action = models.CharField(max_length=10, choices=Action.choices, default=Action.SKIPPED)
    reason = models.CharField(max_length=255, blank=True, default="")
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL, related_name="+"
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["schedule", "date"], name="unique_schedule_exception_date"),
        ]
        ordering = ["date"]

    def __str__(self) -> str:
        return f"{self.schedule_id} {self.date} {self.action}"


class Trip(models.Model):
    class Status(models.TextChoices):
        PLANNED = "planned"
        OPEN = "open"
        COMPLETED = "completed"
        CANCELLED = "cancelled"

    class ReturnCondition(models.TextChoices):
        OK = "ok"
        MAINTENANCE_REQUIRED = "maintenance_required"
        DAMAGE_INCIDENT = "damage_incident"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    trip_number = models.CharField(max_length=30, unique=True, editable=False)
    vehicle = models.ForeignKey(Vehicle, on_delete=models.PROTECT, related_name="trips")
    # Whoever actually drove. Normally the driver the Transport Incharge
    # assigned; after a gate substitution (see `assigned_driver`) it is the
    # person who really took the vehicle out, so every km total, fuel entry
    # and incident credits the driver who was there rather than the one named
    # on a plan they never fulfilled.
    driver = models.ForeignKey(Driver, on_delete=models.PROTECT, related_name="trips")
    # Set only when a guard let a different driver leave with the vehicle,
    # holding the driver the plan had named. Null on an ordinary trip — its
    # presence IS the record that a substitution happened, which is what the
    # dashboard alert points back at.
    assigned_driver = models.ForeignKey(
        Driver, null=True, blank=True, on_delete=models.PROTECT, related_name="substituted_trips"
    )
    # Set only when the person who brought the vehicle back was not the one
    # who left in it. Same rule: null means nothing unusual happened. `driver`
    # is deliberately NOT rewritten here — the trip is attributed to whoever
    # drove it out, and this records the hand-over on the road.
    returned_driver = models.ForeignKey(
        Driver, null=True, blank=True, on_delete=models.PROTECT, related_name="returned_trips"
    )
    guard = models.ForeignKey(Guard, null=True, blank=True, on_delete=models.SET_NULL, related_name="trips")
    purpose = models.CharField(max_length=120)
    destination = models.CharField(max_length=120)
    # Free text on purpose — the requester/approver is often not a Fleetora
    # login at all (a department head, entered on their behalf).
    requested_by = models.CharField(max_length=120)
    department = models.CharField(max_length=120)
    approved_by = models.CharField(max_length=120, blank=True, default="")
    # Who planned the trip — the Transport Incharge (or another admin/staff
    # with trips.create) authorizing this vehicle+driver combination before
    # anyone reaches the gate. Null for trips that predate planned trips.
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL, related_name="+"
    )
    # When the plan says the vehicle should leave. Only meaningful while
    # status=PLANNED (or as a historical record afterwards) — the gate only
    # ever honours a plan whose date is today; see GateOutSerializer.
    planned_out_time = models.DateTimeField(null=True, blank=True)
    # Null while the trip is only planned — the gate fills this in once the
    # vehicle actually leaves.
    out_time = models.DateTimeField(null=True, blank=True)
    in_time = models.DateTimeField(null=True, blank=True)
    cancelled_at = models.DateTimeField(null=True, blank=True)
    cancel_reason = models.CharField(max_length=255, blank=True, default="")
    # Nullable because a guard can report an unreadable odometer instead of
    # entering a number: the trip proceeds and an admin fills the reading in
    # from the photo. Storing the vehicle's last reading as a stand-in would
    # look like a real measurement in every report that touched it.
    odometer_out = models.PositiveIntegerField(null=True, blank=True)
    odometer_in = models.PositiveIntegerField(null=True, blank=True)
    trip_km = models.PositiveIntegerField(null=True, blank=True)
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.OPEN)
    return_condition = models.CharField(max_length=25, choices=ReturnCondition.choices, blank=True, default="")
    remarks = models.TextField(blank=True, default="")
    expected_return = models.DateTimeField(null=True, blank=True)
    # Which gate tablet filed this, when it came from a kiosk rather than the
    # admin app. Only meaningful now that a key is bound to one install — before
    # that a key said nothing about which device was holding it.
    kiosk_device = models.ForeignKey(
        "accounts.KioskDevice", null=True, blank=True, on_delete=models.SET_NULL, related_name="trips"
    )
    # Set when this trip was stamped out of a recurring schedule rather than
    # planned one-off. SET_NULL, not CASCADE: deleting the template must never
    # take real movement history with it.
    schedule = models.ForeignKey(
        TripSchedule, null=True, blank=True, on_delete=models.SET_NULL, related_name="trips"
    )
    # Which occurrence of that schedule this is — the local calendar date, not
    # a timestamp, because that is the identity a recurrence has. Paired with
    # the unique constraint below, this is what makes materialization
    # idempotent: it can run from the gate, from cron and from a user action
    # at once and still produce exactly one trip per date.
    occurrence_date = models.DateField(null=True, blank=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["schedule", "occurrence_date"],
                condition=models.Q(schedule__isnull=False),
                name="unique_trip_per_schedule_occurrence",
            ),
        ]

    def save(self, *args, **kwargs):
        if not self.trip_number:
            year = (self.planned_out_time or self.out_time or timezone.now()).year
            self.trip_number = f"TRP-{year}-{Sequence.next('trip_number', year):06d}"
        super().save(*args, **kwargs)

    def __str__(self) -> str:
        return self.trip_number


class TripStop(models.Model):
    """A place the vehicle is to call at on the way, beyond the destination.

    Exists because a trip's itinerary is not always known when it is planned:
    the Transport Incharge authorizes a run to Gulberg, and an hour later a
    department asks for a pickup on the way. Before this, the only options were
    to leave it unrecorded or to cancel and re-plan a trip that had already
    left the gate.

    Stops carry no gate meaning at all. Nothing at either gate checks them, no
    exit or entry depends on them, and they do not change the destination the
    trip was authorized for — they are the record of where the vehicle was
    asked to go. That is deliberate: a guard cannot be asked to verify an
    itinerary they have no way of confirming.

    Attached to the trip rather than to the schedule, so a recurring run's
    one-off detour does not quietly become part of every future occurrence.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    trip = models.ForeignKey(Trip, on_delete=models.CASCADE, related_name="stops")
    #: Order along the route, lowest first. Not unique per trip: inserting a
    #: stop between two others is a routine edit, and a unique constraint would
    #: force a rewrite of every following row to do it.
    position = models.PositiveSmallIntegerField(default=0)
    #: Free text, like Trip.destination — a place as the office says it
    #: ("Gulberg warehouse"), not an entry in a managed location list.
    name = models.CharField(max_length=120)
    #: What happens there, when it is worth saying. Often empty.
    note = models.TextField(blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)
    #: Who added it. Null for a stop added by something other than a logged-in
    #: user, and for any stop that predates this column.
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL, related_name="+"
    )

    class Meta:
        ordering = ["position", "created_at"]

    @property
    def added_after_departure(self) -> bool:
        """Whether this stop was added to a trip that had already left.

        Derived rather than stored: the trip's own out_time already holds the
        answer, and a flag set at write time would go stale the moment a stop
        was added to a plan that then left the gate.
        """
        return self.trip.out_time is not None and self.created_at > self.trip.out_time

    def __str__(self) -> str:
        return f"{self.trip.trip_number} stop {self.position}: {self.name}"


class OdometerIssue(models.Model):
    """An odometer a guard could not get read, raised for an admin to resolve.

    Guards are not allowed to type readings in themselves — that is the whole
    point of scanning one — so when the OCR keeps failing they photograph the
    cluster and hand it to someone who can enter it from the desk. Until then
    the reading it belongs to stays empty rather than holding a guess.
    """

    class Stage(models.TextChoices):
        GATE_OUT = "gate_out"
        GATE_IN = "gate_in"
        FUEL = "fuel"

    class Status(models.TextChoices):
        PENDING = "pending"
        RESOLVED = "resolved"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    vehicle = models.ForeignKey(Vehicle, on_delete=models.CASCADE, related_name="odometer_issues")
    # Exactly one of these is set, matching `stage`.
    trip = models.ForeignKey("Trip", null=True, blank=True, on_delete=models.CASCADE, related_name="odometer_issues")
    fuel_entry = models.ForeignKey(
        "FuelEntry", null=True, blank=True, on_delete=models.CASCADE, related_name="odometer_issues"
    )
    stage = models.CharField(max_length=10, choices=Stage.choices)
    photo = models.ImageField(upload_to=odometer_issue_photo_path)
    # How many reads the guard tried before giving up — useful for spotting a
    # cluster that always fails, or a device with a bad camera.
    attempts = models.PositiveSmallIntegerField(default=0)
    # What the guard actually did before reporting, which `attempts` alone no
    # longer describes. The gate phone now offers two readers: a live one that
    # reads the preview continuously and costs nothing to keep trying, and a
    # photo one that takes a still and runs the heavy read. A report filed
    # after forty seconds of live aiming and no photo is a cluster the live
    # reader cannot hold — bad lighting, a reflective lens, digits too small.
    # One filed after four photo reads and two seconds of live is a cluster
    # that defeats the model itself. Those want different answers from an
    # administrator, and without these two numbers they arrive looking
    # identical.
    live_seconds = models.PositiveIntegerField(default=0)
    photo_reads = models.PositiveSmallIntegerField(default=0)
    raised_by = models.ForeignKey(Guard, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    raised_at = models.DateTimeField(auto_now_add=True)

    status = models.CharField(max_length=10, choices=Status.choices, default=Status.PENDING)
    reading = models.PositiveIntegerField(null=True, blank=True)
    resolved_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL, related_name="+"
    )
    resolved_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["-raised_at"]

    def __str__(self) -> str:
        return f"{self.get_stage_display()} odometer issue — {self.vehicle_id} ({self.status})"


@receiver(models.signals.post_delete, sender=OdometerIssue)
def delete_odometer_issue_photo(sender, instance, **kwargs):
    if instance.photo:
        instance.photo.delete(save=False)


class OdometerRead(models.Model):
    """Every odometer capture a gate phone made, with the photo it read from.

    Until now the only odometer photo that reached the server was one a guard
    gave up on (OdometerIssue). A successful read uploaded the number alone, so
    nothing recorded what the camera actually saw — which meant a reading
    nobody could check afterwards, and no way to tell a misreading phone from a
    difficult cluster from a guard pointing at the wrong thing.

    Declined reads are kept too, and matter more than the successes: a trail of
    only the captures that worked cannot explain a gate where reading keeps
    failing. `reading` is null for those.

    This is a record of what happened, not an input to anything. Nothing reads
    it back to make a decision, and a trip is never blocked by a failure to
    file one.
    """

    class Stage(models.TextChoices):
        GATE_OUT = "gate_out"
        GATE_IN = "gate_in"
        FUEL = "fuel"

    class Outcome(models.TextChoices):
        #: Read and trusted — the number went into the trip or fuel entry.
        CONFIDENT = "confident"
        #: Read, but with at least one digit below the confidence bar. The
        #: flows show these for a person to confirm rather than discarding
        #: them, so the trail has to be able to tell them apart afterwards.
        UNSURE = "unsure"
        #: Nothing trustworthy found. The photo is the useful part.
        DECLINED = "declined"
        #: Read cleanly but refused as implausible (below the vehicle's last
        #: recorded reading, or a drum caught mid-roll). Worth separating:
        #: these are reader successes and data-quality problems, and lumping
        #: them in with declines hides a reader that is working fine.
        REJECTED = "rejected"

    class Reader(models.TextChoices):
        #: PP-OCRv4 in the phone's browser — the normal path.
        ON_DEVICE = "on_device"
        #: The server's Tesseract fallback, used when the model won't load.
        SERVER = "server"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    vehicle = models.ForeignKey(Vehicle, on_delete=models.CASCADE, related_name="odometer_reads")
    stage = models.CharField(max_length=10, choices=Stage.choices)
    photo = models.ImageField(upload_to=odometer_read_photo_path)
    # Null when the reader declined. Not defaulted to anything: a trail that
    # invents a number is worse than one that admits it has none.
    reading = models.PositiveIntegerField(null=True, blank=True)
    outcome = models.CharField(max_length=10, choices=Outcome.choices)
    reader = models.CharField(max_length=10, choices=Reader.choices, default=Reader.ON_DEVICE)
    # Mean per-digit confidence, 0-1. Null when there was no reading to score.
    confidence = models.FloatField(null=True, blank=True)
    # Which attempt at this one capture step this was, counting from 1 — so a
    # cluster that only ever reads on the third try is visible as such.
    attempt = models.PositiveSmallIntegerField(default=1)
    # How long the read took on the phone. The reader has a 12s deadline, and
    # a gate sitting near it is a different complaint from one misreading.
    duration_ms = models.PositiveIntegerField(null=True, blank=True)

    kiosk_device = models.ForeignKey(
        "accounts.KioskDevice", null=True, blank=True, on_delete=models.SET_NULL, related_name="odometer_reads"
    )
    # A copy of the device's name at the time, not a substitute for the FK.
    # SET_NULL above means retiring a phone would otherwise erase which phone
    # every past reading came from, which is most of the point of this table.
    device_name = models.CharField(max_length=120, blank=True, default="")
    guard = models.ForeignKey(Guard, null=True, blank=True, on_delete=models.SET_NULL, related_name="+")
    captured_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-captured_at"]
        indexes = [
            # The two questions asked of this table: "what has this vehicle's
            # odometer looked like" and "is this phone misreading".
            models.Index(fields=["vehicle", "-captured_at"]),
            models.Index(fields=["kiosk_device", "-captured_at"]),
        ]

    def __str__(self) -> str:
        return f"{self.get_stage_display()} {self.reading or '(declined)'} — {self.vehicle_id}"


@receiver(models.signals.post_delete, sender=OdometerRead)
def delete_odometer_read_photo(sender, instance, **kwargs):
    if instance.photo:
        instance.photo.delete(save=False)


class FuelEntry(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    vehicle = models.ForeignKey(Vehicle, on_delete=models.PROTECT, related_name="fuel_entries")
    driver = models.ForeignKey(Driver, on_delete=models.PROTECT, related_name="fuel_entries")
    date_time = models.DateTimeField(default=timezone.now)
    # Nullable for the same reason as Trip.odometer_out: an attendant who can't
    # get a reading raises an issue instead, and it stays empty until resolved.
    odometer = models.PositiveIntegerField(null=True, blank=True)
    fuel_type = models.CharField(max_length=10, choices=Vehicle.FuelType.choices)
    litres = models.DecimalField(max_digits=8, decimal_places=2)
    rate_per_litre = models.DecimalField(max_digits=8, decimal_places=2)
    total = models.DecimalField(max_digits=12, decimal_places=2, editable=False)
    fuel_station = models.CharField(max_length=120)
    payment_method = models.CharField(max_length=40)
    kiosk_device = models.ForeignKey(
        "accounts.KioskDevice", null=True, blank=True, on_delete=models.SET_NULL, related_name="fuel_entries"
    )
    receipt_no = models.CharField(max_length=60, blank=True, default="")
    full_tank = models.BooleanField(default=True)

    class Meta:
        ordering = ["-date_time"]
        verbose_name_plural = "fuel entries"

    def save(self, *args, **kwargs):
        # Always recomputed server-side — a client can never submit a total that
        # disagrees with litres x rate.
        self.total = self.litres * self.rate_per_litre
        super().save(*args, **kwargs)

    def __str__(self) -> str:
        return f"{self.vehicle_id} — {self.litres}L"
