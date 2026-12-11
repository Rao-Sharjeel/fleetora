"""Stamps out the real trips that recurring schedules are due to produce.

This deployment has no scheduler — no Celery, no beat, no cron container (see
docker-compose.prod.yml) — so this command is the scheduled half of recurring
trips, and it is meant to be run two ways at once:

  * on every backend boot, next to migrate_schemas, so a deploy is enough to
    catch a horizon that fell behind; and
  * from the host's own cron, once a day after midnight local time.

Running it twice, or ten times, changes nothing: materialization is idempotent
by the unique constraint on (schedule, occurrence_date). The gate also
materializes today's occurrences on its own lookup (TripViewSet.for_vehicle),
so even with this command never installed a shuttle still reaches the gate —
this just means the plan is there before anyone goes looking for it.
"""

from datetime import timedelta

from django.core.management.base import BaseCommand
from django_tenants.utils import get_tenant_model, schema_context

from fleet import schedules as schedule_engine


class Command(BaseCommand):
    help = "Create planned trips for recurring trip schedules, for every tenant."

    def add_arguments(self, parser):
        parser.add_argument(
            "--days",
            type=int,
            default=schedule_engine.DEFAULT_HORIZON_DAYS,
            help="How many days ahead to materialize (default: %(default)s).",
        )
        parser.add_argument(
            "--schema",
            default=None,
            help="Only this tenant schema. Default: every tenant.",
        )

    def handle(self, *args, **options):
        tenant_model = get_tenant_model()
        tenants = tenant_model.objects.exclude(schema_name="public")
        if options["schema"]:
            tenants = tenants.filter(schema_name=options["schema"])

        total = 0
        for tenant in tenants:
            with schema_context(tenant.schema_name):
                today = schedule_engine.today_local()
                created = schedule_engine.materialize_due(
                    upto=today + timedelta(days=options["days"]), from_date=today
                )
                total += len(created)
                if created:
                    self.stdout.write(
                        f"{tenant.schema_name}: {len(created)} trip(s) — "
                        + ", ".join(f"{trip.trip_number} {trip.occurrence_date}" for trip in created)
                    )
        self.stdout.write(self.style.SUCCESS(f"Materialized {total} planned trip(s)."))
