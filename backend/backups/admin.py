from django.contrib import admin

from backups.models import DatabaseBackup


@admin.register(DatabaseBackup)
class DatabaseBackupAdmin(admin.ModelAdmin):
    list_display = ("started_at", "status", "object_key", "size_bytes", "triggered_by")
    list_filter = ("status",)
    readonly_fields = tuple(field.name for field in DatabaseBackup._meta.fields)
