from collections import defaultdict
from datetime import date
from decimal import Decimal

from django.db.models import Q
from django.shortcuts import get_object_or_404
from rest_framework import viewsets
from rest_framework.decorators import action
from rest_framework.response import Response

from accounts.access import PermissionRulesMixin, any_of, can_read, crud_rules
from audit.models import AuditLogEntry
from fleet.schedules import today_local
from rentals.billing import cost_between
from rentals.models import RentalDayException, VehicleRental
from rentals.serializers import (
    RentalDayExceptionInputSerializer,
    RentalDayExceptionSerializer,
    VehicleRentalSerializer,
)


class VehicleRentalViewSet(PermissionRulesMixin, viewsets.ModelViewSet):
    queryset = VehicleRental.objects.select_related("driver").prefetch_related("exceptions").all()
    serializer_class = VehicleRentalSerializer
    filterset_fields = ["status", "basis", "with_driver", "department"]
    search_fields = ["rental_number", "vendor", "registration_number", "purpose", "destination"]

    permission_rules = crud_rules(
        "rentals",
        close=any_of("rentals.edit"),
        cancel=any_of("rentals.edit"),
        cost=can_read("rentals"),
        exceptions=any_of("rentals.edit"),
        exception=any_of("rentals.edit"),
    )

    def _audit(self, request, transaction: str, previous: str = "", new: str = "") -> None:
        AuditLogEntry.objects.create(
            user=request.user if request.user.is_authenticated else None,
            transaction=transaction,
            previous_value=previous,
            new_value=new,
        )

    def destroy(self, request, *args, **kwargs):
        rental = self.get_object()
        self._audit(
            request,
            f"Rental deleted — {rental.rental_number}",
            previous=f"{rental.vendor} · {rental.registration_number} · {rental.purpose}",
            new="Deleted",
        )
        return super().destroy(request, *args, **kwargs)

    def _close(self, request, target: VehicleRental.Status, verb: str) -> Response:
        rental = self.get_object()
        if rental.status != VehicleRental.Status.ACTIVE:
            return Response(
                {
                    "detail": f"This rental is already {rental.get_status_display().lower()}.",
                    "status": rental.status,
                },
                status=409,
            )

        previous_status = rental.get_status_display()
        rental.status = target
        rental.closed_reason = (request.data.get("reason") or "").strip()[:255]
        fields = ["status", "closed_reason"]
        # Closing an open-ended hire has to stop the clock, or its day count
        # — and so its total — would keep growing after it ended.
        if target == VehicleRental.Status.COMPLETED and not rental.end_date:
            rental.end_date = max(today_local(), rental.start_date)
            fields.append("end_date")
        rental.save(update_fields=fields)

        self._audit(
            request,
            f"Rental {verb} — {rental.rental_number}",
            previous=previous_status,
            new=rental.get_status_display(),
        )
        return Response(self.get_serializer(rental).data)

    @action(detail=True, methods=["post"])
    def close(self, request, pk=None):
        """Ends a running hire. Optional `reason` in the body."""
        return self._close(request, VehicleRental.Status.COMPLETED, "closed")

    @action(detail=True, methods=["post"])
    def cancel(self, request, pk=None):
        """For a hire that was arranged and never actually ran — kept rather
        than deleted, because the arrangement itself is worth a record."""
        return self._close(request, VehicleRental.Status.CANCELLED, "cancelled")

    @action(detail=False, methods=["get"])
    def cost(self, request):
        """GET /api/rentals/cost/?from=YYYY-MM-DD&to=YYYY-MM-DD

        What hired-in vehicles cost over a window, for the Reports screen's
        transport cost total. Served from here rather than computed client-side
        so the day rule is not implemented twice and left to drift.
        """
        try:
            period_start = date.fromisoformat(request.query_params["from"])
            period_end = date.fromisoformat(request.query_params["to"])
        except (KeyError, ValueError):
            return Response({"detail": "from and to are required, as YYYY-MM-DD."}, status=400)
        if period_end < period_start:
            return Response({"detail": "`to` cannot be before `from`."}, status=400)

        # A hire that ended before the window, or started after it, cannot
        # have cost anything inside it. Open-ended hires (end_date null) are
        # always candidates.
        # filter_queryset, not get_queryset: it keeps ?department= and the rest
        # of the list filters working on this figure too.
        candidates = self.filter_queryset(self.get_queryset()).filter(
            Q(end_date__isnull=True) | Q(end_date__gte=period_start),
            start_date__lte=period_end,
        )

        total = Decimal("0")
        with_driver = Decimal("0")
        by_department: dict[str, Decimal] = defaultdict(Decimal)
        for rental in candidates:
            amount = cost_between(rental, period_start, period_end)
            if not amount:
                continue
            total += amount
            if rental.with_driver:
                with_driver += amount
            by_department[rental.department or "Unassigned"] += amount

        return Response(
            {
                "total": total,
                "with_driver": with_driver,
                # Derived rather than summed separately: the two must always
                # add up to the total, and one subtraction guarantees it.
                "without_driver": total - with_driver,
                "by_department": [
                    {"department": name, "amount": amount}
                    for name, amount in sorted(by_department.items(), key=lambda kv: -kv[1])
                ],
            }
        )

    @action(detail=True, methods=["post"])
    def exceptions(self, request, pk=None):
        """Marks a day that did not go as the hire's pattern says.

        Write-only: exceptions are read nested on the rental itself
        (VehicleRentalSerializer.exceptions), so anyone who may read a hire
        sees which days deviated, while only rentals.edit may add one.

        Closed once the hire is — a finished or cancelled rental's day record
        is what was billed, and a day added to it afterwards would quietly
        change a figure somebody has already paid.
        """
        rental = self.get_object()
        if rental.status != VehicleRental.Status.ACTIVE:
            return Response(
                {
                    "detail": (
                        f"This rental is {rental.get_status_display().lower()} — "
                        "its day record can no longer change."
                    ),
                    "status": rental.status,
                },
                status=409,
            )

        serializer = RentalDayExceptionInputSerializer(data=request.data, context={"rental": rental})
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data

        # update_or_create, not create: marking the same day twice is someone
        # correcting it ("half day, not a no-show"), and a 409 there would
        # make them delete a row to change their mind.
        day_exception, created = RentalDayException.objects.update_or_create(
            rental=rental,
            date=data["date"],
            defaults={
                "action": data["action"],
                "substitute_registration_number": data["substitute_registration_number"],
                "reason": data["reason"],
                "created_by": request.user if request.user.is_authenticated else None,
            },
        )
        self._audit(
            request,
            f"Rental day marked — {rental.rental_number}",
            previous=f"{data['date']}",
            new=day_exception.get_action_display(),
        )
        return Response(RentalDayExceptionSerializer(day_exception).data, status=201 if created else 200)

    @action(detail=True, methods=["delete"], url_path=r"exceptions/(?P<exception_id>[^/]+)")
    def exception(self, request, pk=None, exception_id=None):
        """Drops a day exception, putting that date back on the hire's normal
        pattern. Same window as adding one."""
        rental = self.get_object()
        if rental.status != VehicleRental.Status.ACTIVE:
            return Response(
                {
                    "detail": (
                        f"This rental is {rental.get_status_display().lower()} — "
                        "its day record can no longer change."
                    ),
                    "status": rental.status,
                },
                status=409,
            )
        day_exception = get_object_or_404(RentalDayException, pk=exception_id, rental=rental)
        self._audit(
            request,
            f"Rental day unmarked — {rental.rental_number}",
            previous=f"{day_exception.date} {day_exception.get_action_display()}",
            new="back to normal",
        )
        day_exception.delete()
        return Response(status=204)
