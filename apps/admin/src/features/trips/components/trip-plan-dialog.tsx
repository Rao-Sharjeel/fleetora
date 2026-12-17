import { useEffect, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Pencil, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { FormField } from "@/components/shared/form-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { usePlanTrip, useUpdateTripPlan } from "@/features/trips/hooks";
import { ApiError } from "@/lib/api-client";
import { useVehicles } from "@/features/vehicles/hooks";
import { useDrivers } from "@/features/drivers/hooks";
import { useMasterCollection } from "@/features/master-data/hooks";
import type { TripPlanPayload, TripStopInput } from "@/services/trips.service";
import type { BlockingSchedule, Trip } from "@/types";

const schema = z.object({
  vehicleId: z.string().min(1, "Required"),
  driverId: z.string().min(1, "Required"),
  purpose: z.string().min(1, "Required"),
  destination: z.string().min(1, "Required"),
  requestedBy: z.string().min(1, "Required"),
  department: z.string().min(1, "Required"),
  plannedOutTime: z.string().min(1, "Required"),
  expectedReturn: z.string().optional(),
  remarks: z.string().optional(),
});
type FormValues = z.infer<typeof schema>;

const defaultValues: FormValues = {
  vehicleId: "",
  driverId: "",
  purpose: "",
  destination: "",
  requestedBy: "",
  department: "",
  plannedOutTime: "",
  expectedReturn: "",
  remarks: "",
};

// <input type="datetime-local"> and Django's DateTimeField ISO string differ
// only by the trailing seconds/offset — trimming to the shared prefix round-trips
// cleanly through both, matching the pattern already used by Requisitions.
function tripToFormValues(trip: Trip): FormValues {
  return {
    vehicleId: trip.vehicleId,
    driverId: trip.driverId,
    purpose: trip.purpose,
    destination: trip.destination,
    requestedBy: trip.requestedBy,
    department: trip.department,
    plannedOutTime: trip.plannedOutTime ? trip.plannedOutTime.slice(0, 16) : "",
    expectedReturn: trip.expectedReturn ? trip.expectedReturn.slice(0, 16) : "",
    remarks: trip.remarks ?? "",
  };
}

interface TripPlanDialogProps {
  mode: "add" | "edit";
  trip?: Trip;
}

/** Plan a trip — the Transport Incharge authorizing a vehicle+driver+purpose
 * before anyone reaches the gate. The gate later only ever confirms this;
 * nothing here is decided at the exit any more. See fleet.serializers.TripPlanSerializer. */
export function TripPlanDialog({ mode, trip }: TripPlanDialogProps) {
  const [open, setOpen] = useState(false);
  const { data: vehicles = [] } = useVehicles();
  const { data: drivers = [] } = useDrivers();
  const { data: purposes = [] } = useMasterCollection("vehiclePurposes");
  const { data: departments = [] } = useMasterCollection("departmentMasters");
  const planTrip = usePlanTrip();
  const updateTripPlan = useUpdateTripPlan();

  // Only for a new plan. An existing trip's stops are managed by
  // TripStopsDialog, which also works after departure — editing them here
  // would mean a plan edit that omits stops looked like a request to clear
  // the itinerary.
  const [stops, setStops] = useState<TripStopInput[]>([]);
  const [stopDraft, setStopDraft] = useState("");

  const form = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: trip ? tripToFormValues(trip) : defaultValues,
  });

  useEffect(() => {
    if (open) {
      setStops([]);
      setStopDraft("");
    }
    if (open) form.reset(trip ? tripToFormValues(trip) : defaultValues);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  /** The recurring trips this plan would displace, when the backend has
   * refused it for that reason. Reading them out of the 400 body rather than
   * re-deriving them client-side keeps one answer to "what is in the way". */
  function blockingSchedules(err: unknown): BlockingSchedule[] {
    if (!(err instanceof ApiError) || err.status !== 400) return [];
    const body = err.body as { blockingSchedules?: BlockingSchedule[] } | null;
    return body?.blockingSchedules ?? [];
  }

  async function save(payload: TripPlanPayload, displaceSchedules: boolean) {
    const body = displaceSchedules ? { ...payload, displaceSchedules: true } : payload;
    if (mode === "edit" && trip) {
      await updateTripPlan.mutateAsync({ id: trip.id, patch: body });
      toast.success(`${trip.tripNumber} updated.`);
    } else {
      const created = await planTrip.mutateAsync(body);
      toast.success(`${created.tripNumber} planned.`);
    }
    setOpen(false);
  }

  async function onSubmit(values: FormValues) {
    const payload: TripPlanPayload = {
      ...values,
      plannedOutTime: new Date(values.plannedOutTime).toISOString(),
      expectedReturn: values.expectedReturn ? new Date(values.expectedReturn).toISOString() : undefined,
      // Sent with the trip, not after it: a second call that failed would
      // leave a saved trip holding half the itinerary it was meant to have.
      ...(mode === "add" && stops.length > 0 ? { stops } : {}),
    };
    try {
      await save(payload, false);
    } catch (err) {
      const blockers = blockingSchedules(err);
      if (blockers.length === 0) {
        toast.error(err instanceof Error ? err.message : "Failed to save the plan.");
        return;
      }

      // Refused because a recurring trip holds the vehicle or driver. The
      // displacement is offered as one deliberate step, naming what gets
      // skipped — never applied silently, which is what used to happen.
      const detail = blockers
        .map(
          (blocker) =>
            `• “${blocker.name}” (the ${blocker.which}, ${blocker.departureTime.slice(0, 5)})` +
            (blocker.tripNumber ? ` — already planned as ${blocker.tripNumber}` : ""),
        )
        .join("\n");
      const confirmed = window.confirm(
        `This clashes with a recurring trip:\n\n${detail}\n\n` +
          `Skip ${blockers.length === 1 ? "that date" : "those dates"} on the ` +
          `${blockers.length === 1 ? "series" : "series involved"} and plan this trip instead?\n\n` +
          `The rest of the ${blockers.length === 1 ? "series" : "series"} keeps running, and the skip is recorded against your name.`,
      );
      if (!confirmed) return;

      try {
        await save(payload, true);
      } catch (retryErr) {
        toast.error(retryErr instanceof Error ? retryErr.message : "Failed to save the plan.");
      }
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        {mode === "edit" ? (
          <Button variant="ghost" size="icon" aria-label="Edit plan">
            <Pencil className="h-4 w-4" />
          </Button>
        ) : (
          <Button>
            <Plus className="h-4 w-4" /> Plan Trip
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{mode === "edit" ? `Edit ${trip?.tripNumber}` : "Plan a Trip"}</DialogTitle>
        </DialogHeader>
        <form onSubmit={form.handleSubmit(onSubmit)} className="flex flex-col gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField label="Vehicle" error={form.formState.errors.vehicleId?.message}>
              <Select value={form.watch("vehicleId")} onValueChange={(v) => form.setValue("vehicleId", v)}>
                <SelectTrigger>
                  <SelectValue placeholder="Select vehicle" />
                </SelectTrigger>
                <SelectContent>
                  {vehicles.map((v) => (
                    <SelectItem key={v.id} value={v.id}>
                      {v.registrationNumber} · {v.make} {v.model}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
            <FormField label="Driver" error={form.formState.errors.driverId?.message}>
              <Select value={form.watch("driverId")} onValueChange={(v) => form.setValue("driverId", v)}>
                <SelectTrigger>
                  <SelectValue placeholder="Select driver" />
                </SelectTrigger>
                <SelectContent>
                  {drivers.map((d) => (
                    <SelectItem key={d.id} value={d.id}>
                      {d.name} ({d.employeeId})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
            <FormField label="Purpose" error={form.formState.errors.purpose?.message}>
              <Select value={form.watch("purpose")} onValueChange={(v) => form.setValue("purpose", v)}>
                <SelectTrigger>
                  <SelectValue placeholder="Select purpose" />
                </SelectTrigger>
                <SelectContent>
                  {purposes.map((p) => (
                    <SelectItem key={p.id} value={p.name}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
            <FormField label="Destination" error={form.formState.errors.destination?.message}>
              <Input {...form.register("destination")} placeholder="e.g. Shah Alam" />
            </FormField>
            <FormField label="Requested By" error={form.formState.errors.requestedBy?.message}>
              <Input {...form.register("requestedBy")} placeholder="e.g. Accounts" />
            </FormField>
            <FormField label="Department" error={form.formState.errors.department?.message}>
              <Select value={form.watch("department")} onValueChange={(v) => form.setValue("department", v)}>
                <SelectTrigger>
                  <SelectValue placeholder="Select department" />
                </SelectTrigger>
                <SelectContent>
                  {departments.map((d) => (
                    <SelectItem key={d.id} value={d.name}>
                      {d.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
            <FormField label="Planned Departure" error={form.formState.errors.plannedOutTime?.message}>
              <Input type="datetime-local" {...form.register("plannedOutTime")} />
            </FormField>
            <FormField label="Expected Return (optional)">
              <Input type="datetime-local" {...form.register("expectedReturn")} />
            </FormField>
            <FormField label="Remarks (optional)">
              <Input {...form.register("remarks")} />
            </FormField>
          </div>
          {mode === "add" && (
            <div className="flex flex-col gap-2 border-t border-border pt-3">
              <p className="text-sm font-medium">Stops on the way (optional)</p>
              {stops.length > 0 && (
                <div className="flex flex-col gap-1">
                  {stops.map((stop, index) => (
                    <div
                      key={`${stop.name}-${index}`}
                      className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-sm"
                    >
                      <span>
                        <span className="text-muted-foreground">{index + 1}. </span>
                        {stop.name}
                      </span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`Remove ${stop.name}`}
                        onClick={() => setStops(stops.filter((_, i) => i !== index))}
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex gap-2">
                <Input
                  value={stopDraft}
                  onChange={(e) => setStopDraft(e.target.value)}
                  placeholder="e.g. Gulberg warehouse"
                  // Enter adds a stop rather than submitting the form, which
                  // would otherwise plan the trip halfway through typing an
                  // itinerary.
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      const trimmed = stopDraft.trim();
                      if (!trimmed) return;
                      setStops([...stops, { name: trimmed }]);
                      setStopDraft("");
                    }
                  }}
                />
                <Button
                  type="button"
                  variant="secondary"
                  disabled={!stopDraft.trim()}
                  onClick={() => {
                    setStops([...stops, { name: stopDraft.trim() }]);
                    setStopDraft("");
                  }}
                >
                  Add
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                More can be added later, even once the vehicle has left.
              </p>
            </div>
          )}
          <DialogFooter>
            <Button type="submit" loading={planTrip.isPending || updateTripPlan.isPending} loadingText="Saving…">
              {mode === "edit" ? "Save Changes" : "Plan Trip"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
