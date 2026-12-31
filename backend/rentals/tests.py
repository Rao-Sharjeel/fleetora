from datetime import date, timedelta
from decimal import Decimal

from accounts.models import Permission, User
from common.testing import TenantAPITestCase
from fleet.schedules import today_local
from rentals.models import VehicleRental


class RentalTestCase(TenantAPITestCase):
    def setUp(self):
        super().setUp()
        self.admin = self.make_user("rentadmin")

    def staff(self, username, direct=()):
        user = self.make_user(username, user_type=User.UserType.STAFF)
        user.direct_permissions.set(Permission.objects.filter(codename__in=direct))
        return user

    def payload(self, **overrides):
        body = {
            "basis": "daily",
            "vendor": "Rahat Rent A Car",
            "registrationNumber": "LEA-4211",
            "withDriver": True,
            "purpose": "Staff pick & drop",
            "rate": "4500.00",
            "startDate": str(today_local() - timedelta(days=6)),
        }
        body.update(overrides)
        return body

    def post(self, **overrides):
        return self.as_user(self.admin).post("/api/rentals/", self.payload(**overrides), format="json")


class RecordingARentalTests(RentalTestCase):
    """Recording a hired-in vehicle, in both the shapes the office uses.

    The whole point of one table with a `basis` is that a one-off run whose
    rent was agreed once and a standing per-day hire are the same record. The
    tests below pin the two places they genuinely diverge: what `status` a new
    row lands on, and what `totalAmount` means.
    """

    def test_a_daily_hire_is_recorded_and_stays_active(self):
        response = self.post()
        self.assertEqual(response.status_code, 201, response.data)
        self.assertEqual(response.data["status"], "active")
        self.assertTrue(response.data["rental_number"].startswith("RNT-"))

    def test_a_whole_trip_rental_is_recorded_as_already_completed(self):
        # Keyed in after the run — there is nothing left to happen to it, so
        # leaving it open would put a row on the screen nobody ever closes.
        response = self.post(basis="trip", rate="18000.00", destination="Islamabad")
        self.assertEqual(response.status_code, 201, response.data)
        self.assertEqual(response.data["status"], "completed")

    def test_a_whole_trip_total_is_the_rent_itself_not_a_day_count(self):
        response = self.post(basis="trip", rate="18000.00")
        self.assertEqual(Decimal(response.data["total_amount"]), Decimal("18000.00"))
        self.assertEqual(response.data["billable_days"], 0)

    def test_a_daily_total_is_the_rate_times_the_days_it_has_run(self):
        # Started 6 days ago, runs every day, so today is the 7th.
        response = self.post()
        self.assertEqual(response.data["billable_days"], 7)
        self.assertEqual(Decimal(response.data["total_amount"]), Decimal("31500.00"))

    def test_operating_weekdays_narrow_the_days_charged(self):
        monday = today_local() - timedelta(days=today_local().weekday())
        response = self.post(
            startDate=str(monday), endDate=str(monday + timedelta(days=6)), operatingWeekdays=[0, 1, 2, 3, 4]
        )
        self.assertEqual(response.status_code, 201, response.data)
        self.assertEqual(response.data["billable_days"], 5)

    def test_only_seven_fields_are_required(self):
        # Everything optional stays optional — a form that demands more than
        # the hire company's WhatsApp message is a form left empty.
        response = self.as_user(self.admin).post(
            "/api/rentals/",
            {
                "basis": "trip",
                "vendor": "Rahat Rent A Car",
                "registrationNumber": "LEA-4211",
                "withDriver": False,
                "purpose": "Staff pick & drop",
                "rate": "18000.00",
                "startDate": str(today_local()),
            },
            format="json",
        )
        self.assertEqual(response.status_code, 201, response.data)

    def test_purpose_defaults_to_staff_pick_and_drop(self):
        rental = VehicleRental.objects.create(
            basis=VehicleRental.Basis.TRIP,
            vendor="Rahat",
            registration_number="LEA-1",
            with_driver=True,
            rate=Decimal("18000"),
            start_date=today_local(),
        )
        self.assertEqual(rental.purpose, "Staff pick & drop")

    def test_a_rental_without_a_driver_needs_no_driver_at_all(self):
        # Self-drive is often taken by whoever is free that morning. Naming
        # nobody has to be allowed, or the record never gets made.
        response = self.post(withDriver=False)
        self.assertEqual(response.status_code, 201, response.data)
        self.assertIsNone(response.data["driver_id"])


