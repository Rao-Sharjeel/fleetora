import base64
import binascii
import uuid

from django.utils import timezone
from rest_framework import serializers

from common.models import FleetSettings
from common.serializers import Base64ImageField, SafePrimaryKeyRelatedField
from fleet.schedules import (
    blocking_occurrences,
    describe_blockers,
    local_day_bounds,
    today_local,
)
from fleet.models import (
    Driver,
    FuelEntry,
    Guard,
    OdometerIssue,
    OdometerRead,
    Trip,
    TripSchedule,
    TripStop,
    TripScheduleException,
    Vehicle,
    VehiclePhoto,
)
from masterdata.models import GateMaster


class VehiclePhotoListField(serializers.ListField):
    """The vehicle gallery, in one field.

    Reads as a list of `{"id", "url"}`. Writes as the full desired list, where
    each entry is either an existing photo's id (keep it, at that position) or
    a base64 data URL (a newly captured image). Anything not named is deleted,
    so one PATCH covers add, remove and reorder.
    """

    child = serializers.CharField()

    def __init__(self, **kwargs):
        kwargs.setdefault("max_length", VehiclePhoto.MAX_PER_VEHICLE)
        kwargs.setdefault(
            "error_messages",
            {"max_length": f"A vehicle can have at most {VehiclePhoto.MAX_PER_VEHICLE} photos."},
        )
        super().__init__(**kwargs)

    def get_attribute(self, instance):
        return instance

    def to_representation(self, vehicle):
        request = self.context.get("request")
        photos = []
        for photo in vehicle.photos.all():
            url = photo.image.url
            photos.append({"id": str(photo.id), "url": request.build_absolute_uri(url) if request else url})
        return photos

    def to_internal_value(self, data):
        entries = super().to_internal_value(data)
        decoder = Base64ImageField()
        resolved = []
        for entry in entries:
            # An existing photo is referenced by its id; anything else has to be
            # a fresh capture, which Base64ImageField turns into a file.
            if _looks_like_uuid(entry):
                resolved.append(("keep", entry))
            else:
                resolved.append(("new", decoder.to_internal_value(entry)))
        return resolved


def _looks_like_uuid(value: str) -> bool:
    try:
        uuid.UUID(value)
    except (ValueError, AttributeError, TypeError):
        return False
    return True


class VehicleSerializer(serializers.ModelSerializer):
    # DRF's default FK field name is `assigned_driver` (-> camelCase `assignedDriver`),
    # but the TS contract is `assignedDriverId` — same story for photo -> photoUrl below.
    # Declared explicitly everywhere a plain ModelSerializer field wouldn't match src/types/index.ts.
    assigned_driver_id = SafePrimaryKeyRelatedField(
        source="assigned_driver", queryset=Driver.objects.all(), required=False, allow_null=True
    )
    photos = VehiclePhotoListField(required=False)
    photo_url = serializers.SerializerMethodField()
    allowed_to_exit_updated_by = serializers.SerializerMethodField()

    class Meta:
        model = Vehicle
        fields = [
            "id",
            "internal_id",
            "registration_number",
            "company",
            "make",
            "model",
            "variant",
            "year",
            "colour",
            "fuel_type",
            "engine_number",
            "chassis_number",
            "department_cost_centre",
            "assigned_driver_id",
            "expected_fuel_average_kmpl",
            "current_odometer",
            "status",
            "photos",
            "photo_url",
            "qr_code",
            "seating_capacity",
            "transmission",
            "drive_type",
            "body_type",
            "fuel_average_alert_low",
            "fuel_average_alert_high",
            "oil_change_km",
            "tyre_change_km",
            "fuel_filter_change_km",
            "gear_oil_change_km",
            "timing_belt_change_km",
            "allowed_to_exit",
            "allowed_to_exit_reason",
            "allowed_to_exit_updated_by",
            "allowed_to_exit_updated_at",
        ]
        read_only_fields = [
            "id",
            "internal_id",
            "qr_code",
            "allowed_to_exit",
            "allowed_to_exit_reason",
            "allowed_to_exit_updated_at",
        ]

    def get_allowed_to_exit_updated_by(self, obj: Vehicle) -> str | None:
        return obj.allowed_to_exit_updated_by.name if obj.allowed_to_exit_updated_by else None

    def get_photo_url(self, obj: Vehicle) -> str | None:
        """The first gallery photo, kept so anything wanting a single
        thumbnail for a vehicle doesn't have to reach into the list."""
        photo = obj.photos.first()
        if not photo:
            return None
        request = self.context.get("request")
        return request.build_absolute_uri(photo.image.url) if request else photo.image.url

    def create(self, validated_data):
        photos = validated_data.pop("photos", None)
        vehicle = super().create(validated_data)
        if photos:
            self._sync_photos(vehicle, photos)
        return vehicle

    def update(self, instance, validated_data):
        # A missing key means "leave the gallery alone"; an empty list means
        # "remove every photo", so the two can't be collapsed.
        photos = validated_data.pop("photos", None)
        vehicle = super().update(instance, validated_data)
        if photos is not None:
            self._sync_photos(vehicle, photos)
        return vehicle

    @staticmethod
    def _sync_photos(vehicle: Vehicle, entries: list[tuple[str, object]]) -> None:
        kept_ids = [value for kind, value in entries if kind == "keep"]
        vehicle.photos.exclude(id__in=kept_ids).delete()

        existing = {str(photo.id): photo for photo in vehicle.photos.all()}
        for position, (kind, value) in enumerate(entries):
            if kind == "keep":
                photo = existing.get(value)
                if photo and photo.position != position:
                    photo.position = position
                    photo.save(update_fields=["position"])
            else:
                VehiclePhoto.objects.create(vehicle=vehicle, image=value, position=position)


