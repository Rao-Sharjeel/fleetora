from collections import defaultdict
from datetime import date
from decimal import Decimal

from django.db.models import Q
from rest_framework import viewsets
from rest_framework.decorators import action
from rest_framework.response import Response

from accounts.access import PermissionRulesMixin, any_of, can_read, crud_rules
from audit.models import AuditLogEntry
from fleet.schedules import today_local
from rentals.billing import cost_between
from rentals.models import VehicleRental
from rentals.serializers import VehicleRentalSerializer


class VehicleRentalViewSet(PermissionRulesMixin, viewsets.ModelViewSet):
    queryset = VehicleRental.objects.select_related("driver").all()
    serializer_class = VehicleRentalSerializer
    filterset_fields = ["status", "basis", "with_driver", "department"]
    search_fields = ["rental_number", "vendor", "registration_number", "purpose", "destination"]

    permission_rules = crud_rules(
        "rentals",
        close=any_of("rentals.edit"),
        cancel=any_of("rentals.edit"),
        cost=can_read("rentals"),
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
