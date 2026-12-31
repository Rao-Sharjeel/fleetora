import { useState } from "react";
import { type ColumnDef } from "@tanstack/react-table";
import { CalendarDays, CircleSlash, Pencil, Plus, SquareCheck, Trash2, UserRound, UserRoundX } from "lucide-react";
import { toast } from "sonner";
import { PageHeader } from "@/components/shared/page-header";
import { DataTable } from "@/components/shared/data-table";
import { StatusBadge } from "@/components/shared/status-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useCloseRental, useDeleteRental, useRentals } from "@/features/rentals/hooks";
import { RentalFormDialog } from "@/features/rentals/components/rental-form-dialog";
import { RentalDaysDialog } from "@/features/rentals/components/rental-days-dialog";
import { isRunning } from "@/services/rentals.service";
import type { VehicleRental } from "@/types";
import { formatCurrency, formatDate } from "@/lib/formatters";
import { cn } from "@/lib/utils";
import { useCan } from "@/hooks/use-session";

/** What the rent covers, in the fewest words that stay unambiguous on a row. */
function basisLabel(rental: VehicleRental): string {
  return rental.basis === "trip" ? "Whole trip" : `${formatCurrency(rental.rate)} / day`;
}

/** The period, written the way the record means it: a single date for a
 * one-off run, "since …" for a hire nobody has closed yet. */
function periodLabel(rental: VehicleRental): string {
  if (!rental.endDate) {
    return rental.basis === "trip" ? formatDate(rental.startDate) : `Since ${formatDate(rental.startDate)}`;
  }
  if (rental.endDate === rental.startDate) return formatDate(rental.startDate);
  return `${formatDate(rental.startDate)} – ${formatDate(rental.endDate)}`;
}