class DriverSerializer(serializers.ModelSerializer):
    assigned_vehicle_id = SafePrimaryKeyRelatedField(
        source="assigned_vehicle", queryset=Vehicle.objects.all(), required=False, allow_null=True
    )
    photo_url = Base64ImageField(source="photo", required=False, allow_null=True)

    class Meta:
        model = Driver
        fields = [
            "id",
            "employee_id",
            "name",
            "photo_url",
            "company_id_code",
            "cnic",
            "mobile",
            "licence_number",
            "licence_category",
            "licence_expiry",
            "department",
            "assigned_vehicle_id",
            "status",
            "emergency_contact",
            "father_husband_name",
            "date_of_birth",
            "gender",
            "residential_address",
            "date_of_joining",
            "total_experience_years",
            "access_level",
            "uniform_issued",
            "id_card_issued",
            "rfid_access_card",
            "night_duty_allowed",
        ]
        read_only_fields = ["id", "employee_id"]


class GuardSerializer(serializers.ModelSerializer):
    photo_url = Base64ImageField(source="photo", required=False, allow_null=True)
    assigned_gate_id = SafePrimaryKeyRelatedField(
        source="assigned_gate", queryset=GateMaster.objects.all(), required=False, allow_null=True
    )

    class Meta:
        model = Guard
        fields = [
            "id",
            "guard_id",
            "name",
            "company_id_code",
            "cnic",
            "mobile",
            "department",
            "assigned_gate_id",
            "duty_shift",
            "guard_type",
            "authorized_exit",
            "authorized_in",
            "status",
            "photo_url",
        ]
        read_only_fields = ["id"]


class VehicleListSerializer(VehicleSerializer):
    """Vehicle without its gallery, for the list endpoint — see
    `VehicleViewSet.get_serializer_class` for why."""

    class Meta(VehicleSerializer.Meta):
        fields = [f for f in VehicleSerializer.Meta.fields if f not in ("photos", "photo_url")]


class TripStopSerializer(serializers.ModelSerializer):
    """A stop on a trip's itinerary. Read nested on the trip; written through
    TripViewSet's own stops actions, which enforce when a stop may be added."""

    # Derived from the trip's out_time, not stored — see TripStop. Read-only
    # so the dashboard can mark a detour that was authorized after departure
    # differently from one that was planned from the start.
    added_after_departure = serializers.BooleanField(read_only=True)
    added_by_name = serializers.SerializerMethodField()

    class Meta:
        model = TripStop
        fields = ["id", "position", "name", "note", "created_at", "added_after_departure", "added_by_name"]
        read_only_fields = ["id", "created_at"]

    def get_added_by_name(self, obj: TripStop) -> str:
        return obj.created_by.name if obj.created_by_id else ""


