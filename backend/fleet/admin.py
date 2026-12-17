from django.contrib import admin

from fleet.models import (
    AiOdometerUsage,
    Driver,
    FuelEntry,
    Guard,
    OdometerRead,
    Trip,
    TripSchedule,
    TripScheduleException,
    Vehicle,
)

admin.site.register(Vehicle)
admin.site.register(Driver)
admin.site.register(Guard)
admin.site.register(Trip)
admin.site.register(FuelEntry)


@admin.register(TripSchedule)
class TripScheduleAdmin(admin.ModelAdmin):
    list_display = ("name", "vehicle", "driver", "frequency", "departure_time", "start_date", "end_date", "is_active")
    list_filter = ("is_active", "frequency")
    search_fields = ("name", "vehicle__registration_number", "driver__name", "destination")


@admin.register(TripScheduleException)
class TripScheduleExceptionAdmin(admin.ModelAdmin):
    list_display = ("schedule", "date", "action", "reason")
    list_filter = ("action",)


@admin.register(OdometerRead)
class OdometerReadAdmin(admin.ModelAdmin):
    """Somewhere to actually look at the trail until a console screen exists.

    Read-only throughout: these are observations, and one that can be edited
    is not worth keeping.
    """

    list_display = ("captured_at", "vehicle", "stage", "reading", "outcome", "device_name", "attempt")
    list_filter = ("outcome", "stage", "reader", "kiosk_device")
    search_fields = ("vehicle__registration_number", "device_name", "reading")
    date_hierarchy = "captured_at"
    readonly_fields = tuple(field.name for field in OdometerRead._meta.fields)

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False


@admin.register(AiOdometerUsage)
class AiOdometerUsageAdmin(admin.ModelAdmin):
    """What the paid odometer reader has cost and bought, by day.

    `calls` is money spent; `answered` is photos it rescued that the phone's
    own reader had given up on. A day where those two diverge badly is the
    signal to turn ODOMETER_AI_ENABLED back off.
    """

    list_display = ("day", "calls", "answered")
    readonly_fields = ("day", "calls", "answered")

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False