export function RentalsPage() {
  const { data: rentals = [], isLoading } = useRentals();
  const deleteRental = useDeleteRental();
  const closeRental = useCloseRental();
  const can = useCan();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<VehicleRental | null>(null);
  const [daysOf, setDaysOf] = useState<VehicleRental | null>(null);

  function openAdd() {
    setEditing(null);
    setDialogOpen(true);
  }

  function openEdit(rental: VehicleRental) {
    setEditing(rental);
    setDialogOpen(true);
  }

  async function handleDelete(rental: VehicleRental) {
    if (!window.confirm(`Delete ${rental.rentalNumber}? This can't be undone.`)) return;
    try {
      await deleteRental.mutateAsync(rental.id);
      toast.success("Rental deleted.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to delete rental.");
    }
  }

  async function handleClose(rental: VehicleRental, action: "close" | "cancel") {
    const question =
      action === "close"
        ? `Close ${rental.rentalNumber}? Today becomes its last charged day.`
        : `Cancel ${rental.rentalNumber}? Use this when the vehicle never came.`;
    if (!window.confirm(question)) return;
    const reason = window.prompt("Reason (optional)") ?? "";
    try {
      await closeRental.mutateAsync({ id: rental.id, action, reason });
      toast.success(action === "close" ? "Rental closed." : "Rental cancelled.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to ${action} rental.`);
    }
  }

  const canEdit = can("rentals.edit");
  const canDelete = can("rentals.delete");

  const columns: ColumnDef<VehicleRental>[] = [
    { accessorKey: "rentalNumber", header: "Rental #" },
    { accessorKey: "vendor", header: "Rented From" },
    {
      accessorKey: "registrationNumber",
      header: "Vehicle",
      cell: ({ row }) => (
        <div className="flex flex-col">
          <span className="font-medium">{row.original.registrationNumber}</span>
          {row.original.vehicleDescription && (
            <span className="text-xs text-muted-foreground">{row.original.vehicleDescription}</span>
          )}
        </div>
      ),
    },
    {
      accessorKey: "withDriver",
      header: "Driver",
      cell: ({ row }) =>
        row.original.withDriver ? (
          <Badge variant="secondary" className="gap-1">
            <UserRound className="h-3 w-3" /> With driver
          </Badge>
        ) : (
          <Badge variant="muted" className="gap-1">
            <UserRoundX className="h-3 w-3" /> Self-drive
          </Badge>
        ),
    },
    { accessorKey: "purpose", header: "Purpose" },
    {
      id: "period",
      header: "Period",
      cell: ({ row }) => <span className="whitespace-nowrap">{periodLabel(row.original)}</span>,
    },
    {
      id: "rent",
      header: "Rent",
      cell: ({ row }) => (
        <div className="flex flex-col">
          <span className="font-medium">{formatCurrency(row.original.totalAmount)}</span>
          <span className="text-xs text-muted-foreground">
            {basisLabel(row.original)}
            {/* A running open-ended hire's total grows with the calendar, so
                the day count is shown beside it rather than left implied. */}
            {row.original.basis === "daily" && ` · ${row.original.billableDays} days`}
          </span>
        </div>
      ),
    },
    {
      accessorKey: "status",
      header: "Status",
      cell: ({ getValue }) => <StatusBadge status={getValue<VehicleRental["status"]>() as never} />,
    },
    ...(canEdit || canDelete || rentals.some((r) => r.basis === "daily")
      ? [
          {
            id: "actions",
            meta: { skeleton: "action" },
            header: "",
            cell: ({ row }) => {
              const rental = row.original;
              return (
                <div className="flex items-center gap-1">
                  {/* Closing and cancelling only apply while a hire is still
                      running — the API answers 409 otherwise, so the buttons
                      are hidden rather than offered and refused. */}
                  {canEdit && isRunning(rental) && (
                    <>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Close rental"
                        onClick={() => handleClose(rental, "close")}
                      >
                        <SquareCheck className="h-4 w-4 text-success" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Cancel rental"
                        onClick={() => handleClose(rental, "cancel")}
                      >
                        <CircleSlash className="h-4 w-4 text-destructive" />
                      </Button>
                    </>
                  )}
                  {/* Only a per-day hire has days to mark; a whole-trip rent
                      is charged once. Opens read-only on a closed hire —
                      what was billed stays readable, and the API refuses a
                      change to it. */}
                  {rental.basis === "daily" && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Days"
                      onClick={() => setDaysOf(rental)}
                    >
                      <CalendarDays
                        className={cn(
                          "h-4 w-4",
                          rental.exceptions?.length ? "text-warning" : "text-muted-foreground",
                        )}
                      />
                    </Button>
                  )}
                  {canEdit && (
                    <Button variant="ghost" size="icon" aria-label="Edit rental" onClick={() => openEdit(rental)}>
                      <Pencil className="h-4 w-4" />
                    </Button>
                  )}
                  {canDelete && (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label="Delete rental"
                      onClick={() => handleDelete(rental)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              );
            },
          } satisfies ColumnDef<VehicleRental>,
        ]
      : []),
  ];

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Rented Vehicles"
        description="Vehicles hired in from outside — staff pick & drop, with or without a driver."
        actions={
          can("rentals.create") && (
            <Button onClick={openAdd}>
              <Plus className="h-4 w-4" /> Record Rental
            </Button>
          )
        }
      />
      <DataTable
        columns={columns}
        data={rentals}
        searchPlaceholder="Search by vendor, registration or purpose…"
        isLoading={isLoading}
        emptyLabel="No rented vehicles recorded yet."
      />
      <RentalFormDialog open={dialogOpen} onOpenChange={setDialogOpen} rental={editing} />
      <RentalDaysDialog
        // Keyed so the mark-a-day fields start empty every time it opens,
        // instead of being cleared by an effect after the fact.
        key={daysOf?.id ?? "none"}
        open={daysOf !== null}
        onOpenChange={(open) => !open && setDaysOf(null)}
        // Read back off the list, so marking a day updates what the dialog
        // shows without closing and reopening it.
        rental={daysOf ? (rentals.find((r) => r.id === daysOf.id) ?? daysOf) : null}
        canEdit={canEdit && daysOf?.status === "active"}
      />
    </div>
  );
}
