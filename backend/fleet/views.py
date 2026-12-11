from django.db import transaction
from django.db.models import ProtectedError, Q
from django.shortcuts import get_object_or_404
from django.utils import timezone
from rest_framework import mixins, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import ValidationError
from rest_framework.response import Response

from accounts.access import PermissionRulesMixin, any_of, can_read, crud_rules
from audit.models import AuditLogEntry
from accounts.models import KioskDevice
from fleet.models import Driver, FuelEntry, Guard, OdometerIssue, OdometerRead, Trip, Vehicle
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
    SetAllowedToExitSerializer,
    TripPlanSerializer,
    TripSerializer,
    VehicleListSerializer,
    VehicleSerializer,
)
from fleet.services import OdometerImageTooLarge, extract_odometer_reading

GATE_ANY = ("gate.exit", "gate.entry", "gate.fuel")
# A gate device or a staff member doing gate work — see accounts.access.
KIOSK_OR_GATE = any_of(*GATE_ANY, kiosk=True)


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
            trip.save()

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
            trip_count = driver.trips.count()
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

    queryset = Trip.objects.select_related("vehicle", "driver", "guard", "created_by").order_by(
        "-planned_out_time", "-out_time"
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
    )

    def create(self, request, *args, **kwargs):
        serializer = TripPlanSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data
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
            created_by=request.user if request.user.is_authenticated else None,
        )
        return Response(TripSerializer(trip).data, status=201)

    def update(self, request, *args, **kwargs):
        trip = self.get_object()
        if trip.status != Trip.Status.PLANNED:
            raise ValidationError({"detail": "Only a planned trip can be edited — it has already left the gate."})

        serializer = TripPlanSerializer(instance=trip, data=request.data, partial=kwargs.get("partial", False))
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data

        trip.vehicle = data["vehicle"]
        trip.driver = data["driver"]
        for field in ("purpose", "destination", "requested_by", "department", "planned_out_time", "remarks"):
            if field in data:
                setattr(trip, field, data[field])
        if "expected_return" in data:
            trip.expected_return = data["expected_return"]
        trip.save()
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

        today = timezone.localdate()
        trip = (
            Trip.objects.filter(vehicle_id=vehicle_id, status=Trip.Status.PLANNED, planned_out_time__date=today)
            .order_by("planned_out_time")
            .first()
        )
        if trip is not None:
            return Response({"trip": TripSerializer(trip).data, "expired": False})

        expired = Trip.objects.filter(vehicle_id=vehicle_id, status=Trip.Status.PLANNED).exists()
        return Response({"trip": None, "expired": expired})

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
            trip.save(update_fields=["guard", "out_time", "odometer_out", "status", "kiosk_device"])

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