class TripSerializer(serializers.ModelSerializer):
    """The read shape for a trip, at any stage from planned to cancelled. Not
    used to accept writes any more — planning, editing and confirming an exit
    each have their own input shape (TripPlanSerializer, GateOutSerializer)
    because they take different fields and different rules apply; TripViewSet
    calls those directly and returns this serializer's view of the result."""

    vehicle_id = SafePrimaryKeyRelatedField(source="vehicle", queryset=Vehicle.objects.all())
    driver_id = SafePrimaryKeyRelatedField(source="driver", queryset=Driver.objects.all())
    guard_id = SafePrimaryKeyRelatedField(
        source="guard", queryset=Guard.objects.all(), required=False, allow_null=True
    )
    trip_duration_status = serializers.SerializerMethodField()
    # A planned trip past its planned date without leaving isn't a status
    # stored on the row — the gate and the admin list both derive it from
    # today's date on read, so nothing has to sweep expired plans. See
    # GateOutSerializer for the gate side of this same rule.
    effective_status = serializers.SerializerMethodField()
    created_by_name = serializers.SerializerMethodField()
    # Denormalized for the kiosk and the admin trip list, which both show
    # "assigned to X" without wanting a second round trip just for a name.
    driver_name = serializers.SerializerMethodField()
    vehicle_registration_number = serializers.SerializerMethodField()
    # Both null on an ordinary trip. Non-null means a guard let someone other
    # than the expected driver through — assigned_driver_name is who the plan
    # named (driver_name is then the substitute who actually drove), and
    # returned_driver_name is who brought it back when that was someone else.
    assigned_driver_name = serializers.SerializerMethodField()
    returned_driver_name = serializers.SerializerMethodField()
    # Nested read-only: a trip is never written with its stops attached except
    # at planning time (TripPlanSerializer below), because a stop may be added
    # long after the trip itself can no longer be edited.
    stops = TripStopSerializer(many=True, read_only=True)

    class Meta:
        model = Trip
        fields = [
            "id",
            "trip_number",
            "vehicle_id",
            "vehicle_registration_number",
            "driver_id",
            "driver_name",
            "assigned_driver_name",
            "returned_driver_name",
            "stops",
            "guard_id",
            "purpose",
            "destination",
            "requested_by",
            "department",
            "approved_by",
            "created_by_name",
            "planned_out_time",
            "out_time",
            "in_time",
            "odometer_out",
            "odometer_in",
            "trip_km",
            "status",
            "effective_status",
            "return_condition",
            "remarks",
            "expected_return",
            "cancelled_at",
            "cancel_reason",
            "trip_duration_status",
        ]
        # Every field is read-only: TripViewSet never hands request data
        # straight to this serializer (see the class docstring above).
        read_only_fields = [f for f in fields if f != "effective_status" and f != "trip_duration_status"]

    def get_trip_duration_status(self, obj: Trip) -> str:
        """Mirrors trips.service.ts's tripDurationStatus — pure, never stored."""
        if obj.status != Trip.Status.OPEN:
            return "normal"
        if obj.expected_return and timezone.now() > obj.expected_return:
            return "overdue"
        minutes_out = (timezone.now() - obj.out_time).total_seconds() / 60
        if minutes_out > 240:
            return "expected_soon"
        return "normal"

    def get_effective_status(self, obj: Trip) -> str:
        # Read in the company's timezone, matching the rule the gate applies
        # (GateOutSerializer). Comparing UTC dates here would have shown a
        # plan as expired while the gate still honoured it.
        if (
            obj.status == Trip.Status.PLANNED
            and obj.planned_out_time
            and obj.planned_out_time.astimezone(FleetSettings.tz()).date() < today_local()
        ):
            return "expired"
        return obj.status

    def get_created_by_name(self, obj: Trip) -> str:
        return obj.created_by.name if obj.created_by_id else ""

    def get_driver_name(self, obj: Trip) -> str:
        return obj.driver.name

    def get_assigned_driver_name(self, obj: Trip) -> str | None:
        return obj.assigned_driver.name if obj.assigned_driver_id else None

    def get_returned_driver_name(self, obj: Trip) -> str | None:
        return obj.returned_driver.name if obj.returned_driver_id else None

    def get_vehicle_registration_number(self, obj: Trip) -> str:
        return obj.vehicle.registration_number


class SetAllowedToExitSerializer(serializers.Serializer):
    allowed = serializers.BooleanField()
    reason = serializers.CharField(required=False, allow_blank=True, default="")

    def validate(self, attrs):
        if not attrs["allowed"] and not attrs.get("reason"):
            raise serializers.ValidationError(
                "A reason is required when marking a vehicle not allowed to exit."
            )
        return attrs


class ReadOdometerSerializer(serializers.Serializer):
    """Input for VehicleViewSet.read_odometer — a base64 data URL or bare
    base64 string of the captured (ideally already cropped) odometer photo."""

    image = serializers.CharField()

    def validate_image(self, value):
        # Kiosk sends canvas.toDataURL() output, which includes the
        # "data:image/jpeg;base64," prefix — strip it if present.
        if "," in value and value.strip().lower().startswith("data:"):
            value = value.split(",", 1)[1]
        try:
            return base64.b64decode(value, validate=True)
        except (binascii.Error, ValueError):
            raise serializers.ValidationError("Not valid base64 image data.")


class TripStopInputSerializer(serializers.Serializer):
    """What the caller may set on a stop. Separate from TripStopSerializer so
    that id, created_at and the derived added_after_departure can never be
    written from outside."""

    name = serializers.CharField(max_length=120)
    note = serializers.CharField(required=False, allow_blank=True, default="")
    # Optional: left out, the stop goes to the end of the list. The view
    # assigns the number, so a caller cannot leave the order half-written.
    position = serializers.IntegerField(required=False, min_value=0, allow_null=True)


