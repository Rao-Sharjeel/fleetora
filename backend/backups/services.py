"""
Taking a dump of the database and putting it somewhere the droplet isn't.

The whole point is surviving the loss of this machine, which rules out a few
otherwise-reasonable shortcuts: the dump may not stay on local disk, the list
of what exists may not be read from this database, and a backup whose upload
failed may not be recorded as a backup.
"""

from __future__ import annotations

import logging
import os
import subprocess
import tempfile
import threading
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone as dt_timezone

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from django.conf import settings
from django.db import connections
from django.utils import timezone

from backups.models import DatabaseBackup

logger = logging.getLogger(__name__)

#: Custom format, not plain SQL: it is compressed on the way out (so nothing
#: gzips a temp file afterwards), and pg_restore can pick single tables out of
#: it, which plain SQL cannot.
DUMP_SUFFIX = ".dump"

#: pg_dump is given a hard ceiling so a wedged dump can't hold a worker thread
#: and a temp file forever.
DUMP_TIMEOUT_SECONDS = 60 * 30

#: A run still marked "running" after this long is taken as abandoned —
#: gunicorn recycles workers (--max-requests 500) and a daemon thread dies with
#: its worker, which leaves a row no one will ever finish.
STALE_AFTER = timedelta(minutes=45)


class BackupError(RuntimeError):
    """A backup that could not be taken or could not be stored."""


@dataclass(frozen=True)
class BackupEntry:
    """A backup as the console shows it, from the bucket and/or a local row."""

    key: str
    taken_at: datetime
    size_bytes: int | None
    status: str
    error: str
    triggered_by: str
    #: Whether the object is actually in the bucket right now. False means a
    #: run that is still going, or one that failed before uploading — neither
    #: of which can be restored from.
    in_bucket: bool


# --------------------------------------------------------------------------- #
# Configuration
# --------------------------------------------------------------------------- #

def _bucket() -> str:
    return getattr(settings, "B2_BACKUP_BUCKET_NAME", "") or ""


def _prefix() -> str:
    prefix = getattr(settings, "B2_BACKUP_PREFIX", "") or ""
    return prefix.lstrip("/")


def is_configured() -> bool:
    """
    Whether backups can run at all — which is to say, whether B2 is set up.

    The backup bucket defaults to the media bucket (settings.B2_BACKUP_PREFIX
    keeps the dumps in their own prefix), so in practice this asks whether
    there are credentials to reach B2 with. Setting B2_BACKUP_BUCKET_NAME to a
    separate bucket is still supported and is the safer arrangement if the
    media bucket is ever made public-read.
    """
    return bool(_bucket() and settings.AWS_S3_ACCESS_KEY_ID and settings.AWS_S3_SECRET_ACCESS_KEY)


def _client():
    return boto3.client(
        "s3",
        endpoint_url=settings.AWS_S3_ENDPOINT_URL,
        region_name=settings.AWS_S3_REGION_NAME,
        aws_access_key_id=settings.AWS_S3_ACCESS_KEY_ID,
        aws_secret_access_key=settings.AWS_S3_SECRET_ACCESS_KEY,
        # Retries matter more than usual: the thing being retried is the only
        # copy of the dump, and the temp file is gone once this returns.
        config=Config(retries={"max_attempts": 5, "mode": "standard"}, connect_timeout=30, read_timeout=300),
    )


# --------------------------------------------------------------------------- #
# Taking the dump
# --------------------------------------------------------------------------- #

def _object_key(when: datetime) -> str:
    # UTC and zero-padded, so a plain lexicographic listing is chronological.
    return f"{_prefix()}fleetora-{when.astimezone(dt_timezone.utc):%Y%m%dT%H%M%SZ}{DUMP_SUFFIX}"


