import os
import subprocess
from datetime import datetime, timedelta, timezone as dt_timezone
from unittest import mock

from django.test import SimpleTestCase, TestCase, override_settings
from django.utils import timezone

from accounts.models import User
from backups import services
from backups.models import DatabaseBackup
from common.testing import TenantAPITestCase

CONFIGURED = {
    "B2_BACKUP_BUCKET_NAME": "drive-backups",
    "B2_BACKUP_PREFIX": "db/",
    "AWS_S3_ACCESS_KEY_ID": "key-id",
    "AWS_S3_SECRET_ACCESS_KEY": "app-key",
}


class ObjectKeyTests(SimpleTestCase):
    """The key is the only record of when a backup was taken that survives
    losing this database, so its format is load-bearing."""

    @override_settings(**CONFIGURED)
    def test_key_round_trips_through_the_parser(self):
        when = datetime(2026, 11, 27, 9, 5, 3, tzinfo=dt_timezone.utc)
        key = services._object_key(when)
        self.assertEqual(key, "db/fleetora-20261127T090503Z.dump")
        self.assertEqual(services._parse_key_timestamp(key), when)

    @override_settings(**CONFIGURED)
    def test_keys_sort_chronologically_as_plain_strings(self):
        # Zero-padded UTC, so a lexicographic listing from the bucket is
        # already in order — nothing downstream has to re-sort to be correct.
        early = services._object_key(datetime(2026, 2, 1, 9, 0, tzinfo=dt_timezone.utc))
        late = services._object_key(datetime(2026, 11, 27, 10, 0, tzinfo=dt_timezone.utc))
        self.assertLess(early, late)

    @override_settings(**CONFIGURED)
    def test_local_time_is_normalised_to_utc(self):
        aware = datetime(2026, 11, 27, 9, 5, 3, tzinfo=dt_timezone(timedelta(hours=5)))
        self.assertEqual(services._object_key(aware), "db/fleetora-20261127T040503Z.dump")

    def test_foreign_keys_are_not_parsed_as_backups(self):
        for key in ("db/notes.txt", "db/fleetora-nonsense.dump", "db/other-20261127T090503Z.dump"):
            with self.subTest(key=key):
                self.assertIsNone(services._parse_key_timestamp(key))


class PgDumpTests(SimpleTestCase):
    @override_settings(
        DATABASES={
            "default": {
                "ENGINE": "django_tenants.postgresql_backend",
                "NAME": "fleetora_db",
                "USER": "fleetora_user",
                "PASSWORD": "s3cret",
                "HOST": "db",
                "PORT": "5432",
            }
        }
    )
    def test_password_goes_in_the_environment_not_the_command_line(self):
        with mock.patch("backups.services.subprocess.run") as run:
            services._pg_dump("/tmp/dump")
        command, kwargs = run.call_args[0][0], run.call_args[1]
        # argv is world-readable in /proc; the password must not be in it.
        self.assertNotIn("s3cret", " ".join(command))
        self.assertEqual(kwargs["env"]["PGPASSWORD"], "s3cret")
        self.assertEqual(command[0], "pg_dump")
        self.assertIn("--format=custom", command)
        # Restoring into a fresh cluster with a different role is the normal
        # case after losing the droplet.
        self.assertIn("--no-owner", command)
        self.assertIn("--no-privileges", command)
        self.assertEqual(command[command.index("--dbname") + 1], "fleetora_db")
        self.assertEqual(command[command.index("--file") + 1], "/tmp/dump")

    def test_missing_binary_is_reported_as_a_missing_client(self):
        with mock.patch("backups.services.subprocess.run", side_effect=FileNotFoundError):
            with self.assertRaises(services.BackupError) as caught:
                services._pg_dump("/tmp/dump")
        self.assertIn("postgresql-client", str(caught.exception))

    def test_dump_failure_surfaces_postgres_stderr(self):
        failure = subprocess.CalledProcessError(
            1, "pg_dump", stderr=b"pg_dump: error: server version: 17.0; pg_dump version: 16.1\n"
        )
        with mock.patch("backups.services.subprocess.run", side_effect=failure):
            with self.assertRaises(services.BackupError) as caught:
                services._pg_dump("/tmp/dump")
        # The version mismatch is the one failure that looks like a bug and
        # isn't, so it has to reach whoever is reading the console.
        self.assertIn("pg_dump version", str(caught.exception))

    def test_timeout_is_reported_rather_than_hanging_the_caller(self):
        with mock.patch(
            "backups.services.subprocess.run",
            side_effect=subprocess.TimeoutExpired("pg_dump", services.DUMP_TIMEOUT_SECONDS),
        ):
            with self.assertRaises(services.BackupError) as caught:
                services._pg_dump("/tmp/dump")
        self.assertIn("timed out", str(caught.exception))