class RentalValidationTests(RentalTestCase):
    def test_a_hire_cannot_end_before_it_starts(self):
        response = self.post(startDate=str(today_local()), endDate=str(today_local() - timedelta(days=1)))
        self.assertEqual(response.status_code, 400)
        self.assertIn("end_date", response.data)

    def test_rent_must_be_more_than_zero(self):
        response = self.post(rate="0")
        self.assertEqual(response.status_code, 400)
        self.assertIn("rate", response.data)

    def test_a_whole_trip_rental_rejects_a_weekly_pattern(self):
        # A one-off run has no recurrence; keeping the field would make its
        # day count mean something it doesn't.
        response = self.post(basis="trip", operatingWeekdays=[0, 1])
        self.assertEqual(response.status_code, 400)
        self.assertIn("operating_weekdays", response.data)

    def test_weekdays_outside_monday_to_sunday_are_refused(self):
        response = self.post(operatingWeekdays=[0, 9])
        self.assertEqual(response.status_code, 400)


class ClosingARentalTests(RentalTestCase):
    def test_closing_an_open_ended_hire_stops_the_clock(self):
        rental = VehicleRental.objects.create(
            basis=VehicleRental.Basis.DAILY,
            vendor="Rahat",
            registration_number="LEA-1",
            with_driver=True,
            rate=Decimal("4500"),
            start_date=today_local() - timedelta(days=3),
        )
        response = self.as_user(self.admin).post(
            f"/api/rentals/{rental.id}/close/", {"reason": "Own van back from workshop"}, format="json"
        )
        self.assertEqual(response.status_code, 200, response.data)
        rental.refresh_from_db()
        self.assertEqual(rental.status, VehicleRental.Status.COMPLETED)
        # Without an end date the day count — and so the total — would keep
        # growing after the hire was over.
        self.assertEqual(rental.end_date, today_local())
        self.assertEqual(rental.closed_reason, "Own van back from workshop")

    def test_a_closed_rental_cannot_be_closed_again(self):
        rental_id = self.post().data["id"]
        self.as_user(self.admin).post(f"/api/rentals/{rental_id}/close/", {}, format="json")
        response = self.as_user(self.admin).post(f"/api/rentals/{rental_id}/close/", {}, format="json")
        self.assertEqual(response.status_code, 409)

    def test_a_rental_that_never_ran_is_cancelled_not_deleted(self):
        rental_id = self.post().data["id"]
        response = self.as_user(self.admin).post(
            f"/api/rentals/{rental_id}/cancel/", {"reason": "Vendor had no van"}, format="json"
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(response.data["status"], "cancelled")

    def test_status_cannot_be_written_directly(self):
        rental_id = self.post().data["id"]
        response = self.as_user(self.admin).patch(
            f"/api/rentals/{rental_id}/", {"status": "completed"}, format="json"
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data["status"], "active")


class RentalAccessTests(RentalTestCase):
    def test_a_user_without_the_permission_cannot_see_rentals(self):
        response = self.as_user(self.staff("nobody", ["trips.view"])).get("/api/rentals/")
        self.assertEqual(response.status_code, 403)

    def test_viewing_does_not_allow_recording(self):
        viewer = self.staff("viewer", ["rentals.view"])
        self.assertEqual(self.as_user(viewer).get("/api/rentals/").status_code, 200)
        response = self.as_user(viewer).post("/api/rentals/", self.payload(), format="json")
        self.assertEqual(response.status_code, 403)

    def test_reports_can_read_rentals_without_its_own_permission(self):
        # Rental cost belongs in the transport cost total, so the Reports
        # screen has to be able to load it.
        response = self.as_user(self.staff("analyst", ["reports.view"])).get("/api/rentals/")
        self.assertEqual(response.status_code, 200)


class DailyRentalHelpers(RentalTestCase):
    """Fixtures for the per-day hire the cost and day-exception tests work
    on. No tests of its own, so a sibling class can take the helpers without
    inheriting — and re-running — somebody else's assertions."""

    def make(self, **fields):
        body = {
            "basis": VehicleRental.Basis.DAILY,
            "vendor": "Rahat",
            "registration_number": "LEA-1",
            "with_driver": True,
            "rate": Decimal("1000"),
            "start_date": date(2026, 6, 1),
        }
        body.update(fields)
        return VehicleRental.objects.create(**body)

    def mark(self, rental, day, action, **extra):
        return self.as_user(self.admin).post(
            f"/api/rentals/{rental.id}/exceptions/", {"date": str(day), "action": action, **extra}, format="json"
        )

    def days(self, rental):
        response = self.as_user(self.admin).get(f"/api/rentals/{rental.id}/")
        return Decimal(response.data["billable_days"])

    def cost(self, start="2026-06-01", end="2026-06-30"):
        return self.as_user(self.admin).get(f"/api/rentals/cost/?from={start}&to={end}")


class RentalCostTests(DailyRentalHelpers):
    """What hired-in vehicles cost over a reporting window.

    Served from the API rather than worked out on the Reports screen so the
    day rule has one implementation — the day exceptions below then reach
    every figure that quotes a rental cost without changing any of them.
    """

    def test_a_daily_hire_is_charged_only_for_days_inside_the_window(self):
        self.make(start_date=date(2026, 5, 20), end_date=date(2026, 6, 3))
        # 1, 2 and 3 June — the May days belong to May.
        self.assertEqual(Decimal(self.cost().data["total"]), Decimal("3000"))

    def test_a_whole_trip_rent_lands_on_the_day_the_run_started(self):
        self.make(basis=VehicleRental.Basis.TRIP, rate=Decimal("18000"), start_date=date(2026, 6, 14))
        self.assertEqual(Decimal(self.cost().data["total"]), Decimal("18000"))
        # And nothing at all in a window it falls outside.
        self.assertEqual(Decimal(self.cost("2026-07-01", "2026-07-31").data["total"]), Decimal("0"))

    def test_a_cancelled_hire_costs_nothing(self):
        self.make(
            start_date=date(2026, 6, 1), end_date=date(2026, 6, 10), status=VehicleRental.Status.CANCELLED
        )
        self.assertEqual(Decimal(self.cost().data["total"]), Decimal("0"))

    def test_with_and_without_driver_always_add_up_to_the_total(self):
        self.make(start_date=date(2026, 6, 1), end_date=date(2026, 6, 2), with_driver=True)
        self.make(
            start_date=date(2026, 6, 1), end_date=date(2026, 6, 2), with_driver=False, registration_number="LEA-2"
        )
        data = self.cost().data
        self.assertEqual(Decimal(data["with_driver"]) + Decimal(data["without_driver"]), Decimal(data["total"]))
        self.assertEqual(Decimal(data["total"]), Decimal("4000"))

    def test_cost_is_grouped_by_department(self):
        self.make(start_date=date(2026, 6, 1), end_date=date(2026, 6, 2), department="HR")
        self.make(
            start_date=date(2026, 6, 1), end_date=date(2026, 6, 1), department="", registration_number="LEA-2"
        )
        rows = {row["department"]: Decimal(row["amount"]) for row in self.cost().data["by_department"]}
        self.assertEqual(rows["HR"], Decimal("2000"))
        self.assertEqual(rows["Unassigned"], Decimal("1000"))

    def test_the_window_is_required_and_must_make_sense(self):
        self.assertEqual(self.as_user(self.admin).get("/api/rentals/cost/").status_code, 400)
        self.assertEqual(self.cost("2026-06-30", "2026-06-01").status_code, 400)

    def test_reports_can_read_the_cost_without_a_rentals_permission(self):
        response = self.as_user(self.staff("costviewer", ["reports.view"])).get(
            "/api/rentals/cost/?from=2026-06-01&to=2026-06-30"
        )
        self.assertEqual(response.status_code, 200)


class RentalDayExceptionTests(DailyRentalHelpers):
    """Days a per-day hire did not go as its pattern says.

    The operating weekdays are the usage record, so a hire that runs normally
    needs nothing keyed in. These tests pin what each exception does to the
    charge, and that the arithmetic still comes out of one place.
    """

    def make(self, **fields):
        # These work on a hire with a known five-day span, unlike the
        # open-ended one the cost tests use.
        fields.setdefault("end_date", date(2026, 6, 5))
        return super().make(**fields)

    def test_a_hire_that_ran_normally_needs_nothing_keyed_in(self):
        # Five days, five charged, zero rows. This is the whole bargain.
        rental = self.make()
        self.assertEqual(self.days(rental), Decimal("5"))
        self.assertEqual(rental.exceptions.count(), 0)

    def test_a_day_the_vehicle_never_came_is_not_charged(self):
        rental = self.make()
        response = self.mark(rental, date(2026, 6, 3), "not_provided", reason="No van sent")
        self.assertEqual(response.status_code, 201, response.data)
        self.assertEqual(self.days(rental), Decimal("4"))

    def test_a_half_day_is_charged_at_half(self):
        rental = self.make()
        self.mark(rental, date(2026, 6, 3), "half_day")
        self.assertEqual(self.days(rental), Decimal("4.5"))

    def test_a_day_worked_outside_the_pattern_is_added(self):
        # Mon-Fri hire; the 6th is a Saturday it was asked to run.
        rental = self.make(start_date=date(2026, 6, 1), end_date=date(2026, 6, 7), operating_weekdays=[0, 1, 2, 3, 4])
        self.assertEqual(self.days(rental), Decimal("5"))
        self.mark(rental, date(2026, 6, 6), "extra_day", reason="Weekend shift")
        self.assertEqual(self.days(rental), Decimal("6"))

    def test_a_substitute_vehicle_changes_the_plate_not_the_money(self):
        rental = self.make()
        response = self.mark(
            rental, date(2026, 6, 3), "substitute", substituteRegistrationNumber="LEB-7788", reason="Van broke down"
        )
        self.assertEqual(response.status_code, 201, response.data)
        self.assertEqual(self.days(rental), Decimal("5"))
        self.assertEqual(response.data["substitute_registration_number"], "LEB-7788")

    def test_a_plate_is_not_kept_against_a_day_nothing_turned_up(self):
        # Otherwise the row would say a car both did and did not come.
        rental = self.make()
        response = self.mark(rental, date(2026, 6, 3), "not_provided", substituteRegistrationNumber="LEB-7788")
        self.assertEqual(response.data["substitute_registration_number"], "")

    def test_marking_the_same_day_again_corrects_it(self):
        rental = self.make()
        self.mark(rental, date(2026, 6, 3), "not_provided")
        response = self.mark(rental, date(2026, 6, 3), "half_day")
        # A correction, not a conflict — somebody changing their mind should
        # not have to delete a row first.
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(rental.exceptions.count(), 1)
        self.assertEqual(self.days(rental), Decimal("4.5"))

    def test_dropping_an_exception_puts_the_day_back_on_the_pattern(self):
        rental = self.make()
        marked = self.mark(rental, date(2026, 6, 3), "not_provided").data
        response = self.as_user(self.admin).delete(f"/api/rentals/{rental.id}/exceptions/{marked['id']}/")
        self.assertEqual(response.status_code, 204)
        self.assertEqual(self.days(rental), Decimal("5"))

    def test_exceptions_are_read_back_on_the_rental(self):
        rental = self.make()
        self.mark(rental, date(2026, 6, 3), "not_provided", reason="No van sent")
        response = self.as_user(self.admin).get(f"/api/rentals/{rental.id}/")
        self.assertEqual(len(response.data["exceptions"]), 1)
        self.assertEqual(response.data["exceptions"][0]["reason"], "No van sent")


class RentalDayExceptionRulesTests(DailyRentalHelpers):
    """Where a day exception is refused."""

    def make(self, **fields):
        fields.setdefault("end_date", date(2026, 6, 5))
        return super().make(**fields)

    def test_a_whole_trip_rental_has_no_days_to_mark(self):
        rental = self.make(basis=VehicleRental.Basis.TRIP, end_date=None, status=VehicleRental.Status.ACTIVE)
        response = self.mark(rental, date(2026, 6, 1), "not_provided")
        self.assertEqual(response.status_code, 400)

    def test_a_date_outside_the_hire_is_refused(self):
        rental = self.make()
        self.assertEqual(self.mark(rental, date(2026, 5, 31), "not_provided").status_code, 400)
        self.assertEqual(self.mark(rental, date(2026, 6, 6), "not_provided").status_code, 400)

    def test_a_day_that_has_not_happened_yet_is_refused_on_an_open_hire(self):
        # An open-ended hire is only charged to today, so a future day would
        # be recorded and then never counted.
        rental = self.make(start_date=today_local() - timedelta(days=2), end_date=None)
        response = self.mark(rental, today_local() + timedelta(days=1), "not_provided")
        self.assertEqual(response.status_code, 400)

    def test_a_closed_rental_s_day_record_cannot_change(self):
        rental = self.make()
        marked = self.mark(rental, date(2026, 6, 3), "not_provided").data
        self.as_user(self.admin).post(f"/api/rentals/{rental.id}/close/", {}, format="json")
        # What was billed stays what was billed.
        self.assertEqual(self.mark(rental, date(2026, 6, 4), "not_provided").status_code, 409)
        response = self.as_user(self.admin).delete(f"/api/rentals/{rental.id}/exceptions/{marked['id']}/")
        self.assertEqual(response.status_code, 409)

    def test_marking_a_day_needs_the_edit_permission(self):
        rental = self.make()
        viewer = self.staff("dayviewer", ["rentals.view"])
        response = self.as_user(viewer).post(
            f"/api/rentals/{rental.id}/exceptions/", {"date": "2026-06-03", "action": "not_provided"}, format="json"
        )
        self.assertEqual(response.status_code, 403)


class RentalCostWithExceptionsTests(DailyRentalHelpers):
    """Exceptions reach the reported cost without the report knowing about
    them — the point of keeping the day rule in one place."""

    def test_a_day_the_van_never_came_drops_out_of_the_reported_cost(self):
        rental = self.make(start_date=date(2026, 6, 1), end_date=date(2026, 6, 5))
        self.assertEqual(Decimal(self.cost().data["total"]), Decimal("5000"))
        self.as_user(self.admin).post(
            f"/api/rentals/{rental.id}/exceptions/", {"date": "2026-06-03", "action": "not_provided"}, format="json"
        )
        self.assertEqual(Decimal(self.cost().data["total"]), Decimal("4000"))

    def test_a_half_day_is_half_a_day_of_cost(self):
        rental = self.make(start_date=date(2026, 6, 1), end_date=date(2026, 6, 5))
        self.as_user(self.admin).post(
            f"/api/rentals/{rental.id}/exceptions/", {"date": "2026-06-03", "action": "half_day"}, format="json"
        )
        self.assertEqual(Decimal(self.cost().data["total"]), Decimal("4500"))

    def test_an_exception_outside_the_window_does_not_change_it(self):
        rental = self.make(start_date=date(2026, 6, 1), end_date=date(2026, 7, 31))
        self.as_user(self.admin).post(
            f"/api/rentals/{rental.id}/exceptions/", {"date": "2026-07-10", "action": "not_provided"}, format="json"
        )
        # June is unaffected by a July no-show.
        self.assertEqual(Decimal(self.cost().data["total"]), Decimal("30000"))
