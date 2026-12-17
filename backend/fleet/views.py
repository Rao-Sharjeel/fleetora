from datetime import date as date_cls, datetime, time, timedelta

from django.db import transaction
from django.db.models import Max, ProtectedError, Q
from django.shortcuts import get_object_or_404
from django.utils import timezone
from rest_framework import mixins, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import ValidationError
from rest_framework.response import Response

from accounts.access import PermissionRulesMixin, any_of, can_read, crud_rules
from common.models import FleetSettings
from alerts.models import Alert
from audit.models import AuditLogEntry
from accounts.models import KioskDevice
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
)
from fleet import schedules as schedule_engine
from fleet.serializers import (
    DriverSerializer,
    FuelEntrySerializer,
    GateInSerializer,
    GateOutSerializer,
    GuardSerializer,
    OdometerIssueSerializer,
    OdometerReadCreateSerializer,
    OdometerReadSerializer,
    ReadOdometerSerializer,
    ResolveOdometerIssueSerializer,
    MaterializeOccurrenceSerializer,
    SetAllowedToExitSerializer,
    SkipOccurrenceSerializer,
    TripPlanSerializer,
    TripScheduleSerializer,
    TripSchedulePreviewSerializer,
    TripSerializer,
    TripStopInputSerializer,
    TripStopSerializer,
    VehicleListSerializer,
    VehicleSerializer,
)
from fleet.services import OdometerImageTooLarge, extract_odometer_reading

def _parse_date(value: str | None) -> date_cls | None:
    """A yyyy-mm-dd query parameter, or None when it was not given. A value
    that is present but unparseable is an error rather than a silent default —
    a mistyped window should not quietly return the wrong month."""
    if not value:
        return None
    try:
        return datetime.strptime(value, "%Y-%m-%d").date()
    except ValueError:
        raise ValidationError({"detail": f"{value!r} is not a date in yyyy-mm-dd form."})


def _displace_for(trip: Trip, blockers, user) -> None:
    """Skips each recurring occurrence this one-off trip takes the vehicle or
    driver from, naming the trip in the record so the series can say later why
    that date is missing."""
    if not blockers:
        return
    schedule_engine.displace(
        blockers,
        reason=f"Displaced by {trip.trip_number} — {trip.purpose} to {trip.destination}",
        user=user,
    )
    AuditLogEntry.objects.create(
        user=user,
        transaction=f"Recurring trip displaced — {trip.vehicle.registration_number}",
        previous_value=", ".join(f"{b.schedule.name} on {b.date}" for b in blockers),
        new_value=trip.trip_number,
        reason=trip.purpose,
    )


GATE_ANY = ("gate.exit", "gate.entry", "gate.fuel")
# A gate device or a staff member doing gate work — see accounts.access.
KIOSK_OR_GATE = any_of(*GATE_ANY, kiosk=True)


def _append_stops(trip: Trip, stops, user) -> list:
    """Adds stops to the end of a trip's itinerary, numbering them in order.

    The caller may send a position, but it is advisory: positions are assigned
    here from the trip's current highest, so two people adding a stop at once
    cannot both claim the same number and leave the list ambiguous.
    """
    if not stops:
        return []
    highest = trip.stops.aggregate(Max("position"))["position__max"]
    nxt = (highest if highest is not None else -1) + 1
    created = []
    for index, stop in enumerate(stops):
        created.append(
            TripStop.objects.create(
                trip=trip,
                position=nxt + index,
                name=stop["name"],
                note=stop.get("note", ""),
                created_by=user,
            )
        )
    return created


def _raise_driver_substitution_alert(*, vehicle, trip, expected, actual, guard, stage: str) -> None:
    """Records, for the dashboard, that a guard let a driver through who was
    not the one the trip called for.

    Deliberately an ordinary Alert row over the existing REST API rather than
    anything pushed: the Transport Incharge reads this when they next open the
    dashboard, which is the whole point — the exception outlives the shift it
    happened on. `gate_exception` is the type the alerts screen already groups
    these under.

    Called from inside the gate transaction, so an alert exists for every
    substitution that was actually recorded, and for no substitution that was
    not. Severity is `warning`, not `critical`: the guard followed a procedure
    that exists, and the vehicle movement itself is legitimate.
    """
    who = f"{guard.name} ({guard.guard_id})" if guard is not None else "an unidentified guard"
    expected_name = expected.name if expected is not None else "the assigned driver"
    Alert.objects.create(
        type=Alert.AlertType.GATE_EXCEPTION,
        severity=Alert.Severity.WARNING,
        message=(
            f"Driver substitution — {vehicle.registration_number} ({trip.trip_number}) {stage} "
            f"with {actual.name} ({actual.employee_id}) in place of {expected_name}. "
            f"Allowed at the gate by {who}."
        ),
        vehicle=vehicle,
        driver=actual,
    )