class ConfigurationTests(SimpleTestCase):
    @override_settings(B2_BACKUP_BUCKET_NAME="", AWS_S3_ACCESS_KEY_ID="k", AWS_S3_SECRET_ACCESS_KEY="s")
    def test_no_bucket_at_all_means_not_configured(self):
        # settings.py resolves B2_BACKUP_BUCKET_NAME to the media bucket when
        # it is unset, so an empty value here means there is no bucket of any
        # kind to write to — not merely that no separate one was named.
        self.assertFalse(services.is_configured())

    @override_settings(B2_BACKUP_BUCKET_NAME="drive-backups", AWS_S3_ACCESS_KEY_ID="", AWS_S3_SECRET_ACCESS_KEY="")
    def test_no_credentials_means_not_configured(self):
        self.assertFalse(services.is_configured())

    @override_settings(**CONFIGURED)
    def test_configured_when_bucket_and_credentials_are_present(self):
        self.assertTrue(services.is_configured())
        self.assertEqual(services.bucket_description(), "drive-backups/db/")

    @override_settings(B2_BACKUP_BUCKET_NAME="drive-media", B2_BACKUP_PREFIX="db/",
                       AWS_S3_ACCESS_KEY_ID="k", AWS_S3_SECRET_ACCESS_KEY="s")
    def test_sharing_the_media_bucket_keeps_dumps_under_their_own_prefix(self):
        # Sharing is the default now. The prefix is what stops dumps landing
        # among the photos, and what list_backups scopes its listing to, so a
        # bucket full of vehicle images never reads as a pile of backups.
        self.assertTrue(services.is_configured())
        self.assertEqual(services.bucket_description(), "drive-media/db/")
        key = services._object_key(datetime(2026, 11, 30, 2, 30, tzinfo=dt_timezone.utc))
        self.assertTrue(key.startswith("db/"))


@override_settings(**CONFIGURED)
class RunBackupTests(TestCase):
    def test_success_records_the_key_and_size(self):
        with (
            mock.patch("backups.services._pg_dump"),
            mock.patch("backups.services._upload", return_value=4096) as upload,
        ):
            record = services.run_backup(triggered_by="scheduled")
        self.assertEqual(record.status, DatabaseBackup.Status.SUCCESS)
        self.assertEqual(record.size_bytes, 4096)
        self.assertTrue(record.object_key.endswith(".dump"))
        self.assertIsNotNone(record.finished_at)
        # The key the object was uploaded under must be the one recorded.
        self.assertEqual(upload.call_args[0][1], record.object_key)

    def test_a_failed_upload_is_not_recorded_as_a_backup(self):
        with (
            mock.patch("backups.services._pg_dump"),
            mock.patch("backups.services._upload", side_effect=services.BackupError("B2 refused")),
        ):
            with self.assertRaises(services.BackupError):
                services.run_backup()
        record = DatabaseBackup.objects.get()
        self.assertEqual(record.status, DatabaseBackup.Status.FAILED)
        self.assertEqual(record.object_key, "")
        self.assertIn("B2 refused", record.error)

    def test_dump_is_deleted_from_local_disk_either_way(self):
        seen: dict[str, str] = {}

        def remember(path: str) -> None:
            seen["path"] = path
            with open(path, "wb") as handle:
                handle.write(b"dump")

        with (
            mock.patch("backups.services._pg_dump", side_effect=remember),
            mock.patch("backups.services._upload", side_effect=services.BackupError("nope")),
        ):
            with self.assertRaises(services.BackupError):
                services.run_backup()
        # The droplet must not accumulate dumps, least of all failed ones.
        self.assertFalse(os.path.exists(seen["path"]))

    @override_settings(B2_BACKUP_BUCKET_NAME="", AWS_S3_ACCESS_KEY_ID="", AWS_S3_SECRET_ACCESS_KEY="")
    def test_unconfigured_refuses_before_writing_a_row(self):
        with self.assertRaises(services.BackupError):
            services.run_backup()
        self.assertEqual(DatabaseBackup.objects.count(), 0)


