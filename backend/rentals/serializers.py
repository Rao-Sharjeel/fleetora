from rest_framework import serializers

from fleet.models import Driver
from rentals.models import VehicleRental


class VehicleRentalSerializer(serializers.ModelSerializer):
    driver_id = serializers.PrimaryKeyRelatedField(
        source="driver", queryset=Driver.objects.all(), required=False, allow_null=True
    )
    # Derived, never stored — see VehicleRental.total_amount.
    billable_days = serializers.IntegerField(read_only=True)
    total_amount = serializers.DecimalField(max_digits=12, decimal_places=2, read_only=True)

    class Meta:
        model = VehicleRental
        fields = [
            "id",
            "rental_number",
            "basis",
            "vendor",
            "registration_number",
            "with_driver",
            "purpose",
            "rate",
            "start_date",
            "end_date",
            "department",
            "destination",
            "vehicle_description",
            "driver_id",
            "vendor_driver_name",
            "vendor_driver_mobile",
            "operating_weekdays",
            "fuel_paid_by",
            "status",
            "closed_reason",
            "remarks",
            "billable_days",
            "total_amount",
            "created_at",
        ]
        # status moves through the close/cancel actions, never by writing the
        # field — the same rule requisitions use for approve/reject. A TRIP
        # rental is the exception: it is recorded after the fact, so create()
        # below lands it on COMPLETED without anyone asking.
        read_only_fields = ["id", "rental_number", "status", "closed_reason", "created_at"]

    def validate_rate(self, value):
        if value <= 0:
            raise serializers.ValidationError("Rent must be more than zero.")
        return value

    def validate_operating_weekdays(self, value):
        if not isinstance(value, list) or any(not isinstance(d, int) or not 0 <= d <= 6 for d in value):
            raise serializers.ValidationError("Weekdays must be numbers 0 (Monday) to 6 (Sunday).")
        return sorted(set(value))

    def validate(self, attrs):
        # On a PATCH the incoming data is partial, so each check has to fall
        # back to what the row already holds.
        instance = self.instance
        start = attrs.get("start_date", getattr(instance, "start_date", None))
        end = attrs.get("end_date", getattr(instance, "end_date", None))
        if start and end and end < start:
            raise serializers.ValidationError({"end_date": "The hire cannot end before it starts."})

        basis = attrs.get("basis", getattr(instance, "basis", None))
        weekdays = attrs.get("operating_weekdays", getattr(instance, "operating_weekdays", None))
        if basis == VehicleRental.Basis.TRIP and weekdays:
            # A one-off run has no recurrence to describe, and keeping the
            # field would make its day count mean something it doesn't.
            raise serializers.ValidationError(
                {"operating_weekdays": "A whole-trip rental runs once — it has no weekly pattern."}
            )
        return attrs

    def create(self, validated_data):
        # A whole-trip rental is almost always keyed in after the run: there
        # is nothing left to happen to it, so leaving it ACTIVE would put a
        # permanent open row on the screen that nobody ever closes.
        if validated_data.get("basis") == VehicleRental.Basis.TRIP:
            validated_data["status"] = VehicleRental.Status.COMPLETED
        request = self.context.get("request")
        if request and request.user.is_authenticated:
            validated_data["created_by"] = request.user
        return super().create(validated_data)
