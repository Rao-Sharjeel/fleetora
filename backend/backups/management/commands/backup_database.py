from django.core.management.base import BaseCommand, CommandError

from backups import services


class Command(BaseCommand):
    """
    Takes a backup synchronously, for a schedule to call.

    This is the path that doesn't depend on a request or a worker thread
    surviving, so it is what a cron entry or a systemd timer should run:

        docker compose -p fleetora-production -f docker-compose.prod.yml \
            exec -T backend python manage.py backup_database --triggered-by=cron

    It exits non-zero on failure, so a scheduler's own alerting notices.
    """

    help = "Dump the database and upload it to the backup bucket."

    def add_arguments(self, parser):
        parser.add_argument(
            "--triggered-by",
            default="scheduled",
            help="Recorded against the run, to distinguish it from a console-triggered backup.",
        )

    def handle(self, *args, **options):
        if not services.is_configured():
            raise CommandError("Backups are not configured: set B2_BACKUP_BUCKET_NAME and the B2 credentials.")
        try:
            record = services.run_backup(triggered_by=options["triggered_by"])
        except services.BackupError as exc:
            raise CommandError(str(exc)) from exc
        self.stdout.write(
            self.style.SUCCESS(f"Backed up to {record.object_key} ({record.size_bytes} bytes).")
        )
