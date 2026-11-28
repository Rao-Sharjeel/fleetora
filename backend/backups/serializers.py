from rest_framework import serializers


class BackupEntrySerializer(serializers.Serializer):
    """One row of the backup list. Read-only — nothing here is ever posted."""

    key = serializers.CharField()
    taken_at = serializers.DateTimeField()
    size_bytes = serializers.IntegerField(allow_null=True)
    status = serializers.CharField()
    error = serializers.CharField(allow_blank=True)
    triggered_by = serializers.CharField(allow_blank=True)
    in_bucket = serializers.BooleanField()
