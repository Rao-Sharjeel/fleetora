from dataclasses import asdict

from botocore.exceptions import BotoCoreError, ClientError
from rest_framework import status
from rest_framework.response import Response
from rest_framework.views import APIView

from accounts.access import AdminOnly
from backups import services
from backups.serializers import BackupEntrySerializer


class DatabaseBackupView(APIView):
    """
    GET /api/backups/  — what exists, newest first.
    POST /api/backups/ — take one now.

    Admin-only, and not governed by the `settings.*` permissions the rest of
    the Administration screen uses. Two reasons: a dump is of the whole
    cluster, every tenant's schema included, so it is not a thing one tenant's
    staff member should be able to set in motion with a screen permission; and
    it is heavy — a pg_dump and an upload off a droplet that runs two gunicorn
    workers. Same bar as Users & Roles, for much the same reason.

    There is deliberately no download endpoint. The listing is metadata only:
    names, sizes and times. Serving the dump itself through the tenant console
    would hand one tenant's administrator every other tenant's data, and
    restoring is an operator's job with the bucket's own credentials.
    """

    permission_classes = [AdminOnly]

    def get(self, request):
        if not services.is_configured():
            return Response(
                {
                    "configured": False,
                    "destination": "",
                    "backups": [],
                    "detail": (
                        "Backups need Backblaze B2 credentials on the backend (B2_KEY_ID and "
                        "B2_APPLICATION_KEY). Dumps then go to the media bucket under its db/ "
                        "prefix, or to B2_BACKUP_BUCKET_NAME if one is set."
                    ),
                }
            )
        try:
            entries = services.list_backups()
        except (BotoCoreError, ClientError) as exc:
            # The bucket being unreachable is not the same as there being no
            # backups, and must never be shown as "none yet".
            return Response(
                {
                    "configured": True,
                    "destination": services.bucket_description(),
                    "backups": [],
                    "detail": f"Could not read the backup bucket: {exc}",
                },
                status=status.HTTP_502_BAD_GATEWAY,
            )
        return Response(
            {
                "configured": True,
                "destination": services.bucket_description(),
                "backups": BackupEntrySerializer([asdict(entry) for entry in entries], many=True).data,
                "detail": "",
            }
        )

    def post(self, request):
        username = getattr(request.user, "username", "") or ""
        try:
            record = services.start_backup_in_background(triggered_by=username)
        except services.BackupError as exc:
            return Response({"detail": str(exc)}, status=status.HTTP_409_CONFLICT)
        # 202: the dump is still being taken. The client polls the list.
        return Response(
            {"id": str(record.id), "status": record.status, "startedAt": record.started_at},
            status=status.HTTP_202_ACCEPTED,
        )