def _pg_dump(path: str) -> None:
    db = settings.DATABASES["default"]
    command = [
        "pg_dump",
        "--host", str(db["HOST"]),
        "--port", str(db["PORT"]),
        "--username", str(db["USER"]),
        "--dbname", str(db["NAME"]),
        "--format=custom",
        # Restoring into a fresh cluster with a differently-named role is the
        # normal case after losing a droplet, and ownership/grant statements
        # referring to a role that doesn't exist yet turn that into a pile of
        # errors for no benefit.
        "--no-owner",
        "--no-privileges",
        "--file", path,
    ]
    # The password goes in the environment, never argv — argv is world-readable
    # in /proc on the host.
    env = {**os.environ, "PGPASSWORD": str(db["PASSWORD"] or "")}
    try:
        subprocess.run(
            command,
            env=env,
            check=True,
            capture_output=True,
            timeout=DUMP_TIMEOUT_SECONDS,
        )
    except FileNotFoundError as exc:
        raise BackupError(
            "pg_dump is not installed in this container. The backend image needs "
            "postgresql-client matching the server's major version."
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise BackupError(f"pg_dump timed out after {DUMP_TIMEOUT_SECONDS // 60} minutes.") from exc
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or b"").decode("utf-8", "replace").strip()
        # pg_dump refuses to run against a server newer than itself, which is
        # the one failure here that looks like a bug and isn't.
        raise BackupError(f"pg_dump failed: {detail[-2000:] or f'exit code {exc.returncode}'}") from exc


def _upload(path: str, key: str) -> int:
    size = os.path.getsize(path)
    try:
        _client().upload_file(path, _bucket(), key)
    except (BotoCoreError, ClientError) as exc:
        raise BackupError(f"Upload to the backup bucket failed: {exc}") from exc
    return size


def run_backup(triggered_by: str = "") -> DatabaseBackup:
    """
    Dumps the database and uploads it, synchronously. Returns the finished row.

    Raises BackupError on failure, having already recorded it — the caller
    decides whether anyone is waiting to be told.
    """
    if not is_configured():
        raise BackupError("Backups are not configured: no backup bucket is set.")

    record = DatabaseBackup.objects.create(triggered_by=triggered_by)
    # A directory, not NamedTemporaryFile: pg_dump --file wants to create the
    # file itself, and this way the cleanup takes the dump with it on every
    # path out, including a raised BackupError.
    try:
        with tempfile.TemporaryDirectory(prefix="fleetora-backup-") as workdir:
            path = os.path.join(workdir, "dump")
            _pg_dump(path)
            key = _object_key(record.started_at)
            size = _upload(path, key)
    except BackupError as exc:
        record.status = DatabaseBackup.Status.FAILED
        record.error = str(exc)
        record.finished_at = timezone.now()
        record.save(update_fields=["status", "error", "finished_at"])
        logger.exception("Database backup failed")
        raise
    except Exception as exc:  # pragma: no cover - defensive
        record.status = DatabaseBackup.Status.FAILED
        record.error = f"{type(exc).__name__}: {exc}"
        record.finished_at = timezone.now()
        record.save(update_fields=["status", "error", "finished_at"])
        logger.exception("Database backup failed")
        raise BackupError(record.error) from exc

    record.status = DatabaseBackup.Status.SUCCESS
    record.object_key = key
    record.size_bytes = size
    record.finished_at = timezone.now()
    record.save(update_fields=["status", "object_key", "size_bytes", "finished_at"])
    logger.info("Database backup stored as %s (%s bytes)", key, size)
    return record


def start_backup_in_background(triggered_by: str = "") -> DatabaseBackup:
    """
    Kicks a backup off and returns its row immediately.

    There is no Celery here and two gunicorn workers in total, so running a
    multi-minute pg_dump inside the request would take half the backend's
    capacity with it. A thread is the honest option available: it is a daemon,
    so a worker recycling mid-dump abandons it rather than holding the restart
    open, and `_sweep_stale` is what stops the abandoned row reading as a
    backup in progress forever. The management command is the path that doesn't
    depend on any of this, and is what a schedule should use.
    """
    if not is_configured():
        raise BackupError("Backups are not configured: no backup bucket is set.")

    _sweep_stale()
    running = DatabaseBackup.objects.filter(
        status=DatabaseBackup.Status.RUNNING,
        started_at__gte=timezone.now() - STALE_AFTER,
    ).first()
    if running:
        raise BackupError("A backup is already running.")

    record = DatabaseBackup.objects.create(triggered_by=triggered_by, status=DatabaseBackup.Status.RUNNING)

    def worker() -> None:
        try:
            with tempfile.TemporaryDirectory(prefix="fleetora-backup-") as workdir:
                path = os.path.join(workdir, "dump")
                _pg_dump(path)
                key = _object_key(record.started_at)
                size = _upload(path, key)
        except Exception as exc:
            DatabaseBackup.objects.filter(pk=record.pk).update(
                status=DatabaseBackup.Status.FAILED,
                error=str(exc) if isinstance(exc, BackupError) else f"{type(exc).__name__}: {exc}",
                finished_at=timezone.now(),
            )
            logger.exception("Database backup failed")
        else:
            DatabaseBackup.objects.filter(pk=record.pk).update(
                status=DatabaseBackup.Status.SUCCESS,
                object_key=key,
                size_bytes=size,
                finished_at=timezone.now(),
            )
            logger.info("Database backup stored as %s (%s bytes)", key, size)
        finally:
            # This thread opened its own connection; without this it stays open
            # for the life of the worker.
            connections.close_all()

    # The row is written before the thread starts, and the thread only ever
    # UPDATEs it by pk, so nothing here depends on which schema the connection
    # happens to be pointed at — DatabaseBackup is a public-schema table and a
    # fresh thread's connection starts there.
    threading.Thread(target=worker, name=f"db-backup-{record.pk}", daemon=True).start()
    return record