class TripPlanSerializer(serializers.Serializer):
    """Input for planning a trip (POST/PATCH /trips/) — the Transport Incharge
    authorizing a vehicle+driver combination before anyone reaches the gate.
    Distinct from TripSerializer (the read shape) and from GateOutSerializer
    (which only confirms a plan already made); this is the one place a trip's
    who/why/where get written down.

    `instance` is the Trip being edited, when this is used for an update —
    its own vehicle/driver/date are excluded from the double-booking checks
    below so re-saving a plan unchanged doesn't collide with itself.
    """

    vehicle_id = serializers.UUIDField()
    driver_id = serializers.UUIDField()
    purpose = serializers.CharField()
    destination = serializers.CharField()
    requested_by = serializers.CharField()
    department = serializers.CharField()
    planned_out_time = serializers.DateTimeField()
    expected_return = serializers.DateTimeField(required=False, allow_null=True)
    remarks = serializers.CharField(required=False, allow_blank=True, default="")
    # Set only when the user has been shown which recurring trip they are
    # about to displace and has said to go ahead anyway. Never a default:
    # losing the Monday shuttle has to be a decision somebody made.
    displace_schedules = serializers.BooleanField(required=False, default=False)
    # Stops the itinerary is known to include at planning time. Optional, and
    # accepted here only so the Plan Trip dialog can save a trip and its stops
    # in one request rather than leaving a trip behind if the second call
    # fails. Anything added later goes through TripViewSet's stops actions,
    # which is also the only route once the vehicle has left.
    stops = TripStopInputSerializer(many=True, required=False)

    def validate(self, attrs):
        editing = self.instance

        # A PATCH only sends the fields that changed; anything missing falls
        # back to what the trip already has, so re-checking a plan against
        # itself uses its real, current vehicle/driver/date throughout.
        vehicle_id = attrs.get("vehicle_id", editing.vehicle_id if editing else None)
        driver_id = attrs.get("driver_id", editing.driver_id if editing else None)
        planned_out_time = attrs.get("planned_out_time", editing.planned_out_time if editing else None)

        try:
            vehicle = Vehicle.objects.get(id=vehicle_id)
        except Vehicle.DoesNotExist:
            raise serializers.ValidationError({"vehicle_id": "Vehicle not found."})
        try:
            driver = Driver.objects.get(id=driver_id)
        except Driver.DoesNotExist:
            raise serializers.ValidationError({"driver_id": "Driver not found."})

        if not vehicle.allowed_to_exit:
            reason = f" ({vehicle.allowed_to_exit_reason})" if vehicle.allowed_to_exit_reason else ""
            raise serializers.ValidationError(
                {"vehicle_id": f"{vehicle.registration_number} is blocked from exiting{reason}."}
            )

        # The company's calendar date for this departure — recurring
        # occurrences are local dates, so the two must be read the same way.
        planned_date = planned_out_time.astimezone(FleetSettings.tz()).date()

        vehicle_trips = Trip.objects.filter(vehicle=vehicle).exclude(
            status__in=(Trip.Status.COMPLETED, Trip.Status.CANCELLED)
        )
        driver_trips = Trip.objects.filter(driver=driver).exclude(
            status__in=(Trip.Status.COMPLETED, Trip.Status.CANCELLED)
        )
        if editing is not None:
            vehicle_trips = vehicle_trips.exclude(pk=editing.pk)
            driver_trips = driver_trips.exclude(pk=editing.pk)

        if vehicle_trips.filter(status=Trip.Status.OPEN).exists():
            raise serializers.ValidationError({"vehicle_id": f"{vehicle.registration_number} is currently out."})
        if driver_trips.filter(status=Trip.Status.OPEN).exists():
            raise serializers.ValidationError({"driver_id": f"{driver.name} is currently out on a trip."})

        # Two one-off plans for the same vehicle still collide outright: two
        # people decided two different things, and neither is ours to overrule.
        # Trips belonging to a recurring series are excluded here and handled
        # below, where they can be displaced deliberately.
        #
        # Compared as instants rather than with __date, which answers in
        # settings.TIME_ZONE (UTC) and so disagrees with the company's own day
        # for anything near midnight. See fleet.schedules.local_day_bounds.
        day_start, day_end = local_day_bounds(planned_date)
        same_day = {"planned_out_time__gte": day_start, "planned_out_time__lt": day_end}
        if vehicle_trips.filter(
            status=Trip.Status.PLANNED, schedule__isnull=True, **same_day
        ).exists():
            raise serializers.ValidationError(
                {"vehicle_id": f"{vehicle.registration_number} already has a planned trip that day."}
            )
        if driver_trips.filter(status=Trip.Status.PLANNED, schedule__isnull=True, **same_day).exists():
            raise serializers.ValidationError({"driver_id": f"{driver.name} already has a planned trip that day."})

        # A recurring commitment is refused by default, but refused *with the
        # facts*: which series, which date, and whether it is the vehicle or
        # the driver that is taken. The client turns that into one explicit
        # "skip the shuttle that day and plan this instead" action, which comes
        # back as displace_schedules. Before this check a one-off was simply
        # accepted and the series lost that day with nobody told.
        blockers = blocking_occurrences(
            vehicle.id, driver.id, planned_date, exclude_trip_pk=editing.pk if editing else None
        )
        if blockers and not attrs.get("displace_schedules"):
            raise serializers.ValidationError(
                {
                    "detail": describe_blockers(blockers),
                    "blocking_schedules": [
                        {
                            "id": str(blocker.schedule.id),
                            "name": blocker.schedule.name,
                            "date": blocker.date,
                            "which": blocker.which,
                            "departure_time": blocker.schedule.departure_time,
                            "trip_number": blocker.trip.trip_number if blocker.trip else "",
                        }
                        for blocker in blockers
                    ],
                }
            )

        attrs["vehicle"] = vehicle
        attrs["driver"] = driver
        # The view applies these inside the same transaction as the trip, so a
        # series is never skipped for a trip that then failed to save.
        attrs["_blockers"] = blockers
        return attrs



