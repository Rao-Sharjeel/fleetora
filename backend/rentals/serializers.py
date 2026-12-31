from rest_framework import serializers

from fleet.schedules import today_local

from fleet.models import Driver
from rentals.models import RentalDayException, VehicleRental


class RentalDayExceptionSerializer(serializers.ModelSerializer):
    """Read shape for a day that did not go as the pattern says. Written
    through RentalDayExceptionInputSerializer, which knows the rental."""

    class Meta:
        model = RentalDayException
        fields = [
            "id",
            "date",
            "action",
            "substitute_registration_number",
            "reason",
            "created_at",
        ]
        read_only_fields = fields


class RentalDayExceptionInputSerializer(serializers.Serializer):
    """Write shape. The rental comes from the URL, not the body — a day
    exception has no meaning apart from the hire it belongs to."""

    date = serializers.DateField()
    action = serializers.ChoiceField(choices=RentalDayException.Action.choices)
    substitute_registration_number = serializers.CharField(
        max_length=32, required=False, allow_blank=True, default=""
    )
    reason = serializers.CharField(max_length=255, required=False, allow_blank=True, default="")

    def validate(self, attrs):
        rental = self.context["rental"]

        # A whole-trip rent is not counted in days, so there is no day to make
        # an exception of. Allowing one would put a row on the record that
        # changes nothing and reads as though it should.
        if rental.basis == VehicleRental.Basis.TRIP:
            raise serializers.ValidationError(
                {"detail": "A whole-trip rental is charged once — it has no days to mark."}
            )

        day = attrs["date"]
        if day < rental.start_date:
            raise serializers.ValidationError({"date": "That date is before the hire started."})
        if rental.end_date and day > rental.end_date:
            raise serializers.ValidationError({"date": "That date is after the hire ended."})
        # An open-ended hire is only charged to today, so a day beyond it
        # would be recorded and then never counted — worse than refused.
        if not rental.end_date and day > today_local():
            raise serializers.ValidationError({"date": "That date has not happened yet."})

        if attrs["action"] != RentalDayException.Action.SUBSTITUTE_VEHICLE:
            # Keeping a plate against "vehicle not provided" would say a car
            # both did and did not turn up.
            attrs["substitute_registration_number"] = ""
        return attrs


class VehicleRentalSerializer(serializers.ModelSerializer):
    driver_id = serializers.PrimaryKeyRelatedField(
        source="driver", queryset=Driver.objects.all(), required=False, allow_null=True
    )
    # Derived, never stored — see VehicleRental.total_amount.
    billable_days = serializers.DecimalField(max_digits=7, decimal_places=1, read_only=True)
    exceptions = RentalDayExceptionSerializer(many=True, read_only=True)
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
            "exceptions",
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