class VehicleViewSet(PermissionRulesMixin, viewsets.ModelViewSet):
    queryset = Vehicle.objects.prefetch_related("photos").order_by("registration_number")
    serializer_class = VehicleSerializer
    filterset_fields = ["status", "allowed_to_exit"]

    def get_serializer_class(self):
        # The list screen shows no vehicle imagery, and every photo costs a
        # presigned-URL signing round on the way out. Only the detail response,
        # which actually renders the gallery, pays for it.
        if self.action == "list":
            return VehicleListSerializer
        return VehicleSerializer

    permission_rules = crud_rules(
        "vehicles",
        by_code=KIOSK_OR_GATE,
        read_odometer=KIOSK_OR_GATE,
        gate_in=any_of("gate.entry", kiosk="entry"),
        set_allowed_to_exit=any_of("vehicles.manage_exit_access"),
    )

    def destroy(self, request, *args, **kwargs):
        vehicle = self.get_object()
        # Trip.vehicle/FuelEntry.vehicle are PROTECT (would 500 uncaught), but
        # MaintenanceRecord.vehicle/DocumentRecord.vehicle are CASCADE — without
        # this check those would just silently vanish along with the vehicle.
        # Checking every relation up front covers both cases uniformly.
        blockers = []
        if n := vehicle.trips.count():
            blockers.append(f"{n} trip(s)")
        if n := vehicle.fuel_entries.count():
            blockers.append(f"{n} fuel entry(ies)")
        if n := vehicle.maintenance_records.count():
            blockers.append(f"{n} maintenance record(s)")
        if n := vehicle.documents.count():
            blockers.append(f"{n} document(s)")
        if not blockers:
            return super().destroy(request, *args, **kwargs)

        # ?force=true means the caller has already been shown the above and
        # confirmed it explicitly — same permission (vehicles.delete), no new
        # confirmation the API itself can enforce beyond this flag.
        force = str(request.query_params.get("force", "")).lower() in ("1", "true", "yes")
        if not force:
            # A plain Response, not ValidationError — DRF's ValidationError
            # stringifies every value in its detail (True becomes the string
            # "True"), which would break the frontend's boolean check on
            # requires_force/currently_outside.
            return Response(
                {
                    "detail": f"This vehicle has {', '.join(blockers)} on record.",
                    "requires_force": True,
                    "currently_outside": vehicle.status == Vehicle.Status.OUTSIDE,
                },
                status=400,
            )

        with transaction.atomic():
            # Trip/FuelEntry are PROTECT, so they have to go first — deleting a
            # Trip row is fine, it's only *deleting the vehicle while one still
            # points at it* that PROTECT stops. Maintenance/documents are
            # already CASCADE and go automatically with the vehicle below.
            vehicle.trips.all().delete()
            vehicle.fuel_entries.all().delete()
            vehicle.delete()
        return Response(status=204)

    @action(detail=False, methods=["get"], url_path="by-code/(?P<code>[^/]+)")
    def by_code(self, request, code=None):
        """Mirrors vehicles.service.ts getVehicleByCode's 3-way match."""
        vehicle = Vehicle.objects.filter(
            Q(qr_code=code) | Q(registration_number=code) | Q(internal_id=code)
        ).first()
        if not vehicle:
            return Response(status=404)
        # Kiosk gate path — identifies the vehicle, never shows its photos, so
        # it skips the gallery's presigned-URL signing like the list does.
        return Response(VehicleListSerializer(vehicle).data)

    @action(detail=False, methods=["post"], url_path="read-odometer")
    def read_odometer(self, request):
        """OCRs a kiosk-captured odometer photo. No vehicle is known yet at this
        point in the Exit/Entry/Fuel flow — the vehicle is only identified once
        the QR code from the same photo is decoded client-side — so this is
        vehicle-agnostic, unlike the other kiosk actions above.

        confident=False means the kiosk must force a retake: there's no manual
        digit-entry fallback in the kiosk UI, so a shaky OCR read can't be
        allowed through as a guess.
        """
        serializer = ReadOdometerSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)

        try:
            result = extract_odometer_reading(serializer.validated_data["image"])
        except OdometerImageTooLarge as exc:
            return Response({"detail": str(exc)}, status=400)

        return Response({"reading": result.reading, "confident": result.confident})

    @action(detail=True, methods=["post"], url_path="set-allowed-to-exit")
    def set_allowed_to_exit(self, request, pk=None):
        vehicle = get_object_or_404(Vehicle, pk=pk)
        serializer = SetAllowedToExitSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        allowed = serializer.validated_data["allowed"]
        reason = serializer.validated_data.get("reason", "")

        previous = "Allowed to Exit" if vehicle.allowed_to_exit else "Not Allowed to Exit"
        vehicle.allowed_to_exit = allowed
        vehicle.allowed_to_exit_reason = "" if allowed else reason
        vehicle.allowed_to_exit_updated_by = request.user if request.user.is_authenticated else None
        vehicle.allowed_to_exit_updated_at = timezone.now()
        vehicle.save()

        AuditLogEntry.objects.create(
            user=request.user if request.user.is_authenticated else None,
            transaction=f"Exit access changed — {vehicle.registration_number}",
            previous_value=previous,
            new_value="Allowed to Exit" if allowed else "Not Allowed to Exit",
            reason=reason,
        )
        return Response(VehicleSerializer(vehicle).data)

    @action(detail=True, methods=["post"], url_path="gate-in")
    def gate_in(self, request, pk=None):
        """Keyed by vehicle, not trip — a guard scans the vehicle at the gate,
        not a trip id they don't know. Mirrors trips.service.ts completeGateIn."""
        with transaction.atomic():
            vehicle = get_object_or_404(Vehicle.objects.select_for_update(), pk=pk)
            serializer = GateInSerializer(data=request.data, context={"vehicle": vehicle})
            serializer.is_valid(raise_exception=True)

            data = serializer.validated_data
            trip = data["trip"]
            trip.in_time = timezone.now()
            trip.odometer_in = data.get("odometer_in")
            # Only computable once both ends are known; a trip whose opening or
            # closing reading is still pending gets its distance on resolution.
            trip.trip_km = (
                trip.odometer_in - trip.odometer_out
                if trip.odometer_in is not None and trip.odometer_out is not None
                else None
            )
            trip.status = Trip.Status.COMPLETED
            trip.return_condition = data["return_condition"]
            trip.remarks = data.get("remarks") or trip.remarks
            if isinstance(request.auth, KioskDevice):
                trip.kiosk_device = request.auth
            # Someone other than the driver who left brought it back, and the
            # guard confirmed it. `trip.driver` is deliberately left alone —
            # the trip belongs to whoever drove it out.
            returning = data.get("returning_driver")
            if returning is not None:
                trip.returned_driver = returning
            trip.save()

            if returning is not None:
                _raise_driver_substitution_alert(
                    vehicle=vehicle,
                    trip=trip,
                    expected=trip.driver,
                    actual=returning,
                    guard=data.get("entry_guard"),
                    stage="returned",
                )

            vehicle.status = (
                Vehicle.Status.AVAILABLE
                if trip.return_condition == Trip.ReturnCondition.OK
                else Vehicle.Status.WORKSHOP
            )
            if trip.odometer_in is not None:
                vehicle.current_odometer = trip.odometer_in
                vehicle.save(update_fields=["current_odometer", "status"])
            else:
                OdometerIssue.objects.create(
                    vehicle=vehicle,
                    trip=trip,
                    stage=OdometerIssue.Stage.GATE_IN,
                    photo=data["odometer_issue_photo"],
                    attempts=data.get("odometer_issue_attempts", 0),
                    live_seconds=data.get("odometer_issue_live_seconds", 0),
                    photo_reads=data.get("odometer_issue_photo_reads", 0),
                    raised_by=trip.guard,
                )
                vehicle.save(update_fields=["status"])

        return Response(TripSerializer(trip).data)


