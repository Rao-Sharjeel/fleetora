import base64
import io
from datetime import date, time as dt_time, timedelta
from decimal import Decimal
from zoneinfo import ZoneInfo

from PIL import Image

from django.db import connection
from django.test import SimpleTestCase
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from accounts.models import KioskDevice, Permission, User
from audit.models import AuditLogEntry
from common.testing import TenantAPITestCase
from fleet import schedules as schedule_engine
from alerts.models import Alert
from fleet.models import (
    Driver,
    FuelEntry,
    Guard,
    OdometerIssue,
    OdometerRead,
    Trip,
    TripSchedule,
    TripScheduleException,
    TripStop,
    Vehicle,
)
from fleet.services import choose_reading


class ChooseReadingTests(SimpleTestCase):
    """Voting rules for the odometer OCR fallback.

    Deliberately free of Tesseract and of any system font, so it behaves the
    same on a developer's machine and in the container.
    """

    def test_no_candidates_reads_nothing(self):
        result = choose_reading([])
        self.assertIsNone(result.reading)
        self.assertFalse(result.confident)

    def test_blank_candidates_read_nothing(self):
        self.assertIsNone(choose_reading(["", "", ""]).reading)

    def test_agreement_between_modes_is_confident(self):
        result = choose_reading(["134700", "134700", ""])
        self.assertEqual(result.reading, "134700")
        self.assertTrue(result.confident)

    def test_single_mode_reading_is_not_confident(self):
        # One mode finding digits nobody else saw is exactly the case that used
        # to be presented to the operator as a clean read.
        result = choose_reading(["134700", "", ""])
        self.assertEqual(result.reading, "134700")
        self.assertFalse(result.confident)

    def test_majority_wins_over_a_disagreeing_mode(self):
        result = choose_reading(["134700", "134700", "13470"])
        self.assertEqual(result.reading, "134700")
        self.assertTrue(result.confident)

    def test_implausible_lengths_are_ignored_when_a_plausible_one_exists(self):
        # "7" and "13470012345" are a partial read and a swept-in trip meter.
        result = choose_reading(["7", "134700", "13470012345", "134700"])
        self.assertEqual(result.reading, "134700")
        self.assertTrue(result.confident)

    def test_only_implausible_readings_are_returned_but_flagged(self):
        # Still worth showing the operator — they can correct it — but never
        # presented as a confident read.
        result = choose_reading(["12", "12", "12"])
        self.assertEqual(result.reading, "12")
        self.assertFalse(result.confident)

    def test_boundary_lengths_count_as_plausible(self):
        self.assertTrue(choose_reading(["1234", "1234"]).confident)
        self.assertTrue(choose_reading(["1234567", "1234567"]).confident)
        self.assertFalse(choose_reading(["123", "123"]).confident)
        self.assertFalse(choose_reading(["12345678", "12345678"]).confident)