class GateOutSerializer(serializers.Serializer):
    """Confirms a planned trip at the gate. The trip itself — vehicle, driver,
    purpose, destination — was already decided when the Transport Incharge
    planned it (TripPlanSerializer); this only records that the vehicle
    actually left, with the odometer reading and the guard on duty.

    Only today's plan for this vehicle is honoured — see Trip.planned_out_time
    and TripSerializer.get_effective_status for the same rule read back to the
    admin app. A plan for another day isn't rejected outright so much as it
    simply isn't found; the distinct "has expired" message below only fires
    when there's something to tell the guard apart from "never planned".
    """

    vehicle_id = serializers.UUIDField()
    driver_id = serializers.UUIDField()
    guard_id = serializers.UUIDField(required=False, allow_null=True)
    # Optional only in exchange for a photo: a guard who cannot get a reading
    # raises an issue instead, and an admin enters it from the image later.
    odometer_out = serializers.IntegerField(min_value=0, required=False, allow_null=True)
    odometer_issue_photo = Base64ImageField(required=False, allow_null=True)
    odometer_issue_attempts = serializers.IntegerField(min_value=0, required=False, default=0)
    # What the guard did before giving up. See OdometerIssue.live_seconds.
    odometer_issue_live_seconds = serializers.IntegerField(min_value=0, required=False, default=0)
    odometer_issue_photo_reads = serializers.IntegerField(min_value=0, required=False, default=0)
    # The guard's own confirmation that they are knowingly letting a driver
    # other than the assigned one leave. Without it a mismatch is still a hard
    # block, exactly as before — this flag is the only thing that opens that
    # door, and it is never defaulted true.
    driver_substitution_confirmed = serializers.BooleanField(required=False, default=False)

    def validate(self, attrs):
        try:
            vehicle = Vehicle.objects.select_for_update().get(id=attrs["vehicle_id"])
        except Vehicle.DoesNotExist:
            raise serializers.ValidationError({"vehicle_id": "Vehicle not found."})

        if vehicle.status == Vehicle.Status.OUTSIDE:
            raise serializers.ValidationError(
                f"{vehicle.registration_number} is already outside. Gate-Out is blocked."
            )

        # The company's today, as instants — the same reading TripViewSet's
        # for_vehicle lookup uses, so the gate's "is this authorized?" answer
        # and this confirmation can never disagree for a departure near
        # midnight. See fleet.schedules.local_day_bounds.
        day_start, day_end = local_day_bounds(today_local())
        trip = (
            Trip.objects.select_for_update()
            .filter(
                vehicle=vehicle,
                status=Trip.Status.PLANNED,
                planned_out_time__gte=day_start,
                planned_out_time__lt=day_end,
            )
            .order_by("planned_out_time")
            .first()
        )
        if trip is None:
            if Trip.objects.filter(vehicle=vehicle, status=Trip.Status.PLANNED).exists():
                raise serializers.ValidationError(
                    {
                        "vehicle_id": "The planned trip for this vehicle has expired. "
                        "Ask the Transport Incharge to plan a new one."
                    }
                )
            raise serializers.ValidationError(
                {"vehicle_id": "No trip is authorized for this vehicle. Ask the Transport Incharge to plan one."}
            )

        # A driver other than the assigned one may leave, but only when the
        # guard has explicitly confirmed it at the gate. The substitution is
        # applied by the caller (TripViewSet.gate_out), not here, so that
        # rewriting the trip and raising the dashboard alert happen inside one
        # transaction — a gate that loses signal can never open a trip whose
        # alert went missing.
        if str(trip.driver_id) != str(attrs["driver_id"]):
            if not attrs.get("driver_substitution_confirmed"):
                raise serializers.ValidationError(
                    {"driver_id": f"This trip is assigned to {trip.driver.name}, not the scanned driver."}
                )
            substitute = Driver.objects.filter(id=attrs["driver_id"]).first()
            if substitute is None:
                raise serializers.ValidationError({"driver_id": "Driver not found."})
            if substitute.status != Driver.Status.ACTIVE:
                raise serializers.ValidationError(
                    {"driver_id": f"{substitute.name} is not an active driver and cannot take a vehicle out."}
                )
            # One person cannot be driving two vehicles at once. The guard at
            # this gate has no way of knowing the substitute already left
            # another gate, so the check has to live here.
            open_elsewhere = (
                Trip.objects.filter(driver=substitute, status=Trip.Status.OPEN)
                .exclude(pk=trip.pk)
                .select_related("vehicle")
                .first()
            )
            if open_elsewhere is not None:
                raise serializers.ValidationError(
                    {
                        "driver_id": f"{substitute.name} is already out with "
                        f"{open_elsewhere.vehicle.registration_number} and has not returned."
                    }
                )
            attrs["substitute_driver"] = substitute

        odometer = attrs.get("odometer_out")
        if odometer is None:
            if not attrs.get("odometer_issue_photo"):
                raise serializers.ValidationError(
                    {"odometer_out": "Provide a reading, or a photo of the odometer to be resolved later."}
                )
        elif odometer < vehicle.current_odometer:
            raise serializers.ValidationError(
                f"Odometer OUT ({odometer}) is below the last validated reading "
                f"({vehicle.current_odometer}). Authorized override required."
            )

        attrs["vehicle"] = vehicle
        attrs["trip"] = trip
        return attrs