class DriverViewSet(PermissionRulesMixin, viewsets.ModelViewSet):
    queryset = Driver.objects.all().order_by("name")
    serializer_class = DriverSerializer

    permission_rules = crud_rules("drivers", by_code=KIOSK_OR_GATE)

    def destroy(self, request, *args, **kwargs):
        driver = self.get_object()
        try:
            return super().destroy(request, *args, **kwargs)
        except ProtectedError:
            # Not just `trips`: a driver can also be PROTECTed by trips they
            # were assigned but did not drive (a gate substitution), or that
            # they brought back for someone else. Counting only `trips` here
            # would report "0 trip(s) on record" on a delete the database had
            # just refused.
            trip_count = (
                driver.trips.count() + driver.substituted_trips.count() + driver.returned_trips.count()
            )
            # {"detail": ...} rather than a bare string: ValidationError("...") renders
            # as a top-level ["..."] array, which the frontend's error-message
            # extraction (expecting {"detail": ...} or {"field": ["..."]}) doesn't
            # recognize, silently falling back to a generic "Request failed" message.
            raise ValidationError(
                {"detail": f"Cannot delete this driver — they have {trip_count} trip(s) on record."}
            )

    @action(detail=False, methods=["get"], url_path="by-code/(?P<code>[^/]+)")
    def by_code(self, request, code=None):
        """Mirrors drivers.service.ts getDriverByCode's 2-way match."""
        driver = Driver.objects.filter(Q(employee_id=code) | Q(company_id_code=code)).first()
        if not driver:
            return Response(status=404)
        return Response(DriverSerializer(driver).data)


class GuardViewSet(PermissionRulesMixin, viewsets.ModelViewSet):
    queryset = Guard.objects.all().order_by("name")
    serializer_class = GuardSerializer

    permission_rules = crud_rules("guards", by_code=KIOSK_OR_GATE)

    @action(detail=False, methods=["get"], url_path="by-code/(?P<code>[^/]+)")
    def by_code(self, request, code=None):
        """Mirrors guards.service.ts getGuardByCode's exact match."""
        guard = Guard.objects.filter(guard_id=code).first()
        if not guard:
            return Response(status=404)
        return Response(GuardSerializer(guard).data)