class TripPlanningTestCase(TenantAPITestCase):
    """A trip's life now starts in the office: the Transport Incharge plans it
    (vehicle + driver + why), and the gate only ever confirms a plan that
    already exists. See fleet.serializers.TripPlanSerializer/GateOutSerializer.
    """

    def setUp(self):
        super().setUp()
        self.admin = self.make_user("incharge")
        self.vehicle = Vehicle.objects.create(
            registration_number="LEA-1111", company="Head Office", make="Toyota", model="Hilux",
            year=2022, colour="White", fuel_type=Vehicle.FuelType.DIESEL,
            expected_fuel_average_kmpl=10, current_odometer=50000,
        )
        self.driver = Driver.objects.create(
            name="Ali Raza", company_id_code="EMP-CODE-1", cnic="12345-1234567-1", mobile="0300-1234567",
            licence_number="LHR-001", licence_category="LTV", licence_expiry="2030-01-01", department="Sales",
        )
        self.other_driver = Driver.objects.create(
            name="Bilal Khan", company_id_code="EMP-CODE-2", cnic="12345-1234567-2", mobile="0300-1234568",
            licence_number="LHR-002", licence_category="LTV", licence_expiry="2030-01-01", department="Sales",
        )

    def plan_payload(self, **overrides):
        payload = {
            "vehicleId": str(self.vehicle.id),
            "driverId": str(self.driver.id),
            "purpose": "Client visit",
            "destination": "Shah Alam",
            "requestedBy": "Accounts",
            "department": "Sales",
            "plannedOutTime": timezone.now().isoformat(),
        }
        payload.update(overrides)
        return payload

    def test_admin_plans_a_trip(self):
        response = self.as_user(self.admin).post("/api/trips/", self.plan_payload(), format="json")
        self.assertEqual(response.status_code, 201, response.data)
        self.assertEqual(response.data["status"], "planned")
        self.assertEqual(response.data["effective_status"], "planned")
        self.assertIsNone(response.data["out_time"])
        self.assertEqual(response.data["created_by_name"], self.admin.name)

    def test_planning_a_blocked_vehicle_is_refused(self):
        self.vehicle.allowed_to_exit = False
        self.vehicle.allowed_to_exit_reason = "Overdue service"
        self.vehicle.save(update_fields=["allowed_to_exit", "allowed_to_exit_reason"])
        response = self.as_user(self.admin).post("/api/trips/", self.plan_payload(), format="json")
        self.assertEqual(response.status_code, 400)

    def test_double_booking_the_same_vehicle_same_day_is_refused(self):
        client = self.as_user(self.admin)
        first = client.post("/api/trips/", self.plan_payload(), format="json")
        self.assertEqual(first.status_code, 201)
        second = client.post(
            "/api/trips/", self.plan_payload(driverId=str(self.other_driver.id)), format="json"
        )
        self.assertEqual(second.status_code, 400)

    def test_double_booking_the_same_driver_same_day_is_refused(self):
        other_vehicle = Vehicle.objects.create(
            registration_number="LEA-2222", company="Head Office", make="Honda", model="Civic",
            year=2023, colour="Black", fuel_type=Vehicle.FuelType.PETROL,
            expected_fuel_average_kmpl=12, current_odometer=1000,
        )
        client = self.as_user(self.admin)
        first = client.post("/api/trips/", self.plan_payload(), format="json")
        self.assertEqual(first.status_code, 201)
        second = client.post(
            "/api/trips/", self.plan_payload(vehicleId=str(other_vehicle.id)), format="json"
        )
        self.assertEqual(second.status_code, 400)

    def test_editing_a_planned_trip(self):
        client = self.as_user(self.admin)
        trip_id = client.post("/api/trips/", self.plan_payload(), format="json").data["id"]
        response = client.patch(f"/api/trips/{trip_id}/", {"destination": "Karachi"}, format="json")
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(response.data["destination"], "Karachi")

    def test_cancelling_a_planned_trip(self):
        client = self.as_user(self.admin)
        trip_id = client.post("/api/trips/", self.plan_payload(), format="json").data["id"]
        response = client.post(f"/api/trips/{trip_id}/cancel/", {"reason": "Trip no longer needed"}, format="json")
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(response.data["status"], "cancelled")
        # A cancelled slot frees the vehicle and driver up again the same day.
        again = client.post("/api/trips/", self.plan_payload(), format="json")
        self.assertEqual(again.status_code, 201, again.data)

    def test_delete_is_refused_in_favour_of_cancel(self):
        client = self.as_user(self.admin)
        trip_id = client.post("/api/trips/", self.plan_payload(), format="json").data["id"]
        response = client.delete(f"/api/trips/{trip_id}/")
        self.assertEqual(response.status_code, 400)

    def test_gate_out_with_no_plan_is_refused(self):
        response = self.as_user(self.admin).post(
            "/api/trips/gate-out/",
            {"vehicleId": str(self.vehicle.id), "driverId": str(self.driver.id), "odometerOut": 50100},
            format="json",
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("authorized", str(response.data))

    def test_gate_out_confirms_a_planned_trip(self):
        client = self.as_user(self.admin)
        trip_id = client.post("/api/trips/", self.plan_payload(), format="json").data["id"]
        response = client.post(
            "/api/trips/gate-out/",
            {"vehicleId": str(self.vehicle.id), "driverId": str(self.driver.id), "odometerOut": 50100},
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(response.data["id"], trip_id)
        self.assertEqual(response.data["status"], "open")
        self.assertIsNotNone(response.data["out_time"])
        self.vehicle.refresh_from_db()
        self.assertEqual(self.vehicle.status, Vehicle.Status.OUTSIDE)

    def test_gate_out_with_the_wrong_driver_is_refused(self):
        client = self.as_user(self.admin)
        client.post("/api/trips/", self.plan_payload(), format="json")
        response = client.post(
            "/api/trips/gate-out/",
            {"vehicleId": str(self.vehicle.id), "driverId": str(self.other_driver.id), "odometerOut": 50100},
            format="json",
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("assigned to", str(response.data))
        self.vehicle.refresh_from_db()
        self.assertEqual(self.vehicle.status, Vehicle.Status.AVAILABLE)

    def test_gate_out_with_yesterdays_plan_is_refused_as_expired(self):
        client = self.as_user(self.admin)
        yesterday = timezone.now() - timedelta(days=1)
        Trip.objects.create(
            vehicle=self.vehicle, driver=self.driver, purpose="Old", destination="Old",
            requested_by="Accounts", department="Sales", planned_out_time=yesterday,
            status=Trip.Status.PLANNED, created_by=self.admin,
        )
        response = client.post(
            "/api/trips/gate-out/",
            {"vehicleId": str(self.vehicle.id), "driverId": str(self.driver.id), "odometerOut": 50100},
            format="json",
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("expired", str(response.data))

    def test_expired_plan_shows_effective_status_expired(self):
        yesterday = timezone.now() - timedelta(days=1)
        trip = Trip.objects.create(
            vehicle=self.vehicle, driver=self.driver, purpose="Old", destination="Old",
            requested_by="Accounts", department="Sales", planned_out_time=yesterday,
            status=Trip.Status.PLANNED, created_by=self.admin,
        )
        response = self.as_user(self.admin).get(f"/api/trips/{trip.id}/")
        self.assertEqual(response.data["status"], "planned")
        self.assertEqual(response.data["effective_status"], "expired")

    def test_staff_without_trips_create_cannot_plan(self):
        from accounts.models import User

        staff = self.make_user("clerk", user_type=User.UserType.STAFF)
        response = self.as_user(staff).post("/api/trips/", self.plan_payload(), format="json")
        self.assertEqual(response.status_code, 403)

    def test_for_vehicle_finds_todays_plan(self):
        client = self.as_user(self.admin)
        trip_id = client.post("/api/trips/", self.plan_payload(), format="json").data["id"]
        response = client.get(f"/api/trips/for-vehicle/?vehicle_id={self.vehicle.id}")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data["trip"]["id"], trip_id)
        self.assertFalse(response.data["expired"])

    def test_for_vehicle_flags_an_expired_plan(self):
        yesterday = timezone.now() - timedelta(days=1)
        Trip.objects.create(
            vehicle=self.vehicle, driver=self.driver, purpose="Old", destination="Old",
            requested_by="Accounts", department="Sales", planned_out_time=yesterday,
            status=Trip.Status.PLANNED, created_by=self.admin,
        )
        response = self.as_user(self.admin).get(f"/api/trips/for-vehicle/?vehicle_id={self.vehicle.id}")
        self.assertEqual(response.status_code, 200)
        self.assertIsNone(response.data["trip"])
        self.assertTrue(response.data["expired"])

    def test_for_vehicle_with_no_plan_at_all(self):
        response = self.as_user(self.admin).get(f"/api/trips/for-vehicle/?vehicle_id={self.vehicle.id}")
        self.assertEqual(response.status_code, 200)
        self.assertIsNone(response.data["trip"])
        self.assertFalse(response.data["expired"])


class VehicleForceDeleteTests(TenantAPITestCase):
    """DELETE /api/vehicles/<id>/ — blocked while trips/fuel exist unless the
    caller passes ?force=true, which cascades that history away too."""

    def setUp(self):
        super().setUp()
        self.admin = self.make_user("admin1")
        self.vehicle = Vehicle.objects.create(
            registration_number="LEA-3333", company="Head Office", make="Toyota", model="Hilux",
            year=2022, colour="White", fuel_type=Vehicle.FuelType.DIESEL,
            expected_fuel_average_kmpl=10, current_odometer=50000,
        )
        self.driver = Driver.objects.create(
            name="Ali Raza", company_id_code="EMP-CODE-9", cnic="12345-1234567-1", mobile="0300-1234567",
            licence_number="LHR-001", licence_category="LTV", licence_expiry="2030-01-01", department="Sales",
        )
        self.trip = Trip.objects.create(
            vehicle=self.vehicle, driver=self.driver, purpose="Errand", destination="Town",
            requested_by="Accounts", department="Sales", out_time=timezone.now(),
            odometer_out=50000, status=Trip.Status.OPEN,
        )
        self.vehicle.status = Vehicle.Status.OUTSIDE
        self.vehicle.save(update_fields=["status"])

    def test_delete_without_force_is_blocked_with_a_flag(self):
        response = self.as_user(self.admin).delete(f"/api/vehicles/{self.vehicle.id}/")
        self.assertEqual(response.status_code, 400)
        # assertIs, not assertTrue: a plain Response, not ValidationError, so
        # this must be a real bool, not DRF's ValidationError stringifying it
        # to "True" — which the frontend's boolean check would silently miss.
        self.assertIs(response.data["requires_force"], True)
        self.assertIs(response.data["currently_outside"], True)
        self.assertTrue(Vehicle.objects.filter(pk=self.vehicle.pk).exists())

    def test_force_delete_removes_the_vehicle_and_its_trips(self):
        response = self.as_user(self.admin).delete(f"/api/vehicles/{self.vehicle.id}/?force=true")
        self.assertEqual(response.status_code, 204, response.data)
        self.assertFalse(Vehicle.objects.filter(pk=self.vehicle.pk).exists())
        self.assertFalse(Trip.objects.filter(pk=self.trip.pk).exists())

    def test_delete_with_no_history_needs_no_force(self):
        clean = Vehicle.objects.create(
            registration_number="LEA-4444", company="Head Office", make="Honda", model="Civic",
            year=2023, colour="Black", fuel_type=Vehicle.FuelType.PETROL,
            expected_fuel_average_kmpl=12, current_odometer=100,
        )
        response = self.as_user(self.admin).delete(f"/api/vehicles/{clean.id}/")
        self.assertEqual(response.status_code, 204)


class FuelEntryEditDeleteTests(TenantAPITestCase):
    """PATCH/DELETE /api/fuel-entries/<id>/ — the Fuel page's edit and delete,
    gated on fuel.edit / fuel.delete and audited either way."""

    def setUp(self):
        super().setUp()
        self.admin = self.make_user("admin1")
        self.vehicle = Vehicle.objects.create(
            registration_number="LEA-5555", company="Head Office", make="Toyota", model="Corolla",
            year=2021, colour="Silver", fuel_type=Vehicle.FuelType.PETROL,
            expected_fuel_average_kmpl=12, current_odometer=30000,
        )
        self.driver = Driver.objects.create(
            name="Bilal Khan", company_id_code="EMP-CODE-7", cnic="35201-7654321-2", mobile="0301-7654321",
            licence_number="LHR-007", licence_category="LTV", licence_expiry="2031-01-01", department="Logistics",
        )
        self.entry = FuelEntry.objects.create(
            vehicle=self.vehicle, driver=self.driver, odometer=30000,
            fuel_type=Vehicle.FuelType.PETROL, litres=Decimal("40.00"),
            rate_per_litre=Decimal("250.00"), fuel_station="Shell Main", payment_method="Cash",
        )

    def staff(self, username, direct=()):
        user = self.make_user(username, user_type=User.UserType.STAFF)
        user.direct_permissions.set(Permission.objects.filter(codename__in=direct))
        return user

    def test_patching_one_field_does_not_require_resending_the_odometer(self):
        # The serializer's reading-or-photo rule used to fire on every PATCH,
        # which made correcting a typo'd station impossible on its own.
        response = self.as_user(self.admin).patch(
            f"/api/fuel-entries/{self.entry.id}/", {"fuel_station": "Shell Ring Road"}, format="json"
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.entry.refresh_from_db()
        self.assertEqual(self.entry.fuel_station, "Shell Ring Road")
        self.assertEqual(self.entry.odometer, 30000)

    def test_an_entry_with_no_reading_yet_is_still_editable(self):
        pending = FuelEntry.objects.create(
            vehicle=self.vehicle, driver=self.driver, odometer=None,
            fuel_type=Vehicle.FuelType.PETROL, litres=Decimal("10.00"),
            rate_per_litre=Decimal("250.00"), fuel_station="Total", payment_method="Cash",
        )
        response = self.as_user(self.admin).patch(
            f"/api/fuel-entries/{pending.id}/", {"payment_method": "Fuel Card"}, format="json"
        )
        self.assertEqual(response.status_code, 200, response.data)

    def test_edit_recomputes_total_server_side(self):
        response = self.as_user(self.admin).patch(
            f"/api/fuel-entries/{self.entry.id}/",
            {"litres": "50.00", "rate_per_litre": "260.00", "total": "1"},
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.entry.refresh_from_db()
        self.assertEqual(self.entry.total, Decimal("13000.00"))

    def test_edit_is_audited_with_the_previous_figures(self):
        self.as_user(self.admin).patch(
            f"/api/fuel-entries/{self.entry.id}/", {"litres": "45.00"}, format="json"
        )
        log = AuditLogEntry.objects.filter(transaction__startswith="Fuel entry edited").get()
        self.assertIn("40.00", log.previous_value)
        self.assertIn("45.00", log.new_value)

    def test_delete_removes_the_entry_and_audits_it(self):
        response = self.as_user(self.admin).delete(f"/api/fuel-entries/{self.entry.id}/")
        self.assertEqual(response.status_code, 204)
        self.assertFalse(FuelEntry.objects.filter(pk=self.entry.pk).exists())
        self.assertTrue(AuditLogEntry.objects.filter(transaction__startswith="Fuel entry deleted").exists())

    def test_delete_cascades_an_open_odometer_issue(self):
        issue = OdometerIssue.objects.create(
            vehicle=self.vehicle, fuel_entry=self.entry, stage=OdometerIssue.Stage.FUEL,
        )
        self.as_user(self.admin).delete(f"/api/fuel-entries/{self.entry.id}/")
        self.assertFalse(OdometerIssue.objects.filter(pk=issue.pk).exists())

    def test_staff_needs_fuel_edit_to_patch(self):
        viewer = self.staff("viewer1", direct=["fuel.view"])
        response = self.as_user(viewer).patch(
            f"/api/fuel-entries/{self.entry.id}/", {"litres": "41.00"}, format="json"
        )
        self.assertEqual(response.status_code, 403)

        editor = self.staff("editor1", direct=["fuel.view", "fuel.edit"])
        response = self.as_user(editor).patch(
            f"/api/fuel-entries/{self.entry.id}/", {"litres": "41.00"}, format="json"
        )
        self.assertEqual(response.status_code, 200, response.data)

    def test_staff_needs_fuel_delete_to_destroy(self):
        # fuel.edit alone must not carry delete: correcting a money record and
        # removing one are separate grants in the catalog.
        editor = self.staff("editor2", direct=["fuel.view", "fuel.edit"])
        response = self.as_user(editor).delete(f"/api/fuel-entries/{self.entry.id}/")
        self.assertEqual(response.status_code, 403)
        self.assertTrue(FuelEntry.objects.filter(pk=self.entry.pk).exists())

        remover = self.staff("remover1", direct=["fuel.view", "fuel.delete"])
        response = self.as_user(remover).delete(f"/api/fuel-entries/{self.entry.id}/")
        self.assertEqual(response.status_code, 204)


class KioskCapabilityTests(TenantAPITestCase):
    """A paired device may only call the gate functions its key names.

    Before KioskDevice.apps this was checked when the key was claimed and never
    again, so an Exit key, once paired, could post fuel entries just as well.
    """

    def setUp(self):
        super().setUp()
        self.vehicle = Vehicle.objects.create(
            registration_number="LEA-7777", company="Head Office", make="Suzuki", model="Bolan",
            year=2020, colour="White", fuel_type=Vehicle.FuelType.PETROL,
            expected_fuel_average_kmpl=11, current_odometer=12000,
        )
        self.driver = Driver.objects.create(
            name="Imran Shah", company_id_code="EMP-CODE-3", cnic="35201-1111111-1", mobile="0302-1111111",
            licence_number="LHR-003", licence_category="LTV", licence_expiry="2032-01-01", department="Ops",
        )

    def device(self, apps, installation_id):
        d = KioskDevice.objects.create(tenant=self.tenant, name=f"Phone {installation_id}", apps=apps)
        d.installation_id = installation_id
        d.save(update_fields=["installation_id"])
        return d

    def post_fuel(self, device):
        return self.client.post(
            "/api/fuel-entries/",
            {
                "vehicleId": str(self.vehicle.id),
                "driverId": str(self.driver.id),
                "odometer": 12100,
                "fuelType": "petrol",
                "litres": "20.00",
                "ratePerLitre": "250.00",
                "fuelStation": "Shell",
                "paymentMethod": "Cash",
            },
            format="json",
            HTTP_X_KIOSK_API_KEY=device.api_key,
            HTTP_X_KIOSK_INSTALL_ID=device.installation_id,
        )

    def test_an_exit_only_key_cannot_file_a_fuel_entry(self):
        response = self.post_fuel(self.device(["exit"], "install-exit-only"))
        self.assertEqual(response.status_code, 403, response.data)

    def test_a_key_allowing_fuel_can(self):
        response = self.post_fuel(self.device(["exit", "fuel"], "install-exit-fuel"))
        self.assertEqual(response.status_code, 201, response.data)


def tiny_jpeg_data_url() -> str:
    """A real, decodable 2x2 JPEG as a data URL.

    Base64ImageField checks the decoded bytes with Pillow rather than trusting
    the declared MIME type, so a fake string will not do here.
    """
    buffer = io.BytesIO()
    Image.new("RGB", (2, 2), (20, 20, 20)).save(buffer, format="JPEG")
    return "data:image/jpeg;base64," + base64.b64encode(buffer.getvalue()).decode()


class OdometerReadTrailTests(TenantAPITestCase):
    """Every odometer capture a gate phone made, kept with its photo.

    The trail exists to answer questions after the fact — was this reading
    right, is this phone misreading, why does this gate keep failing — so the
    tests are mostly about what it refuses to lose.
    """

    def setUp(self):
        super().setUp()
        self.vehicle = Vehicle.objects.create(
            registration_number="LEA-9001", company="Head Office", make="Toyota", model="Corolla",
            year=2021, colour="Silver", fuel_type=Vehicle.FuelType.PETROL,
            expected_fuel_average_kmpl=13, current_odometer=324000,
        )
        self.device = KioskDevice.objects.create(tenant=self.tenant, name="Gate 1 phone", apps=["exit", "entry"])
        self.device.installation_id = "install-trail"
        self.device.save(update_fields=["installation_id"])

    def file(self, **overrides):
        payload = {
            "vehicleId": str(self.vehicle.id),
            "stage": "gate_out",
            "photo": tiny_jpeg_data_url(),
            "reading": 324219,
            "outcome": "confident",
            "reader": "on_device",
            "confidence": 0.99,
            "attempt": 1,
            "durationMs": 2400,
        }
        payload.update(overrides)
        for key in [k for k, v in payload.items() if v is None]:
            payload.pop(key)
        return self.client.post(
            "/api/odometer-reads/",
            payload,
            format="json",
            HTTP_X_KIOSK_API_KEY=self.device.api_key,
            HTTP_X_KIOSK_INSTALL_ID=self.device.installation_id,
        )

    def test_a_successful_read_is_stored_with_its_photo_and_phone(self):
        response = self.file()
        self.assertEqual(response.status_code, 201, response.data)
        read = OdometerRead.objects.get()
        self.assertEqual(read.reading, 324219)
        self.assertEqual(read.kiosk_device, self.device)
        self.assertEqual(read.device_name, "Gate 1 phone")
        # The photo is the point: a number nobody can check afterwards is what
        # this table exists to stop.
        self.assertTrue(read.photo)
        self.assertTrue(read.photo.name.endswith(".jpeg") or read.photo.name.endswith(".jpg"))

    def test_a_declined_read_is_kept_and_has_no_number(self):
        # The rows that matter most: a trail of only the captures that worked
        # cannot explain a gate where reading keeps failing.
        response = self.file(outcome="declined", reading=None, confidence=None)
        self.assertEqual(response.status_code, 201, response.data)
        read = OdometerRead.objects.get()
        self.assertIsNone(read.reading)
        self.assertTrue(read.photo)

    def test_a_decline_carrying_a_number_has_it_stripped(self):
        # Contradictory input, and the number would be the one value in the
        # row nobody should trust.
        response = self.file(outcome="declined", reading=99999)
        self.assertEqual(response.status_code, 201, response.data)
        self.assertIsNone(OdometerRead.objects.get().reading)

    def test_an_implausible_reading_is_still_recorded(self):
        # Deliberately NOT validated against the vehicle's last reading. A
        # trail that drops the implausible readings hides exactly the misreads
        # it is there to catch — 80100 from a speedometer dial, say.
        response = self.file(outcome="rejected", reading=80100)
        self.assertEqual(response.status_code, 201, response.data)
        self.assertEqual(OdometerRead.objects.get().reading, 80100)

    def test_the_phone_is_named_even_after_the_device_is_deleted(self):
        self.file()
        self.device.delete()
        read = OdometerRead.objects.get()
        # SET_NULL on the FK would otherwise erase which phone every past
        # reading came from, which is half of what the trail is for.
        self.assertIsNone(read.kiosk_device)
        self.assertEqual(read.device_name, "Gate 1 phone")

    def test_an_unpaired_caller_is_refused(self):
        response = self.client.post("/api/odometer-reads/", {}, format="json")
        self.assertIn(response.status_code, (401, 403))
        self.assertEqual(OdometerRead.objects.count(), 0)

    def test_any_paired_gate_key_may_file_one(self):
        # Not bound to a function: the three flows are one app, and refusing a
        # trail entry over a binding loses the record while changing nothing
        # about what the guard may actually do.
        self.device.apps = ["fuel"]
        self.device.save(update_fields=["apps"])
        self.assertEqual(self.file(stage="gate_out").status_code, 201)

    def test_the_trail_cannot_be_edited_or_deleted(self):
        self.file()
        read = OdometerRead.objects.get()
        admin = self.make_user("trail-admin")
        client = self.as_user(admin)
        for method, kwargs in (("patch", {"reading": 1}), ("put", {"reading": 1}), ("delete", {})):
            with self.subTest(method=method):
                response = getattr(client, method)(
                    f"/api/odometer-reads/{read.id}/", kwargs, format="json"
                )
                self.assertIn(response.status_code, (403, 405), response.status_code)
        read.refresh_from_db()
        self.assertEqual(read.reading, 324219)

    def test_an_admin_reads_the_trail_back(self):
        self.file()
        admin = self.make_user("trail-reader")
        response = self.as_user(admin).get("/api/odometer-reads/")
        self.assertEqual(response.status_code, 200, response.data)
        row = response.data["results"][0] if isinstance(response.data, dict) else response.data[0]
        self.assertEqual(row["reading"], 324219)
        # response.data is the serializer's own snake_case — camelCase is the
        # renderer's doing, and it has not run yet at this point.
        self.assertEqual(row["device_name"], "Gate 1 phone")
        self.assertEqual(row["registration_number"], "LEA-9001")
        self.assertTrue(row["photo_url"])

    def test_a_vehicle_that_does_not_exist_is_rejected(self):
        response = self.file(vehicleId="00000000-0000-0000-0000-000000000000")
        self.assertEqual(response.status_code, 400)


class TripScheduleTests(TenantAPITestCase):
    """Recurring trips: fixed route, driver, vehicle and time.

    The invariant worth protecting is that nothing in the future is a row.
    Occurrences are computed (fleet/schedules.py) and a Trip appears only when
    the date arrives or somebody edits that one date — so these tests check
    the arithmetic, and then check that materializing is idempotent and honest
    about what it could not claim.
    """

    def setUp(self):
        super().setUp()
        self.admin = self.make_user("incharge")
        self.vehicle = Vehicle.objects.create(
            registration_number="SCH-1111", company="Head Office", make="Toyota", model="Coaster",
            year=2022, colour="White", fuel_type=Vehicle.FuelType.DIESEL,
            expected_fuel_average_kmpl=8, current_odometer=10000,
        )
        self.driver = Driver.objects.create(
            name="Shuttle Driver", company_id_code="SCH-EMP-1", cnic="12345-7654321-1", mobile="0300-7654321",
            licence_number="LHR-900", licence_category="HTV", licence_expiry="2030-01-01", department="Admin",
        )
        # The fleet clock is fixed at Asia/Karachi (common.models.FLEET_TIMEZONE),
        # so these expectations need no per-test timezone setup.

    def schedule_payload(self, **overrides):
        payload = {
            "name": "Morning staff shuttle",
            "vehicleId": str(self.vehicle.id),
            "driverId": str(self.driver.id),
            "purpose": "Staff transport",
            "destination": "Gulberg",
            "requestedBy": "HR",
            "department": "Admin",
            "departureTime": "08:00:00",
            "expectedReturnTime": "10:00:00",
            "frequency": "weekly",
            "weekdays": [0, 1, 2, 3, 4],
            "startDate": "2027-03-01",  # a Monday
            "endDate": "2027-03-31",
        }
        payload.update(overrides)
        return payload

    def make_schedule(self, **fields):
        defaults = dict(
            name="Morning staff shuttle",
            vehicle=self.vehicle,
            driver=self.driver,
            purpose="Staff transport",
            destination="Gulberg",
            requested_by="HR",
            department="Admin",
            departure_time=dt_time(8, 0),
            expected_return_time=dt_time(10, 0),
            frequency=TripSchedule.Frequency.WEEKLY,
            weekdays=[0, 1, 2, 3, 4],
            start_date=date(2027, 3, 1),
            end_date=date(2027, 3, 31),
            created_by=self.admin,
        )
        defaults.update(fields)
        return TripSchedule.objects.create(**defaults)

    # --- the arithmetic ---

    def test_weekly_expansion_hits_only_the_chosen_weekdays(self):
        schedule = self.make_schedule(weekdays=[0, 2])  # Mondays and Wednesdays
        days = schedule_engine.occurrence_dates(schedule, date(2027, 3, 1), date(2027, 3, 14))
        self.assertEqual(
            days,
            [date(2027, 3, 1), date(2027, 3, 3), date(2027, 3, 8), date(2027, 3, 10)],
        )

    def test_the_end_date_is_inclusive(self):
        schedule = self.make_schedule(frequency=TripSchedule.Frequency.DAILY, end_date=date(2027, 3, 3))
        days = schedule_engine.occurrence_dates(schedule, date(2027, 3, 1), date(2027, 3, 10))
        self.assertEqual(days, [date(2027, 3, 1), date(2027, 3, 2), date(2027, 3, 3)])

    def test_dates_before_the_start_are_not_occurrences(self):
        schedule = self.make_schedule(frequency=TripSchedule.Frequency.DAILY, start_date=date(2027, 3, 5))
        days = schedule_engine.occurrence_dates(schedule, date(2027, 3, 1), date(2027, 3, 6))
        self.assertEqual(days, [date(2027, 3, 5), date(2027, 3, 6)])

    def test_a_monthly_schedule_on_the_31st_skips_short_months(self):
        schedule = self.make_schedule(
            frequency=TripSchedule.Frequency.MONTHLY,
            day_of_month=31,
            start_date=date(2027, 1, 1),
            end_date=date(2027, 5, 31),
        )
        days = schedule_engine.occurrence_dates(schedule, date(2027, 1, 1), date(2027, 4, 30))
        # February and April have no 31st, and the date is not quietly moved.
        self.assertEqual(days, [date(2027, 1, 31), date(2027, 3, 31)])

    def test_departure_is_the_companys_wall_clock_not_the_servers(self):
        schedule = self.make_schedule()
        departs = schedule_engine.Occurrence(schedule, date(2027, 3, 1)).departs_at
        self.assertEqual(departs.hour, 8)
        # Asia/Karachi is UTC+5 year round, so 08:00 local is 03:00 stored.
        self.assertEqual(departs.astimezone(ZoneInfo("UTC")).hour, 3)

    def test_an_overnight_trip_returns_the_next_day(self):
        schedule = self.make_schedule(departure_time=dt_time(22, 0), expected_return_time=dt_time(6, 0))
        occurrence = schedule_engine.Occurrence(schedule, date(2027, 3, 1))
        self.assertEqual(occurrence.returns_at.date(), date(2027, 3, 2))

    def test_a_skipped_date_is_not_an_occurrence(self):
        schedule = self.make_schedule()
        TripScheduleException.objects.create(
            schedule=schedule, date=date(2027, 3, 2), action=TripScheduleException.Action.SKIPPED,
            reason="Public holiday",
        )
        days = schedule_engine.occurrence_dates(schedule, date(2027, 3, 1), date(2027, 3, 3))
        self.assertEqual(days, [date(2027, 3, 1), date(2027, 3, 3)])

    def test_an_absurd_window_is_refused(self):
        schedule = self.make_schedule()
        with self.assertRaises(ValueError):
            schedule_engine.occurrence_dates(schedule, date(2027, 1, 1), date(2030, 1, 1))

    # --- materializing ---

    def test_materializing_creates_one_trip_per_occurrence(self):
        schedule = self.make_schedule(frequency=TripSchedule.Frequency.DAILY)
        created = schedule_engine.materialize(
            schedule, date(2027, 3, 3), from_date=date(2027, 3, 1)
        )
        self.assertEqual(len(created), 3)
        trip = created[0]
        self.assertEqual(trip.status, Trip.Status.PLANNED)
        self.assertEqual(trip.occurrence_date, date(2027, 3, 1))
        self.assertEqual(trip.destination, "Gulberg")
        self.assertEqual(trip.planned_out_time.astimezone(ZoneInfo("Asia/Karachi")).hour, 8)

    def test_materializing_twice_is_a_no_op(self):
        schedule = self.make_schedule(frequency=TripSchedule.Frequency.DAILY)
        schedule_engine.materialize(schedule, date(2027, 3, 3), from_date=date(2027, 3, 1))
        again = schedule_engine.materialize(schedule, date(2027, 3, 3), from_date=date(2027, 3, 1))
        self.assertEqual(again, [])
        self.assertEqual(Trip.objects.filter(schedule=schedule).count(), 3)

    def test_a_date_already_taken_is_recorded_as_a_conflict_not_dropped(self):
        Trip.objects.create(
            vehicle=self.vehicle, driver=self.driver, purpose="One-off", destination="Factory",
            requested_by="Ops", department="Admin", status=Trip.Status.PLANNED,
            planned_out_time=schedule_engine.local_datetime(date(2027, 3, 2), dt_time(9, 0)),
        )
        schedule = self.make_schedule(frequency=TripSchedule.Frequency.DAILY)
        created = schedule_engine.materialize(schedule, date(2027, 3, 3), from_date=date(2027, 3, 1))

        self.assertEqual([trip.occurrence_date for trip in created], [date(2027, 3, 1), date(2027, 3, 3)])
        conflict = TripScheduleException.objects.get(schedule=schedule, date=date(2027, 3, 2))
        self.assertEqual(conflict.action, TripScheduleException.Action.CONFLICT)
        self.assertIn("vehicle", conflict.reason)

    def test_materializing_one_occurrence_on_demand(self):
        schedule = self.make_schedule(frequency=TripSchedule.Frequency.DAILY)
        trip = schedule_engine.materialize_one(schedule, date(2027, 3, 4))
        self.assertEqual(trip.occurrence_date, date(2027, 3, 4))
        # Asking again returns the same trip rather than a second one.
        self.assertEqual(schedule_engine.materialize_one(schedule, date(2027, 3, 4)).id, trip.id)

    def test_materializing_a_date_the_schedule_does_not_run_is_refused(self):
        schedule = self.make_schedule(weekdays=[0])  # Mondays only
        with self.assertRaises(ValueError):
            schedule_engine.materialize_one(schedule, date(2027, 3, 2))  # a Tuesday

    # --- the API ---

    def test_creating_a_schedule_writes_no_future_trips(self):
        response = self.as_user(self.admin).post(
            "/api/trip-schedules/", self.schedule_payload(), format="json"
        )
        self.assertEqual(response.status_code, 201, response.data)
        self.assertEqual(response.data["name"], "Morning staff shuttle")
        # March 2027 is entirely in the future of this suite's clock, so the
        # whole series must still be unwritten.
        self.assertEqual(Trip.objects.filter(schedule_id=response.data["id"]).count(), 0)

    def test_a_weekly_schedule_with_no_weekdays_is_refused(self):
        response = self.as_user(self.admin).post(
            "/api/trip-schedules/", self.schedule_payload(weekdays=[]), format="json"
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("weekdays", response.data)

    def test_an_end_date_before_the_start_is_refused(self):
        response = self.as_user(self.admin).post(
            "/api/trip-schedules/", self.schedule_payload(endDate="2027-02-01"), format="json"
        )
        self.assertEqual(response.status_code, 400)

    def test_a_blocked_vehicle_cannot_be_scheduled(self):
        self.vehicle.allowed_to_exit = False
        self.vehicle.allowed_to_exit_reason = "Overdue service"
        self.vehicle.save(update_fields=["allowed_to_exit", "allowed_to_exit_reason"])
        response = self.as_user(self.admin).post(
            "/api/trip-schedules/", self.schedule_payload(), format="json"
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("vehicle_id", response.data)

    def test_the_preview_reports_conflicts_without_writing_anything(self):
        self.make_schedule(frequency=TripSchedule.Frequency.DAILY, start_date=date(2027, 3, 1))
        response = self.as_user(self.admin).post(
            "/api/trip-schedules/preview/",
            {
                "vehicleId": str(self.vehicle.id),
                "driverId": str(self.driver.id),
                "departureTime": "14:00:00",
                "frequency": "daily",
                "startDate": "2027-03-01",
                "endDate": "2027-03-05",
                "days": 60,
            },
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(response.data["conflict_count"], response.data["total"])
        self.assertIn("already has this vehicle", response.data["occurrences"][0]["conflict"])
        self.assertEqual(TripSchedule.objects.count(), 1)  # the preview saved nothing

    def test_skipping_a_date_cancels_a_plan_already_stamped_out(self):
        schedule = self.make_schedule(frequency=TripSchedule.Frequency.DAILY)
        trip = schedule_engine.materialize_one(schedule, date(2027, 3, 4))
        response = self.as_user(self.admin).post(
            f"/api/trip-schedules/{schedule.id}/skip/",
            {"date": "2027-03-04", "reason": "Public holiday"},
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)
        trip.refresh_from_db()
        self.assertEqual(trip.status, Trip.Status.CANCELLED)
        self.assertEqual(trip.cancel_reason, "Public holiday")
        self.assertEqual(
            schedule_engine.occurrence_dates(schedule, date(2027, 3, 4), date(2027, 3, 4)), []
        )

    def test_deleting_a_schedule_deactivates_it_and_cancels_future_plans(self):
        schedule = self.make_schedule(frequency=TripSchedule.Frequency.DAILY, start_date=date(2027, 3, 1))
        trip = schedule_engine.materialize_one(schedule, date(2027, 3, 4))
        response = self.as_user(self.admin).delete(f"/api/trip-schedules/{schedule.id}/")
        self.assertEqual(response.status_code, 200, response.data)
        schedule.refresh_from_db()
        trip.refresh_from_db()
        self.assertFalse(schedule.is_active)
        self.assertEqual(trip.status, Trip.Status.CANCELLED)
        self.assertTrue(TripSchedule.objects.filter(pk=schedule.pk).exists())

    def test_the_calendar_shows_real_trips_and_future_occurrences_together(self):
        schedule = self.make_schedule(frequency=TripSchedule.Frequency.DAILY)
        schedule_engine.materialize_one(schedule, date(2027, 3, 1))
        response = self.as_user(self.admin).get(
            "/api/trips/calendar/", {"from": "2027-03-01", "to": "2027-03-03"}
        )
        self.assertEqual(response.status_code, 200, response.data)
        by_source = {}
        for entry in response.data["entries"]:
            by_source.setdefault(entry["source"], []).append(entry["date"])
        self.assertEqual(by_source["trip"], [date(2027, 3, 1)])
        self.assertEqual(by_source["schedule"], [date(2027, 3, 2), date(2027, 3, 3)])

    def _second_vehicle(self):
        return Vehicle.objects.create(
            registration_number="SCH-2222", company="Head Office", make="Toyota", model="Hiace",
            year=2022, colour="Silver", fuel_type=Vehicle.FuelType.DIESEL,
            expected_fuel_average_kmpl=8, current_odometer=5000,
        )

    def test_editing_a_schedule_does_not_clash_with_its_own_trips(self):
        """Regression: the dry-run preview must exclude the schedule being
        edited, the plans it has already stamped out included — or every date
        of an established series reads back as 'already taken' (it did)."""
        schedule = self.make_schedule(frequency=TripSchedule.Frequency.DAILY, start_date=date(2027, 3, 1))
        schedule_engine.materialize_one(schedule, date(2027, 3, 2))
        response = self.as_user(self.admin).post(
            "/api/trip-schedules/preview/",
            {
                "vehicleId": str(self.vehicle.id),
                "driverId": str(self.driver.id),
                "departureTime": "08:00:00",
                "frequency": "daily",
                "startDate": "2027-03-01",
                "endDate": "2027-03-05",
                "scheduleId": str(schedule.id),  # as the edit form sends it
                "days": 60,
            },
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(response.data["conflict_count"], 0)
        self.assertTrue(all(occ["conflict"] == "" for occ in response.data["occurrences"]))

    def test_two_schedules_sharing_a_driver_resolve_by_seniority(self):
        """When two recurrences want the same driver on a day, the older one
        keeps it and the newer yields — the same way every time, not by
        whichever materialization happens to reach first."""
        senior = self.make_schedule(name="Alpha route", frequency=TripSchedule.Frequency.DAILY)
        junior = self.make_schedule(
            name="Beta route", frequency=TripSchedule.Frequency.DAILY, vehicle=self._second_vehicle()
        )
        # A clear age gap, independent of create timing.
        TripSchedule.objects.filter(pk=senior.pk).update(created_at=timezone.now() - timedelta(days=1))
        day = date(2027, 3, 2)
        created = schedule_engine.materialize_due(upto=day, from_date=day)
        names = {trip.schedule.name for trip in created}
        self.assertIn("Alpha route", names)
        self.assertNotIn("Beta route", names)
        conflict = TripScheduleException.objects.get(schedule=junior, date=day)
        self.assertEqual(conflict.action, TripScheduleException.Action.CONFLICT)
        self.assertIn("driver", conflict.reason)

    def test_the_calendar_flags_an_occurrence_a_senior_schedule_will_take(self):
        """The calendar must not promise the junior schedule's occurrence on a
        day the senior one will take the shared driver — it would never run."""
        self.make_schedule(name="Alpha route", frequency=TripSchedule.Frequency.DAILY)
        self.make_schedule(
            name="Beta route", frequency=TripSchedule.Frequency.DAILY, vehicle=self._second_vehicle()
        )
        TripSchedule.objects.filter(name="Alpha route").update(
            created_at=timezone.now() - timedelta(days=1)
        )
        response = self.as_user(self.admin).get(
            "/api/trips/calendar/", {"from": "2027-03-02", "to": "2027-03-02"}
        )
        self.assertEqual(response.status_code, 200, response.data)
        by_sched = {
            entry["schedule_name"]: entry
            for entry in response.data["entries"]
            if entry["source"] == "schedule"
        }
        self.assertEqual(by_sched["Alpha route"]["blocked_by"], "")
        self.assertEqual(by_sched["Beta route"]["blocked_by"], "driver")

    def test_the_calendar_refuses_an_unbounded_window(self):
        response = self.as_user(self.admin).get(
            "/api/trips/calendar/", {"from": "2027-01-01", "to": "2029-01-01"}
        )
        self.assertEqual(response.status_code, 400)

    def test_a_viewer_can_read_the_calendar_but_not_create_a_schedule(self):
        viewer = self.make_user("viewer", user_type=User.UserType.STAFF)
        viewer.direct_permissions.set(Permission.objects.filter(codename__in=["trips.view"]))
        client = self.as_user(viewer)
        self.assertEqual(client.get("/api/trips/calendar/").status_code, 200)
        self.assertEqual(
            client.post("/api/trip-schedules/", self.schedule_payload(), format="json").status_code, 403
        )

    def test_the_gate_finds_a_recurring_trip_that_was_never_materialized(self):
        """The lookup itself stamps out today's occurrence — see
        TripViewSet.for_vehicle. Without that, a missed nightly run would read
        at the gate as "this vehicle was never authorized"."""
        today = schedule_engine.today_local()
        self.make_schedule(
            frequency=TripSchedule.Frequency.DAILY, start_date=today, end_date=today
        )
        self.assertEqual(Trip.objects.count(), 0)

        response = self.as_user(self.admin).get(
            "/api/trips/for-vehicle/", {"vehicle_id": str(self.vehicle.id)}
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.assertIsNotNone(response.data["trip"])
        self.assertEqual(response.data["trip"]["destination"], "Gulberg")


class DisplacingRecurringTripsTests(TenantAPITestCase):
    """What happens when a one-off plan wants a vehicle a recurring trip holds.

    The rule: refused by default, with the facts — which series, which date,
    and whether the vehicle or the driver is taken — and displaceable only on
    an explicit second request. Before this, a one-off was accepted silently
    and the series lost that day with nobody told.
    """

    def setUp(self):
        super().setUp()
        self.admin = self.make_user("incharge")
        self.vehicle = Vehicle.objects.create(
            registration_number="DSP-1111", company="Head Office", make="Toyota", model="Coaster",
            year=2022, colour="White", fuel_type=Vehicle.FuelType.DIESEL,
            expected_fuel_average_kmpl=8, current_odometer=10000,
        )
        self.other_vehicle = Vehicle.objects.create(
            registration_number="DSP-2222", company="Head Office", make="Honda", model="Civic",
            year=2023, colour="Black", fuel_type=Vehicle.FuelType.PETROL,
            expected_fuel_average_kmpl=12, current_odometer=2000,
        )
        self.driver = Driver.objects.create(
            name="Shuttle Driver", company_id_code="DSP-EMP-1", cnic="12345-1111111-1", mobile="0300-1111111",
            licence_number="LHR-801", licence_category="HTV", licence_expiry="2030-01-01", department="Admin",
        )
        self.other_driver = Driver.objects.create(
            name="Relief Driver", company_id_code="DSP-EMP-2", cnic="12345-2222222-2", mobile="0300-2222222",
            licence_number="LHR-802", licence_category="LTV", licence_expiry="2030-01-01", department="Admin",
        )
        # Runs every day, so "tomorrow" is always an occurrence whenever this
        # suite happens to run.
        self.today = schedule_engine.today_local()
        self.tomorrow = self.today + timedelta(days=1)
        self.schedule = TripSchedule.objects.create(
            name="Morning staff shuttle",
            vehicle=self.vehicle,
            driver=self.driver,
            purpose="Staff transport",
            destination="Gulberg",
            requested_by="HR",
            department="Admin",
            departure_time=dt_time(8, 0),
            frequency=TripSchedule.Frequency.DAILY,
            start_date=self.today,
            end_date=self.today + timedelta(days=30),
            created_by=self.admin,
        )

    def one_off(self, day, **overrides):
        payload = {
            "vehicleId": str(self.vehicle.id),
            "driverId": str(self.other_driver.id),
            "purpose": "Client visit",
            "destination": "Karachi",
            "requestedBy": "Sales",
            "department": "Sales",
            "plannedOutTime": schedule_engine.local_datetime(day, dt_time(14, 0)).isoformat(),
        }
        payload.update(overrides)
        return payload

    def test_a_one_off_on_a_recurring_date_is_refused_with_the_facts(self):
        response = self.as_user(self.admin).post(
            "/api/trips/", self.one_off(self.tomorrow), format="json"
        )
        self.assertEqual(response.status_code, 400, response.data)
        self.assertIn("Morning staff shuttle", str(response.data["detail"]))
        self.assertIn("08:00", str(response.data["detail"]))
        blocker = response.data["blocking_schedules"][0]
        self.assertEqual(blocker["name"], "Morning staff shuttle")
        self.assertEqual(blocker["which"], "vehicle")
        # DRF stringifies everything inside an error payload, so the date
        # reaches the client in ISO form.
        self.assertEqual(str(blocker["date"]), self.tomorrow.isoformat())
        # Nothing was written by the refusal.
        self.assertEqual(Trip.objects.count(), 0)
        self.assertEqual(TripScheduleException.objects.count(), 0)

    def test_the_driver_being_the_one_committed_is_named_as_such(self):
        response = self.as_user(self.admin).post(
            "/api/trips/",
            self.one_off(
                self.tomorrow, vehicleId=str(self.other_vehicle.id), driverId=str(self.driver.id)
            ),
            format="json",
        )
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.data["blocking_schedules"][0]["which"], "driver")
        self.assertIn("driver", str(response.data["detail"]))

    def test_displacing_skips_that_date_and_records_who_did_it(self):
        response = self.as_user(self.admin).post(
            "/api/trips/", self.one_off(self.tomorrow, displaceSchedules=True), format="json"
        )
        self.assertEqual(response.status_code, 201, response.data)

        exception = TripScheduleException.objects.get(schedule=self.schedule, date=self.tomorrow)
        # SKIPPED, not CONFLICT: this was a decision, and it is attributed.
        self.assertEqual(exception.action, TripScheduleException.Action.SKIPPED)
        self.assertIn(response.data["trip_number"], exception.reason)
        self.assertEqual(exception.created_by_id, self.admin.id)
        # And the series genuinely stops running that day.
        self.assertNotIn(
            self.tomorrow,
            schedule_engine.occurrence_dates(self.schedule, self.tomorrow, self.tomorrow),
        )

    def test_displacing_leaves_an_audit_entry(self):
        before = AuditLogEntry.objects.count()
        self.as_user(self.admin).post(
            "/api/trips/", self.one_off(self.tomorrow, displaceSchedules=True), format="json"
        )
        self.assertEqual(AuditLogEntry.objects.count(), before + 1)
        entry = AuditLogEntry.objects.order_by("-timestamp").first()
        self.assertIn("Recurring trip displaced", entry.transaction)
        self.assertIn("Morning staff shuttle", entry.previous_value)

    def test_displacing_cancels_a_plan_already_stamped_out(self):
        """The date having been materialized or not is an implementation
        detail — displacing must behave the same either way."""
        trip = schedule_engine.materialize_one(self.schedule, self.tomorrow)
        response = self.as_user(self.admin).post(
            "/api/trips/", self.one_off(self.tomorrow, displaceSchedules=True), format="json"
        )
        self.assertEqual(response.status_code, 201, response.data)
        trip.refresh_from_db()
        self.assertEqual(trip.status, Trip.Status.CANCELLED)
        self.assertIn(response.data["trip_number"], trip.cancel_reason)

    def test_a_materialized_occurrence_is_refused_the_same_way_before_displacing(self):
        schedule_engine.materialize_one(self.schedule, self.tomorrow)
        response = self.as_user(self.admin).post(
            "/api/trips/", self.one_off(self.tomorrow), format="json"
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("Morning staff shuttle", str(response.data["detail"]))

    def test_a_date_the_series_does_not_run_needs_no_displacing(self):
        TripScheduleException.objects.create(
            schedule=self.schedule, date=self.tomorrow,
            action=TripScheduleException.Action.SKIPPED, reason="Public holiday",
        )
        response = self.as_user(self.admin).post(
            "/api/trips/", self.one_off(self.tomorrow), format="json"
        )
        self.assertEqual(response.status_code, 201, response.data)

    def test_two_one_off_plans_still_collide_outright(self):
        """Displacing is only ever about recurring commitments. Two people who
        planned two different things are not ours to overrule, so the flag
        does not help here."""
        self.schedule.is_active = False
        self.schedule.save(update_fields=["is_active"])
        client = self.as_user(self.admin)
        first = client.post("/api/trips/", self.one_off(self.tomorrow), format="json")
        self.assertEqual(first.status_code, 201, first.data)
        second = client.post(
            "/api/trips/",
            self.one_off(self.tomorrow, driverId=str(self.driver.id), displaceSchedules=True),
            format="json",
        )
        self.assertEqual(second.status_code, 400)
        self.assertIn("already has a planned trip", str(second.data))

    def test_editing_a_plan_onto_a_recurring_date_is_refused_too(self):
        client = self.as_user(self.admin)
        free_day = self.today + timedelta(days=40)  # past the schedule's end date
        trip_id = client.post("/api/trips/", self.one_off(free_day), format="json").data["id"]
        response = client.patch(
            f"/api/trips/{trip_id}/",
            {"plannedOutTime": schedule_engine.local_datetime(self.tomorrow, dt_time(14, 0)).isoformat()},
            format="json",
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("Morning staff shuttle", str(response.data["detail"]))

    def test_an_inactive_schedule_blocks_nothing(self):
        self.schedule.is_active = False
        self.schedule.save(update_fields=["is_active"])
        response = self.as_user(self.admin).post(
            "/api/trips/", self.one_off(self.tomorrow), format="json"
        )
        self.assertEqual(response.status_code, 201, response.data)

    def test_the_calendar_flags_an_occurrence_that_will_not_run(self):
        """The defect this closes: the calendar used to show both the one-off
        and the occurrence it had already displaced, promising a trip that
        could never happen."""
        self.as_user(self.admin).post(
            "/api/trips/", self.one_off(self.tomorrow, displaceSchedules=False), format="json"
        )
        # Take the vehicle with a plan the series cannot see, the old way:
        # a trip on a date the series runs, created directly.
        Trip.objects.create(
            vehicle=self.vehicle, driver=self.other_driver, purpose="Client visit",
            destination="Karachi", requested_by="Sales", department="Sales",
            status=Trip.Status.PLANNED,
            planned_out_time=schedule_engine.local_datetime(self.tomorrow, dt_time(14, 0)),
        )
        response = self.as_user(self.admin).get(
            "/api/trips/calendar/",
            {"from": self.tomorrow.isoformat(), "to": self.tomorrow.isoformat()},
        )
        self.assertEqual(response.status_code, 200, response.data)
        occurrence = next(
            entry for entry in response.data["entries"] if entry["source"] == "schedule"
        )
        self.assertEqual(occurrence["blocked_by"], "vehicle")


class DriverSubstitutionTests(TenantAPITestCase):
    """A guard letting a driver through who is not the one the trip named.

    This exists because the Transport Incharge is not always reachable and the
    assigned driver is not always well. The old behaviour — refuse, start over,
    ask someone to re-plan — meant a vehicle that was needed sat at the gate.
    So the exit is allowed, but only on the guard's explicit confirmation, and
    it always leaves a trace: the trip records who was replaced, and an alert
    goes to the dashboard naming the guard who allowed it.

    The thing these tests are really protecting is that the confirmation flag
    is the ONLY thing that opens the door, and that nothing it opens is silent.
    """

    def setUp(self):
        super().setUp()
        self.admin = self.make_user("sub-incharge")
        self.vehicle = Vehicle.objects.create(
            registration_number="LEB-9001", company="Head Office", make="Toyota", model="Hilux",
            year=2022, colour="White", fuel_type=Vehicle.FuelType.DIESEL,
            expected_fuel_average_kmpl=10, current_odometer=50000,
        )
        self.assigned = Driver.objects.create(
            name="Ali Raza", company_id_code="SUB-CODE-1", cnic="12345-1234567-1", mobile="0300-1111111",
            licence_number="LHR-101", licence_category="LTV", licence_expiry="2030-01-01", department="Sales",
        )
        self.substitute = Driver.objects.create(
            name="Bilal Khan", company_id_code="SUB-CODE-2", cnic="12345-1234567-2", mobile="0300-2222222",
            licence_number="LHR-102", licence_category="LTV", licence_expiry="2030-01-01", department="Sales",
        )
        self.guard = Guard.objects.create(
            guard_id="G-77", name="Imran Shah", company_id_code="SUB-GUARD-1",
            cnic="12345-1234567-9", mobile="0300-9999999", guard_type="Security",
        )
        self.trip = Trip.objects.create(
            vehicle=self.vehicle, driver=self.assigned, purpose="Client visit", destination="Shah Alam",
            requested_by="Accounts", department="Sales", planned_out_time=timezone.now(),
            status=Trip.Status.PLANNED, created_by=self.admin,
        )

    def gate_out(self, driver, **extra):
        payload = {
            "vehicleId": str(self.vehicle.id),
            "driverId": str(driver.id),
            "guardId": str(self.guard.id),
            "odometerOut": 50100,
        }
        payload.update(extra)
        return self.as_user(self.admin).post("/api/trips/gate-out/", payload, format="json")

    def gate_in(self, **extra):
        payload = {"odometerIn": 50200, "returnCondition": "ok"}
        payload.update(extra)
        return self.as_user(self.admin).post(
            f"/api/vehicles/{self.vehicle.id}/gate-in/", payload, format="json"
        )

    # --- exit -------------------------------------------------------------

    def test_a_different_driver_is_still_refused_without_confirmation(self):
        """The default is unchanged: no flag, no exit. This is the guard rail
        the whole feature rests on, so it is asserted first."""
        response = self.gate_out(self.substitute)
        self.assertEqual(response.status_code, 400)
        self.assertIn("assigned to", str(response.data))
        self.trip.refresh_from_db()
        self.assertEqual(self.trip.status, Trip.Status.PLANNED)
        self.assertEqual(Alert.objects.count(), 0)

    def test_a_confirmed_substitution_lets_the_vehicle_out(self):
        response = self.gate_out(self.substitute, driverSubstitutionConfirmed=True)
        self.assertEqual(response.status_code, 200, response.data)
        self.trip.refresh_from_db()
        # The substitute becomes the trip's driver, so every km, fuel entry and
        # report downstream credits the person who actually drove.
        self.assertEqual(self.trip.driver_id, self.substitute.id)
        self.assertEqual(self.trip.assigned_driver_id, self.assigned.id)
        self.assertEqual(self.trip.status, Trip.Status.OPEN)

    def test_a_confirmed_substitution_raises_a_dashboard_alert(self):
        self.gate_out(self.substitute, driverSubstitutionConfirmed=True)
        alert = Alert.objects.get()
        self.assertEqual(alert.type, Alert.AlertType.GATE_EXCEPTION)
        self.assertEqual(alert.severity, Alert.Severity.WARNING)
        self.assertEqual(alert.vehicle_id, self.vehicle.id)
        # Everyone who matters is named: the vehicle, both drivers, the guard.
        self.assertIn("Bilal Khan", alert.message)
        self.assertIn("Ali Raza", alert.message)
        self.assertIn("Imran Shah", alert.message)
        self.assertIn("LEB-9001", alert.message)

    def test_an_ordinary_exit_raises_no_alert(self):
        response = self.gate_out(self.assigned)
        self.assertEqual(response.status_code, 200, response.data)
        self.trip.refresh_from_db()
        self.assertIsNone(self.trip.assigned_driver_id)
        self.assertEqual(Alert.objects.count(), 0)

    def test_an_inactive_driver_cannot_be_substituted_in(self):
        self.substitute.status = Driver.Status.INACTIVE
        self.substitute.save(update_fields=["status"])
        response = self.gate_out(self.substitute, driverSubstitutionConfirmed=True)
        self.assertEqual(response.status_code, 400)
        self.assertIn("not an active driver", str(response.data))

    def test_a_driver_already_out_cannot_be_substituted_in(self):
        """The guard at this gate has no way of knowing the substitute left
        another gate an hour ago, so the API has to be the one that knows."""
        other_vehicle = Vehicle.objects.create(
            registration_number="LEB-9002", company="Head Office", make="Honda", model="Civic",
            year=2023, colour="Black", fuel_type=Vehicle.FuelType.PETROL,
            expected_fuel_average_kmpl=12, current_odometer=1000,
        )
        Trip.objects.create(
            vehicle=other_vehicle, driver=self.substitute, purpose="Other", destination="Other",
            requested_by="Accounts", department="Sales", planned_out_time=timezone.now(),
            status=Trip.Status.OPEN, created_by=self.admin,
        )
        response = self.gate_out(self.substitute, driverSubstitutionConfirmed=True)
        self.assertEqual(response.status_code, 400)
        self.assertIn("already out", str(response.data))

    # --- entry ------------------------------------------------------------

    def test_the_entry_gate_can_look_up_who_took_the_vehicle(self):
        self.gate_out(self.substitute, driverSubstitutionConfirmed=True)
        response = self.as_user(self.admin).get(
            f"/api/trips/open-for-vehicle/?vehicle_id={self.vehicle.id}"
        )
        self.assertEqual(response.status_code, 200, response.data)
        # The substitute, not the originally assigned driver: this is the name
        # the entry gate compares the returning driver against.
        self.assertEqual(response.data["trip"]["driver_name"], "Bilal Khan")

    def test_open_for_vehicle_is_null_for_a_vehicle_that_is_in(self):
        response = self.as_user(self.admin).get(
            f"/api/trips/open-for-vehicle/?vehicle_id={self.vehicle.id}"
        )
        self.assertEqual(response.status_code, 200)
        self.assertIsNone(response.data["trip"])

    def test_a_different_driver_returning_is_refused_without_confirmation(self):
        self.gate_out(self.assigned)
        response = self.gate_in(driverId=str(self.substitute.id), guardId=str(self.guard.id))
        self.assertEqual(response.status_code, 400)
        self.assertIn("left with", str(response.data))
        self.trip.refresh_from_db()
        self.assertEqual(self.trip.status, Trip.Status.OPEN)

    def test_a_confirmed_different_driver_may_return_the_vehicle(self):
        self.gate_out(self.assigned)
        response = self.gate_in(
            driverId=str(self.substitute.id),
            guardId=str(self.guard.id),
            driverSubstitutionConfirmed=True,
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.trip.refresh_from_db()
        self.assertEqual(self.trip.status, Trip.Status.COMPLETED)
        self.assertEqual(self.trip.returned_driver_id, self.substitute.id)
        # The trip still belongs to whoever drove it out.
        self.assertEqual(self.trip.driver_id, self.assigned.id)
        alert = Alert.objects.get()
        self.assertIn("returned", alert.message)
        self.assertIn("Imran Shah", alert.message)

    def test_the_same_driver_returning_is_unremarkable(self):
        self.gate_out(self.assigned)
        response = self.gate_in(driverId=str(self.assigned.id), guardId=str(self.guard.id))
        self.assertEqual(response.status_code, 200, response.data)
        self.trip.refresh_from_db()
        self.assertIsNone(self.trip.returned_driver_id)
        self.assertEqual(Alert.objects.count(), 0)

    def test_entry_without_a_driver_still_works(self):
        """The admin app's own Gate-In screen has no card scanner and sends no
        driver. That must keep working, or resolving a stuck trip from the desk
        becomes impossible."""
        self.gate_out(self.assigned)
        response = self.gate_in()
        self.assertEqual(response.status_code, 200, response.data)


class TripStopTests(TenantAPITestCase):
    """Stops on a trip's itinerary, added before departure or after it.

    The point of this feature is the "after it" case: a trip cannot be edited
    once the vehicle has left (TripViewSet.update refuses it), which used to
    mean an extra pickup asked for mid-trip either went unrecorded or forced a
    cancel-and-re-plan of a journey already under way. Stops have their own
    window, and only stops do — the rest of the trip stays locked.
    """

    def setUp(self):
        super().setUp()
        self.admin = self.make_user("stops-incharge")
        self.vehicle = Vehicle.objects.create(
            registration_number="LEC-3001", company="Head Office", make="Toyota", model="Hilux",
            year=2022, colour="White", fuel_type=Vehicle.FuelType.DIESEL,
            expected_fuel_average_kmpl=10, current_odometer=50000,
        )
        self.driver = Driver.objects.create(
            name="Ali Raza", company_id_code="STOP-CODE-1", cnic="12345-1234567-1", mobile="0300-1111111",
            licence_number="LHR-201", licence_category="LTV", licence_expiry="2030-01-01", department="Sales",
        )
        self.trip = Trip.objects.create(
            vehicle=self.vehicle, driver=self.driver, purpose="Client visit", destination="Shah Alam",
            requested_by="Accounts", department="Sales", planned_out_time=timezone.now(),
            status=Trip.Status.PLANNED, created_by=self.admin,
        )

    def add_stop(self, **payload):
        return self.as_user(self.admin).post(
            f"/api/trips/{self.trip.id}/stops/", payload, format="json"
        )

    def test_a_stop_can_be_added_to_a_planned_trip(self):
        response = self.add_stop(name="Gulberg warehouse", note="Collect two pallets")
        self.assertEqual(response.status_code, 201, response.data)
        stop = self.trip.stops.get()
        self.assertEqual(stop.name, "Gulberg warehouse")
        self.assertEqual(stop.note, "Collect two pallets")
        self.assertEqual(stop.created_by_id, self.admin.id)

    def test_a_stop_can_be_added_after_the_vehicle_has_left(self):
        """The whole reason this exists. The trip itself is uneditable here."""
        self.trip.status = Trip.Status.OPEN
        self.trip.out_time = timezone.now()
        self.trip.save(update_fields=["status", "out_time"])

        response = self.add_stop(name="Model Town pickup")
        self.assertEqual(response.status_code, 201, response.data)

        # ...while the trip itself still refuses to be edited at all.
        edit = self.as_user(self.admin).patch(
            f"/api/trips/{self.trip.id}/", {"destination": "Somewhere else"}, format="json"
        )
        self.assertEqual(edit.status_code, 400)
        self.assertIn("already left the gate", str(edit.data))

    def test_a_stop_added_after_departure_is_marked_as_such(self):
        self.trip.status = Trip.Status.OPEN
        self.trip.out_time = timezone.now() - timedelta(hours=1)
        self.trip.save(update_fields=["status", "out_time"])
        response = self.add_stop(name="Model Town pickup")
        self.assertTrue(response.data[0]["added_after_departure"])

    def test_a_stop_planned_before_departure_is_not_marked(self):
        response = self.add_stop(name="Gulberg warehouse")
        self.assertFalse(response.data[0]["added_after_departure"])

    def test_adding_a_stop_mid_trip_is_audited(self):
        """A trip that has left was authorized as it stood, so extending it
        afterwards leaves a line in the audit log. Planning one does not."""
        self.add_stop(name="Planned from the start")
        self.assertEqual(AuditLogEntry.objects.count(), 0)

        self.trip.status = Trip.Status.OPEN
        self.trip.out_time = timezone.now()
        self.trip.save(update_fields=["status", "out_time"])
        self.add_stop(name="Asked for later")

        entry = AuditLogEntry.objects.get()
        self.assertIn(self.trip.trip_number, entry.transaction)
        self.assertIn("Asked for later", entry.new_value)

    def test_a_finished_trip_is_closed_to_stops(self):
        self.trip.status = Trip.Status.COMPLETED
        self.trip.save(update_fields=["status"])
        response = self.add_stop(name="Too late")
        self.assertEqual(response.status_code, 400)
        self.assertIn("no longer change", str(response.data))

    def test_a_cancelled_trip_is_closed_to_stops(self):
        self.trip.status = Trip.Status.CANCELLED
        self.trip.save(update_fields=["status"])
        self.assertEqual(self.add_stop(name="Too late").status_code, 400)

    def test_stops_are_numbered_in_the_order_they_arrive(self):
        for name in ("First", "Second", "Third"):
            self.assertEqual(self.add_stop(name=name).status_code, 201)
        self.assertEqual(
            [s.name for s in self.trip.stops.all()], ["First", "Second", "Third"]
        )
        self.assertEqual([s.position for s in self.trip.stops.all()], [0, 1, 2])

    def test_a_caller_cannot_choose_its_own_position(self):
        """Position is assigned server-side on create, so two people adding a
        stop at once cannot both claim the same number."""
        self.add_stop(name="First")
        response = self.add_stop(name="Jumping the queue", position=0)
        self.assertEqual(response.status_code, 201, response.data)
        self.assertEqual(response.data[0]["position"], 1)

    def test_several_stops_can_be_added_in_one_call(self):
        response = self.as_user(self.admin).post(
            f"/api/trips/{self.trip.id}/stops/",
            [{"name": "One"}, {"name": "Two"}],
            format="json",
        )
        self.assertEqual(response.status_code, 201, response.data)
        self.assertEqual(self.trip.stops.count(), 2)

    def test_a_trip_can_be_planned_with_its_stops_in_one_request(self):
        """So the Plan Trip dialog cannot leave a trip behind with half an
        itinerary if a second call fails."""
        payload = {
            "vehicleId": str(self.vehicle.id),
            "driverId": str(self.driver.id),
            "purpose": "Delivery run",
            "destination": "Gulberg",
            "requestedBy": "Accounts",
            "department": "Sales",
            "plannedOutTime": (timezone.now() + timedelta(days=1)).isoformat(),
            "stops": [{"name": "Warehouse", "note": "Load first"}, {"name": "Depot"}],
        }
        response = self.as_user(self.admin).post("/api/trips/", payload, format="json")
        self.assertEqual(response.status_code, 201, response.data)
        self.assertEqual([s["name"] for s in response.data["stops"]], ["Warehouse", "Depot"])

    def test_editing_a_plan_leaves_its_stops_alone(self):
        """A PATCH that omits stops is not a request to clear the itinerary."""
        self.add_stop(name="Gulberg warehouse")
        response = self.as_user(self.admin).patch(
            f"/api/trips/{self.trip.id}/", {"destination": "Karachi"}, format="json"
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(self.trip.stops.count(), 1)

    def test_a_stop_can_be_renamed(self):
        self.add_stop(name="First")
        second = self.add_stop(name="Second").data[0]
        response = self.as_user(self.admin).patch(
            f"/api/trips/{self.trip.id}/stops/{second['id']}/",
            {"name": "Second, renamed"},
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(response.data["name"], "Second, renamed")
        # Renaming does not move it.
        self.assertEqual([s.name for s in self.trip.stops.all()], ["First", "Second, renamed"])

    def test_the_itinerary_can_be_reordered_wholesale(self):
        first = self.add_stop(name="First").data[0]
        second = self.add_stop(name="Second").data[0]
        third = self.add_stop(name="Third").data[0]
        response = self.as_user(self.admin).post(
            f"/api/trips/{self.trip.id}/stops-order/",
            {"stopIds": [third["id"], first["id"], second["id"]]},
            format="json",
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual([s.name for s in self.trip.stops.all()], ["Third", "First", "Second"])
        # Positions are rewritten from zero, never left with gaps or ties.
        self.assertEqual([s.position for s in self.trip.stops.all()], [0, 1, 2])

    def test_a_partial_reorder_is_refused(self):
        """Omitting a stop would leave it wherever it happened to be, which is
        how an itinerary ends up in an order nobody chose."""
        first = self.add_stop(name="First").data[0]
        self.add_stop(name="Second")
        response = self.as_user(self.admin).post(
            f"/api/trips/{self.trip.id}/stops-order/", {"stopIds": [first["id"]]}, format="json"
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("exactly once", str(response.data))

    def test_a_reorder_cannot_smuggle_in_another_trips_stop(self):
        other = Trip.objects.create(
            vehicle=self.vehicle, driver=self.driver, purpose="Other", destination="Other",
            requested_by="Accounts", department="Sales", planned_out_time=timezone.now(),
            status=Trip.Status.PLANNED, created_by=self.admin,
        )
        theirs = TripStop.objects.create(trip=other, position=0, name="Theirs")
        self.add_stop(name="Mine")
        response = self.as_user(self.admin).post(
            f"/api/trips/{self.trip.id}/stops-order/", {"stopIds": [str(theirs.id)]}, format="json"
        )
        self.assertEqual(response.status_code, 400)
        theirs.refresh_from_db()
        self.assertEqual(theirs.trip_id, other.id)

    def test_a_stop_can_be_removed(self):
        stop = self.add_stop(name="Dropped").data[0]
        response = self.as_user(self.admin).delete(f"/api/trips/{self.trip.id}/stops/{stop['id']}/")
        self.assertEqual(response.status_code, 204)
        self.assertEqual(self.trip.stops.count(), 0)

    def test_a_stop_from_another_trip_cannot_be_touched_through_this_one(self):
        other = Trip.objects.create(
            vehicle=self.vehicle, driver=self.driver, purpose="Other", destination="Other",
            requested_by="Accounts", department="Sales", planned_out_time=timezone.now(),
            status=Trip.Status.PLANNED, created_by=self.admin,
        )
        stop = TripStop.objects.create(trip=other, position=0, name="Theirs")
        response = self.as_user(self.admin).delete(f"/api/trips/{self.trip.id}/stops/{stop.id}/")
        self.assertEqual(response.status_code, 404)
        self.assertTrue(TripStop.objects.filter(pk=stop.pk).exists())

    def test_stops_are_read_back_on_the_trip_itself(self):
        """Nesting is the read path, so anyone who may read a trip sees its
        stops without needing trips.edit."""
        self.add_stop(name="Gulberg warehouse", note="Two pallets")
        response = self.as_user(self.admin).get(f"/api/trips/{self.trip.id}/")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data["stops"][0]["name"], "Gulberg warehouse")
        self.assertEqual(response.data["stops"][0]["added_by_name"], self.admin.name)

    def test_listing_trips_does_not_cost_a_query_per_stop(self):
        """Stops are nested on every trip read, so without prefetching the
        list would fire a query per stop. Prefetching costs a fixed couple of
        queries; what matters is that the count does not grow with the
        itinerary, so this measures one stop against five.
        """
        client = self.as_user(self.admin)
        self.add_stop(name="One")
        client.get("/api/trips/")  # warm anything cached per-connection

        with CaptureQueriesContext(connection) as one_stop:
            client.get("/api/trips/")

        for name in ("Two", "Three", "Four", "Five"):
            self.assertEqual(self.add_stop(name=name).status_code, 201)

        with CaptureQueriesContext(connection) as five_stops:
            response = client.get("/api/trips/")
        # The stops really are in the response — otherwise this would pass by
        # measuring a payload with nothing in it.
        self.assertEqual(len(response.data["results"][0]["stops"]), 5)
        self.assertEqual(len(five_stops), len(one_stop))