@override_settings(**CONFIGURED)
class ConcurrencyTests(TestCase):
    def test_second_backup_is_refused_while_one_runs(self):
        DatabaseBackup.objects.create(status=DatabaseBackup.Status.RUNNING)
        # A pg_dump and an upload on a two-worker droplet: one at a time.
        with self.assertRaises(services.BackupError) as caught:
            services.start_backup_in_background()
        self.assertIn("already running", str(caught.exception))

    def test_an_abandoned_run_does_not_block_new_ones_forever(self):
        # A daemon thread dies with its gunicorn worker (--max-requests 500),
        # leaving a row nobody will ever finish.
        abandoned = DatabaseBackup.objects.create(
            status=DatabaseBackup.Status.RUNNING,
            started_at=timezone.now() - services.STALE_AFTER - timedelta(minutes=1),
        )
        with mock.patch("backups.services.threading.Thread") as thread:
            services.start_backup_in_background(triggered_by="ops")
        thread.return_value.start.assert_called_once()
        abandoned.refresh_from_db()
        self.assertEqual(abandoned.status, DatabaseBackup.Status.FAILED)
        self.assertIn("Interrupted", abandoned.error)


def _b2_page(*keys_and_sizes):
    return [
        {
            "Contents": [
                {"Key": key, "Size": size, "LastModified": datetime(2026, 1, 1, tzinfo=dt_timezone.utc)}
                for key, size in keys_and_sizes
            ]
        }
    ]


@override_settings(**CONFIGURED)
class ListBackupsTests(TestCase):
    def _with_bucket(self, pages):
        client = mock.MagicMock()
        client.get_paginator.return_value.paginate.return_value = pages
        return mock.patch("backups.services._client", return_value=client)

    def test_bucket_contents_are_listed_even_with_no_local_rows(self):
        # The state after restoring onto a new droplet: the objects exist and
        # this database has never heard of them. They are still backups.
        with self._with_bucket(_b2_page(("db/fleetora-20261127T090000Z.dump", 1234))):
            entries = services.list_backups()
        self.assertEqual(len(entries), 1)
        self.assertTrue(entries[0].in_bucket)
        self.assertEqual(entries[0].status, DatabaseBackup.Status.SUCCESS)
        self.assertEqual(entries[0].size_bytes, 1234)
        self.assertEqual(entries[0].taken_at, datetime(2026, 11, 27, 9, 0, tzinfo=dt_timezone.utc))

    def test_local_row_supplies_who_asked_for_it(self):
        key = "db/fleetora-20261127T090000Z.dump"
        DatabaseBackup.objects.create(status=DatabaseBackup.Status.SUCCESS, object_key=key, triggered_by="asma")
        with self._with_bucket(_b2_page((key, 10))):
            entries = services.list_backups()
        self.assertEqual(entries[0].triggered_by, "asma")

    def test_failed_runs_appear_but_not_as_restorable(self):
        DatabaseBackup.objects.create(status=DatabaseBackup.Status.FAILED, error="B2 refused")
        with self._with_bucket(_b2_page(("db/fleetora-20261127T090000Z.dump", 10))):
            entries = services.list_backups()
        failed = [entry for entry in entries if entry.status == DatabaseBackup.Status.FAILED]
        self.assertEqual(len(failed), 1)
        self.assertFalse(failed[0].in_bucket)
        self.assertEqual(failed[0].error, "B2 refused")

    def test_non_backup_objects_in_the_bucket_are_ignored(self):
        with self._with_bucket(_b2_page(("db/readme.txt", 10), ("db/fleetora-20261127T090000Z.dump", 20))):
            entries = services.list_backups()
        self.assertEqual([entry.size_bytes for entry in entries], [20])

    def test_newest_first(self):
        with self._with_bucket(
            _b2_page(
                ("db/fleetora-20260101T000000Z.dump", 1),
                ("db/fleetora-20261127T090000Z.dump", 2),
                ("db/fleetora-20260615T120000Z.dump", 3),
            )
        ):
            entries = services.list_backups()
        self.assertEqual([entry.size_bytes for entry in entries], [2, 3, 1])