class TripViewSet(PermissionRulesMixin, viewsets.ModelViewSet):
    """A trip now has a life before it ever reaches the gate: the Transport
    Incharge plans it (create/update below, using TripPlanSerializer), a guard
    confirms it at the gate (gate_out, using GateOutSerializer — the trip
    already exists by then), and gate_in on VehicleViewSet closes it out.
    create/update don't use TripSerializer for input — see its docstring.
    """

    queryset = (
        Trip.objects.select_related(
            "vehicle", "driver", "assigned_driver", "returned_driver", "guard", "created_by"
        )
        # Stops are nested on every trip read, so the list view would otherwise
        # fire one query per trip for them.
        .prefetch_related("stops", "stops__created_by")
        .order_by(
            "-planned_out_time", "-out_time"
        )
    )
    serializer_class = TripSerializer
    filterset_fields = ["status", "vehicle_id", "driver_id"]

    permission_rules = crud_rules(
        "trips",
        create=any_of("trips.create"),
        update=any_of("trips.edit"),
        partial_update=any_of("trips.edit"),
        destroy=any_of("trips.edit"),
        cancel=any_of("trips.edit"),
        gate_out=any_of("gate.exit", kiosk="exit"),
        for_vehicle=KIOSK_OR_GATE,
        open_for_vehicle=KIOSK_OR_GATE,
        # Adding a stop is editing the trip's itinerary, so it takes the same
        # permission as editing the trip — and is refused to the gate, which
        # has no business rewriting where a vehicle was sent.
        stops=any_of("trips.edit"),
        stop=any_of("trips.edit"),
        reorder_stops=any_of("trips.edit"),
        calendar=can_read("trips"),
    )

    def create(self, request, *args, **kwargs):
        serializer = TripPlanSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        user = request.user if request.user.is_authenticated else None

        # One transaction: a recurring trip is never skipped for a one-off
        # that then failed to save, and the one-off never lands on a date the
        # series still holds.
        with transaction.atomic():
            trip = Trip.objects.create(
                vehicle=data["vehicle"],
                driver=data["driver"],
                purpose=data["purpose"],
                destination=data["destination"],
                requested_by=data["requested_by"],
                department=data["department"],
                planned_out_time=data["planned_out_time"],
                expected_return=data.get("expected_return"),
                remarks=data.get("remarks", ""),
                status=Trip.Status.PLANNED,
                created_by=user,
            )
            _displace_for(trip, data.get("_blockers") or [], user)
            # In the same transaction as the trip: a plan is never left behind
            # holding only some of the itinerary it was saved with.
            _append_stops(trip, data.get("stops") or [], user)
        return Response(TripSerializer(trip).data, status=201)

    def update(self, request, *args, **kwargs):
        trip = self.get_object()
        if trip.status != Trip.Status.PLANNED:
            raise ValidationError({"detail": "Only a planned trip can be edited — it has already left the gate."})

        serializer = TripPlanSerializer(instance=trip, data=request.data, partial=kwargs.get("partial", False))
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data

        with transaction.atomic():
            trip.vehicle = data["vehicle"]
            trip.driver = data["driver"]
            for field in ("purpose", "destination", "requested_by", "department", "planned_out_time", "remarks"):
                if field in data:
                    setattr(trip, field, data[field])
            if "expected_return" in data:
                trip.expected_return = data["expected_return"]
            # Stops are deliberately NOT touched by an edit. They outlive the
            # window in which a plan can be edited at all, so they have their
            # own actions; accepting them here too would mean a PATCH that
            # omits them looks like a request to clear the itinerary.
            data.pop("stops", None)
            trip.save()
            # An edit can move a trip onto a recurring date just as a new plan
            # can, so it goes through the same gate.
            _displace_for(trip, data.get("_blockers") or [], request.user if request.user.is_authenticated else None)
        return Response(TripSerializer(trip).data)

    def partial_update(self, request, *args, **kwargs):
        kwargs["partial"] = True
        return self.update(request, *args, **kwargs)

    def destroy(self, request, *args, **kwargs):
        # A plan is cancelled, not deleted — once a trip exists it's part of
        # the record, even if it never left the gate.
        raise ValidationError({"detail": "Trips can't be deleted. Cancel a planned trip instead."})

    @action(detail=True, methods=["post"], url_path="cancel")
    def cancel(self, request, pk=None):
        trip = self.get_object()
        if trip.status != Trip.Status.PLANNED:
            raise ValidationError({"detail": "Only a planned trip can be cancelled — it has already left the gate."})
        trip.status = Trip.Status.CANCELLED
        trip.cancelled_at = timezone.now()
        trip.cancel_reason = request.data.get("reason", "")
        trip.save(update_fields=["status", "cancelled_at", "cancel_reason"])
        return Response(TripSerializer(trip).data)

    @action(detail=True, methods=["post"], url_path="stops")
    def stops(self, request, pk=None):
        """Adds to the trip's itinerary. Write-only: stops are read nested on
        the trip itself (TripSerializer.stops), so anyone who may read a trip
        sees its stops, while only trips.edit may change them.

        Separate from update() because update() refuses a trip that has left
        the gate, and adding a stop mid-trip is the main thing this is for: a
        department asks for a pickup an hour after the vehicle left. The rest
        of the trip stays locked — vehicle, driver and purpose were authorized
        before departure and still cannot change after it.

        A finished or cancelled trip is closed to stops. Its itinerary is
        history by then, and a stop added to it would describe a journey that
        is over.
        """
        trip = self.get_object()
        if trip.status not in (Trip.Status.PLANNED, Trip.Status.OPEN):
            raise ValidationError(
                {"detail": f"This trip is {trip.get_status_display().lower()} — its itinerary can no longer change."}
            )

        # One stop or several; the dialog sends one at a time, the plan dialog
        # sends the lot.
        payload = request.data if isinstance(request.data, list) else [request.data]
        serializer = TripStopInputSerializer(data=payload, many=True)
        serializer.is_valid(raise_exception=True)
        user = request.user if request.user.is_authenticated else None

        with transaction.atomic():
            created = _append_stops(trip, serializer.validated_data, user)
            # A trip that has already left was authorized as it stood, so a
            # change to it after the fact is worth a line in the audit log.
            # A stop added to a plan that has not moved yet is just planning.
            if trip.status == Trip.Status.OPEN:
                AuditLogEntry.objects.create(
                    user=user,
                    transaction=f"Stop added mid-trip — {trip.trip_number}",
                    previous_value=f"{trip.stops.count() - len(created)} stop(s)",
                    new_value=", ".join(stop.name for stop in created),
                    reason=f"{trip.vehicle.registration_number} is out; itinerary extended after departure",
                )
        return Response(TripStopSerializer(created, many=True).data, status=201)

    @action(detail=True, methods=["patch", "delete"], url_path=r"stops/(?P<stop_id>[^/]+)")
    def stop(self, request, pk=None, stop_id=None):
        """Edit or drop a single stop. Same window as adding one: while the
        trip is planned or open, never once it is finished."""
        trip = self.get_object()
        if trip.status not in (Trip.Status.PLANNED, Trip.Status.OPEN):
            raise ValidationError(
                {"detail": f"This trip is {trip.get_status_display().lower()} — its itinerary can no longer change."}
            )
        stop = get_object_or_404(TripStop, pk=stop_id, trip=trip)

        if request.method == "DELETE":
            name = stop.name
            stop.delete()
            if trip.status == Trip.Status.OPEN:
                AuditLogEntry.objects.create(
                    user=request.user if request.user.is_authenticated else None,
                    transaction=f"Stop removed mid-trip — {trip.trip_number}",
                    previous_value=name,
                    new_value="removed",
                    reason=f"{trip.vehicle.registration_number} is out; itinerary shortened after departure",
                )
            return Response(status=204)

        serializer = TripStopInputSerializer(data=request.data, partial=True)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
        if "name" in data:
            stop.name = data["name"]
        if "note" in data:
            stop.note = data["note"]
        # Position is deliberately not editable one stop at a time. Moving a
        # single stop to position 0 while another already holds it leaves two
        # stops claiming the same place and the order decided by whichever was
        # created first — an itinerary that reads differently from what was
        # asked for. Reordering goes through reorder_stops below, which sets
        # every position at once.
        stop.save()
        return Response(TripStopSerializer(stop).data)

    @action(detail=True, methods=["post"], url_path="stops-order")
    def reorder_stops(self, request, pk=None):
        """Sets the whole itinerary's order at once, from a list of stop ids.

        Wholesale rather than per-stop: an itinerary only means anything as a
        sequence, and assigning positions one at a time can leave two stops
        claiming the same place. The caller sends the order it wants to end up
        with, and every position is rewritten to match it.
        """
        trip = self.get_object()
        if trip.status not in (Trip.Status.PLANNED, Trip.Status.OPEN):
            raise ValidationError(
                {"detail": f"This trip is {trip.get_status_display().lower()} — its itinerary can no longer change."}
            )

        ordered_ids = request.data.get("stop_ids")
        if not isinstance(ordered_ids, list) or not ordered_ids:
            raise ValidationError({"stop_ids": "Send the stop ids in the order you want them."})

        stops = {str(stop.id): stop for stop in trip.stops.all()}
        # Every stop, exactly once: a partial list would silently leave the
        # stops it omits wherever they happened to be, which is how an
        # itinerary ends up in an order nobody chose.
        if sorted(str(i) for i in ordered_ids) != sorted(stops):
            raise ValidationError(
                {"stop_ids": "Send every stop on this trip exactly once."}
            )

        with transaction.atomic():
            for position, stop_id in enumerate(ordered_ids):
                stop = stops[str(stop_id)]
                stop.position = position
                stop.save(update_fields=["position"])
        return Response(TripStopSerializer(trip.stops.all(), many=True).data)

    @action(detail=False, methods=["get"], url_path="open-for-vehicle")
    def open_for_vehicle(self, request):
        """The open trip a vehicle is currently out on, if any — the entry
        gate's "who took this vehicle out?" lookup, read-only.

        The entry kiosk needs this before the driver scan so it can tell the
        guard that the person in front of them is not the one who left. Exit
        has for_vehicle below for the same purpose; entry had no equivalent
        because until now it never checked the driver at all.
        """
        vehicle_id = request.query_params.get("vehicle_id")
        if not vehicle_id:
            raise ValidationError({"vehicle_id": "Required."})
        trip = (
            Trip.objects.select_related("vehicle", "driver", "assigned_driver")
            .filter(vehicle_id=vehicle_id, status=Trip.Status.OPEN)
            .first()
        )
        return Response({"trip": TripSerializer(trip).data if trip else None})

    @action(detail=False, methods=["get"], url_path="for-vehicle")
    def for_vehicle(self, request):
        """Looks up today's planned trip for a vehicle — the gate's "is this
        vehicle authorized to leave" check, read-only. Same rule GateOutSerializer
        confirms with: only a plan whose planned date is today counts. Used by
        the exit kiosk right after the vehicle QR scan, and by the admin app's
        own Gate-Out screen, before either commits anything.
        """
        vehicle_id = request.query_params.get("vehicle_id")
        if not vehicle_id:
            raise ValidationError({"vehicle_id": "Required."})

        # A recurring trip has no row until its date arrives (see
        # fleet/schedules.py), so today's occurrences are stamped out here,
        # on the gate's own lookup, before we go looking for a plan. The
        # nightly command normally gets there first; this is what keeps a
        # missed run from reading as "this shuttle was never authorized".
        # Idempotent — the unique constraint on (schedule, occurrence_date)
        # decides, not this call.
        schedule_engine.materialize_due()

        today = schedule_engine.today_local()
        # The company's today, as an instant range. `planned_out_time__date`
        # would be evaluated in settings.TIME_ZONE (UTC) and disagree with
        # `today` for any departure near midnight.
        day_start, day_end = schedule_engine.local_day_bounds(today)
        trip = (
            Trip.objects.filter(
                vehicle_id=vehicle_id,
                status=Trip.Status.PLANNED,
                planned_out_time__gte=day_start,
                planned_out_time__lt=day_end,
            )
            .order_by("planned_out_time")
            .first()
        )
        if trip is not None:
            return Response({"trip": TripSerializer(trip).data, "expired": False})

        expired = Trip.objects.filter(vehicle_id=vehicle_id, status=Trip.Status.PLANNED).exists()
        return Response({"trip": None, "expired": expired})

    @action(detail=False, methods=["get"], url_path="calendar")
    def calendar(self, request):
        """Everything on the calendar between two dates: real trips, plus the
        occurrences recurring schedules will produce but have not written yet.

        One endpoint for both the calendar screen and the dashboard card, so a
        day that shows two trips in one place cannot show three in the other.
        Entries are tagged `source` — "trip" for a row that exists, "schedule"
        for one that is still only a recurrence — because the two support
        different actions (you can cancel a trip; you can only skip an
        occurrence).
        """
        today = schedule_engine.today_local()
        from_date = _parse_date(request.query_params.get("from")) or today
        to_date = _parse_date(request.query_params.get("to")) or from_date + timedelta(days=30)
        if to_date < from_date:
            raise ValidationError({"to": "The end of the window is before its start."})
        if (to_date - from_date).days > schedule_engine.MAX_WINDOW_DAYS:
            raise ValidationError(
                {"to": f"Ask for at most {schedule_engine.MAX_WINDOW_DAYS} days at a time."}
            )

        tz = FleetSettings.tz()
        # A trip is placed on the calendar by the local date it belongs to:
        # its occurrence date if it came from a schedule, otherwise the day it
        # was planned for, falling back to the day it actually left for trips
        # that predate planning.
        window_start = schedule_engine.local_datetime(from_date, time.min)
        window_end = schedule_engine.local_datetime(to_date + timedelta(days=1), time.min)
        trips = (
            Trip.objects.select_related("vehicle", "driver", "created_by", "schedule")
            .filter(
                Q(occurrence_date__gte=from_date, occurrence_date__lte=to_date)
                | Q(planned_out_time__gte=window_start, planned_out_time__lt=window_end)
                | Q(
                    planned_out_time__isnull=True,
                    out_time__gte=window_start,
                    out_time__lt=window_end,
                )
            )
            .distinct()
        )

        entries = []
        for trip in trips:
            anchor_dt = trip.planned_out_time or trip.out_time
            day = trip.occurrence_date or (anchor_dt.astimezone(tz).date() if anchor_dt else None)
            if day is None:
                continue
            entries.append(
                {
                    "source": "trip",
                    "date": day,
                    "trip": TripSerializer(trip).data,
                    "schedule_id": trip.schedule_id,
                    "schedule_name": trip.schedule.name if trip.schedule_id else "",
                    "blocked_by": "",
                    # The same field name a schedule occurrence carries, so the
                    # calendar has one time to show per entry whatever its source.
                    "departs_at": anchor_dt,
                }
            )

        materialized = {
            (entry["schedule_id"], entry["date"]) for entry in entries if entry["schedule_id"]
        }
        # Which occurrences will not actually run — the vehicle or driver is
        # already spoken for that day, by a one-off plan or by a senior
        # schedule. Computed the same way materialization decides what to skip
        # (fleet.schedules), so the calendar never promises a trip that never
        # runs — whether the clash is with a one-off or with another recurrence.
        active = TripSchedule.objects.select_related("vehicle", "driver").filter(is_active=True)
        blocks = schedule_engine.occurrence_blocks(active, from_date, to_date)
        for occurrence in schedule_engine.occurrences(active, from_date, to_date):
            if (occurrence.schedule.id, occurrence.date) in materialized:
                continue  # already on the calendar as a real trip
            blocked_by = blocks.get((occurrence.schedule.id, occurrence.date), "")
            entries.append(
                {
                    "source": "schedule",
                    "date": occurrence.date,
                    "trip": None,
                    # Non-empty when this occurrence will not run: the vehicle
                    # or driver is committed elsewhere that day.
                    "blocked_by": blocked_by,
                    "schedule_id": occurrence.schedule.id,
                    "schedule_name": occurrence.schedule.name,
                    "vehicle_id": occurrence.schedule.vehicle_id,
                    "vehicle_registration_number": occurrence.schedule.vehicle.registration_number,
                    "driver_id": occurrence.schedule.driver_id,
                    "driver_name": occurrence.schedule.driver.name,
                    "purpose": occurrence.schedule.purpose,
                    "destination": occurrence.schedule.destination,
                    "departs_at": occurrence.departs_at,
                    "returns_at": occurrence.returns_at,
                }
            )

        entries.sort(
            key=lambda entry: (
                entry["date"],
                entry.get("departs_at") or schedule_engine.local_datetime(entry["date"], time.min),
            )
        )
        return Response({"from": from_date, "to": to_date, "entries": entries})

    @action(detail=False, methods=["post"], url_path="gate-out")
    def gate_out(self, request):
        with transaction.atomic():
            serializer = GateOutSerializer(data=request.data)
            serializer.is_valid(raise_exception=True)
            data = serializer.validated_data
            vehicle = data["vehicle"]
            trip = data["trip"]

            trip.guard_id = data.get("guard_id")
            trip.out_time = timezone.now()
            trip.odometer_out = data.get("odometer_out")
            trip.status = Trip.Status.OPEN
            # request.auth is the KioskDevice when a gate tablet called; None
            # when a staff member confirmed it from the admin app.
            trip.kiosk_device = request.auth if isinstance(request.auth, KioskDevice) else None

            # A guard-confirmed substitution. The plan's driver moves aside into
            # assigned_driver and `driver` becomes whoever is actually taking the
            # vehicle out, so nothing downstream has to learn an exception.
            # GateOutSerializer has already established that this was confirmed,
            # that the substitute is active, and that they are not out elsewhere.
            substitute = data.get("substitute_driver")
            if substitute is not None:
                trip.assigned_driver = trip.driver
                trip.driver = substitute

            trip.save(
                update_fields=[
                    "guard",
                    "out_time",
                    "odometer_out",
                    "status",
                    "kiosk_device",
                    "driver",
                    "assigned_driver",
                ]
            )

            if substitute is not None:
                # Inside the same transaction as the trip opening: a gate that
                # loses signal half-way cannot produce a vehicle that left with
                # an unassigned driver and no alert to show for it.
                _raise_driver_substitution_alert(
                    vehicle=vehicle,
                    trip=trip,
                    expected=trip.assigned_driver,
                    actual=substitute,
                    guard=trip.guard,
                    stage="left",
                )

            vehicle.status = Vehicle.Status.OUTSIDE
            if data.get("odometer_out") is not None:
                vehicle.current_odometer = data["odometer_out"]
                vehicle.save(update_fields=["status", "current_odometer"])
            else:
                # The reading is pending an admin, so the vehicle keeps its last
                # known-good odometer — advancing it to a guess would corrupt
                # the baseline every later reading is validated against.
                OdometerIssue.objects.create(
                    vehicle=vehicle,
                    trip=trip,
                    stage=OdometerIssue.Stage.GATE_OUT,
                    photo=data["odometer_issue_photo"],
                    attempts=data.get("odometer_issue_attempts", 0),
                    live_seconds=data.get("odometer_issue_live_seconds", 0),
                    photo_reads=data.get("odometer_issue_photo_reads", 0),
                    raised_by_id=data.get("guard_id"),
                )
                vehicle.save(update_fields=["status"])

        return Response(TripSerializer(trip).data, status=200)


