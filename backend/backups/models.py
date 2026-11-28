import uuid

from django.db import models
from django.utils import timezone


class DatabaseBackup(models.Model):
    """
    One run of the database backup, recorded so the console can show failures.

    Lives in the public schema (SHARED_APPS), not a tenant's, because a
    `pg_dump` covers the whole cluster — every tenant schema plus the shared
    one. There is no such thing as one tenant's backup here.

    Deliberately *not* the source of truth for what can be restored: that is
    the bucket. This table dies with the droplet, which is the exact scenario
    the backups exist for, so the listing endpoint reads B2 and uses these rows
    only to explain what the bucket cannot — a run still going, and a run that
    failed and so never produced an object at all.
    """

    class Status(models.TextChoices):
        RUNNING = "running", "Running"
        SUCCESS = "success", "Success"
        FAILED = "failed", "Failed"

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    started_at = models.DateTimeField(default=timezone.now)
    finished_at = models.DateTimeField(null=True, blank=True)
    status = models.CharField(max_length=10, choices=Status.choices, default=Status.RUNNING)
    #: Key in the backup bucket. Empty until the upload finishes.
    object_key = models.CharField(max_length=500, blank=True, default="")
    size_bytes = models.BigIntegerField(null=True, blank=True)
    error = models.TextField(blank=True, default="")
    #: Username, or "scheduled" for the management command. A plain string, not
    #: an FK: users are per-tenant and this row outlives any of them.
    triggered_by = models.CharField(max_length=150, blank=True, default="")

    class Meta:
        ordering = ["-started_at"]
        indexes = [models.Index(fields=["-started_at"])]

    def __str__(self) -> str:
        return f"{self.started_at:%Y-%m-%d %H:%M} {self.status}"