class BackupApiTests(TenantAPITestCase):
    """The endpoint is admin-only: a dump covers every tenant's schema, and it
    is heavy work on a droplet running two workers."""

    def test_staff_without_admin_are_refused(self):
        staff = self.make_user("yard-clerk", user_type=User.UserType.STAFF)
        response = self.as_user(staff).get("/api/backups/")
        self.assertEqual(response.status_code, 403)

    def test_staff_cannot_start_one(self):
        staff = self.make_user("yard-clerk2", user_type=User.UserType.STAFF)
        response = self.as_user(staff).post("/api/backups/")
        self.assertEqual(response.status_code, 403)

    def test_anonymous_is_refused(self):
        # 401 with DRF's JWT auth, 403 if it ever falls through to a
        # permission check first; either is a refusal, and which one it is
        # isn't this endpoint's business.
        self.assertIn(self.client.get("/api/backups/").status_code, (401, 403))

    @override_settings(B2_BACKUP_BUCKET_NAME="", AWS_S3_ACCESS_KEY_ID="", AWS_S3_SECRET_ACCESS_KEY="")
    def test_unconfigured_says_so_rather_than_showing_an_empty_list(self):
        # "No backups yet" and "backups were never switched on" look identical
        # and mean very different things once the server is gone.
        admin = self.make_user("ops-admin")
        response = self.as_user(admin).get("/api/backups/")
        self.assertEqual(response.status_code, 200)
        self.assertFalse(response.data["configured"])
        self.assertEqual(response.data["backups"], [])
        self.assertIn("B2_KEY_ID", response.data["detail"])

    @override_settings(**CONFIGURED)
    def test_admin_starts_a_backup_and_gets_202(self):
        admin = self.make_user("ops-admin2")
        with mock.patch("backups.services.threading.Thread"):
            response = self.as_user(admin).post("/api/backups/")
        self.assertEqual(response.status_code, 202)
        record = DatabaseBackup.objects.get()
        self.assertEqual(record.status, DatabaseBackup.Status.RUNNING)
        self.assertEqual(record.triggered_by, "ops-admin2")

    @override_settings(**CONFIGURED)
    def test_a_second_request_while_running_is_a_conflict(self):
        admin = self.make_user("ops-admin3")
        DatabaseBackup.objects.create(status=DatabaseBackup.Status.RUNNING)
        response = self.as_user(admin).post("/api/backups/")
        self.assertEqual(response.status_code, 409)

    @override_settings(**CONFIGURED)
    def test_an_unreachable_bucket_is_not_reported_as_no_backups(self):
        from botocore.exceptions import EndpointConnectionError

        admin = self.make_user("ops-admin4")
        with mock.patch(
            "backups.services.list_backups",
            side_effect=EndpointConnectionError(endpoint_url="https://s3.example"),
        ):
            response = self.as_user(admin).get("/api/backups/")
        self.assertEqual(response.status_code, 502)
        self.assertIn("Could not read the backup bucket", response.data["detail"])

    @override_settings(**CONFIGURED)
    def test_there_is_no_download_endpoint(self):
        # Serving a dump through a tenant's console would hand one tenant's
        # administrator every other tenant's data.
        admin = self.make_user("ops-admin5")
        key = "db/fleetora-20261127T090000Z.dump"
        DatabaseBackup.objects.create(status=DatabaseBackup.Status.SUCCESS, object_key=key)
        for path in (f"/api/backups/{key}", "/api/backups/download/"):
            with self.subTest(path=path):
                self.assertEqual(self.as_user(admin).get(path).status_code, 404)