class TripScheduleViewSet(PermissionRulesMixin, viewsets.ModelViewSet):
    """Recurring trips: a fixed route, driver, vehicle and time, repeating.

    Reuses the trips.* permissions rather than introducing trip_schedules.*:
    authorizing the Tuesday shuttle for the next six months is the same
    authority as planning Tuesday's trip by hand, and a separate codename
    would need catalog and role plumbing to tell exactly the same group of
    users apart (the same argument odometer_reads makes in accounts/access.py).
    """

    queryset = TripSchedule.objects.select_related("vehicle", "driver", "created_by").prefetch_related(
        "exceptions"
    )
    serializer_class = TripScheduleSerializer
    filterset_fields = ["is_active", "vehicle", "driver"]

    permission_rules = {
        "list": can_read("trips"),
        "retrieve": can_read("trips"),
        "create": any_of("trips.create"),
        "update": any_of("trips.edit"),
        "partial_update": any_of("trips.edit"),
        "destroy": any_of("trips.edit"),
        "preview": any_of("trips.create", "trips.edit"),
        "occurrences": can_read("trips"),
        "materialize": any_of("trips.edit"),
        "skip": any_of("trips.edit"),
        "unskip": any_of("trips.edit"),
    }

    def perform_create(self, serializer):
        serializer.save(created_by=self.request.user if self.request.user.is_authenticated else None)
        # Today's and tomorrow's occurrences exist immediately, so a schedule
        # created this morning for this morning still reaches the gate.
        schedule_engine.materialize(serializer.instance, schedule_engine.today_local() + timedelta(days=1))

    def destroy(self, request, *args, **kwargs):
        """Deactivates rather than deletes. Trips already stamped out of this
        schedule reference it, and a company's movement history must not
        change shape because somebody retired a route."""
        schedule = self.get_object()
        schedule.is_active = False
        schedule.save(update_fields=["is_active"])
        AuditLogEntry.objects.create(
            user=request.user if request.user.is_authenticated else None,
            transaction=f"Recurring trip deactivated — {schedule.name}",
            previous_value="Active",
            new_value="Inactive",
        )
        # Future occurrences were never rows, so there is nothing to clean up
        # beyond the plans already materialized but not yet departed.
        Trip.objects.filter(
            schedule=schedule,
            status=Trip.Status.PLANNED,
            occurrence_date__gte=schedule_engine.today_local(),
        ).update(
            status=Trip.Status.CANCELLED,
            cancelled_at=timezone.now(),
            cancel_reason="Recurring schedule deactivated",
        )
        return Response(TripScheduleSerializer(schedule).data)

    @action(detail=False, methods=["post"], url_path="preview")
    def preview(self, request):
        """Dry run: the dates this pattern would claim, and the ones it could
        not. The schedule form calls this as the user edits, so a six-month
        series never fails at the gate on a clash nobody was shown."""
        serializer = TripSchedulePreviewSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data

        # Unsaved on purpose — a preview must never leave a row behind. It has
        # a pk (the UUID default) so the conflict queries can exclude it.
        draft = TripSchedule(
            vehicle=data["vehicle"],
            driver=data["driver"],
            departure_time=data["departure_time"],
            expected_return_time=data.get("expected_return_time"),
            frequency=data["frequency"],
            weekdays=data.get("weekdays") or [],
            day_of_month=data.get("day_of_month"),
            start_date=data["start_date"],
            end_date=data.get("end_date"),
        )
        # When previewing an *edit*, borrow the real schedule's identity and age
        # so the dry run matches what it will actually produce: it must not
        # clash with itself, and it must only yield to recurrences senior to it
        # — exactly the schedule it already is, not a brand-new one.
        if data.get("schedule_id"):
            existing = TripSchedule.objects.filter(pk=data["schedule_id"]).first()
            if existing is not None:
                draft.pk = existing.pk
                draft.created_at = existing.created_at

        start = max(data["start_date"], schedule_engine.today_local())
        end = start + timedelta(days=data["days"])
        if data.get("end_date"):
            end = min(end, data["end_date"])
        try:
            days = schedule_engine.occurrence_dates(draft, start, end)
        except ValueError as exc:
            raise ValidationError({"days": str(exc)})

        clashes = schedule_engine.conflicts_for(
            draft, days, exclude_schedule_pk=data.get("schedule_id") or draft.pk
        )
        return Response(
            {
                "from": start,
                "to": end,
                "occurrences": [
                    {
                        "date": day,
                        "departs_at": schedule_engine.local_datetime(day, draft.departure_time),
                        "conflict": clashes.get(day, ""),
                    }
                    for day in days
                ],
                "total": len(days),
                "conflict_count": len(clashes),
            }
        )

    @action(detail=True, methods=["get"], url_path="occurrences")
    def occurrences(self, request, pk=None):
        schedule = self.get_object()
        today = schedule_engine.today_local()
        from_date = _parse_date(request.query_params.get("from")) or today
        to_date = _parse_date(request.query_params.get("to")) or from_date + timedelta(days=60)
        try:
            found = schedule_engine.occurrences([schedule], from_date, to_date)
        except ValueError as exc:
            raise ValidationError({"to": str(exc)})
        return Response(
            [
                {
                    "date": occurrence.date,
                    "departs_at": occurrence.departs_at,
                    "returns_at": occurrence.returns_at,
                    "trip": TripSerializer(occurrence.trip).data if occurrence.trip else None,
                }
                for occurrence in found
            ]
        )

    @action(detail=True, methods=["post"], url_path="materialize")
    def materialize(self, request, pk=None):
        """Turns one future occurrence into a real planned trip, so it can be
        edited or cancelled on its own without touching the series."""
        schedule = self.get_object()
        serializer = MaterializeOccurrenceSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        try:
            trip = schedule_engine.materialize_one(schedule, serializer.validated_data["date"])
        except ValueError as exc:
            raise ValidationError({"date": str(exc)})
        return Response(TripSerializer(trip).data, status=201)

    @action(detail=True, methods=["post"], url_path="skip")
    def skip(self, request, pk=None):
        """Takes one date out of the series — a holiday, or the week the
        vehicle is in the workshop. Cancels the plan too if that date had
        already been materialized."""
        schedule = self.get_object()
        serializer = SkipOccurrenceSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        day = serializer.validated_data["date"]
        reason = serializer.validated_data.get("reason", "")

        if not schedule_engine.matches(schedule, day):
            raise ValidationError({"date": "That schedule does not run on that date."})

        TripScheduleException.objects.update_or_create(
            schedule=schedule,
            date=day,
            defaults={
                "action": TripScheduleException.Action.SKIPPED,
                "reason": reason,
                "created_by": request.user if request.user.is_authenticated else None,
            },
        )
        Trip.objects.filter(schedule=schedule, occurrence_date=day, status=Trip.Status.PLANNED).update(
            status=Trip.Status.CANCELLED,
            cancelled_at=timezone.now(),
            cancel_reason=reason or "Occurrence skipped",
        )
        return Response(TripScheduleSerializer(schedule).data)

    @action(detail=True, methods=["post"], url_path="unskip")
    def unskip(self, request, pk=None):
        """Puts a skipped date back. Does not resurrect the cancelled plan —
        materialization will create a fresh one, which is the right record of
        what actually happened."""
        schedule = self.get_object()
        serializer = MaterializeOccurrenceSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        TripScheduleException.objects.filter(
            schedule=schedule, date=serializer.validated_data["date"]
        ).delete()
        return Response(TripScheduleSerializer(self.get_object()).data)


