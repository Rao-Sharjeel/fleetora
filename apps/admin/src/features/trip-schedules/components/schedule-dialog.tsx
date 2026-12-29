import { useEffect, useMemo, useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { CalendarClock, Pencil, Plus, TriangleAlert } from "lucide-react";
import { format, parseISO } from "date-fns";
import { toast } from "sonner";
import { FormField } from "@/components/shared/form-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useCreateTripSchedule, useSchedulePreview, useUpdateTripSchedule } from "@/features/trip-schedules/hooks";
import { useVehicles } from "@/features/vehicles/hooks";
import { useDrivers } from "@/features/drivers/hooks";
import { useMasterCollection } from "@/features/master-data/hooks";
import { cn } from "@/lib/utils";
import { formatFleetTime } from "@/lib/fleet-time";
import type { SchedulePreviewPayload } from "@/services/trip-schedules.service";
import type { TripSchedule } from "@/types";

const WEEKDAYS = [
  { value: 0, label: "Mon" },
  { value: 1, label: "Tue" },
  { value: 2, label: "Wed" },
  { value: 3, label: "Thu" },
  { value: 4, label: "Fri" },
  { value: 5, label: "Sat" },
  { value: 6, label: "Sun" },
];

const schema = z
  .object({
    name: z.string().min(1, "Required"),
    vehicleId: z.string().min(1, "Required"),
    driverId: z.string().min(1, "Required"),
    purpose: z.string().min(1, "Required"),
    destination: z.string().min(1, "Required"),
    requestedBy: z.string().min(1, "Required"),
    department: z.string().min(1, "Required"),
    departureTime: z.string().min(1, "Required"),
    expectedReturnTime: z.string().optional(),
    frequency: z.enum(["daily", "weekly", "monthly"]),
    weekdays: z.array(z.number()),
    dayOfMonth: z.string().optional(),
    startDate: z.string().min(1, "Required"),
    endDate: z.string().optional(),
    remarks: z.string().optional(),
  })
  .refine((values) => values.frequency !== "weekly" || values.weekdays.length > 0, {
    path: ["weekdays"],
    message: "Pick at least one day.",
  })
  .refine((values) => values.frequency !== "monthly" || Boolean(values.dayOfMonth), {
    path: ["dayOfMonth"],
    message: "Pick a day of the month.",
  })
  // Both are "yyyy-mm-dd", so a string compare is a date compare. The backend
  // enforces this too, but catching it here saves a round-trip and shows the
  // error on the field instead of as a toast.
  .refine((values) => !values.endDate || !values.startDate || values.endDate >= values.startDate, {
    path: ["endDate"],
    message: "The last date can't be before the first date.",
  });

type FormValues = z.infer<typeof schema>;

const defaultValues: FormValues = {
  name: "",
  vehicleId: "",
  driverId: "",
  purpose: "",
  destination: "",
  requestedBy: "",
  department: "",
  departureTime: "08:00",
  expectedReturnTime: "",
  frequency: "weekly",
  weekdays: [0, 1, 2, 3, 4],
  dayOfMonth: "",
  startDate: format(new Date(), "yyyy-MM-dd"),
  endDate: "",
  remarks: "",
};

function scheduleToFormValues(schedule: TripSchedule): FormValues {
  return {
    name: schedule.name,
    vehicleId: schedule.vehicleId,
    driverId: schedule.driverId,
    purpose: schedule.purpose,
    destination: schedule.destination,
    requestedBy: schedule.requestedBy,
    department: schedule.department,
    // The backend sends "HH:mm:ss"; <input type="time"> wants "HH:mm".
    departureTime: schedule.departureTime.slice(0, 5),
    expectedReturnTime: schedule.expectedReturnTime ? schedule.expectedReturnTime.slice(0, 5) : "",
    frequency: schedule.frequency,
    weekdays: schedule.weekdays ?? [],
    dayOfMonth: schedule.dayOfMonth ? String(schedule.dayOfMonth) : "",
    startDate: schedule.startDate,
    endDate: schedule.endDate ?? "",
    remarks: schedule.remarks ?? "",
  };
}

interface ScheduleDialogProps {
  mode: "add" | "edit";
  schedule?: TripSchedule;
  /** Pre-fills the start date when the user created this by clicking a day. */
  initialDate?: string;
  trigger?: React.ReactNode;
}

/** Create or edit a recurring trip — a fixed route with a fixed vehicle,
 * driver and time. No trips are written here: the backend keeps the future as
 * a pattern and stamps out a real plan only when each date arrives (see
 * fleet/schedules.py). The preview panel is how the user sees what the
 * pattern will actually produce before committing to it. */
export function ScheduleDialog({ mode, schedule, initialDate, trigger }: ScheduleDialogProps) {
  const [open, setOpen] = useState(false);
  const { data: vehicles = [] } = useVehicles();
  const { data: drivers = [] } = useDrivers();
  const { data: purposes = [] } = useMasterCollection("vehiclePurposes");
  const { data: departments = [] } = useMasterCollection("departmentMasters");
  const createSchedule = useCreateTripSchedule();
  const updateSchedule = useUpdateTripSchedule();

  // A schedule may hold a purpose or department that is no longer in the master
  // list (renamed or retired since it was set). Without these the <Select>
  // would have no option matching the stored value and render blank — making an
  // edited schedule look like its purpose/department had been wiped.
  const purposeNames = useMemo(() => new Set(purposes.map((p) => p.name)), [purposes]);
  const departmentNames = useMemo(() => new Set(departments.map((d) => d.name)), [departments]);

  const form = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: schedule ? scheduleToFormValues(schedule) : defaultValues,
  });

  useEffect(() => {
    if (!open) return;
    if (schedule) form.reset(scheduleToFormValues(schedule));
    else form.reset({ ...defaultValues, startDate: initialDate ?? defaultValues.startDate });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const values = form.watch();

  /** Null until the pattern is complete enough to expand — the dry run is a
   * request, not a cheap local calculation, and a half-filled form has
   * nothing meaningful to show. */
  const previewPayload: SchedulePreviewPayload | null = useMemo(() => {
    if (!values.vehicleId || !values.driverId || !values.departureTime || !values.startDate) return null;
    if (values.frequency === "weekly" && values.weekdays.length === 0) return null;
    if (values.frequency === "monthly" && !values.dayOfMonth) return null;
    return {
      vehicleId: values.vehicleId,
      driverId: values.driverId,
      departureTime: values.departureTime,
      frequency: values.frequency,
      weekdays: values.weekdays,
      dayOfMonth: values.dayOfMonth ? Number(values.dayOfMonth) : null,
      startDate: values.startDate,
      endDate: values.endDate || null,
      scheduleId: schedule?.id,
      days: 60,
    };
  }, [
    values.vehicleId,
    values.driverId,
    values.departureTime,
    values.frequency,
    values.weekdays,
    values.dayOfMonth,
    values.startDate,
    values.endDate,
    schedule?.id,
  ]);

  const { data: preview, isFetching: previewing } = useSchedulePreview(open ? previewPayload : null);

  function toggleWeekday(day: number) {
    const current = form.getValues("weekdays");
    const next = current.includes(day) ? current.filter((value) => value !== day) : [...current, day].sort();
    form.setValue("weekdays", next, { shouldValidate: true });
  }

  async function onSubmit(formValues: FormValues) {
    const payload = {
      name: formValues.name,
      vehicleId: formValues.vehicleId,
      driverId: formValues.driverId,
      purpose: formValues.purpose,
      destination: formValues.destination,
      requestedBy: formValues.requestedBy,
      department: formValues.department,
      departureTime: formValues.departureTime,
      expectedReturnTime: formValues.expectedReturnTime || null,
      frequency: formValues.frequency,
      weekdays: formValues.frequency === "weekly" ? formValues.weekdays : [],
      dayOfMonth: formValues.frequency === "monthly" ? Number(formValues.dayOfMonth) : null,
      startDate: formValues.startDate,
      endDate: formValues.endDate || null,
      remarks: formValues.remarks || "",
    };
    try {
      if (mode === "edit" && schedule) {
        await updateSchedule.mutateAsync({ id: schedule.id, patch: payload });
        toast.success(`“${formValues.name}” updated.`);
      } else {
        await createSchedule.mutateAsync(payload);
        toast.success(`“${formValues.name}” scheduled.`);
      }
      setOpen(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save the schedule.");
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        {trigger ??
          (mode === "edit" ? (
            <Button variant="ghost" size="icon" aria-label="Edit recurring trip">
              <Pencil className="h-4 w-4" />
            </Button>
          ) : (
            <Button>
              <Plus className="h-4 w-4" /> Recurring Trip
            </Button>
          ))}
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {mode === "edit" ? `Edit “${schedule?.name}”` : "New Recurring Trip"}
          </DialogTitle>
        </DialogHeader>

        <form onSubmit={form.handleSubmit(onSubmit)} className="flex flex-col gap-4">
          <FormField label="Name" error={form.formState.errors.name?.message}>
            <Input {...form.register("name")} placeholder="e.g. Morning staff shuttle — Gulberg" />
          </FormField>

          <div className="grid gap-4 sm:grid-cols-2">
            <FormField label="Vehicle" error={form.formState.errors.vehicleId?.message}>
              <Select value={values.vehicleId} onValueChange={(v) => form.setValue("vehicleId", v, { shouldValidate: true })}>
                <SelectTrigger>
                  <SelectValue placeholder="Select vehicle" />
                </SelectTrigger>
                <SelectContent>
                  {vehicles.map((vehicle) => (
                    <SelectItem key={vehicle.id} value={vehicle.id}>
                      {vehicle.registrationNumber} · {vehicle.make} {vehicle.model}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
            <FormField label="Driver" error={form.formState.errors.driverId?.message}>
              <Select value={values.driverId} onValueChange={(v) => form.setValue("driverId", v, { shouldValidate: true })}>
                <SelectTrigger>
                  <SelectValue placeholder="Select driver" />
                </SelectTrigger>
                <SelectContent>
                  {drivers.map((driver) => (
                    <SelectItem key={driver.id} value={driver.id}>
                      {driver.name} ({driver.employeeId})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
            <FormField label="Purpose" error={form.formState.errors.purpose?.message}>
              <Select value={values.purpose} onValueChange={(v) => form.setValue("purpose", v, { shouldValidate: true })}>
                <SelectTrigger>
                  <SelectValue placeholder="Select purpose" />
                </SelectTrigger>
                <SelectContent>
                  {values.purpose && !purposeNames.has(values.purpose) && (
                    <SelectItem value={values.purpose}>{values.purpose} (no longer listed)</SelectItem>
                  )}
                  {purposes.map((purpose) => (
                    <SelectItem key={purpose.id} value={purpose.name}>
                      {purpose.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
            <FormField label="Destination" error={form.formState.errors.destination?.message}>
              <Input {...form.register("destination")} placeholder="e.g. Gulberg" />
            </FormField>
            <FormField label="Requested By" error={form.formState.errors.requestedBy?.message}>
              <Input {...form.register("requestedBy")} placeholder="e.g. HR" />
            </FormField>
            <FormField label="Department" error={form.formState.errors.department?.message}>
              <Select value={values.department} onValueChange={(v) => form.setValue("department", v, { shouldValidate: true })}>
                <SelectTrigger>
                  <SelectValue placeholder="Select department" />
                </SelectTrigger>
                <SelectContent>
                  {values.department && !departmentNames.has(values.department) && (
                    <SelectItem value={values.department}>{values.department} (no longer listed)</SelectItem>
                  )}
                  {departments.map((department) => (
                    <SelectItem key={department.id} value={department.name}>
                      {department.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
          </div>

          <div className="rounded-lg border border-border p-3">
            <p className="mb-3 flex items-center gap-2 text-sm font-medium text-foreground">
              <CalendarClock className="h-4 w-4 text-muted-foreground" /> When it runs
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField label="Departs" error={form.formState.errors.departureTime?.message}>
                <Input type="time" {...form.register("departureTime")} />
              </FormField>
              <FormField label="Expected Back (optional)">
                <Input type="time" {...form.register("expectedReturnTime")} />
              </FormField>
              <FormField label="Repeats">
                <Select
                  value={values.frequency}
                  onValueChange={(v) => form.setValue("frequency", v as FormValues["frequency"], { shouldValidate: true })}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="daily">Every day</SelectItem>
                    <SelectItem value="weekly">Certain days of the week</SelectItem>
                    <SelectItem value="monthly">Once a month</SelectItem>
                  </SelectContent>
                </Select>
              </FormField>
              {values.frequency === "monthly" && (
                <FormField label="Day of the Month" error={form.formState.errors.dayOfMonth?.message}>
                  <Input type="number" min={1} max={31} {...form.register("dayOfMonth")} />
                </FormField>
              )}
              <FormField label="First Date" error={form.formState.errors.startDate?.message}>
                <Input type="date" {...form.register("startDate")} />
              </FormField>
              <FormField label="Last Date (optional)" error={form.formState.errors.endDate?.message}>
                <Input type="date" {...form.register("endDate")} />
              </FormField>
            </div>

            {values.frequency === "weekly" && (
              <div className="mt-3">
                <FormField label="Days" error={form.formState.errors.weekdays?.message as string | undefined}>
                  <div className="flex flex-wrap gap-1.5">
                    {WEEKDAYS.map((day) => {
                      const active = values.weekdays.includes(day.value);
                      return (
                        <button
                          type="button"
                          key={day.value}
                          onClick={() => toggleWeekday(day.value)}
                          aria-pressed={active}
                          className={cn(
                            "h-9 w-12 rounded-md border text-xs font-medium transition-colors",
                            active
                              ? "border-primary bg-primary/10 text-primary"
                              : "border-input text-muted-foreground hover:border-primary/40 hover:bg-muted",
                          )}
                        >
                          {day.label}
                        </button>
                      );
                    })}
                  </div>
                </FormField>
              </div>
            )}

            {values.frequency === "monthly" && Number(values.dayOfMonth) > 28 && (
              <p className="mt-3 text-xs text-muted-foreground">
                Months without a {values.dayOfMonth}
                <sup>th</sup> are skipped rather than moved — the trip simply doesn't run that month.
              </p>
            )}
          </div>

          <FormField label="Remarks (optional)">
            <Input {...form.register("remarks")} />
          </FormField>

          {/* The dry run. A six-month series that clashes with an existing
              commitment must be visible here, not discovered at the gate. */}
          <div className="rounded-lg border border-border p-3">
            <div className="mb-2 flex items-center justify-between gap-2">
              <p className="text-sm font-medium text-foreground">Next 60 days</p>
              {preview && (
                <span className="font-tabular text-xs text-muted-foreground">
                  {preview.total} trip{preview.total === 1 ? "" : "s"}
                  {preview.conflictCount > 0 && `, ${preview.conflictCount} clashing`}
                </span>
              )}
            </div>

            {!previewPayload && (
              <p className="text-xs text-muted-foreground">
                Pick a vehicle, driver, time and pattern to see the dates this will produce.
              </p>
            )}
            {previewPayload && previewing && !preview && (
              <p className="text-xs text-muted-foreground">Working out the dates…</p>
            )}
            {preview && preview.occurrences.length === 0 && (
              <p className="text-xs text-muted-foreground">
                This pattern produces no trips in the next 60 days.
              </p>
            )}
            {preview && preview.occurrences.length > 0 && (
              <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
                {preview.occurrences.map((occurrence) => (
                  <div
                    key={occurrence.date}
                    className={cn(
                      "flex items-center justify-between gap-2 rounded border px-2 py-1 text-xs",
                      occurrence.conflict
                        ? "border-destructive/30 bg-destructive/5 text-destructive"
                        : "border-border text-muted-foreground",
                    )}
                  >
                    <span className="font-tabular">
                      {format(parseISO(occurrence.date), "EEE d MMM")} ·{" "}
                      {formatFleetTime(occurrence.departsAt)}
                    </span>
                    {occurrence.conflict && (
                      <span className="flex min-w-0 items-center gap-1 truncate">
                        <TriangleAlert className="h-3 w-3 shrink-0" />
                        <span className="truncate">{occurrence.conflict}</span>
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
            {preview && preview.conflictCount > 0 && (
              <p className="mt-2 text-xs text-muted-foreground">
                Clashing dates are skipped, not booked — the rest of the series still runs. You can free
                them up later and the trip will appear.
              </p>
            )}
          </div>

          <DialogFooter>
            <Button
              type="submit"
              loading={createSchedule.isPending || updateSchedule.isPending}
              loadingText="Saving…"
            >
              {mode === "edit" ? "Save Changes" : "Create Schedule"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