def _sweep_stale() -> None:
    """Fails off runs whose thread died with its gunicorn worker."""
    DatabaseBackup.objects.filter(
        status=DatabaseBackup.Status.RUNNING,
        started_at__lt=timezone.now() - STALE_AFTER,
    ).update(
        status=DatabaseBackup.Status.FAILED,
        finished_at=timezone.now(),
        error="Interrupted — the process handling this backup stopped before it finished.",
    )


# --------------------------------------------------------------------------- #
# Listing what exists
# --------------------------------------------------------------------------- #

def _parse_key_timestamp(key: str) -> datetime | None:
    stem = key.rsplit("/", 1)[-1]
    if not stem.startswith("fleetora-") or not stem.endswith(DUMP_SUFFIX):
        return None
    raw = stem[len("fleetora-") : -len(DUMP_SUFFIX)]
    try:
        return datetime.strptime(raw, "%Y%m%dT%H%M%SZ").replace(tzinfo=dt_timezone.utc)
    except ValueError:
        return None


def list_backups(limit: int = 50) -> list[BackupEntry]:
    """
    What is actually recoverable, newest first, plus anything in flight.

    The bucket is read first and treated as the truth: an object there is a
    backup whether or not this database has ever heard of it, which is the
    state after a restore. Local rows then supply the two things an object
    listing cannot express — a run that hasn't finished, and a run that failed.
    """
    _sweep_stale()

    objects: dict[str, dict] = {}
    client = _client()
    paginator = client.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=_bucket(), Prefix=_prefix()):
        for item in page.get("Contents", []):
            if not item["Key"].endswith(DUMP_SUFFIX):
                continue
            objects[item["Key"]] = item

    rows = {
        row.object_key: row
        for row in DatabaseBackup.objects.filter(object_key__in=list(objects)) if row.object_key
    }

    entries: list[BackupEntry] = []
    for key, item in objects.items():
        row = rows.get(key)
        entries.append(
            BackupEntry(
                key=key,
                # The key's own timestamp is when the backup was started, which
                # is what someone comparing against "when did we lose data"
                # means. LastModified is when the upload landed, and is the
                # fallback for an object this code didn't name.
                taken_at=_parse_key_timestamp(key) or item["LastModified"],
                size_bytes=item.get("Size"),
                status=DatabaseBackup.Status.SUCCESS,
                error="",
                triggered_by=row.triggered_by if row else "",
                in_bucket=True,
            )
        )

    # Runs with nothing in the bucket: still going, or failed. Bounded by the
    # same limit so a long run of failures can't crowd out the real backups.
    for row in DatabaseBackup.objects.exclude(status=DatabaseBackup.Status.SUCCESS)[:limit]:
        entries.append(
            BackupEntry(
                key=row.object_key or "",
                taken_at=row.started_at,
                size_bytes=row.size_bytes,
                status=row.status,
                error=row.error,
                triggered_by=row.triggered_by,
                in_bucket=False,
            )
        )

    entries.sort(key=lambda entry: entry.taken_at, reverse=True)
    return entries[:limit]


def bucket_description() -> str:
    """Where backups go, for the console to show. No credentials in it."""
    if not is_configured():
        return ""
    prefix = _prefix()
    return f"{_bucket()}/{prefix}" if prefix else _bucket()