class FuelEntryViewSet(PermissionRulesMixin, viewsets.ModelViewSet):
    queryset = FuelEntry.objects.select_related("vehicle", "driver").all()
    serializer_class = FuelEntrySerializer
    filterset_fields = ["vehicle", "driver"]

    def perform_create(self, serializer):
        # Same as the gate endpoints: record the tablet when one filed this.
        device = self.request.auth if isinstance(self.request.auth, KioskDevice) else None
        serializer.save(kiosk_device=device)

    permission_rules = crud_rules(
        "fuel",
        # The Fuel kiosk posts these from the gate; the Fuel page adds them too.
        create=any_of("fuel.create", "gate.fuel", kiosk="fuel"),
    )

    # Edits and deletions are audited but creations are not: a fuel entry is a
    # money record, and once one exists, changing or removing it is the kind of
    # thing someone has to be able to account for later. The entry itself is
    # the record of its own creation.
    def perform_update(self, serializer):
        before = FuelEntry.objects.get(pk=serializer.instance.pk)
        entry = serializer.save()
        AuditLogEntry.objects.create(
            user=self.request.user if self.request.user.is_authenticated else None,
            transaction=f"Fuel entry edited — {entry.vehicle.registration_number}",
            previous_value=f"{before.litres}L @ {before.rate_per_litre} = {before.total}",
            new_value=f"{entry.litres}L @ {entry.rate_per_litre} = {entry.total}",
        )

    def perform_destroy(self, instance):
        # Any OdometerIssue still open against this entry is CASCADEd away with
        # it, which is correct — there is no longer a reading to resolve.
        AuditLogEntry.objects.create(
            user=self.request.user if self.request.user.is_authenticated else None,
            transaction=f"Fuel entry deleted — {instance.vehicle.registration_number}",
            previous_value=f"{instance.litres}L @ {instance.rate_per_litre} = {instance.total}",
            new_value="Deleted",
        )
        instance.delete()


