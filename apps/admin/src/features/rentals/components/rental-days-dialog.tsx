import { useState } from "react";
import { Trash2 } from "lucide-react";
import { toast } from "sonner";
import { FormField } from "@/components/shared/form-field";
import { EmptyState } from "@/components/shared/empty-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useMarkRentalDay, useUnmarkRentalDay } from "@/features/rentals/hooks";
import { RENTAL_DAY_ACTIONS } from "@/services/rentals.service";
import type { RentalDayAction, VehicleRental } from "@/types";
import { formatDate } from "@/lib/formatters";

const ACTION_LABEL: Record<RentalDayAction, string> = Object.fromEntries(
  RENTAL_DAY_ACTIONS.map((a) => [a.value, a.label]),
) as Record<RentalDayAction, string>;

/** A day that was not charged reads differently from one that was. */
const ACTION_TONE: Record<RentalDayAction, "destructive" | "warning" | "secondary"> = {
  not_provided: "destructive",
  half_day: "warning",
  extra_day: "secondary",
  substitute: "secondary",
};

interface RentalDaysDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rental: VehicleRental | null;
  /** False for a closed hire: its day record is what was billed, and the API
   * refuses to change it. The list is still worth reading. */
  canEdit: boolean;
}

/**
 * The days a standing hire did not run to its pattern.
 *
 * Normal days are deliberately absent: the hire's operating weekdays already
 * say them, and 26 rows a month is exactly what stops these records from
 * being kept. What is listed here is only what deviated.
 */
export function RentalDaysDialog({ open, onOpenChange, rental, canEdit }: RentalDaysDialogProps) {
  const markDay = useMarkRentalDay();
  const unmarkDay = useUnmarkRentalDay();
  // No reset effect: the caller keys this component on the rental, so opening
  // it — or opening it on a different hire — remounts it with these defaults
  // already in place.
  const [date, setDate] = useState("");
  const [action, setAction] = useState<RentalDayAction>("not_provided");
  const [substitute, setSubstitute] = useState("");
  const [reason, setReason] = useState("");

  if (!rental) return null;

  const exceptions = rental.exceptions ?? [];

  async function handleMark() {
    if (!rental || !date) {
      toast.error("Pick the date first.");
      return;
    }
    try {
      await markDay.mutateAsync({
        rentalId: rental.id,
        payload: {
          date,
          action,
          // Only a substitute carries a plate — against a no-show it would
          // say a car both did and did not turn up.
          substituteRegistrationNumber: action === "substitute" ? substitute : "",
          reason,
        },
      });
      toast.success("Day marked.");
      setDate("");
      setSubstitute("");
      setReason("");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to mark the day.");
    }
  }

  async function handleUnmark(exceptionId: string) {
    if (!rental) return;
    if (!window.confirm("Put this day back on the hire's normal pattern?")) return;
    try {
      await unmarkDay.mutateAsync({ rentalId: rental.id, exceptionId });
      toast.success("Day cleared.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to clear the day.");
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Days — {rental.rentalNumber}</DialogTitle>
        </DialogHeader>

        <p className="text-sm text-muted-foreground">
          Only days that went differently are recorded. A day the van ran as normal needs nothing here —
          the hire&apos;s operating days already say it.
        </p>

        <div className="rounded-md border p-3 text-sm">
          <div className="flex items-center justify-between">
            <span className="text-muted-foreground">Charged so far</span>
            <span className="font-medium">
              {rental.billableDays} {rental.billableDays === 1 ? "day" : "days"}
            </span>
          </div>
        </div>

        {canEdit && (
          <div className="flex flex-col gap-3 rounded-md border p-3">
            <div className="grid grid-cols-2 gap-3">
              <FormField label="Date">
                <Input
                  type="date"
                  value={date}
                  min={rental.startDate}
                  max={rental.endDate ?? undefined}
                  onChange={(e) => setDate(e.target.value)}
                />
              </FormField>
              <FormField label="What happened">
                <Select value={action} onValueChange={(v) => setAction(v as RentalDayAction)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {RENTAL_DAY_ACTIONS.map((a) => (
                      <SelectItem key={a.value} value={a.value}>
                        {a.label} — {a.effect}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </FormField>
            </div>
            {action === "substitute" && (
              <FormField label="Which vehicle came (optional)">
                <Input
                  value={substitute}
                  onChange={(e) => setSubstitute(e.target.value)}
                  placeholder="e.g. LEB-7788"
                />
              </FormField>
            )}
            <FormField label="Reason (optional)" hint="Usually the whole value of the row in a dispute">
              <Input value={reason} onChange={(e) => setReason(e.target.value)} />
            </FormField>
            <Button onClick={handleMark} loading={markDay.isPending} loadingText="Saving…" className="self-start">
              Mark Day
            </Button>
          </div>
        )}

        <div className="flex flex-col gap-2">
          {exceptions.length === 0 ? (
            <EmptyState title="Every day ran as expected." />
          ) : (
            exceptions.map((exception) => (
              <div key={exception.id} className="flex items-start justify-between gap-3 rounded-md border p-3">
                <div className="flex flex-col gap-1">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium">{formatDate(exception.date)}</span>
                    <Badge variant={ACTION_TONE[exception.action]} dot={false}>
                      {ACTION_LABEL[exception.action]}
                    </Badge>
                  </div>
                  {exception.substituteRegistrationNumber && (
                    <span className="text-xs text-muted-foreground">
                      Came instead: {exception.substituteRegistrationNumber}
                    </span>
                  )}
                  {exception.reason && (
                    <span className="text-xs text-muted-foreground">{exception.reason}</span>
                  )}
                </div>
                {canEdit && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="Clear this day"
                    onClick={() => handleUnmark(exception.id)}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                )}
              </div>
            ))
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
