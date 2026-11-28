from django.urls import path

from backups.views import DatabaseBackupView

urlpatterns = [
    path("backups/", DatabaseBackupView.as_view(), name="database-backups"),
]