class OdometerIssueViewSet(PermissionRulesMixin, viewsets.ReadOnlyModelViewSet):
    """Odometers a guard could not get read, for an admin to resolve.

    Deliberately read-only plus a single `resolve` action: guards raise these
    from the gate apps as a side effect of Gate-Out/Gate-In, and nobody edits
    them by hand. Resolution is admin-side only — the whole point is that the
    person at the gate is not the one typing the number.
    """

    queryset = OdometerIssue.objects.select_related("vehicle", "trip", "raised_by", "resolved_by")
    serializer_class = OdometerIssueSerializer
    filterset_fields = ["status", "stage", "vehicle"]

    permission_rules = {
        "list": can_read("odometer_issues"),
        "retrieve": can_read("odometer_issues"),
        "resolve": any_of("odometer_issues.resolve"),
    }

    @action(detail=True, methods=["post"])
    def resolve(self, request, pk=None):
        with transaction.atomic():
            # No select_related here: `trip` is nullable, so joining it makes
            # Postgres refuse the row lock ("FOR UPDATE cannot be applied to the
            # nullable side of an outer join"). The related rows are re-fetched
            # under their own locks below anyway.
            issue = get_object_or_404(OdometerIssue.objects.select_for_update(), pk=pk)
            serializer = ResolveOdometerIssueSerializer(data=request.data, context={"issue": issue})
            serializer.is_valid(raise_exception=True)
            reading = serializer.validated_data["reading"]

            vehicle = Vehicle.objects.select_for_update().get(pk=issue.vehicle_id)
            trip = issue.trip
            if trip:
                trip = Trip.objects.select_for_update().get(pk=trip.pk)
                if issue.stage == OdometerIssue.Stage.GATE_OUT:
                    trip.odometer_out = reading
                else:
                    trip.odometer_in = reading
                # Now that both ends may be known, the distance can be filled in.
                if trip.odometer_out is not None and trip.odometer_in is not None:
                    trip.trip_km = trip.odometer_in - trip.odometer_out
                trip.save(update_fields=["odometer_out", "odometer_in", "trip_km"])
            elif issue.fuel_entry_id:
                FuelEntry.objects.filter(pk=issue.fuel_entry_id).update(odometer=reading)

            # The vehicle's odometer was left at its last known-good value while
            # this was pending, so it only moves forward now — and only if this
            # reading is actually newer than whatever has happened since.
            if reading > vehicle.current_odometer:
                vehicle.current_odometer = reading
                vehicle.save(update_fields=["current_odometer"])

            issue.reading = reading
            issue.status = OdometerIssue.Status.RESOLVED
            issue.resolved_by = request.user if request.user.is_authenticated else None
            issue.resolved_at = timezone.now()
            issue.save(update_fields=["reading", "status", "resolved_by", "resolved_at"])

            AuditLogEntry.objects.create(
                user=request.user if request.user.is_authenticated else None,
                transaction=f"Odometer reading resolved — {vehicle.registration_number}",
                previous_value="Unreadable at the gate",
                new_value=f"{reading} KM",
                reason=f"{issue.get_stage_display()}{f' — {trip.trip_number}' if trip else ''}",
            )

        return Response(OdometerIssueSerializer(issue, context={"request": request}).data)