class GateInSerializer(serializers.Serializer):
    """Mirrors trips.service.ts completeGateIn: requires an open trip, rejects odometer regression.
    Expects `vehicle` (already locked via select_for_update by the caller) in context."""

    odometer_in = serializers.IntegerField(min_value=0, required=False, allow_null=True)
    odometer_issue_photo = Base64ImageField(required=False, allow_null=True)
    odometer_issue_attempts = serializers.IntegerField(min_value=0, required=False, default=0)
    # What the guard did before giving up. See OdometerIssue.live_seconds.
    odometer_issue_live_seconds = serializers.IntegerField(min_value=0, required=False, default=0)
    odometer_issue_photo_reads = serializers.IntegerField(min_value=0, required=False, default=0)
    return_condition = serializers.ChoiceField(choices=Trip.ReturnCondition.choices)
    remarks = serializers.CharField(required=False, allow_blank=True, default="")
    # Who is bringing the vehicle back. Optional so that an older gate build
    # (or the admin app's own Gate-In screen, which has no scanner) keeps
    # working unchanged; when it IS sent, it is checked against the driver who
    # actually left.
    driver_id = serializers.UUIDField(required=False, allow_null=True)
    # The guard's confirmation that the returning driver is knowingly a
    # different person — mirrors GateOutSerializer's own flag.
    driver_substitution_confirmed = serializers.BooleanField(required=False, default=False)
    # The guard on duty at entry. Trip.guard already holds the guard who
    # released the vehicle at exit and is not overwritten, so this is carried
    # for one purpose: naming the right person in a substitution alert.
    guard_id = serializers.UUIDField(required=False, allow_null=True)

    def validate(self, attrs):
        vehicle = self.context["vehicle"]
        trip = Trip.objects.select_for_update().filter(vehicle=vehicle, status=Trip.Status.OPEN).first()
        if not trip:
            raise serializers.ValidationError("No open trip found for this vehicle.")

        # Whoever left must be the one who returns. A hand-over on the road is
        # allowed, but only as a deliberate, recorded act by the guard — never
        # silently. A vehicle is never refused entry over this once confirmed:
        # leaving it stranded outside the gate helps nobody.
        driver_id = attrs.get("driver_id")
        if driver_id is not None and str(driver_id) != str(trip.driver_id):
            if not attrs.get("driver_substitution_confirmed"):
                raise serializers.ValidationError(
                    {"driver_id": f"{vehicle.registration_number} left with {trip.driver.name}, not the scanned driver."}
                )
            returning = Driver.objects.filter(id=driver_id).first()
            if returning is None:
                raise serializers.ValidationError({"driver_id": "Driver not found."})
            attrs["returning_driver"] = returning
            attrs["entry_guard"] = Guard.objects.filter(id=attrs["guard_id"]).first() if attrs.get("guard_id") else None
        odometer = attrs.get("odometer_in")
        if odometer is None:
            if not attrs.get("odometer_issue_photo"):
                raise serializers.ValidationError(
                    {"odometer_in": "Provide a reading, or a photo of the odometer to be resolved later."}
                )
        # trip.odometer_out is null when the opening reading is itself still
        # awaiting an admin, so there is nothing to compare against yet.
        elif trip.odometer_out is not None and odometer < trip.odometer_out:
            raise serializers.ValidationError(
                f"Closing odometer ({odometer}) cannot be below opening odometer "
                f"({trip.odometer_out})."
            )
        attrs["trip"] = trip
        return attrs


class FuelEntrySerializer(serializers.ModelSerializer):
    odometer_issue_photo = Base64ImageField(required=False, allow_null=True, write_only=True)
    odometer_issue_attempts = serializers.IntegerField(min_value=0, required=False, default=0, write_only=True)
    # What the guard did before giving up. See OdometerIssue.live_seconds.
    odometer_issue_live_seconds = serializers.IntegerField(min_value=0, required=False, default=0, write_only=True)
    odometer_issue_photo_reads = serializers.IntegerField(min_value=0, required=False, default=0, write_only=True)

    vehicle_id = SafePrimaryKeyRelatedField(source="vehicle", queryset=Vehicle.objects.all())
    driver_id = SafePrimaryKeyRelatedField(source="driver", queryset=Driver.objects.all())

    class Meta:
        model = FuelEntry
        fields = [
            "id",
            "vehicle_id",
            "driver_id",
            "date_time",
            "odometer",
            "fuel_type",
            "litres",
            "rate_per_litre",
            "total",
            "fuel_station",
            "payment_method",
            "receipt_no",
            "full_tank",
            "odometer_issue_photo",
            "odometer_issue_attempts",
            "odometer_issue_live_seconds",
            "odometer_issue_photo_reads",
        ]
        # total is derived server-side from litres x rate, never accepted from a client.
        read_only_fields = ["id", "total"]

    def validate(self, attrs):
        # On a PATCH the client sends only the fields it changed, so an absent
        # odometer means "leave it alone", not "no reading". Enforcing the
        # reading-or-photo rule there would make editing any other field
        # (a wrong rate, a typo'd station) impossible without re-sending the
        # odometer, and would reject edits to entries whose reading is
        # legitimately still null pending an OdometerIssue.
        if self.partial and "odometer" not in attrs:
            return attrs
        if attrs.get("odometer") is None and not attrs.get("odometer_issue_photo"):
            raise serializers.ValidationError(
                {"odometer": "Provide a reading, or a photo of the odometer to be resolved later."}
            )
        return attrs

    def create(self, validated_data):
        photo = validated_data.pop("odometer_issue_photo", None)
        attempts = validated_data.pop("odometer_issue_attempts", 0)
        live_seconds = validated_data.pop("odometer_issue_live_seconds", 0)
        photo_reads = validated_data.pop("odometer_issue_photo_reads", 0)
        entry = super().create(validated_data)
        if photo is not None:
            # Same contract as the gate flows: the reading stays empty and an
            # admin fills it in from the photo.
            OdometerIssue.objects.create(
                vehicle=entry.vehicle,
                fuel_entry=entry,
                stage=OdometerIssue.Stage.FUEL,
                photo=photo,
                attempts=attempts,
                live_seconds=live_seconds,
                photo_reads=photo_reads,
            )
        return entry