class OdometerReadViewSet(PermissionRulesMixin, mixins.CreateModelMixin, viewsets.ReadOnlyModelViewSet):
    """The trail of every odometer capture a gate phone made.

    Create-and-read only. These are observations, and an observation that can
    be edited afterwards is not worth keeping — the whole value of the trail is
    that the photo and the number it produced sit together untouched.

    Any paired gate device may file one, without naming which function it was
    doing: the three flows are one app now, and refusing a trail entry over a
    function binding would lose the record while changing nothing about what
    the guard is allowed to do (the gate endpoints themselves still enforce it).
    """

    queryset = OdometerRead.objects.select_related("vehicle", "guard", "kiosk_device")
    serializer_class = OdometerReadSerializer
    filterset_fields = ["vehicle", "stage", "outcome", "kiosk_device"]

    permission_rules = {
        "list": can_read("odometer_reads"),
        "retrieve": can_read("odometer_reads"),
        "create": any_of(*GATE_ANY, kiosk=True),
    }

    def get_serializer_class(self):
        return OdometerReadCreateSerializer if self.action == "create" else OdometerReadSerializer

    def perform_create(self, serializer):
        device = self.request.auth if isinstance(self.request.auth, KioskDevice) else None
        # device_name is copied, not referenced: the FK is SET_NULL, so without
        # this, retiring a phone would erase which phone every past reading
        # came from — and "which phone" is half of what this table is for.
        serializer.save(kiosk_device=device, device_name=device.name if device else "")