class OdometerIssueSerializer(serializers.ModelSerializer):
    """An unreadable odometer awaiting an admin's reading."""

    vehicle_id = serializers.UUIDField(source="vehicle.id", read_only=True)
    registration_number = serializers.CharField(source="vehicle.registration_number", read_only=True)
    trip_number = serializers.CharField(source="trip.trip_number", read_only=True, default=None)
    raised_by_name = serializers.CharField(source="raised_by.name", read_only=True, default=None)
    resolved_by_name = serializers.CharField(source="resolved_by.name", read_only=True, default=None)
    photo_url = serializers.SerializerMethodField()
    last_known_odometer = serializers.IntegerField(source="vehicle.current_odometer", read_only=True)

    class Meta:
        model = OdometerIssue
        fields = [
            "id",
            "vehicle_id",
            "registration_number",
            "trip_number",
            "stage",
            "photo_url",
            "attempts",
            "live_seconds",
            "photo_reads",
            "raised_by_name",
            "raised_at",
            "status",
            "reading",
            "resolved_by_name",
            "resolved_at",
            "last_known_odometer",
        ]
        read_only_fields = fields

    def get_photo_url(self, obj: OdometerIssue) -> str | None:
        if not obj.photo:
            return None
        request = self.context.get("request")
        return request.build_absolute_uri(obj.photo.url) if request else obj.photo.url


class ResolveOdometerIssueSerializer(serializers.Serializer):
    """The reading an admin types in from the photo."""

    reading = serializers.IntegerField(min_value=0)

    def validate_reading(self, value):
        issue: OdometerIssue = self.context["issue"]
        if issue.status == OdometerIssue.Status.RESOLVED:
            raise serializers.ValidationError("This reading has already been resolved.")

        # The same monotonicity the gate enforces — a corrected reading still
        # can't sit below what the vehicle had already travelled.
        floor = issue.vehicle.current_odometer
        if issue.stage == OdometerIssue.Stage.GATE_IN and issue.trip and issue.trip.odometer_out is not None:
            floor = max(floor, issue.trip.odometer_out)
        if value < floor:
            raise serializers.ValidationError(
                f"{value} is below the vehicle's last recorded reading ({floor})."
            )
        return value


class OdometerReadCreateSerializer(serializers.ModelSerializer):
    """What a gate phone files after each odometer capture.

    Permissive on purpose. This is a record of something that already
    happened, and the one thing worse than an incomplete trail is a gate that
    cannot file a reading because the trail rejected it — so nothing here can
    fail in a way that would matter to the guard standing at the vehicle.
    `reading` is allowed to be absent (a decline) and is deliberately *not*
    checked against the vehicle's last reading: a trail that quietly drops the
    implausible readings would hide exactly the misreads it exists to catch.
    """

    vehicle_id = serializers.UUIDField(write_only=True)
    guard_id = serializers.UUIDField(write_only=True, required=False, allow_null=True)
    photo = Base64ImageField()

    class Meta:
        model = OdometerRead
        fields = [
            "id",
            "vehicle_id",
            "guard_id",
            "stage",
            "photo",
            "reading",
            "outcome",
            "reader",
            "confidence",
            "attempt",
            "duration_ms",
        ]
        read_only_fields = ["id"]

    def validate(self, attrs):
        try:
            attrs["vehicle"] = Vehicle.objects.get(id=attrs.pop("vehicle_id"))
        except Vehicle.DoesNotExist:
            raise serializers.ValidationError({"vehicle_id": "Vehicle not found."})
        guard_id = attrs.pop("guard_id", None)
        attrs["guard"] = Guard.objects.filter(id=guard_id).first() if guard_id else None
        if attrs.get("outcome") == OdometerRead.Outcome.DECLINED:
            # A decline with a number attached is a contradiction, and the
            # number would be the one thing nobody should trust.
            attrs["reading"] = None
        return attrs


class OdometerReadSerializer(serializers.ModelSerializer):
    """The trail as the admin app reads it back."""

    vehicle_id = serializers.UUIDField(source="vehicle.id", read_only=True)
    registration_number = serializers.CharField(source="vehicle.registration_number", read_only=True)
    guard_name = serializers.CharField(source="guard.name", read_only=True, default=None)
    photo_url = serializers.SerializerMethodField()

    class Meta:
        model = OdometerRead
        fields = [
            "id",
            "vehicle_id",
            "registration_number",
            "stage",
            "photo_url",
            "reading",
            "outcome",
            "reader",
            "confidence",
            "attempt",
            "duration_ms",
            "device_name",
            "guard_name",
            "captured_at",
        ]
        read_only_fields = fields

    def get_photo_url(self, obj: OdometerRead) -> str | None:
        if not obj.photo:
            return None
        request = self.context.get("request")
        return request.build_absolute_uri(obj.photo.url) if request else obj.photo.url


class TripScheduleExceptionSerializer(serializers.ModelSerializer):
    class Meta:
        model = TripScheduleException
        fields = ["id", "date", "action", "reason", "created_at"]
        read_only_fields = ["id", "created_at"]


class TripScheduleSerializer(serializers.ModelSerializer):
    """The recurring trip template — read and write.

    Unlike one-off planning (TripPlanSerializer), the double-booking rule
    cannot be settled here: a schedule covers many dates, and whether each one
    is free is a question about dates that have no rows yet. So this validates
    the *pattern* only, and the per-date answer comes from
    fleet.schedules.conflicts_for — surfaced to the user as a dry-run preview
    before they save, and recorded as a CONFLICT exception for any date
    materialization later cannot claim.
    """

    # Named *_id so the wire shape is vehicleId/driverId, the same as every
    # other write in this API (see TripPlanSerializer).
    vehicle_id = SafePrimaryKeyRelatedField(source="vehicle", queryset=Vehicle.objects.all())
    driver_id = SafePrimaryKeyRelatedField(source="driver", queryset=Driver.objects.all())
    vehicle_registration_number = serializers.SerializerMethodField()
    driver_name = serializers.SerializerMethodField()
    created_by_name = serializers.SerializerMethodField()
    exceptions = TripScheduleExceptionSerializer(many=True, read_only=True)

    class Meta:
        model = TripSchedule
        fields = [
            "id",
            "name",
            "vehicle_id",
            "vehicle_registration_number",
            "driver_id",
            "driver_name",
            "purpose",
            "destination",
            "requested_by",
            "department",
            "remarks",
            "departure_time",
            "expected_return_time",
            "frequency",
            "weekdays",
            "day_of_month",
            "start_date",
            "end_date",
            "is_active",
            "created_by_name",
            "created_at",
            "exceptions",
        ]
        read_only_fields = ["id", "created_by_name", "created_at", "exceptions"]

    def get_vehicle_registration_number(self, obj: TripSchedule) -> str:
        return obj.vehicle.registration_number

    def get_driver_name(self, obj: TripSchedule) -> str:
        return obj.driver.name

    def get_created_by_name(self, obj: TripSchedule) -> str:
        return obj.created_by.name if obj.created_by_id else ""

    def validate_weekdays(self, value):
        if not isinstance(value, list) or any(not isinstance(day, int) or not 0 <= day <= 6 for day in value):
            raise serializers.ValidationError("Expected a list of weekday numbers, Monday=0 through Sunday=6.")
        return sorted(set(value))

    def validate(self, attrs):
        def field(name):
            if name in attrs:
                return attrs[name]
            return getattr(self.instance, name, None)

        frequency = field("frequency")
        if frequency == TripSchedule.Frequency.WEEKLY and not field("weekdays"):
            raise serializers.ValidationError({"weekdays": "Pick at least one day of the week."})
        if frequency == TripSchedule.Frequency.MONTHLY and not field("day_of_month"):
            raise serializers.ValidationError({"day_of_month": "Pick a day of the month."})
        if frequency == TripSchedule.Frequency.MONTHLY and not 1 <= (field("day_of_month") or 0) <= 31:
            raise serializers.ValidationError({"day_of_month": "Use a day between 1 and 31."})

        start_date, end_date = field("start_date"), field("end_date")
        if start_date and end_date and end_date < start_date:
            raise serializers.ValidationError({"end_date": "The end date cannot be before the start date."})

        vehicle = field("vehicle")
        if vehicle is not None and not vehicle.allowed_to_exit:
            reason = f" ({vehicle.allowed_to_exit_reason})" if vehicle.allowed_to_exit_reason else ""
            raise serializers.ValidationError(
                {"vehicle_id": f"{vehicle.registration_number} is blocked from exiting{reason}."}
            )
        return attrs


class TripSchedulePreviewSerializer(serializers.Serializer):
    """Input for the dry run: the same pattern fields, unsaved, plus the window
    to expand. Lets the form show exactly which dates it is about to claim —
    and which it cannot — before anything is written."""

    vehicle_id = SafePrimaryKeyRelatedField(source="vehicle", queryset=Vehicle.objects.all())
    driver_id = SafePrimaryKeyRelatedField(source="driver", queryset=Driver.objects.all())
    departure_time = serializers.TimeField()
    expected_return_time = serializers.TimeField(required=False, allow_null=True)
    frequency = serializers.ChoiceField(choices=TripSchedule.Frequency.choices)
    weekdays = serializers.ListField(child=serializers.IntegerField(min_value=0, max_value=6), required=False)
    day_of_month = serializers.IntegerField(min_value=1, max_value=31, required=False, allow_null=True)
    start_date = serializers.DateField()
    end_date = serializers.DateField(required=False, allow_null=True)
    # Set when previewing an edit, so the schedule being changed is not
    # reported as conflicting with itself on every single date.
    schedule_id = serializers.UUIDField(required=False, allow_null=True)
    days = serializers.IntegerField(min_value=1, max_value=120, required=False, default=60)


class MaterializeOccurrenceSerializer(serializers.Serializer):
    """Pulls one future occurrence forward into a real, editable trip."""

    date = serializers.DateField()


class SkipOccurrenceSerializer(serializers.Serializer):
    date = serializers.DateField()
    reason = serializers.CharField(required=False, allow_blank=True, default="")
